/**
 * RELAY LOOP -- drives a TransportAdapter through the eight session phases.
 *
 * Spec: 02-... "Session phases"; REL-001..REL-010.
 *
 * This runs identically over the simulated adapter (Expo Go / CI) and the
 * native Android adapter (dev build). Workstream B implements the adapter;
 * it does NOT re-implement this loop.
 */

import {
  EventCategory,
  LINK,
  PROTOCOL_VERSION,
  SESSION,
  MessageType,
  SourceClass,
  type Packet,
  type TransportAdapter,
  type TransportEvent,
  LinkReceiptResult,
  RejectReason,
  type DiscoverySummary,
  Priority,
} from '@dsm/contracts';
import {
  buildHello,
  buildInventory,
  buildLinkReceipt,
  decodePacket,
  incrementHopInPlace,
  packInventoryIds,
  packetIdPrefixKey,
  toEpochS,
  unpackInventoryIds,
} from '@dsm/codec';
import { backoffMs, SessionStateMachine, shouldInitiate } from '@dsm/routing';
import { buildDiscoverySummary, CapabilityBit } from '@dsm/transport-core';
import type { IngestResult, NodeEngine } from './node-engine.js';

export interface RelayLoopOptions {
  readonly engine: NodeEngine;
  readonly adapter: TransportAdapter;
  readonly now: () => number;
  /** Reported by the gateway tracker; advertised as a freshness class, not a tick. */
  readonly gatewayProven?: () => boolean;
}

export class RelayLoop {
  private readonly sessions = new Map<string, SessionStateMachine>();
  /**
   * What each peer announced holding, as 8-byte ID PREFIX KEYS (see
   * inventory-ids.ts). Never full packet IDs -- membership is tested against
   * `packetIdPrefixKey(...)` and a mismatch here fails silently rather than
   * loudly, re-sending every packet every session.
   */
  private readonly peerInventories = new Map<string, Set<string>>();
  /** Peers whose last announcement did not fit one record. */
  private readonly peerInventoryTruncated = new Set<string>();
  /**
   * Capability learned at the hello phase, per peer.
   *
   * `recordBytes` is the smaller of the two ends' usable record size, so a
   * record we build always fits what the peer can receive. Today both ends
   * report LINK.MAX_RECORD_BYTES and the negotiation lands on the same 180-byte
   * payload it always used -- the value of doing it now is that the phase is
   * real, so plumbing the natively negotiated ATT MTU through later changes one
   * number rather than adding a protocol step.
   */
  private readonly peerCapabilities = new Map<string, { recordBytes: number; batteryBand: number }>();
  private readonly consecutiveFailures = new Map<string, number>();
  /** One hello, one inventory announcement, and one filtered push per session. */
  private readonly helloSent = new Set<string>();
  private readonly announced = new Set<string>();
  private readonly pushed = new Set<string>();
  /**
   * Sessions that have already made their unfiltered, life-critical-only push.
   *
   * Separate from `pushed` so the eager push does not consume the guard the
   * reconciled push needs.
   */
  private readonly eagerPushed = new Set<string>();
  /**
   * Packet IDs pushed on a session whose LINK_RECEIPT has not come back.
   *
   * The initiator used to close the instant its push loop returned, so these
   * receipts died with the link and knownHolders was never populated -- which
   * made it re-offer the same packets to the same peer on the next contact.
   */
  private readonly pendingReceipts = new Map<string, Set<string>>();
  private readonly closeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * True when this node has stored a new RELAYABLE packet since it last
   * published its advertisement.
   *
   * WHY: a packet received over the radio used to change queueEpoch and
   * inventoryHint in memory and leave the ON-AIR advertisement untouched. The
   * controller repeats the last published bytes, so neighbours kept seeing the
   * old epoch and hint and concluded nothing had changed. Whenever the peer
   * held the lower token -- so it was the one expected to dial -- it skipped the
   * contact, and this node never dialled either. Measured: a three-phone chain
   * whose relay held the higher token took ~29s for the second hop, rescued
   * only by SESSION.FORCED_RESYNC_MS. Token order is random, so that was about
   * half of all hops.
   *
   * Republished once, when the session that delivered the packet has ended,
   * rather than per record: a push can insert dozens of records and every
   * republish is a stop/start of the radio advertiser.
   */
  private advertisementDirty = false;
  /** REL-007: earliest next connection attempt per peer, from backoffMs(). */
  private readonly nextAttemptAtMs = new Map<string, number>();
  /**
   * REL-003 optimisation: what was true at the last COMPLETED reconciliation
   * with a peer. If neither side's queue has changed since, there is nothing to
   * exchange and the whole session is skipped before openSession is reached.
   *
   * `atMs` bounds how long that conclusion may stand -- see
   * SESSION.FORCED_RESYNC_MS and the hint caveat in `shouldSkipSession`.
   */
  private readonly lastReconciled = new Map<string, { theirs: number; ours: number; atMs: number }>();
  /**
   * Peer queue epoch learned from its INVENTORY, held until the session ACTUALLY
   * ENDS.
   *
   * `lastReconciled` used to be written in the middle of absorbInventory, right
   * after pushing. But packets RECEIVED in that same session arrive as separate
   * record-received events which are handled after absorbInventory has already
   * returned, so `ours` was stale the instant it was recorded -- and the skip
   * then never fired for any session that actually moved a packet, which is
   * every session that mattered. Committing at session-closed reads the epoch
   * once the exchange is genuinely over.
   */
  private readonly pendingReconcile = new Map<string, number>();
  /**
   * Peers with an openSession() still in flight.
   *
   * `sessions` cannot serve this: the entry is only added AFTER openSession
   * RESOLVES, and that takes until the GATT handshake completes -- up to the
   * 15s setup timeout. Advertisements arrive every 1-8s, so without this set
   * every advertisement during that window started ANOTHER connectGatt to the
   * same peer.
   *
   * That is fatal rather than merely wasteful: ATT MTU is negotiated per ACL
   * LINK, not per GATT client. The first interface negotiates it, and every
   * later one's configureMTU() is swallowed with no onMtuChanged callback, so
   * the handshake stalls and every stacked attempt times out. Observed on a
   * Samsung M53 as three interfaces (134/135/136) holding one link while
   * `configureMTU() mtu: 247` never returned.
   */
  private readonly connecting = new Set<string>();
  private unsubscribe?: () => void;
  private running = false;

