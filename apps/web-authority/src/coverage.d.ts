/**
 * Type declarations for the ported geometry engine in coverage.js. The
 * implementation is copied unchanged from boundary-ui-demo/src/coverage.js
 * (plain JS); this file lets the rest of the app import it under strict
 * TypeScript without reimplementing or annotating the algorithm itself.
 */

export type CoverageMode = 'districts' | 'states' | 'circle';

export interface Coverage {
  readonly ring: GeoJSON.Feature<GeoJSON.Polygon>;
  readonly regions: readonly GeoJSON.Feature[];
  readonly collection: GeoJSON.FeatureCollection;
  contains(coordinates: readonly [number, number]): boolean;
}

export function coverage(
  center: readonly [number, number],
  radius: number,
  mode: CoverageMode,
  boundaries: GeoJSON.FeatureCollection,
): Coverage;

export interface AreaLike {
  readonly enabled: boolean;
  readonly coverage: Coverage;
}

/**
 * The global coverage-filter area shape, owned as App.tsx state and shared
 * by CoverageFilterBar (editing), OperationsMap (drawing + dragging a pin),
 * and the withinAreas() calls in App.tsx (narrowing incidents/records).
 */
export interface CoverageArea {
  readonly id: number;
  readonly name: string;
  /** [lon, lat], matching both turf and maplibre convention. */
  readonly center: readonly [number, number];
  readonly radiusKm: number;
  readonly mode: CoverageMode;
  readonly enabled: boolean;
  readonly color: string;
}

export interface CoverageAreaWithGeometry extends CoverageArea {
  readonly coverage: Coverage;
}

/**
 * Filters `items` to those falling inside at least one enabled area.
 * `getCoordinates` may return undefined when an item has no resolvable
 * location (e.g. an incident with no reported position) — such items are
 * never excluded, since a location filter cannot evaluate them either way.
 */
export function withinAreas<T>(
  items: readonly T[],
  areas: readonly AreaLike[],
  getCoordinates: (item: T) => readonly [number, number] | undefined,
): T[];
