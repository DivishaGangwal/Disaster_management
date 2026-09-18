import type { PacketStreamItem } from './types';

/**
 * Small display-formatting helpers shared across App.tsx, PublishWorkspace.tsx
 * and DataInspector.tsx. These were previously copy-pasted independently in
 * each file (kindGlyph identical in two places, shortId and directionLabel
 * near-identical in two or three) — consolidated here so there is one
 * definition of each, not two or three that can quietly drift apart.
 */

/** Single-letter map glyph for a regional-record kind. */
export function kindGlyph(kind: string): string {
  return kind === 'shelter' ? 'S' : kind === 'medical' ? '+' : kind === 'route' ? 'R' : kind === 'hazard' ? '!' : kind === 'safe-zone' ? 'A' : 'D';
}

/** Truncates a long id with an ellipsis once past `length` characters. */
export function shortId(value: string, length = 10): string {
  return value.length > length ? `${value.slice(0, length)}…` : value;
}

/** Full packet-transport-direction label, for detail panels and tables (see directionShort in App.tsx for the shorter list-row variant — a deliberately different phrasing, not a duplicate of this one). */
export function directionLabel(value: PacketStreamItem['direction']): string {
  return ({
    'mesh-local': 'Mesh local',
    'mesh-to-internet': 'Mesh → Internet',
    'internet-to-mesh': 'Internet → Mesh',
    'radio-to-mesh': 'Radio → Mesh',
  })[value];
}
