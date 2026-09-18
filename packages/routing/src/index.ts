/**
 * @dsm/routing -- relay scheduler, copy budgets, queue fairness, congestion.
 *
 * Spec: 02-... "Relay scheduler", "Routing algorithm specification",
 * "Queue fairness", "Duplicate and loop control"; REL-005, REL-007, REL-009.
 *
 * "Farthest neighbour is never the sole rule." The utility below is a bounded,
 * documented, DETERMINISTIC score with reason codes, exactly as the spec
 * requires. Weights are tunable; behaviour is not accidental.
 */

import {
  CLASS_BUDGETS,
  FRESHNESS,
  LinkReceiptResult,
  PolicyReason,
  Priority,
  SESSION,
  type ClassBudget,
  type CustodyRecord,
  type LinkReceiptResultValue,
  type Packet,
  type PeerObservationRecord,
  type PolicyReasonName,
  type PriorityValue,
} from '@dsm/contracts';
import { budgetClassFor, packetIdPrefixKey, toEpochS } from '@dsm/codec';

export interface RelayCandidate {
  readonly packetId: string;
  readonly packet: Packet;
  readonly custody: CustodyRecord;
}

export interface NeighborContext {
  readonly peer: PeerObservationRecord;
  /**
   * What the peer announced holding, as 8-byte ID PREFIX KEYS -- not full IDs.
   * Build it only with `packetIdPrefixKey`; a set of full IDs would silently
   * never match and every session would re-send everything.
   */
  readonly peerInventory: ReadonlySet<string>;
  /**
   * True when the peer said its inventory did not fit one record. Its absence
   * from `peerInventory` then means "not announced", NOT "not held", so a
   * truncated peer must never be treated as fully reconciled.
   */
  readonly peerInventoryTruncated?: boolean;
  readonly nowMs: number;
  readonly localBatteryBand: number;
  /** Rotating token of the hop we received a packet from, to avoid bounce-back. */
  readonly previousHopByPacket: ReadonlyMap<string, string>;
}

export interface ForwardingDecision {
  readonly forward: boolean;
  /** 0..1 bounded utility. Higher is more useful. */
  readonly utility: number;
  readonly reason: PolicyReasonName;
  readonly components: Readonly<Record<string, number>>;
}

/** Documented weights. Change them here, not inline. */
export const UTILITY_WEIGHTS = {
  gatewayProven: 0.3,
  novelty: 0.2,
  urgency: 0.25,
  linkReliability: 0.1,
  age: 0.1,
  batterySuitability: 0.05,
} as const;

/**
 * REL-009: considers packet class, target, novelty, gateway availability,
 * battery, congestion, and copy overlap.
 */