  constructor(private readonly options: RelayLoopOptions) {}

  async start(): Promise<void> {
    const { adapter, engine } = this.options;

    // Starting an already-running relay must be a no-op that only refreshes
    // the advertisement. Without this guard every call leaked another event
    // listener (the old `unsubscribe` handle was overwritten, so each native
    // event was delivered N times) AND re-entered the native startRelay, which
    // re-registers the GATT service and re-advertises -- producing
    // ADVERTISE_FAILED_ALREADY_STARTED / SCAN_FAILED_ALREADY_STARTED and
    // leaving a second, orphaned GATT server behind.
    //
    // Two callers hit this routinely: creating an SOS starts relay (REL-001),
    // and so does the Relay toggle, so any SOS raised while relaying was
    // already re-entrant.
    if (this.running) {
      await this.refreshAdvertisement();
      return;
    }

    this.unsubscribe = adapter.addEventListener((event) => {
      void this.handle(event);
    });
    await adapter.startRelay(this.summary());
    this.running = true;
    engine.events.emit({
      category: EventCategory.RELAY_LIFECYCLE,
      name: 'started',
      severity: 'info',
      atMs: this.options.now(),
    });
  }

  async stop(): Promise<void> {
    this.running = false;
    this.unsubscribe?.();
    // Drop the handle too, so a later start() cannot double-unsubscribe and
    // so the leak above cannot reappear through a stop/start cycle.
    this.unsubscribe = undefined;
    // Stopping tears every native session down, so nothing may stay marked as
    // in-flight or open across a restart.
    this.connecting.clear();
    this.sessions.clear();
    this.helloSent.clear();
    this.peerCapabilities.clear();
    this.pendingReconcile.clear();
    this.eagerPushed.clear();
    this.pendingReceipts.clear();
    for (const timer of this.closeTimers.values()) clearTimeout(timer);
    this.closeTimers.clear();
    this.advertisementDirty = false;
    await this.options.adapter.stopRelay();
    this.options.engine.events.emit({
      category: EventCategory.RELAY_LIFECYCLE,
      name: 'stopped',
      severity: 'info',
      atMs: this.options.now(),
    });
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Publishes the advertisement if a relayable packet arrived since the last one. */
  private async flushAdvertisement(): Promise<void> {
    if (!this.advertisementDirty) return;
    this.advertisementDirty = false;
    await this.refreshAdvertisement();
  }

  /** Republishes the advertisement when the queue epoch changes. */
  async refreshAdvertisement(): Promise<void> {
    if (!this.running) return;
    await this.options.adapter.updateDiscoverySummary(this.summary());
  }

  private summary() {
    const { engine } = this.options;
    return buildDiscoverySummary({
      nodeToken: engine.nodeToken,
      queueEpoch: engine.currentQueueEpoch,
      // Both used to be wrong: the priority was hardcoded to 0 (EMERGENCY, so
      // every node always claimed life-critical traffic) and the hint was a
      // copy of queueEpoch, carrying no information the field beside it did
      // not already have.
      highestWaitingPriority: engine.currentHighestWaitingPriority,
      inventoryHint: engine.currentInventoryHint,
      gatewayProven: this.options.gatewayProven?.() ?? false,
      gatewayFreshnessClass: this.options.gatewayProven?.() ? 0 : 2,
      acceptingConnections: this.sessions.size < 2,
      capabilityBits:
        CapabilityBit.GATT_SERVER |
        CapabilityBit.GATT_CLIENT |
        CapabilityBit.FRAGMENTS |
        (engine.profile.role === 'responder' ? CapabilityBit.RESPONDER_MODE : 0),
    });
  }

  private async handle(event: TransportEvent): Promise<void> {
    const { engine, adapter, now } = this.options;

    switch (event.kind) {
      case 'peer-observed': {
        // Carry forward the session history. Writing 0/0 here would erase the
        // link-reliability record every time the peer re-advertised, which is
        // why the routing score's reliability term never moved off its prior.
        const known = await engine.peers.get(event.nodeToken);
        await engine.peers.observe({
          // Spread FIRST so this advertisement updates what it observed and
          // nothing else. Listing fields individually here is what erased the
          // reliability counters before; the capability fields learned at the
          // hello phase are on the same record and an advertisement carries
          // none of them, so rebuilding the object wiped those too -- one
          // advertisement (every 1-8s) undid every hello.
          ...known,
          peerToken: event.nodeToken,
          lastSeenAtMs: event.observedAtMs,
          ...(event.rssi !== undefined ? { rssi: event.rssi } : {}),
          gatewayProven: event.summary.gatewayProven,
          queueEpoch: event.summary.queueEpoch,
          sessionsCompleted: known?.sessionsCompleted ?? 0,
          sessionsFailed: known?.sessionsFailed ?? 0,
        });
        engine.events.emit({
          category: EventCategory.PEER_DISCOVERY,
          name: 'observed',
          severity: 'debug',
          atMs: event.observedAtMs,
          peerToken: event.nodeToken,
        });

        // Deterministic arbitration: only one side normally initiates.
        // REL-007: a peer that keeps failing is retried on a bounded,
        // jittered backoff rather than at full advertisement rate.
        const retryAt = this.nextAttemptAtMs.get(event.nodeToken) ?? 0;
        const backoffElapsed = event.observedAtMs >= retryAt;

        // 02-...: "Do not connect when compact inventory and epochs indicate no
        // useful difference." A session costs two inventory records plus a
        // connection even when it moves nothing, and peers re-advertise
        // constantly -- so this is the difference between a fixed per-contact
        // tax and near-silence once a neighbourhood has converged.
        const skip = this.shouldSkipSession(event.nodeToken, event.summary, event.observedAtMs);
        if (skip) {
          engine.events.emit({
            category: EventCategory.INVENTORY,
            name: 'session-skipped',
            severity: 'debug',
            atMs: event.observedAtMs,
            peerToken: event.nodeToken,
            reason: skip,
            metrics: {
              queueEpoch: event.summary.queueEpoch,
              inventoryHint: event.summary.inventoryHint,
            },
          });
          break;
        }

        if (this.running && backoffElapsed && shouldInitiate(engine.nodeToken, event.nodeToken)) {
          if (
            !this.hasSessionWith(event.nodeToken) &&
            !this.connecting.has(event.nodeToken) &&
            event.summary.acceptingConnections
          ) {
            await this.connectPeer(event.nodeToken);
          }
        }
        break;
      }

      case 'session': {
        if (event.phase !== 'establish') break;
        if (event.initiatedLocally) break;
        // A session is BIDIRECTIONAL. The accepting side must also offer what
        // the initiator is missing, otherwise responder state and backend
        // acknowledgements could never travel back down the chain
        // (02-... "Mesh-to-mesh flow": each node requests missing items).
        if (!this.sessions.has(event.sessionId)) {
          this.sessions.set(
            event.sessionId,
            new SessionStateMachine(event.sessionId, event.peerToken, false, event.atMs),
          );
          // No push yet: wait for the peer's INVENTORY so the offer can be
          // filtered. Pushing here would send packets the peer already holds.
        }
        break;
      }

      case 'record-received': {
        // INVENTORY is session-scoped: the policy engine discards it, so it is
        // read HERE before ingest. This is what makes REL-004 work -- without
        // it every session re-sent packets the peer already had.
        const peek = decodePacket(event.bytes);
        if (peek.ok && peek.packet.header.type === MessageType.HELLO_CAPABILITY) {
          await this.absorbHello(event.sessionId, event.peerToken, peek.packet, event.atMs);
          break;
        }
        if (peek.ok && peek.packet.header.type === MessageType.INVENTORY) {
          await this.absorbInventory(event.sessionId, event.peerToken, peek.packet, event.atMs);
          break;
        }

        // A LINK_RECEIPT is the sender's acceptance signal, and until now it
        // reached no one: it was stored and relayed onward like any other
        // packet and nothing ever read `forPacketId`. Apply it to custody
        // BEFORE ingest, so it lands even if policy declines to store it, then
        // fall through so its onward relay is unchanged.
        if (peek.ok && peek.packet.header.type === MessageType.LINK_RECEIPT) {
          await engine.recordLinkReceipt(peek.packet, event.atMs);
          const forPacketId = (peek.packet.payload as Record<string, unknown>)['forPacketId'];
          const outstanding = this.pendingReceipts.get(event.sessionId);
          if (outstanding && typeof forPacketId === 'string') {
            outstanding.delete(forPacketId);
            // Everything we pushed has been accounted for: close now rather
            // than idling out the grace period.
            if (outstanding.size === 0 && this.closeTimers.has(event.sessionId)) {
              void this.finishSession(event.sessionId);
            }
          }
        }

        const result = await engine.ingest(event.bytes, event.transport, {
          previousHopToken: event.peerToken,
          atMs: event.atMs,
        });

        // A receipt is issued once the packet has been fully DECIDED -- stored
        // durably, or refused with a reason (02-...).
        //
        // It used to be sent only when `result.accepted` was true, and always
        // with result code 0. A rejection was therefore indistinguishable from
        // a lost receipt, and the sender -- which had already credited the peer
        // as a holder on write success -- had nothing to correct itself with.
        if (peek.ok && peek.packet.header.type !== MessageType.LINK_RECEIPT) {
          const forPacketId = result.packetId ?? peek.packet.header.packetId;
          const receipt = buildLinkReceipt(
            {
              sourceId: engine.localSourceId,
              sourceClass:
                engine.profile.role === 'responder'
                  ? SourceClass.RESPONDER_PROVISIONED
                  : SourceClass.GENERAL_PUBLIC,
              nowS: toEpochS(event.atMs),
            },
            forPacketId,
            peek.packet.header.digestPrefix,
            engine.nodeToken,
            linkReceiptResultFor(result),
          );
          try {
            await adapter.sendRecord(event.sessionId, receipt);
          } catch (error) {
            // The peer may already have closed; the receipt is best-effort.
            engine.events.emit({
              category: EventCategory.TRANSFER,
              name: 'receipt-send-failed',
              severity: 'warn',
              atMs: event.atMs,
              sessionId: event.sessionId,
              peerToken: event.peerToken,
              packetId: forPacketId,
              reason: error instanceof Error ? error.message : String(error),
            });
          }
        }

        if (result.storeOutcome === 'inserted' && result.policy && result.policy.relay !== 'never') {
          this.advertisementDirty = true;
        }

        this.sessions.get(event.sessionId)?.recordAcknowledged(event.atMs);

        // Handlers are not awaited in order, so the session may already have
        // been closed while this ingest was running. If it has, nothing else
        // will publish the change -- do it here.
        if (!this.sessions.has(event.sessionId)) await this.flushAdvertisement();
        break;
      }

      case 'session-closed': {
        // The exchange is genuinely over, so this is the first point at which
        // our own queue epoch reflects everything the peer sent us.
        const theirs = this.pendingReconcile.get(event.peerToken);
        if (theirs !== undefined) {
          this.pendingReconcile.delete(event.peerToken);
          this.lastReconciled.set(event.peerToken, {
            theirs,
            ours: engine.currentQueueEpoch,
            atMs: event.atMs,
          });
        }

        this.sessions.delete(event.sessionId);
        this.peerInventories.delete(event.peerToken);
        this.helloSent.delete(event.sessionId);
        this.announced.delete(event.sessionId);
        this.pushed.delete(event.sessionId);
        this.eagerPushed.delete(event.sessionId);
        this.pendingReceipts.delete(event.sessionId);
        const closeTimer = this.closeTimers.get(event.sessionId);
        if (closeTimer) clearTimeout(closeTimer);
        this.closeTimers.delete(event.sessionId);

        // Anything relayable that arrived on this session is now in the queue.
        // Tell the neighbourhood, or whichever of them is due to dial us will
        // read the old advertisement and skip.
        await this.flushAdvertisement();

        // Feed the routing score's link-reliability term (02-... "link
        // reliability from recent sessions"). A clean close or a peer-initiated
        // close is a success; every other reason is a failed contact.
        const succeeded = event.reason === 'complete' || event.reason === 'peer-closed';
        await this.recordPeerOutcome(event.peerToken, succeeded, event.atMs);

        engine.events.emit({
          category: EventCategory.SESSION,
          name: 'closed',
          severity: 'debug',
          atMs: event.atMs,
          sessionId: event.sessionId,
          peerToken: event.peerToken,
          result: event.reason,
          metrics: { records: event.recordsAccepted, bytes: event.bytesTransferred },
        });
        break;
      }

      case 'relay-state-changed':
        engine.events.emit({
          category: EventCategory.RELAY_LIFECYCLE,
          name: event.state,
          severity: 'info',
          atMs: event.atMs,
        });
        break;

      case 'error':
        engine.events.emit({
          category: EventCategory.SESSION,
          name: 'error',
          severity: 'error',
          atMs: event.atMs,
          reason: event.code,
          result: event.recoverable ? 'recoverable' : 'fatal',
        });
        break;

      default:
        break;
    }
  }

  /** User-initiated chat/location sends may immediately reconcile a recently seen peer. */
  async syncPeerNow(peerToken: string): Promise<boolean> {
    if (!this.running || this.sessions.size >= 2 || this.hasSessionWith(peerToken) || this.connecting.has(peerToken)) return false;
    const known = await this.options.engine.peers.get(peerToken);
    if (!known) return false;
    return this.connectPeer(peerToken);
  }

  private async connectPeer(peerToken: string): Promise<boolean> {
    const { engine, adapter, now } = this.options;
    this.connecting.add(peerToken);
    try {
      const sessionId = await adapter.openSession(peerToken);
      this.sessions.set(sessionId, new SessionStateMachine(sessionId, peerToken, true, now()));
      await this.runSession(sessionId, peerToken);
      return true;
    } catch (error) {
      engine.events.emit({
        category: EventCategory.SESSION,
        name: 'open-failed',
        severity: 'warn',
        atMs: now(),
        peerToken,
        reason: error instanceof Error ? error.message : String(error),
      });
      await this.recordPeerOutcome(peerToken, false, now());
      return false;
    } finally {
      this.connecting.delete(peerToken);
    }
  }

  /**
   * Opens the exchange: hello, then inventory, then stop.
   *
   * It deliberately does NOT push or close here: it has not yet seen what the
   * peer holds. Both the push and the close happen in absorbInventory() once
   * the peer answers, so every transfer is filtered (REL-003/REL-004).
   */
  private async runSession(sessionId: string, peerToken: string): Promise<void> {
    const machine = this.sessions.get(sessionId);
    if (!machine) return;

    const atMs = this.options.now();
    machine.advance(atMs); // hello
    // Previously this advanced straight past `hello` without emitting anything,
    // which is why SessionStateMachine.negotiate() had zero callers and the
    // 'incompatible' close reason could never fire. The phase now puts a record
    // on the wire (02-... "Session phases").
    await this.announceHello(sessionId, peerToken);
    machine.advance(atMs); // inventory

    // Sized to what we know NOW, which for the initiator is the local budget:
    // the peer's hello has not arrived yet. Waiting for it would need a
    // blocking primitive inside the session -- the same cost HD-001 rejected --
    // and buys nothing while both ends report the same record size. The
    // ACCEPTING side answers after absorbing this hello, so its inventory is
    // negotiated, and by the time either side reaches pushOffers it has the
    // peer's capability for the routing score.
    await this.announceInventory(sessionId, peerToken);

    // Do NOT wait for the peer's inventory before moving life-critical traffic.
    // Reconciliation is bookkeeping; an SOS is not. See pushEager.
    await this.pushEager(sessionId, peerToken);

    machine.advance(atMs); // request
  }

  /** Build context for the session-control records this node emits. */
  private buildContext() {
    const { engine, now } = this.options;
    return {
      sourceId: engine.localSourceId,
      sourceClass:
        engine.profile.role === 'responder' ? SourceClass.RESPONDER_PROVISIONED : SourceClass.GENERAL_PUBLIC,
      nowS: toEpochS(now()),
    };
  }

  /**
   * Announces this node's capability, once per session.
   *
   * Carries the four things the 12-byte advertisement has no room for:
   * the protocol range this build accepts, the usable record size, and the
   * battery and storage bands. The bands are what let the PEER's forwarding
   * score refuse to push non-critical traffic into a node that is nearly flat
   * -- before this record existed that term could only read the sender's own
   * battery, so it never described the node it was scoring.
   */
  private async announceHello(sessionId: string, peerToken: string): Promise<void> {
    if (this.helloSent.has(sessionId)) return;
    this.helloSent.add(sessionId);

    const { engine, adapter, now } = this.options;
    const record = buildHello(this.buildContext(), {
      nodeToken: engine.nodeToken,
      protocolMin: PROTOCOL_VERSION,
      protocolMax: PROTOCOL_VERSION,
      batteryBand: engine.batteryBandValue,
      storageBand: engine.storageBandValue,
      maxRecordBytes: LINK.MAX_RECORD_BYTES,
      maxFragmentBytes: LINK.MAX_PAYLOAD_BYTES,
      queueEpoch: engine.currentQueueEpoch,
      highestWaitingPriority: engine.highestWaitingPriority,
    });

    engine.events.emit({
      category: EventCategory.SESSION,
      name: 'hello-announced',
      severity: 'debug',
      atMs: now(),
      sessionId,
      peerToken,
      bytes: record.totalBytes,
      metrics: { maxRecordBytes: LINK.MAX_RECORD_BYTES, batteryBand: engine.batteryBandValue },
    });

    await adapter.sendRecord(sessionId, record);
  }

  /**
   * Records the peer's capability and runs the protocol version check.
   *
   * This is the call site SessionStateMachine.negotiate() was written for and
   * never had, which is why an incompatible peer used to be discovered one
   * layer down as a run of validator rejections instead of a clean close.
   */
  private async absorbHello(
    sessionId: string,
    peerToken: string,
    packet: Packet,
    atMs: number,
  ): Promise<void> {
    const { engine, adapter } = this.options;
    const payload = packet.payload as Record<string, unknown>;
    const machine = this.sessions.get(sessionId);

    const protocolMin = Number(payload['protocolMin'] ?? PROTOCOL_VERSION);
    const protocolMax = Number(payload['protocolMax'] ?? PROTOCOL_VERSION);

    if (machine && !machine.negotiate(protocolMin, protocolMax, PROTOCOL_VERSION)) {
      engine.events.emit({
        category: EventCategory.SESSION,
        name: 'incompatible',
        severity: 'warn',
        atMs,
        sessionId,
        peerToken,
        reason: `peer accepts ${protocolMin}..${protocolMax}, this build speaks ${PROTOCOL_VERSION}`,
      });
      // negotiate() has already marked the machine closed, so nothing further
      // will be offered on it. Tear the link down rather than idling it out.
      await adapter.closeSession(sessionId).catch(() => undefined);
      return;
    }

    // Our records must fit what the PEER can receive, so the smaller end wins.
    const peerRecordBytes = Number(payload['maxRecordBytes'] ?? LINK.MAX_RECORD_BYTES);
    const batteryBand = Number(payload['batteryBand'] ?? 3);
    const storageBand = Number(payload['storageBand'] ?? 3);
    const recordBytes = Math.max(
      64,
      Math.min(LINK.MAX_RECORD_BYTES, Number.isFinite(peerRecordBytes) ? peerRecordBytes : LINK.MAX_RECORD_BYTES),
    );
    this.peerCapabilities.set(peerToken, { recordBytes, batteryBand });

    // Persist onto the peer record so the forwarding score can read it, and so
    // it survives the session that learned it.
    const known = await engine.peers.get(peerToken);
    if (known) {
      await engine.peers.observe({
        ...known,
        lastSeenAtMs: Math.max(known.lastSeenAtMs, atMs),
        batteryBand,
        storageBand,
        maxRecordBytes: recordBytes,
        capabilitiesAtMs: atMs,
      });
    }

    engine.events.emit({
      category: EventCategory.SESSION,
      name: 'hello-received',
      severity: 'debug',
      atMs,
      sessionId,
      peerToken,
      metrics: { recordBytes, batteryBand, storageBand },
    });

    // The accepting side has not said hello yet; answer before the inventory
    // arrives so its own announcement can be sized against ours.
    if (!this.helloSent.has(sessionId)) {
      try {
        await this.announceHello(sessionId, peerToken);
        await this.pushEager(sessionId, peerToken);
      } catch (error) {
        engine.events.emit({
          category: EventCategory.SESSION,
          name: 'hello-failed',
          severity: 'error',
          atMs,
          sessionId,
          peerToken,
          reason: String(error),
        });
      }
    }
  }

  /**
   * Pushes life-critical traffic IMMEDIATELY, before the peer's inventory.
   *
   * WHY THIS EXISTS: the reconciled push cannot run until the peer's INVENTORY
   * arrives, which is two more round trips after a connect that already cost
   * discovery, MTU negotiation and a CCCD write. For bulk traffic that wait is
   * worth it -- it is what stops us re-sending what the peer already holds. For
   * an SOS it is not: a bookkeeping exchange must never sit in front of a
   * life-critical packet.
   *
   * Bounded so the cost of not knowing the peer's inventory stays small:
   * priority <= RESPONSE_CONTROL only, and at most EAGER_PUSH_MAX_RECORDS of
   * them. A packet the peer already holds is answered with a
   * REJECTED_DUPLICATE receipt, which marks them a holder, so the waste is at
   * most one copy per packet per peer and never repeats.
   *
   * KNOWN CAVEAT -- DUPLICATE SENDS. Accepted for demo scale (<= 5 neighbours);
   * revisit before any real crowd deployment.
   *
   * Because this push deliberately ignores the peer's inventory, it re-sends to
   * any neighbour this node has not personally seen take the packet. Two
   * situations trigger that routinely:
   *
   *   1. SESSION.FORCED_RESYNC_MS. Phones that each got the SOS from a THIRD
   *      phone never learn about each other. When the 30s resync reconnects
   *      them, BOTH sides push the SOS here (this runs on the dialler in
   *      runSession AND on the accepting side in absorbHello): two duplicates
   *      per pair.
   *   2. Overlapping sessions. B and C dial D at the same moment and both push;
   *      D, as the accepting side of C's session, can push it straight back
   *      to C (observed: D -> C at hop 3).
   *
   * Measured, 6 phones all in range, one life-critical SOS:
   *     +0s   5 sends   (A to each neighbour -- the minimum)
   *     +29s 20 sends   (the resync wave; every one a duplicate)
   *     then silence through +100s.
   * 25 transmissions to deliver 5. Linear in packet count, NOT a flood: a
   * duplicate is never forwarded, the DUPLICATE receipt blocks that pair for
   * good (gate 2), and the sends ride on sessions that happen anyway.
   *
   * The real risk is REACH at crowd scale, not traffic. A duplicate consumes a
   * copy and is not refunded (see afterReceipt), so a phone with more than
   * CLASS_BUDGETS.CRITICAL.copyBudget (12) neighbours can spend its whole
   * budget at one resync on phones that already hold the SOS, and have nothing
   * left for someone who walks into range later.
   *
   * Fixes considered, not applied:
   *   - push early only from the dialling side            (measured 25 -> 15)
   *   - skip the early push for packets this node has held longer than
   *     ~FORCED_RESYNC_MS, so resync sessions use the inventory-filtered push
   *     (removes the +29s wave; first delivery is unchanged)
   *   - refund the copy on a REJECTED_DUPLICATE receipt   (protects reach)
   */
  private async pushEager(sessionId: string, peerToken: string): Promise<void> {
    if (this.eagerPushed.has(sessionId)) return;
    this.eagerPushed.add(sessionId);

    const { engine, now } = this.options;
    const machine = this.sessions.get(sessionId);
    if (!machine) return;

    // Deliberately an EMPTY inventory: we do not know what they hold yet. Every
    // other gate (budget, hop limit, knownHolders, per-peer pacing) still runs.
    const plan = await engine.planSessionTransfer(peerToken, new Set<string>(), now());
    const urgent = plan.offers
      .filter((offer) => offer.candidate.packet.header.priority <= Priority.RESPONSE_CONTROL)
      .slice(0, SESSION.EAGER_PUSH_MAX_RECORDS);

    if (urgent.length === 0) return;

    engine.events.emit({
      category: EventCategory.INVENTORY,
      name: 'eager-push',
      severity: 'debug',
      atMs: now(),
      sessionId,
      peerToken,
      metrics: { offered: urgent.length },
    });

    for (const offer of urgent) {
      if (!(await this.sendOffer(sessionId, peerToken, offer.candidate.packetId))) break;
    }
  }

  /**
   * Writes one stored packet to the link and records the OFFER.
   *
   * Returns false when the link refused it, so the caller stops rather than
   * hammering a peer that has gone.
   */
  private async sendOffer(sessionId: string, peerToken: string, packetId: string): Promise<boolean> {
    const { engine, adapter, now } = this.options;
    const machine = this.sessions.get(sessionId);
    if (!machine) return false;

    const stored = await engine.packets.get(packetId);
    if (!stored) return true; // evicted under us; not a link failure
    if (!machine.canSend(stored.encoded.totalBytes)) return false;

    // 02-...: "hop count increments at each application-level relay".
    // incrementHopInPlace copies rather than mutating, so our own stored copy
    // keeps its own hop count (04-BLUEPRINT 7.4: a relay adds bounded
    // observations, it does not rewrite source meaning). Safe because the
    // payload digest is taken over [type || payload], NOT the header.
    const relayed = { ...stored.encoded, bytes: incrementHopInPlace(stored.encoded.bytes) };
    try {
      await adapter.sendRecord(sessionId, relayed);
    } catch (error) {
      engine.events.emit({
        category: EventCategory.TRANSFER,
        name: 'record-send-failed',
        severity: 'warn',
        atMs: now(),
        sessionId,
        peerToken,
        packetId,
        reason: error instanceof Error ? error.message : String(error),
      });
      return false; // peer closed or moved out of range; custody is unchanged
    }

    machine.recordSent(stored.encoded.totalBytes, now());
    await engine.recordOffer(packetId, peerToken, now());

    // Remember we are owed a receipt, so the close can wait for it.
    let outstanding = this.pendingReceipts.get(sessionId);
    if (!outstanding) {
      outstanding = new Set<string>();
      this.pendingReceipts.set(sessionId, outstanding);
    }
    outstanding.add(packetId);
    return true;
  }

  /**
   * Sends the packets this node holds that the peer is missing.
   *
   * `peerInventories` is populated from the peer's INVENTORY packet, so the
   * plan can skip anything they already hold. Both sides run this, which is
   * what makes the session bidirectional.
   */
  private async pushOffers(sessionId: string, peerToken: string): Promise<void> {
    const { engine, adapter, now } = this.options;
    const machine = this.sessions.get(sessionId);
    if (!machine) return;

    const peerInventory = this.peerInventories.get(peerToken) ?? new Set<string>();
    const plan = await engine.planSessionTransfer(peerToken, peerInventory, now(), {
      peerInventoryTruncated: this.peerInventoryTruncated.has(peerToken),
    });

    engine.events.emit({
      category: EventCategory.INVENTORY,
      name: 'planned',
      severity: 'debug',
      atMs: now(),
      sessionId,
      peerToken,
      metrics: {
        offered: plan.offers.length,
        skipped: plan.skipped.length,
        bytes: plan.totalBytes,
        peerAlreadyHolds: peerInventory.size,
      },
    });

    for (const offer of plan.offers) {
      if (!(await this.sendOffer(sessionId, peerToken, offer.candidate.packetId))) break;
    }
  }

  /**
   * Records the peer's inventory, answers with our own if we have not yet,
   * then pushes only what the peer is missing.
   *
   * Each side pushes exactly once per session, and both pushes are filtered.
   * No blocking primitive is needed: the exchange is purely event-driven.
   */
  private async absorbInventory(
    sessionId: string,
    peerToken: string,
    packet: Packet,
    atMs: number,
  ): Promise<void> {
    const { engine, adapter } = this.options;
    const payload = packet.payload as Record<string, unknown>;

    // Everything lands in ONE prefix-keyed set. The compact blob is what this
    // build announces; the three string fields are read so a peer running an
    // older build is still understood, and every path goes through
    // packetIdPrefixKey so membership tests cannot silently mismatch.
    const held = new Set<string>();
    const blob = payload['idPrefixes'];
    if (blob instanceof Uint8Array) {
      for (const key of unpackInventoryIds(blob)) held.add(key);
    }
    for (const id of (payload['criticalIds'] as string[] | undefined) ?? []) held.add(packetIdPrefixKey(id));
    for (const id of (payload['terminalIds'] as string[] | undefined) ?? []) held.add(packetIdPrefixKey(id));
    for (const entry of (payload['entries'] as { packetId?: string }[] | undefined) ?? []) {
      if (entry?.packetId) held.add(packetIdPrefixKey(entry.packetId));
    }
    this.peerInventories.set(peerToken, held);

    // `truncated` was written honestly and read by nothing, so a partial list
    // was indistinguishable from a complete one. It has to be recorded here
    // because it is what disqualifies this contact from the HD-013 skip below:
    // the peer's remaining packets were never named, and neither queue epoch
    // will move on its own to prove they exist.
    const truncated = payload['truncated'] === true;
    if (truncated) this.peerInventoryTruncated.add(peerToken);
    else this.peerInventoryTruncated.delete(peerToken);

    engine.events.emit({
      category: EventCategory.INVENTORY,
      name: 'received',
      severity: 'debug',
      atMs,
      sessionId,
      peerToken,
      metrics: { peerHolds: held.size, truncated: truncated ? 1 : 0 },
    });

    // The accepting side has not announced yet; do it now so the initiator can
    // filter too.
    if (!this.announced.has(sessionId)) {
      try {
        await this.announceInventory(sessionId, peerToken);
      } catch (error) {
        // This used to be swallowed. An inventory that fails to send stops the
        // whole exchange, so it must be visible.
        engine.events.emit({
          category: EventCategory.INVENTORY,
          name: 'announce-failed',
          severity: 'error',
          atMs,
          sessionId,
          peerToken,
          reason: String(error),
        });
      }
    }

    if (this.pushed.has(sessionId)) return;
    this.pushed.add(sessionId);
    await this.pushOffers(sessionId, peerToken);

    // Both sides have now announced and pushed, but the packets this peer is
    // about to push have NOT arrived yet -- they come as separate
    // record-received events. Reading our own epoch here would record a value
    // that is stale before the session ends, so only the peer's epoch is
    // stashed; the pair is committed in the session-closed handler.
    this.pendingReconcile.set(peerToken, Number(payload['queueEpoch'] ?? 0));

    // ONLY the initiator closes. If the accepting side closed here it would
    // tear the session down before the initiator had seen this inventory and
    // pushed its own packets -- which silently killed multi-hop relay.
    const machine = this.sessions.get(sessionId);
    if (machine?.initiatedLocally) {
      machine.advance(atMs); // receipt
      machine.advance(atMs); // reconciliation
      machine.advance(atMs); // close
      this.closeWhenReceiptsSettle(sessionId);
    }
  }

  /**
   * Closes the session once every pushed record has been receipted, or after
   * SESSION.RECEIPT_GRACE_MS, whichever comes first.
   *
   * Closing the instant the push loop returned meant the peer's receipts were
   * still in flight and died with the link. Those receipts are the ONLY thing
   * that marks a peer as a holder, so losing them made this node re-offer the
   * same packets to the same peer on every later contact.
   */
  private closeWhenReceiptsSettle(sessionId: string): void {
    if (this.closeTimers.has(sessionId)) return;
    if ((this.pendingReceipts.get(sessionId)?.size ?? 0) === 0) {
      void this.finishSession(sessionId);
      return;
    }
    this.closeTimers.set(
      sessionId,
      setTimeout(() => void this.finishSession(sessionId), SESSION.RECEIPT_GRACE_MS),
    );
  }

  /** Tears the link down and clears anything scheduled against it. */
  private async finishSession(sessionId: string): Promise<void> {
    const timer = this.closeTimers.get(sessionId);
    if (timer) clearTimeout(timer);
    this.closeTimers.delete(sessionId);
    this.pendingReceipts.delete(sessionId);
    await this.options.adapter.closeSession(sessionId).catch(() => undefined);
  }

  /**
   * Sends this node's inventory once per session.
   *
   * The list is TRUNCATED TO FIT, and an inventory that overflows does not
   * merely lose entries -- it throws and takes the whole exchange down with it
   * (HD-012), so the list is grown by MEASURING rather than by guessing a count.
   *
   * What changed: entries now travel as one blob of 8-byte ID prefixes rather
   * than 32-CHARACTER hex strings, which is the same information at 8 bytes
   * instead of 34 and raises the capacity of one record from 4 IDs to ~19.
   * `available` arrives priority-ordered, so the entries that survive
   * truncation are the urgent ones -- previously the cut kept whichever four
   * happened to be oldest, which on the device meant a fresh SOS could be left
   * out of the announcement by four stale hazard records.
   */
  private async announceInventory(sessionId: string, peerToken: string): Promise<void> {
    if (this.announced.has(sessionId)) return;
    this.announced.add(sessionId);

    const { engine, adapter, now } = this.options;
    const buildCtx = this.buildContext();

    // The peer's hello, when we have it, caps the record at what it can
    // receive; the local limit applies until then and is never exceeded.
    const recordBudget = this.peerCapabilities.get(peerToken)?.recordBytes ?? LINK.MAX_RECORD_BYTES;

    const available = await engine.inventoryIds();
    const carried: string[] = [];

    for (const id of available.slice(0, SESSION.MAX_INVENTORY_ENTRIES)) {
      const attempt = [...carried, id];
      try {
        const probe = buildInventory(buildCtx, {
          idPrefixes: packInventoryIds(attempt),
          queueEpoch: engine.currentQueueEpoch,
          truncated: true,
        });
        // Two separate ceilings: the codec's per-class payload cap (which
        // throws) and the negotiated record size (which does not).
        if (probe.totalBytes > recordBudget) break;
      } catch {
        break; // this ID would overflow the payload budget
      }
      carried.push(id);
    }

    const truncated = carried.length < available.length;
    const record = buildInventory(buildCtx, {
      idPrefixes: packInventoryIds(carried),
      queueEpoch: engine.currentQueueEpoch,
      truncated,
    });

    engine.events.emit({
      category: EventCategory.INVENTORY,
      name: 'announced',
      severity: 'debug',
      atMs: now(),
      sessionId,
      peerToken,
      bytes: record.totalBytes,
      metrics: { carried: carried.length, held: available.length, truncated: truncated ? 1 : 0 },
    });

    await adapter.sendRecord(sessionId, record);
  }

  /**
   * Records one contact outcome against a peer.
   *
   * Feeds two things: the `reliability` term of the forwarding utility, and
   * the consecutive-failure count that `backoffMs()` needs.
   */
  private async recordPeerOutcome(peerToken: string, succeeded: boolean, atMs: number): Promise<void> {
    const { engine } = this.options;
    const known = await engine.peers.get(peerToken);
    if (!known) return;

    await engine.peers.observe({
      ...known,
      lastSeenAtMs: Math.max(known.lastSeenAtMs, atMs),
      sessionsCompleted: known.sessionsCompleted + (succeeded ? 1 : 0),
      sessionsFailed: known.sessionsFailed + (succeeded ? 0 : 1),
    });

    const consecutive = succeeded ? 0 : (this.consecutiveFailures.get(peerToken) ?? 0) + 1;
    if (succeeded) {
      this.consecutiveFailures.delete(peerToken);
      this.nextAttemptAtMs.delete(peerToken);
    } else {
      this.consecutiveFailures.set(peerToken, consecutive);
      // Bounded exponential backoff with jitter, so two phones that fail
      // together do not retry in lockstep (02-... connection arbitration).
      this.nextAttemptAtMs.set(peerToken, atMs + backoffMs(consecutive));
    }

    engine.events.emit({
      category: EventCategory.PEER_DISCOVERY,
      name: succeeded ? 'contact-succeeded' : 'contact-failed',
      severity: 'debug',
      atMs,
      peerToken,
      metrics: { consecutiveFailures: consecutive },
    });
  }

  /** Consecutive failed contacts per peer, for `backoffMs()`. */
  consecutiveFailuresFor(peerToken: string): number {
    return this.consecutiveFailures.get(peerToken) ?? 0;
  }

  /**
   * Decides whether this contact can be skipped WITHOUT opening a connection,
   * returning the reason when it can. A skip costs nothing at all: the caller
   * breaks before openSession, so no connectGatt, no service discovery and no
   * MTU negotiation happen.
   *
   * TWO independent signals say "nothing to exchange", and they fail in
   * different ways, which is why both are consulted:
   *
   *  - QUEUE EPOCHS are self-referential. "My queue changed since you last saw
   *    me" is a fact about one node, so a pair of them only proves that neither
   *    side has stored anything since the last reconciliation. That is a strong
   *    signal and it is exact -- but it is destroyed by any insert at all, and
   *    LINK_RECEIPT is stored and relayed like everything else, so in an active
   *    mesh both epochs move constantly and this test essentially never passes.
   *
   *  - THE INVENTORY HINT is an order-independent XOR fold of the relayable
   *    set, so unlike the epoch it can be compared BETWEEN nodes: equal hints
   *    mean the two nodes probably hold the same packets. It is exactly what
   *    survives the receipt churn above -- when both sides store the same
   *    receipt, both epochs move but both hints move identically.
   *
   * The hint is 16 bits and is only corrected in recomputeQueueSummary(), so a
   * MATCH is probable, not certain (a MISMATCH is reliable -- it can only mean
   * the sets differ). Drift makes it fail to match rather than falsely match,
   * so it errs toward doing the work. SESSION.FORCED_RESYNC_MS bounds what a
   * false match can cost: a known peer is reconciled at least that often
   * regardless, so a packet can be delayed by one interval, never stranded.
   */
  private shouldSkipSession(
    peerToken: string,
    summary: DiscoverySummary,
    observedAtMs: number,
  ): string | undefined {
    const reconciled = this.lastReconciled.get(peerToken);
    if (reconciled === undefined) return undefined; // never met: always connect

    // A truncated peer never finished telling us what it holds, so neither
    // signal may be trusted: the rest of its queue was never named and no epoch
    // will move on its own to prove it exists.
    if (this.peerInventoryTruncated.has(peerToken)) return undefined;

    if (observedAtMs - reconciled.atMs >= SESSION.FORCED_RESYNC_MS) return undefined;

    const engine = this.options.engine;
    if (reconciled.theirs === summary.queueEpoch && reconciled.ours === engine.currentQueueEpoch) {
      return 'no useful difference: neither queue epoch moved';
    }
    if (summary.inventoryHint === engine.currentInventoryHint) {
      return 'no useful difference: inventory hints agree';
    }
    return undefined;
  }

  private hasSessionWith(peerToken: string): boolean {
    const now = this.options.now();
    for (const [sessionId, session] of this.sessions) {
      if (session.peerToken !== peerToken) continue;
      // A half-finished session (peer never answered) must not block this peer
      // forever. Its own duration/idle budget retires it.
      if (session.isClosed || session.checkBudgets(now)) {
        this.sessions.delete(sessionId);
        this.announced.delete(sessionId);
        this.pushed.delete(sessionId);
        continue;
      }
      return true;
    }
    return false;
  }
}

/**
 * Maps an ingest outcome onto the LINK_RECEIPT result codes.
 *
 * REJECTED_DUPLICATE is reported for a packet the peer already held: the
 * ingest ACCEPTED it (the observation is recorded) but nothing new was stored,
 * and for the sender's purposes the peer is a confirmed holder either way.
 *
 * REJECTED_FULL is kept distinct from REJECTED_INVALID because it is the only
 * transient refusal -- the sender refunds the copy for it and not for the rest.
 */
function linkReceiptResultFor(result: IngestResult): number {
  if (result.accepted) {
    return result.storeOutcome === 'duplicate'
      ? LinkReceiptResult.REJECTED_DUPLICATE
      : LinkReceiptResult.ACCEPTED;
  }
  if (!result.validation.ok) {
    const reason = result.validation.reason;
    if (reason === RejectReason.STORAGE_FULL || reason === RejectReason.QUEUE_FULL) {
      return LinkReceiptResult.REJECTED_FULL;
    }
  }
  return LinkReceiptResult.REJECTED_INVALID;
}
