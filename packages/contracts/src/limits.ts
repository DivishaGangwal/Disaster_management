/**
 * PERFORMANCE AND RESOURCE BUDGETS  --  FROZEN (Gate I)
 *
 * Spec: 02-... "Performance and resource budgets" -- "No budget may remain
 * 'unlimited'. Values can be tuned after measurement, but the configuration
 * and evidence must remain visible."
 *
 * Every value here is a first-pass engineering target taken from the specs.
 * Tuning a number is a normal PR; REMOVING a bound is a Gate I change.
 * Record measured values in evidence/packet-size-sheet.md when you tune.
 */

export const ENVELOPE = {
  /** Fixed transport header, 04-BLUEPRINT section 7.2. */
  HEADER_BYTES: 64,
  /** Room for optional typed header extensions (GEO, ROUTING, FILE, ...). */
  MAX_HEADER_BYTES: 192,
  MAX_PAYLOAD_BYTES: 4096,
  /** Hard rejection bound applied BEFORE any allocation (INT-001). */
  MAX_TOTAL_BYTES: 4096 + 192,
} as const;

export const PACKET_ID_BYTES = 16;
export const SOURCE_ID_BYTES = 8;
export const DIGEST_PREFIX_BYTES = 8;

/**
 * BLE LINK BUDGET -- why every record must fit one write.
 *
 * A GATT write or notification carries `ATT_MTU - 3` bytes. Android's default
 * ATT MTU is 23 (20 usable); `requestMtu()` can raise it, and 247 is widely
 * supported. We require 247, giving 244 usable bytes.
 *
 * Every record is therefore capped so `64-byte header + payload <= 244`. That
 * removes the need for a link-layer chunking layer entirely: application-level
 * fragmentation already exists (FILE_FRAGMENT), so a file is split into
 * packets that each fit a single write.
 *
 * Workstream B must negotiate 247 and FAIL LOUDLY if the peer will not, rather
 * than silently truncating a record.
 */
export const FILE_TRANSFER = {
  /**
   * Bytes of TEXT carried in one FILE_FRAGMENT.
   *
   * Derived, not guessed: the 180-byte payload budget minus roughly 60 bytes of
   * fragment metadata (fileId, index, digest prefix, field keys and tags).
   */
  FRAGMENT_DATA_BYTES: 120,
  /**
   * Per-fragment integrity is a 16-hex-char PREFIX, not a full digest.
   * A full SHA-256 hex string is 64 chars and would consume a third of the
   * fragment budget for a check the whole-object digest already guarantees.
   * The prefix is an early-reject hint; FIL-004 integrity is the whole-object
   * digest in the manifest.
   */
  FRAGMENT_DIGEST_CHARS: 16,
} as const;

export const LINK = {
  /** ATT MTU this build requires. */
  REQUIRED_ATT_MTU: 247,
  /** Usable bytes per write: MTU minus the 3-byte ATT header. */
  MAX_RECORD_BYTES: 244,
  /** 244 minus the 64-byte envelope. No payload may exceed this. */
  MAX_PAYLOAD_BYTES: 180,
} as const;

/**
 * Per-type maximum encoded payload. Enforced before allocation.
 *
 * Every value is <= LINK.MAX_PAYLOAD_BYTES so no record ever needs chunking.
 * Measured real payloads for comparison: full SOS 84 B, official alert 69 B,
 * hazard 44 B, shelter 32 B -- so these caps are headroom, not constraints.
 */
export const MAX_PAYLOAD_BY_CLASS = {
  EMERGENCY: 180,
  RESPONSE_CONTROL: 180,
  RECEIPT: 128,
  RESOURCE: 180,
  HAZARD_ROUTE: 180,
  AUTHORITY: 180,
  CHECKIN: 180,
  REQUEST: 180,
  CONTENT_OP: 180,
  FILE_MANIFEST: 180,
  /** Text fragment data, sized so header + payload fits one BLE write. */
  FILE_FRAGMENT: 180,
  /** Inventory truncates itself to fit rather than overflowing (see INVENTORY.truncated). */
  SESSION_CONTROL: 180,
} as const;

