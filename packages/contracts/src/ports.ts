/**
 * PERSISTENCE PORTS
 *
 * Spec: 02-... "Persistence and data model", "Transaction boundaries".
 *
 * These are INTERFACES only. Workstream C ships an in-memory implementation
 * (packages/store) so every other workstream can build and test today; the
 * SQLite/expo-sqlite implementation lands behind the same interface without
 * anyone else changing a line.
 */

import type { EncodedPacket, ObjectId, Packet, PacketId, PacketObservation, StreamId } from './envelope.js';
import type { CustodyState, IncidentState } from './profile.js';
import type { MapOperation, ProjectionResult } from './map-ops.js';

export interface StoredPacket {
  readonly packet: Packet;
  readonly encoded: EncodedPacket;
  readonly digest: string;
  readonly storedAtMs: number;
  readonly retentionUntilS: number;
}

export interface CustodyRecord {
  readonly packetId: PacketId;
  readonly state: CustodyState;
  readonly copyBudgetRemaining: number;
  readonly copiesMade: number;
  readonly lastOfferedAtMs?: number;
  /**
   * Global "do not offer before" stamp. Retained for retry backoff after a
   * FAILED contact; it is NOT set by a successful offer any more.
   *
   * It used to be written on every successful transfer, which made a packet
   * handed to one neighbour ineligible for EVERY neighbour for the whole class
   * cooldown -- and because `listRelayable` reads the same field, it also
   * dropped the packet out of this node's INVENTORY announcement. Per-peer
   * pacing lives in `offeredTo`, which is what CLASS_BUDGETS.retryCooldownS
   * always described.
   */
  readonly nextEligibleAtMs?: number;
  /**
   * Last offer time per peer token, for per-peer retry pacing.
   *
   * "Seconds before the same packet may be offered to the SAME NEIGHBOR
   * again" (CLASS_BUDGETS.retryCooldownS) -- one neighbour's cooldown must
   * never gate another's.
   */
  readonly offeredTo?: Readonly<Record<string, number>>;
  /**
   * Rotating tokens of neighbours CONFIRMED to hold this packet.
   *
   * Only a LINK_RECEIPT may add to this list. Writing a peer here when the
   * record was merely written to the link marked it as a holder of a packet it
   * may have rejected at any of the fifteen validation gates -- and since
   * nothing prunes the list, the NEIGHBOR_ALREADY_HAS gate then refused to
   * offer that packet to that peer ever again.
   */
  readonly knownHolders: readonly string[];
  readonly uploadState: 'not-eligible' | 'queued' | 'uploaded' | 'acknowledged';
  readonly linkReceiptCount: number;
}

export interface FragmentRecord {
  readonly objectId: string;
  readonly index: number;
  readonly digest: string;
  readonly bytes: Uint8Array;
  readonly receivedAtMs: number;
}

export interface IncidentRecord {
  readonly incidentId: StreamId;
  readonly state: IncidentState;
  readonly severity: number;
  readonly category: number;
  readonly latestSourceSequence: number;
  readonly assignmentId?: string;
  readonly responderRef?: string;
  readonly ownedLocally: boolean;
  readonly createdAtS: number;
  readonly updatedAtS: number;
  readonly terminalAtS?: number;
}

export interface IncidentEventRecord {
  readonly incidentId: StreamId;
  readonly packetId: PacketId;
  readonly eventType: number;
  readonly atS: number;
  readonly sourceClass: number;
  readonly superseded: boolean;
}

/**
 * Idempotent packet repository.
 * 02-...: "Packet ID plus digest is idempotent. Packet ID with a different
 * digest is a conflict and quarantined."
 */
export interface PacketRepository {
  /**
   * Commits packet + custody + first observation together (02-... transactions).
   * Returns 'duplicate' when the same ID+digest is already stored, and
   * 'conflict' when the ID is known with a different digest.
   */
  insert(
    stored: StoredPacket,
    observation: PacketObservation,
    custody: CustodyRecord,
  ): Promise<'inserted' | 'duplicate' | 'conflict'>;

  get(packetId: PacketId): Promise<StoredPacket | undefined>;
  /** Efficient after the payload has been evicted (02-... seen-ID lookup). */
  hasSeen(packetId: PacketId): Promise<boolean>;
  getDigest(packetId: PacketId): Promise<string | undefined>;
  /** Every currently-stored packet, regardless of custody/relay state. Used to
   * rebuild derived state (e.g. the map projection) from the packet log. */
  listAll(): Promise<readonly StoredPacket[]>;

  addObservation(observation: PacketObservation): Promise<void>;
  listObservations(packetId: PacketId): Promise<readonly PacketObservation[]>;

  getCustody(packetId: PacketId): Promise<CustodyRecord | undefined>;
  updateCustody(record: CustodyRecord): Promise<void>;
  /** Relay-eligible packets, best-first by priority then age. */
  listRelayable(limit: number): Promise<readonly CustodyRecord[]>;
  listUploadQueue(limit: number): Promise<readonly CustodyRecord[]>;