export function forwardingUtility(candidate: RelayCandidate, ctx: NeighborContext): ForwardingDecision {
  const { packet, custody } = candidate;
  const header = packet.header;
  const budget = CLASS_BUDGETS[budgetClassFor(header.type, header.severity)];

  // --- Hard eligibility gates (02-... "Candidate eligibility") --------------
  if (ctx.peerInventory.has(packetIdPrefixKey(candidate.packetId))) {
    return refuse(PolicyReason.NEIGHBOR_ALREADY_HAS);
  }
  if (custody.knownHolders.includes(ctx.peer.peerToken)) {
    return refuse(PolicyReason.NEIGHBOR_ALREADY_HAS);
  }
  if (ctx.previousHopByPacket.get(candidate.packetId) === ctx.peer.peerToken) {
    // Immediate bounce-back prevention.
    return refuse(PolicyReason.NEIGHBOR_ALREADY_HAS);
  }
  if (custody.copyBudgetRemaining <= 0) {
    return refuse(PolicyReason.COPY_BUDGET_EXHAUSTED);
  }
  if (custody.nextEligibleAtMs !== undefined && custody.nextEligibleAtMs > ctx.nowMs) {
    return refuse(PolicyReason.COOLDOWN_ACTIVE);
  }
  // PER-PEER retry pacing. This was one scalar for the whole record, so a single
  // hand-off silenced the packet for EVERY neighbour in range. It is now per
  // peer AND much shorter (SESSION.PEER_RETRY_MS): the class retryCooldownS
  // values exist to pace global replication, and gates 1 and 2 already stop us
  // re-offering to a peer that actually holds the packet -- so all this needs
  // to do is stop us hammering one that never answered.
  const offeredAt = custody.offeredTo?.[ctx.peer.peerToken];
  if (offeredAt !== undefined && ctx.nowMs - offeredAt < SESSION.PEER_RETRY_MS) {
    return refuse(PolicyReason.COOLDOWN_ACTIVE);
  }
  if (header.hopCount >= header.hopLimit) {
    return refuse(PolicyReason.COPY_BUDGET_EXHAUSTED);
  }
  if (ctx.localBatteryBand <= 0 && header.priority > Priority.RESPONSE_CONTROL) {
    return refuse(PolicyReason.BATTERY_RESTRICTED);
  }
  // Symmetric to the gate above, and only enforceable since HELLO_CAPABILITY
  // started carrying the peer's band. Pushing non-critical traffic into a peer
  // that is nearly flat costs the mesh the relay itself, so critical traffic
  // (which is what the peer's remaining battery should be spent on) is exempt.
  if (ctx.peer.batteryBand !== undefined && ctx.peer.batteryBand <= 0 && header.priority > Priority.RESPONSE_CONTROL) {
    return refuse(PolicyReason.BATTERY_RESTRICTED);
  }

  // --- Bounded utility -----------------------------------------------------
  const gatewayFresh =
    ctx.peer.gatewayProven && ctx.nowMs - ctx.peer.lastSeenAtMs <= FRESHNESS.GATEWAY_PROOF_S * 1000;
  const gateway = gatewayFresh && isUploadEligible(header.priority) ? 1 : 0;

  const attempts = ctx.peer.sessionsCompleted + ctx.peer.sessionsFailed;
  const reliability = attempts === 0 ? 0.5 : ctx.peer.sessionsCompleted / attempts;

  const novelty = Math.max(0, 1 - custody.copiesMade / Math.max(1, budget.copyBudget));

  // Lower priority number = more urgent.
  const urgency = 1 - header.priority / 7;

  // Older eligible packets gain weight (queue fairness).
  //
  // `createdAt` is SECONDS SINCE THE DEMO EPOCH (TIME.DEMO_EPOCH_MS), not Unix
  // seconds. Subtracting `ctx.nowMs / 1000` mixed the two bases, so this read
  // about 1.7e9 seconds -- 55 years -- for a packet created a moment ago, and
  // `age` saturated at 1 for EVERY packet. The term contributed a flat +0.10 to
  // every score and could not distinguish anything. Every other consumer
  // (validator, policy, engine) already converts with toEpochS; routing was the
  // one that did not.
  const ageS = Math.max(0, toEpochS(ctx.nowMs) - header.createdAt);
  const ttl = Math.max(1, header.expiresAt - header.createdAt);
  const age = Math.min(1, ageS / ttl);

  // The link is only as sustainable as its weaker end. Before hello was sent
  // this could read the local band only, so the term never described the peer
  // it was scoring; an unknown peer falls back to the local band.
  const battery = Math.min(ctx.localBatteryBand, ctx.peer.batteryBand ?? ctx.localBatteryBand) / 3;

  const components = {
    gateway: gateway * UTILITY_WEIGHTS.gatewayProven,
    novelty: novelty * UTILITY_WEIGHTS.novelty,
    urgency: urgency * UTILITY_WEIGHTS.urgency,
    reliability: reliability * UTILITY_WEIGHTS.linkReliability,
    age: age * UTILITY_WEIGHTS.age,
    battery: battery * UTILITY_WEIGHTS.batterySuitability,
  };
  const utility = Object.values(components).reduce((a, b) => a + b, 0);

  return {
    forward: true,
    utility: Math.min(1, utility),
    reason: gateway > 0 ? PolicyReason.GATEWAY_PROVEN : PolicyReason.COPY_BUDGET_AVAILABLE,
    components,
  };
}