export const FIELD_LIMITS = {
  /** SOS short note, UTF-8 bytes (01-... SOS-003 "strict limits"). */
  SHORT_NOTE_BYTES: 120,
  /** Leaves room for conversation, sender, recipient and label in one 244-byte BLE record. */
  MESH_CHAT_TEXT_BYTES: 68,
  FALLBACK_TEXT_BYTES: 96,
  LABEL_BYTES: 48,
  LANGUAGE_TAG_BYTES: 8,
  MAX_PEOPLE_TOTAL: 999,
  MAX_INJURED: 999,
  MAX_CHILDREN: 999,
  MAX_HELP_CATEGORIES: 6,
  /**
   * Widest accepted prepared-phrase id.
   *
   * Deliberately far above what any build ships: the id is protocol vocabulary
   * resolved LOCALLY, so a handset must accept and relay an id it cannot render
   * rather than rejecting a life-critical packet over a label it does not know.
   */
  MAX_PREPARED_PHRASE_ID: 255,
  MAX_LANGUAGE_PREFERENCES: 3,
  MAX_ROUTE_IDS_PER_HAZARD: 8,
  MAX_RESPONSE_OPTIONS: 8,
} as const;

export const TIME = {
  /** Compact timestamps are seconds since this epoch (2025-01-01T00:00:00Z). */
  DEMO_EPOCH_MS: Date.UTC(2025, 0, 1),
  /** Accepted clock skew before a packet is flagged implausible (02-... clock anomalies). */
  MAX_CLOCK_SKEW_S: 15 * 60,
  /** A creation time further ahead than this is rejected outright. */
  MAX_FUTURE_S: 60 * 60,
  /** Nothing may be retained on an absolute expiry beyond this horizon. */
  MAX_TTL_S: 24 * 60 * 60,
} as const;

/**
 * Per-class replication bounds.
 * Spec: 02-... "Copy budgets by class" -- relative order is binding,
 * exact numbers are test configuration.
 */
export interface ClassBudget {
  /** Initial number of onward copies this node may make. */
  readonly copyBudget: number;
  /** Maximum peers served in one queue epoch. */
  readonly peersPerEpoch: number;
  /** Seconds before the same packet may be offered to the same neighbor again. */
  readonly retryCooldownS: number;
  readonly hopLimit: number;
  readonly ttlS: number;
}

export const CLASS_BUDGETS = {
  /** Level 3 SOS and terminal control: largest controlled budget. */
  CRITICAL: { copyBudget: 12, peersPerEpoch: 4, retryCooldownS: 30, hopLimit: 8, ttlS: 6 * 3600 },
  /** Other SOS, responder lifecycle, critical official alert. */
  HIGH: { copyBudget: 8, peersPerEpoch: 3, retryCooldownS: 60, hopLimit: 6, ttlS: 6 * 3600 },
  /** Hazard, route, urgent requests. */
  MEDIUM_HIGH: { copyBudget: 6, peersPerEpoch: 3, retryCooldownS: 90, hopLimit: 5, ttlS: 4 * 3600 },
  /** Resources and check-ins. */
  MEDIUM: { copyBudget: 4, peersPerEpoch: 2, retryCooldownS: 180, hopLimit: 4, ttlS: 4 * 3600 },
  /** General updates. */
  LOW_MEDIUM: { copyBudget: 3, peersPerEpoch: 2, retryCooldownS: 300, hopLimit: 3, ttlS: 2 * 3600 },
  /** Files, fragments, topology observations: explicitly requested and bounded. */
  LOW: { copyBudget: 2, peersPerEpoch: 1, retryCooldownS: 600, hopLimit: 2, ttlS: 3600 },
} as const satisfies Record<string, ClassBudget>;

export type ClassBudgetName = keyof typeof CLASS_BUDGETS;

