import assert from 'node:assert/strict';
import test from 'node:test';

import { buildEnforcement, stableId } from '../enforcement.mjs';

const square = (x, y, d = 0.001) => [[[x, y], [x + d, y], [x + d, y + d], [x, y + d], [x, y]]];
const poly = (coordinates, properties) => ({ type: 'Feature', properties, geometry: { type: 'Polygon', coordinates } });
const cell = (x, y, properties) => ({ type: 'Feature', properties, geometry: { type: 'Point', coordinates: [x, y] } });
const fc = (...features) => ({ type: 'FeatureCollection', features });
const rideKindOf = (f) => ({ 1: 'no-ride', 2: 'low-speed' })[f.properties.restriction_code] ?? null;

const raw = (over = {}) => ({
  boundary: fc(poly(square(34.75, 32.03, 0.1), { UniqueId: '890-1' })),
  rides: fc(
    poly(square(34.76, 32.05), { UniqueId: '995-1', restriction_code: 1 }),
    poly(square(34.77, 32.05), { UniqueId: '995-2', restriction_code: 2 }),
    poly(square(34.78, 32.05), { UniqueId: '995-3', restriction_code: 0 }),
  ),
  noPark: fc(poly(square(34.76, 32.06), { UniqueId: '870-2', rova_no: 3 }), poly(square(34.7605, 32.06), { UniqueId: '870-3', rova_no: 0 })),
  cells: fc(cell(34.761, 32.061, { UniqueId: '860-1', address: 'דיזנגוף 1' }), cell(34.76105, 32.061, { UniqueId: '860-2' })),
  ...over,
});
const build = (r, pads = new Map([['860-1', 'pad-a'], ['860-2', 'pad-a']])) => buildEnforcement({ raw: r, rideKindOf, padOfCell: pads, sliverM2: 20 });

test('every city cell stays its own station and names the pad the map draws', () => {
  const stations = build(raw()).features.filter((f) => f.properties.type === 'Station');
  assert.deepEqual(stations.map((s) => [s.id, s.properties.padId]), [['860-1', 'pad-a'], ['860-2', 'pad-a']]);
  assert.deepEqual(build(raw(), new Map([['860-1', 'pad-a']])).stationsWithoutPad, ['860-2']);
});

test('the riding rule comes from restriction_code; any other code is left out', () => {
  const rides = build(raw()).features.filter((f) => f.properties.type === 'RidingRestriction');
  assert.deepEqual(
    rides.map((f) => [f.properties.uniqueId, f.properties.noElectricBikes, f.properties.speedLimit]),
    [['995-1', true, null], ['995-2', false, 15]],
  );
});

test('overlapping zones are not merged, and coordinates are the city’s own', () => {
  const limits = build(raw()).features.filter((f) => f.properties.type === 'ParkingLimit');
  assert.deepEqual(limits.map((f) => [f.id, f.properties.scope]), [['870-2/1', 'area'], ['870-3/1', 'spot']]);
  assert.deepEqual(limits[0].geometry.coordinates, square(34.76, 32.06));
});

test('a multi-part shape becomes one polygon per part, without its debris', () => {
  const multi = { type: 'Feature', properties: { UniqueId: '870-9', rova_no: 1 }, geometry: { type: 'MultiPolygon', coordinates: [square(34.76, 32.06), square(34.77, 32.06), square(34.78, 32.06, 1e-7)] } };
  const out = build(raw({ noPark: fc(multi) }));
  assert.deepEqual(out.features.filter((f) => f.properties.type === 'ParkingLimit').map((f) => f.id), ['870-9/1', '870-9/2']);
  assert.equal(out.report.sliversDropped, 1);
});

test('a shape published twice is kept once, under the same id in either order', () => {
  const a = poly(square(34.76, 32.06), { UniqueId: '870-5', rova_no: 0 });
  const b = poly(square(34.76, 32.06), { UniqueId: '870-4', rova_no: 0 });
  const one = build(raw({ noPark: fc(a, b) }));
  const two = build(raw({ noPark: fc(b, a) }));
  assert.deepEqual(one.features, two.features);
  const kept = one.features.find((f) => f.properties.type === 'ParkingLimit');
  assert.deepEqual([kept.id, kept.properties.alsoUniqueIds], ['870-4/1', ['870-5']]);
});

test('no UniqueId: an id from the shape, never from the position', () => {
  const f = poly(square(34.76, 32.06), { UniqueId: ' ', OBJECTID: 7 });
  assert.match(stableId(f), /^shape-[0-9a-f]{10}$/);
  assert.equal(stableId(f), stableId({ ...f, properties: { OBJECTID: 99 } }));
});
