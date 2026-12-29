import * as turf from '@turf/turf';

export const M = { units: 'meters' };
export const distM = (a, b) => turf.distance(a, b, M);

export const boxesTouch = (a, b) => a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];
export const inBox = ([x, y], b) => x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3];

export function inRings([x, y], rings) {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

export const partsOf = (geometry) =>
  geometry?.type === 'Polygon' ? [geometry.coordinates] : geometry?.type === 'MultiPolygon' ? geometry.coordinates : [];
export const inGeometry = (p, geometry) => partsOf(geometry).some((rings) => inRings(p, rings));

export function edgeDistanceM(p, geometry) {
  let best = Infinity;
  for (const rings of partsOf(geometry)) for (const ring of rings) best = Math.min(best, turf.pointToLineDistance(p, turf.lineString(ring), M));
  return best;
}

export const indexed = (feature) => ({ feature, box: turf.bbox(feature) });
export { turf };