export const SESSION = {
  MAX_DURATION_MS: 20_000,
  IDLE_TIMEOUT_MS: 5_000,
  MAX_BYTES: 64 * 1024,
  MAX_IN_FLIGHT_RECORDS: 4,
  MAX_CONCURRENT_SESSIONS: 2,
  MAX_RECORDS: 64,
  /** Inventory entries a node may advertise in one session. */
  MAX_INVENTORY_ENTRIES: 48,
  /** Explicit critical IDs always sent in full before the compact summary. */
  MAX_CRITICAL_EXPLICIT_IDS: 16,
  /**
   * Per-peer retry pacing for one packet.
   *
   * NOT the class retryCooldownS. Those values (30s..600s) were written when
   * the cooldown was one scalar for the WHOLE record and had to stand in for
   * global replication pacing. Now that it is per peer, and that gate 1 (the
   * peer's inventory) and gate 2 (receipt-confirmed knownHolders) already stop
   * us re-offering to a peer that HAS the packet, the only job left is to
   * avoid hammering a peer that never acknowledged. One contact cycle is
   * enough; 30-60s of silence toward a neighbour that may simply have lost a
   * receipt is pure delay on life-critical traffic.
   */
  PEER_RETRY_MS: 5_000,
  /**
   * Records pushed BEFORE the peer's inventory arrives.
   *
   * Waiting for reconciliation costs two extra round trips on top of connect,
   * discovery and MTU -- and an SOS is the one thing that must not wait for a
   * bookkeeping exchange. Only priority <= RESPONSE_CONTROL is eligible, so at
   * most this many records per session can be redundant, and only ever
   * life-critical ones.
   */
  EAGER_PUSH_MAX_RECORDS: 4,
  // CAVEAT: this caps records per SESSION, not duplicates per packet. See
  // RelayLoop.pushEager for the measured duplicate wave at each forced resync.
  /**
   * How long the initiator holds a session open after its last push, waiting
   * for the peer's LINK_RECEIPTs.
   *
   * It used to close the instant pushOffers returned. sendRecord resolving only
   * means the ATT write completed, so the peer's receipts were still in flight
   * and were lost with the link -- which left knownHolders unpopulated and made
   * this node re-offer the same packets to the same peer on the next contact.
   * Well inside IDLE_TIMEOUT_MS and MAX_DURATION_MS.
   */
  RECEIPT_GRACE_MS: 1_500,
  /**
   * A KNOWN peer is reconciled at least this often, even when nothing appears
   * to have changed.
   *
   * The session skip is allowed to trust `inventoryHint`, which is a 16-bit
   * XOR fold: a mismatch is reliable, a MATCH is only probable. This bounds the
   * cost of a false match -- or of a hint that has drifted, since the digest is
   * only corrected in recomputeQueueSummary() -- to one interval rather than
   * forever. Cheap: one handshake per peer per 30s is a few percent of radio
   * time against the alternative of a permanently stuck packet.
   */
  FORCED_RESYNC_MS: 30_000,
  // CAVEAT: each resync reconnects pairs that already hold the same packets,
  // and the early push then re-sends life-critical packets both ways (measured:
  // 20 duplicate SOS sends across 6 fully connected phones, once, at ~+30s).
  // Raising this value delays that wave; it does not remove it.
  /** Backoff after a failed session, before jitter. */
  BACKOFF_BASE_MS: 2_000,
  BACKOFF_MAX_MS: 60_000,
  BACKOFF_JITTER_MS: 1_500,
} as const;

export const STORAGE = {
  MAX_STORED_PACKETS: 2_000,
  MAX_INCOMPLETE_OBJECTS: 8,
  MAX_FRAGMENTS_PER_OBJECT: 64,
  MAX_REASSEMBLY_BYTES: 16 * 1024,
  /**
   * FIL-007: the ONE strict maximum, and it is now derived rather than guessed.
   *
   * The demo carries TEXT ONLY. A fragment's data field gets roughly 140 bytes
   * once the fileId, index and digest fields are encoded, and there are at most
   * 64 fragments, so ~8 KB is the real ceiling. 8 KB of text is about 1,400
   * words -- ample for a situation report, and far too small to be abused.
   */
  MAX_FILE_BYTES: 8 * 1024,
  /** Seen-ID records survive payload eviction so duplicates stay suppressed. */
  SEEN_ID_RETENTION_S: 12 * 3600,
  MAX_SEEN_IDS: 20_000,
  PEER_OBSERVATION_RETENTION_S: 30 * 60,
  TOPOLOGY_OBSERVATION_RETENTION_S: 15 * 60,
  EVENT_LOG_RETENTION_S: 6 * 3600,
  MAX_EVENT_LOG_ENTRIES: 5_000,
  /** How long a terminal record is kept to suppress stale copies (SOS-009). */
  TOMBSTONE_RETENTION_S: 2 * 3600,
  /**
   * How often the housekeeping pass runs.
   *
   * maintain() is the ONLY correction point for three one-directional values:
   * `waitingPriority` is a running minimum that cannot rise when the packet
   * that set it expires, `inventoryDigest` is an XOR that cannot be undone for
   * a packet the repository evicted without saying which, and retention expiry
   * happens nowhere else. It used to run once at startup, so a node that ever
   * held an SOS advertised "life-critical waiting" until it was killed.
   */
  MAINTENANCE_INTERVAL_MS: 30_000,
} as const;

export const FRESHNESS = {
  /** Newer than this: a location may be presented as current (DEC-020, MAP-005). */
  LOCATION_LIVE_S: 120,
  /** Between live and stale: shown with explicit age. */
  LOCATION_STALE_S: 600,
  /** Older than this: the marker is withdrawn from the map. */
  LOCATION_EXPIRE_S: 3600,
  /** A gateway flag is only trusted this long after a successful probe (GTW-001). */
  GATEWAY_PROOF_S: 120,
  PEER_RECENT_S: 300,
} as const;

