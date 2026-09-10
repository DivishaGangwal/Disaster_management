import { circle, booleanIntersects, booleanPointInPolygon, point, featureCollection } from '@turf/turf';
export function coverage(center, radius, mode, boundaries) {
  const ring = circle(center, radius, { steps: 96, units: 'kilometers' });
  const regions = mode === 'circle' ? [] : boundaries.features.filter(f => booleanIntersects(f, ring));
  const shapes = mode === 'circle' ? [ring] : regions;
  return { ring, regions, collection: featureCollection(shapes), contains: coordinates => shapes.some(f => booleanPointInPolygon(point(coordinates), f)) };
}