function refuse(reason: PolicyReasonName): ForwardingDecision {
  return { forward: false, utility: 0, reason, components: {} };
}

function isUploadEligible(priority: PriorityValue): boolean {
  return priority <= Priority.GENERAL_UPDATE;
}

/**
 * Builds the transfer offer for one session.
 *
 * REL-005: critical packets precede file fragments, and a reserved control
 * budget prevents a file from blocking an SOS.
 */
export function planTransfer(
  candidates: readonly RelayCandidate[],
  ctx: NeighborContext,
  options: { readonly maxRecords?: number; readonly maxBytes?: number } = {},
): {
  readonly offers: readonly { readonly candidate: RelayCandidate; readonly decision: ForwardingDecision }[];
  readonly skipped: readonly { readonly packetId: string; readonly reason: PolicyReasonName }[];
  readonly totalBytes: number;
} {
  const maxRecords = options.maxRecords ?? SESSION.MAX_RECORDS;
  const maxBytes = options.maxBytes ?? SESSION.MAX_BYTES;

  const scored: { candidate: RelayCandidate; decision: ForwardingDecision }[] = [];
  const skipped: { packetId: string; reason: PolicyReasonName }[] = [];

  for (const candidate of candidates) {
    const decision = forwardingUtility(candidate, ctx);
    if (decision.forward) scored.push({ candidate, decision });
    else skipped.push({ packetId: candidate.packetId, reason: decision.reason });
  }

  // Queue order: priority class first, then utility, then oldest.
  scored.sort((a, b) => {
    const pa = a.candidate.packet.header.priority;
    const pb = b.candidate.packet.header.priority;
    if (pa !== pb) return pa - pb;
    if (a.decision.utility !== b.decision.utility) return b.decision.utility - a.decision.utility;
    return a.candidate.packet.header.createdAt - b.candidate.packet.header.createdAt;
  });

  // Reserve capacity so files can never starve critical traffic (REL-005).
  const fileReserveRecords = Math.max(1, Math.floor(maxRecords * 0.25));
  const nonFileLimit = maxRecords - fileReserveRecords;

  const offers: { candidate: RelayCandidate; decision: ForwardingDecision }[] = [];
  let bytes = 0;
  let fileRecords = 0;
  let normalRecords = 0;

  for (const entry of scored) {
    const isFile = entry.candidate.packet.header.priority >= Priority.FILE_MANIFEST;
    const size = entry.candidate.packet.header.payloadLength + 64;

    if (bytes + size > maxBytes) {
      skipped.push({ packetId: entry.candidate.packetId, reason: PolicyReason.CONGESTION_PREEMPTED });
      continue;
    }
    if (isFile && fileRecords >= fileReserveRecords) {
      skipped.push({ packetId: entry.candidate.packetId, reason: PolicyReason.CONGESTION_PREEMPTED });
      continue;
    }
    if (!isFile && normalRecords >= nonFileLimit) {
      skipped.push({ packetId: entry.candidate.packetId, reason: PolicyReason.CONGESTION_PREEMPTED });
      continue;
    }

    offers.push(entry);
    bytes += size;
    if (isFile) fileRecords += 1;
    else normalRecords += 1;
    if (offers.length >= maxRecords) break;
  }

  return { offers, skipped, totalBytes: bytes };
}

/**
 * Applies one OFFER -- a record successfully written to the link.
 *
 * AN OFFER IS NOT AN ACCEPTANCE. `sendRecord` resolving means the ATT write
 * completed and the bytes reached the peer's GATT server. The peer still has
 * fifteen validation gates and six policy decisions to run before the packet
 * is durably held, and it may reject it as SUPERSEDED, TERMINAL_APPLIED,
 * EXPIRED or DIGEST_CONFLICT after every one of those bytes arrived intact.
 * SessionStateMachine.recordAcknowledged states the rule: "Transport write
 * success is NOT acceptance."
 *
 * So this deliberately does NOT touch `knownHolders`. It used to, and because
 * nothing ever prunes that list, one rejection meant the NEIGHBOR_ALREADY_HAS
 * gate refused to offer that packet to that peer AGAIN, PERMANENTLY -- naming
 * a neighbour that holds nothing as a holder. Only `afterReceipt` may add one.
 *
 * The cooldown is likewise recorded per peer rather than on the whole record.
 */