export const GATEWAY = {
  PROBE_TIMEOUT_MS: 4_000,
  PROBE_INTERVAL_MS: 60_000,
  MAX_UPLOAD_BATCH: 32,
  MAX_DOWNLOAD_BATCH: 32,
  MAX_BATCH_BYTES: 128 * 1024,
  SYNC_INTERVAL_MS: 30_000,
  MAX_UPLOAD_RETRIES: 5,
} as const;

export const TIER2 = {
  /** Ultra-compact radio frame. Not the 64-byte Tier 1 envelope (02-...). */
  MAX_FRAME_BYTES: 140,
  MAX_FRAMES_PER_PACKET: 8,
  MAX_CAMPAIGN_PACKETS: 32,
  /** Judging duration budget: a campaign exceeding this must be reduced, not hidden. */
  MAX_CAMPAIGN_DURATION_S: 180,
  MIN_CRITICAL_REPEATS: 3,
  MIN_NORMAL_REPEATS: 1,
  MICROPHONE_TIMEOUT_MS: 120_000,
  SAMPLE_RATE_HZ: 48_000,
} as const;

export const BATTERY = {
  /** Below this band, files and low-priority relay stop before critical traffic. */
  LOW_PERCENT: 25,
  CRITICAL_PERCENT: 10,
  /** Discovery duty cycles by mode, in milliseconds. */
  DUTY_CYCLE: {
    ACTIVE_EMERGENCY: { scanMs: 8_000, idleMs: 2_000 },
    RELAY: { scanMs: 5_000, idleMs: 10_000 },
    PREPAREDNESS: { scanMs: 3_000, idleMs: 30_000 },
    BATTERY_SAVER: { scanMs: 2_000, idleMs: 60_000 },
  },
} as const;

/**
 * BLE discovery advertisement budget (02-... "BLE discovery advertisement").
 *
 * THE REAL ARITHMETIC. A legacy BLE advertising PDU carries 31 bytes of AD
 * data, and two AD elements are mandatory overhead:
 *
 *   Flags element                     3 bytes  (len, type 0x01, value)
 *   Manufacturer-specific data header 4 bytes  (len, type 0xff, company id x2)
 *   ------------------------------------------
 *   usable payload                   24 bytes
 *
 * MAX_BYTES was previously 26, which does not fit. Nothing had ever encoded
 * an advertisement, so the budget had never been tested against a real PDU.
 *
 * Note on channels: a single advertising event is transmitted on ALL THREE
 * primary channels (37/38/39) by the Bluetooth controller. Android exposes no
 * channel-selection API, so this is neither configurable nor our concern --
 * but it does mean discovery is probabilistic, because a scanner listens to
 * one channel at a time and BLE advertising has no carrier sense.
 */
export const ADVERTISEMENT = {
  /** Total AD data in a legacy advertising PDU. */
  PDU_BYTES: 31,
  /** Mandatory Flags AD element. */
  FLAGS_ELEMENT_BYTES: 3,
  /** len + type 0xff + 2-byte company identifier. */
  MANUFACTURER_HEADER_BYTES: 4,
  /** What is actually left for us: 31 - 3 - 4. */
  MAX_BYTES: 24,
  NODE_TOKEN_BYTES: 4,
  /** Node token rotates on this interval so it is not a permanent public identifier. */
  TOKEN_ROTATION_MS: 15 * 60_000,
} as const;

/**
 * BLE identifiers -- FROZEN (Gate II). Workstream B is blocked without these.
 *
 * The GATT service uses a full 128-bit custom UUID: it is exchanged after
 * connection, where there is no size pressure.
 *
 * The ADVERTISEMENT uses manufacturer-specific data with company identifier
 * 0xffff, which the Bluetooth SIG reserves for testing and development. That
 * is the honest choice for a prototype: we have no assigned company ID, and
 * squatting on someone else's would be wrong. A 128-bit service UUID in the
 * advertisement would consume 18 of the 31 bytes and leave only 10.
 */
export const BLE_IDENTIFIERS = {
  /** GATT service exposed by every node. */
  SERVICE_UUID: '7d4f0000-9a1c-4b6e-8f21-3c5d7e9a1b02',
  /** Peer writes session records here. */
  SESSION_RX_CHARACTERISTIC_UUID: '7d4f0001-9a1c-4b6e-8f21-3c5d7e9a1b02',
  /** Node notifies session records out on this. */
  SESSION_TX_CHARACTERISTIC_UUID: '7d4f0002-9a1c-4b6e-8f21-3c5d7e9a1b02',
  /** SIG-reserved "for testing" company identifier. Not a real assignment. */
  COMPANY_ID: 0xffff,
  /** First byte of our manufacturer payload, so foreign 0xffff ads are ignored. */
  ADVERTISEMENT_MAGIC: 0xd5,
} as const;
