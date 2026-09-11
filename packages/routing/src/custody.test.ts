/**
 * CUSTODY ACCOUNTING -- offers, receipts, and per-peer pacing.
 *
 * These cover the two defects that stalled multi-hop relay on real phones and
 * that the simulator could not see:
 *
 *  1. the class retry cooldown was one scalar on the custody record, so handing
 *     a packet to ONE neighbour made it ineligible for EVERY neighbour, and
 *     (because listRelayable reads the same field) dropped it out of the node's
 *     INVENTORY announcement as well;
 *  2. a successful WRITE credited the peer in `knownHolders`, which nothing
 *     prunes -- so a peer that rejected the packet at any of the fifteen
 *     validation gates was never offered it again, permanently.
 *
 * Both are clock-sensitive, and the simulated radio runs a virtual clock that
 * starts at 0 while the memory store reads Date.now(). That mismatch is why
 * the end-to-end suite stayed green. These assert on injected time instead.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CLASS_BUDGETS,
  LinkReceiptResult,
  PolicyReason,
  SESSION,
  Severity,
  SourceClass,
  type CustodyRecord,
  type Packet,
  type PeerObservationRecord,
} from '@dsm/contracts';
import { buildSosCreate, decodePacket, toEpochS } from '@dsm/codec';

import { afterOffer, afterReceipt, forwardingUtility, type NeighborContext, type RelayCandidate } from './index.js';

// A real wall-clock instant AFTER TIME.DEMO_EPOCH_MS. It has to be: compact
// timestamps are seconds since that epoch, and toEpochS() clamps anything
// earlier to 0, which would flatten every age comparison below.
const T0 = Date.UTC(2025, 5, 1);
const BUDGET = CLASS_BUDGETS.CRITICAL; // life-critical SOS: 12 copies, 30s cooldown

function sosPacket(): Packet {
  const encoded = buildSosCreate(
    { sourceId: '1111111111111111', sourceClass: SourceClass.GENERAL_PUBLIC, nowS: toEpochS(T0) },
    {
      incidentId: 'INC-C1',
      category: 1,
      severity: Severity.LIFE_CRITICAL,
      peopleTotal: 2,
      mobility: 2,
      location: { source: 1, latE7: 190760000, lonE7: 728777000, accuracyM: 10, ageS: 5 },
      replyCapabilities: 1,
    },
  );
  const decoded = decodePacket(encoded.bytes);
  assert.ok(decoded.ok, 'fixture packet must decode');
  return decoded.packet;
}

function freshCustody(packetId: string): CustodyRecord {
  return {
    packetId,
    state: 'stored',
    copyBudgetRemaining: BUDGET.copyBudget,
    copiesMade: 0,
    knownHolders: [],
    offeredTo: {},
    uploadState: 'queued',
    linkReceiptCount: 0,
    lastOfferedAtMs: T0,
  };
}

function peer(token: string): PeerObservationRecord {
  return {
    peerToken: token,
    lastSeenAtMs: T0,
    gatewayProven: false,
    queueEpoch: 1,
    sessionsCompleted: 2,
    sessionsFailed: 0,
    batteryBand: 3,
  };
}

function decide(custody: CustodyRecord, peerToken: string, nowMs: number) {
  const packet = sosPacket();
  const candidate: RelayCandidate = { packetId: custody.packetId, packet, custody };
  const ctx: NeighborContext = {
    peer: peer(peerToken),
    peerInventory: new Set<string>(),
    nowMs,
    localBatteryBand: 3,
    previousHopByPacket: new Map<string, string>(),
  };
  return forwardingUtility(candidate, ctx);
}

test('handing a packet to one neighbour does not silence it for another', () => {
  const afterB = afterOffer(freshCustody('P1'), 'bbbb0002', T0);

  // C has never seen this packet and 11 of 12 copies remain. Before the fix the
  // single nextEligibleAtMs stamp refused it for the whole 30s class cooldown.
  const toC = decide(afterB, 'cccc0003', T0 + 1_000);
  assert.equal(toC.forward, true, 'a second neighbour must still be offered the packet');

  const toD = decide(afterB, 'dddd0004', T0 + 29_000);
  assert.equal(toD.forward, true, 'and so must a third, at any point in the cooldown');
});

test('the SAME neighbour is paced by a SHORT retry window, not the class cooldown', () => {
  // The class retryCooldownS values (30s..600s) paced GLOBAL replication back
  // when the cooldown was one scalar for the whole record. Per peer, gates 1
  // and 2 already stop us re-offering to a peer that holds the packet, so this
  // only has to stop us hammering one that never answered.
  const afterB = afterOffer(freshCustody('P2'), 'bbbb0002', T0);

  const early = decide(afterB, 'bbbb0002', T0 + SESSION.PEER_RETRY_MS - 1);
  assert.equal(early.forward, false);
  assert.equal(early.reason, PolicyReason.COOLDOWN_ACTIVE);

  const later = decide(afterB, 'bbbb0002', T0 + SESSION.PEER_RETRY_MS + 1);
  assert.equal(later.forward, true, 'the per-peer retry window must expire');
  assert.ok(
    SESSION.PEER_RETRY_MS < BUDGET.retryCooldownS * 1000,
    'the retry window must be far shorter than the old class cooldown',
  );
});

test('an offer is not an acceptance: writing to the link creates no holder', () => {
  const afterB = afterOffer(freshCustody('P3'), 'bbbb0002', T0);
  assert.deepEqual(afterB.knownHolders, [], 'a written record must not be credited as held');
  assert.equal(afterB.copiesMade, 1);
  assert.equal(afterB.copyBudgetRemaining, BUDGET.copyBudget - 1);
});

test('only a receipt makes a holder, and each result code is accounted separately', () => {
  const offered = afterOffer(freshCustody('P4'), 'bbbb0002', T0);

  const accepted = afterReceipt(offered, 'bbbb0002', LinkReceiptResult.ACCEPTED, BUDGET);
  assert.deepEqual(accepted.knownHolders, ['bbbb0002'], 'an accepted receipt confirms the holder');
  assert.equal(accepted.linkReceiptCount, 1, 'the receipt must actually be counted');

  const duplicate = afterReceipt(offered, 'bbbb0002', LinkReceiptResult.REJECTED_DUPLICATE, BUDGET);
  assert.deepEqual(duplicate.knownHolders, ['bbbb0002'], 'a duplicate means the peer already holds it');

  const invalid = afterReceipt(offered, 'bbbb0002', LinkReceiptResult.REJECTED_INVALID, BUDGET);
  assert.deepEqual(invalid.knownHolders, [], 'a rejecting peer is not a holder');
  assert.equal(invalid.copyBudgetRemaining, offered.copyBudgetRemaining, 'a permanent refusal is not refunded');

  const full = afterReceipt(offered, 'bbbb0002', LinkReceiptResult.REJECTED_FULL, BUDGET);
  assert.deepEqual(full.knownHolders, [], 'a full peer is not a holder either');
  assert.equal(full.copyBudgetRemaining, offered.copyBudgetRemaining + 1, 'a transient refusal refunds the copy');
});

test('a peer that rejected the packet is offered it again, not blocked forever', () => {
  const offered = afterOffer(freshCustody('P5'), 'bbbb0002', T0);
  const rejected = afterReceipt(offered, 'bbbb0002', LinkReceiptResult.REJECTED_INVALID, BUDGET);

  const retry = decide(rejected, 'bbbb0002', T0 + SESSION.PEER_RETRY_MS + 1);
  assert.equal(retry.forward, true, 'a rejection must not permanently remove a peer from the fan-out');
});

test('a confirmed holder is still refused, which is the gate doing its real job', () => {
  const offered = afterOffer(freshCustody('P6'), 'bbbb0002', T0);
  const held = afterReceipt(offered, 'bbbb0002', LinkReceiptResult.ACCEPTED, BUDGET);

  const again = decide(held, 'bbbb0002', T0 + SESSION.PEER_RETRY_MS + 1);
  assert.equal(again.forward, false);
  assert.equal(again.reason, PolicyReason.NEIGHBOR_ALREADY_HAS);
});

test('the age term discriminates by packet age instead of saturating at 1', () => {
  // `createdAt` is demo-epoch seconds. Subtracting a Unix-second "now" read
  // ~1.7e9 seconds for a packet made a moment ago, so age was min(1, huge) = 1
  // for EVERY packet and the term carried no information at all.
  const custody = freshCustody('P7');
  const fresh = decide(custody, 'bbbb0002', T0);
  const ttlMs = BUDGET.ttlS * 1000;
  const halfway = decide(custody, 'bbbb0002', T0 + ttlMs / 2);
  const old = decide(custody, 'bbbb0002', T0 + ttlMs);

  assert.ok(fresh.components['age']! < 0.01, `a brand-new packet must score ~0 on age, got ${fresh.components['age']}`);
  assert.ok(halfway.components['age']! > fresh.components['age']!, 'age must grow with time');
  assert.ok(old.components['age']! > halfway.components['age']!, 'and keep growing toward the TTL');
  assert.ok(old.utility > fresh.utility, 'an older packet must out-score an identical fresh one');
});
