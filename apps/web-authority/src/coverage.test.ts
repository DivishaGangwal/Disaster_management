import assert from 'node:assert/strict';
import test from 'node:test';
import { polygon, featureCollection } from '@turf/turf';
import { coverage, withinAreas } from './coverage.js';

const square = polygon([[[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]]);
const other = polygon([[[5, 5], [6, 5], [6, 6], [5, 6], [5, 5]]]);
const boundaries = featureCollection([square, other]);
const at = (item: { coordinates?: readonly [number, number] }) => item.coordinates;

test('administrative selection includes the whole touched region beyond the radius', () => {
  const area = coverage([1, 1], 5, 'districts', boundaries);
  assert.equal(area.regions.length, 1);
  assert.equal(area.contains([1.9, 1.9]), true);
  assert.equal(area.contains([5.5, 5.5]), false);
});

test('exact circle excludes distant reports in same district', () => {
  const area = coverage([1, 1], 5, 'circle', boundaries);
  assert.equal(area.contains([1, 1]), true);
  assert.equal(area.contains([1.9, 1.9]), false);
});

test('increasing radius expands selected regions', () => {
  assert.equal(coverage([1, 1], 800, 'states', boundaries).regions.length, 2);
});

test('ocean or outside-data selection is empty', () => {
  assert.equal(coverage([-20, -20], 5, 'districts', boundaries).regions.length, 0);
});

test('overlapping areas show each item once and respect independent radii', () => {
  const items = [{ id: 'near', coordinates: [1, 1] as const }, { id: 'far', coordinates: [1.9, 1.9] as const }];
  const small = { enabled: true, coverage: coverage([1, 1], 5, 'circle', boundaries) };
  const large = { enabled: true, coverage: coverage([1, 1], 200, 'circle', boundaries) };
  assert.deepEqual(withinAreas(items, [small, large], at).map((r) => r.id), ['near', 'far']);
  assert.deepEqual(withinAreas(items, [small, { ...large, enabled: false }], at).map((r) => r.id), ['near']);
  assert.deepEqual(withinAreas(items, [{ ...small, enabled: false }], at), []);
});

test('distant centres include both locations without joining the space between', () => {
  const items = [{ id: 'first', coordinates: [1, 1] as const }, { id: 'second', coordinates: [5, 5] as const }, { id: 'between', coordinates: [3, 3] as const }];
  const areas = ([[1, 1], [5, 5]] as const).map((center) => ({ enabled: true, coverage: coverage(center, 10, 'circle', boundaries) }));
  assert.deepEqual(withinAreas(items, areas, at).map((r) => r.id), ['first', 'second']);
});

test('an item with no resolvable coordinates is never excluded by the location filter', () => {
  const items = [{ id: 'no-location' }, { id: 'far-away', coordinates: [50, 50] as const }];
  const small = { enabled: true, coverage: coverage([1, 1], 5, 'circle', boundaries) };
  assert.deepEqual(withinAreas(items, [small], at).map((r) => r.id), ['no-location']);
});

test('zero enabled areas is the caller\'s responsibility: withinAreas itself excludes everything with a location', () => {
  const items = [{ id: 'anywhere', coordinates: [1, 1] as const }];
  assert.deepEqual(withinAreas(items, [], at), []);
});