  putFragment(fragment: FragmentRecord): Promise<void>;
  listFragments(objectId: string): Promise<readonly FragmentRecord[]>;
  dropFragments(objectId: string): Promise<void>;

  /** Removes expired packets and fragments; returns how many were evicted. */
  evictExpired(nowS: number): Promise<number>;
  count(): Promise<number>;
}

export interface IncidentRepository {
  upsert(record: IncidentRecord): Promise<void>;
  get(incidentId: StreamId): Promise<IncidentRecord | undefined>;
  list(): Promise<readonly IncidentRecord[]>;
  appendEvent(event: IncidentEventRecord): Promise<void>;
  listEvents(incidentId: StreamId): Promise<readonly IncidentEventRecord[]>;
}

export interface MapProjectionStore {
  apply(operation: MapOperation): Promise<ProjectionResult>;
  /** Records which packet caused which visible change (02-... transactions). */
  listProjectionEvents(limit: number): Promise<readonly (ProjectionResult & { readonly atS: number })[]>;
}

export interface PeerObservationRecord {
  readonly peerToken: string;
  readonly lastSeenAtMs: number;
  readonly rssi?: number;
  readonly gatewayProven: boolean;
  readonly queueEpoch: number;
  readonly sessionsCompleted: number;
  readonly sessionsFailed: number;
  /**
   * Learned from HELLO_CAPABILITY, so absent until a session has reached the
   * hello phase with this peer. The 12-byte advertisement has no room for any
   * of it -- these are the fields that only a connected exchange can carry.
   *
   * `batteryBand` is why the hello phase matters to routing: without it the
   * forwarding score's battery term could only ever read the LOCAL battery,
   * so a relay would happily push non-critical traffic into a peer at 4%.
   */
  readonly batteryBand?: number;
  readonly storageBand?: number;
  /** The peer's usable record size; our records to it must fit this. */
  readonly maxRecordBytes?: number;
  readonly capabilitiesAtMs?: number;
}

export interface PeerRepository {
  observe(record: PeerObservationRecord): Promise<void>;
  list(nowMs: number): Promise<readonly PeerObservationRecord[]>;
  get(peerToken: string): Promise<PeerObservationRecord | undefined>;
  evictStale(nowMs: number): Promise<number>;
}

/**
 * An object assembled from fragments.
 *
 * FIL-003 / FIL-004: `visible` turns true only after EVERY fragment arrived
 * and the whole-object digest matched. Nothing may render an object whose
 * `visible` is false.
 */
export interface AssembledFile {
  readonly fileId: string;
  readonly mimeCategory: number;
  readonly purposeCode: number;
  readonly totalBytes: number;
  readonly fragmentCount: number;
  /** Whole-object digest declared by the manifest. */
  readonly expectedDigest: string;
  readonly bytes?: Uint8Array;
  /** FIL-003: false until whole-object integrity passes. */
  readonly visible: boolean;
  readonly completedAtMs?: number;
  readonly linkedIncidentId?: string;
  /** Retention deadline; files are evicted BEFORE emergency records. */
  readonly expiresAtS: number;
}

export interface FileRepository {
  /** Records a manifest. Returns false when the object is refused (FIL-006). */
  putManifest(file: AssembledFile): Promise<boolean>;
  getManifest(fileId: string): Promise<AssembledFile | undefined>;
  /** Marks the object complete and visible. Called only after digest validation. */
  markComplete(fileId: string, bytes: Uint8Array, atMs: number): Promise<void>;
  /** FIL-003: only completed, digest-verified objects. */
  listVisible(): Promise<readonly AssembledFile[]>;
  /** Fragment indexes still outstanding, for the resume path (FIL-005). */
  missingFragments(fileId: string, held: readonly number[]): Promise<readonly number[]>;
  evictExpired(nowS: number): Promise<number>;
}

/**
 * A persisted mirror of one @dsm/mapkit VisibleObject, flattened for storage.
 * The packet log is the source of truth; this exists only so a phone can
 * paint the last-known map state on launch before it replays that log.
 */
export interface MapObjectRecord {
  readonly objectId: ObjectId;
  readonly kind: string;
  readonly label: string;
  readonly state?: number;
  readonly latE7?: number;
  readonly lonE7?: number;
  readonly asOfS: number;
  readonly provenance: string;
}

export interface MapObjectRepository {
  upsert(record: MapObjectRecord): Promise<void>;
  remove(objectId: ObjectId): Promise<void>;
  list(): Promise<readonly MapObjectRecord[]>;
  /** Bulk-replaces the whole table with a freshly-derived snapshot, so a
   * reconciliation pass never leaves a stale record behind. */
  replaceAll(records: readonly MapObjectRecord[]): Promise<void>;
}