export function afterOffer(custody: CustodyRecord, peerToken: string, nowMs: number): CustodyRecord {
  return {
    ...custody,
    state: 'sent',
    copiesMade: custody.copiesMade + 1,
    copyBudgetRemaining: Math.max(0, custody.copyBudgetRemaining - 1),
    lastOfferedAtMs: nowMs,
    offeredTo: { ...custody.offeredTo, [peerToken]: nowMs },
  };
}

/**
 * Applies a peer's LINK_RECEIPT to custody. This is the acceptance signal
 * `afterOffer` withholds.
 *
 * The receipt was already being built, sent, stored and relayed onward -- and
 * read by NOTHING. `linkReceiptCount` was initialised to zero and incremented
 * nowhere, and no caller consumed `forPacketId`. The one fact that could
 * correct a sender's custody was arriving and being discarded.
 */
export function afterReceipt(
  custody: CustodyRecord,
  nodeToken: string,
  result: LinkReceiptResultValue,
  budget: ClassBudget,
): CustodyRecord {
  const seen = { ...custody, linkReceiptCount: custody.linkReceiptCount + 1 };

  // ACCEPTED and REJECTED_DUPLICATE both mean the peer HOLDS it -- a duplicate
  // is a packet it had already stored -- so both make it a genuine holder and
  // re-offering would only waste a session.
  //
  // KNOWN CAVEAT (accepted for demo scale): a DUPLICATE keeps the copy that
  // afterOffer already spent, even though no new replication happened. The
  // early push produces duplicates routinely (see RelayLoop.pushEager), so with
  // more than copyBudget neighbours a phone can exhaust its budget on phones
  // that already hold the packet. Refunding here, as REJECTED_FULL does below,
  // is the one-line fix if reach ever matters more than this bound.
  if (result === LinkReceiptResult.ACCEPTED || result === LinkReceiptResult.REJECTED_DUPLICATE) {
    return {
      ...seen,
      knownHolders: seen.knownHolders.includes(nodeToken)
        ? seen.knownHolders
        : [...seen.knownHolders, nodeToken],
    };
  }

  // REJECTED_FULL is transient: the peer was out of storage or queue, not
  // unwilling. Refund the copy -- one that was never stored is not replication,
  // and without the refund a peer under pressure drains the budget on packets
  // nobody kept. Bounded by the class budget, and `copiesMade` is the audit
  // trail so it is NOT rewound. The per-peer cooldown still paces the retry.
  if (result === LinkReceiptResult.REJECTED_FULL) {
    return { ...seen, copyBudgetRemaining: Math.min(budget.copyBudget, seen.copyBudgetRemaining + 1) };
  }

  // REJECTED_INVALID: the peer will not accept this packet at a later date
  // either (superseded, terminal, expired, malformed). No holder, and no
  // refund -- refunding here would retry forever against a permanent refusal.
  // The copy budget bounds the retries and the per-peer cooldown paces them.
  return seen;
}

/** Bounded exponential backoff with jitter after a failed session. */
export function backoffMs(consecutiveFailures: number, random: () => number = Math.random): number {
  const base = Math.min(SESSION.BACKOFF_MAX_MS, SESSION.BACKOFF_BASE_MS * 2 ** Math.min(10, consecutiveFailures));
  return base + Math.floor(random() * SESSION.BACKOFF_JITTER_MS);
}

/**
 * Deterministic tie-break so only one side normally initiates a connection
 * (02-... "Connection arbitration").
 */
export function shouldInitiate(localToken: string, peerToken: string): boolean {
  return localToken < peerToken;
}

export * from './session.js';
