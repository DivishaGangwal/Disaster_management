import { circle, booleanIntersects, booleanPointInPolygon, point, featureCollection } from '@turf/turf';
export function coverage(center, radius, mode, boundaries) {
  const ring = circle(center, radius, { steps: 96, units: 'kilometers' });
  const regions = mode === 'circle' ? [] : boundaries.features.filter(f => booleanIntersects(f, ring));
  const shapes = mode === 'circle' ? [ring] : regions;
  return { ring, regions, collection: featureCollection(shapes), contains: coordinates => shapes.some(f => booleanPointInPolygon(point(coordinates), f)) };
}

// Filter any list once against the enabled coverage areas: overlapping areas
// never duplicate an item, and an item with no resolvable coordinates is not
// excluded by a location filter it cannot be geometrically evaluated against.
export function withinAreas(items, areas, getCoordinates) {
  return items.filter(item => {
    const coordinates = getCoordinates(item);
    if (!coordinates) return true;
    return areas.some(area => area.enabled && area.coverage.contains(coordinates));
  });
}
