import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildCities, checkPart, groupStations, readPrevious, ruleOf, schoolZones, writeBuild } from '../build-cities.mjs';
import { parseServer } from '../server-source.mjs';

const NOW = '2026-12-28T22:00:00.000Z';
const square = (x, y, d) => [[[x, y], [x + d, y], [x + d, y + d], [x, y + d], [x, y]]];
const points = (rings) => rings[0].slice(0, -1).map(([lng, lat]) => ({ lat, lng }));
const row = (n, x0, y0, first = 1) => Array.from({ length: n }, (_, i) => ({ id: `s${first + i}`, stationNumber: first + i, name: `רחוב ${first + i}`, status: 'Active', location: { lat: y0, lng: x0 + i * 0.001 } }));
const CITIES = [
  { id: 'east', en: 'East', he: 'מזרח', app: 'a', source: 'server', boundaryZone: /^EAST$/, minStations: 5 },
  { id: 'park', en: 'Park', he: 'פארק', app: 'a', source: 'server', box: [35, 32, 35.1, 32.1], rule: 'stations-only', minStations: 1 },
  { id: 'soon', en: 'Soon', he: 'בקרוב', app: 'a', source: 'server', boundaryZone: /^SOON$/, minStations: 5, notLive: true },
  { id: 'other', en: 'Other', he: 'אחר', app: 'b', source: 'server', box: [36, 31, 37, 32], rule: 'stations-only', minStations: 2 },
];
const generalData = { zones: [
  { name: 'EAST', type: 'CityLimits', polygon: { points: points(square(34.8, 32, 0.1)) } },
  { name: 'no', type: 'ParkingLimit', polygon: { points: points(square(34.85, 32.05, 0.002)) } },
] };
const a = (stations) => parseServer({ map: { stations }, generalData });
const b = parseServer({ map: { stations: row(3, 36.1, 31.5, 900) }, generalData: { zones: [] } });
const run = (servers, previous) => buildCities({ cities: CITIES, servers, previous, now: NOW });
const states = (r) => Object.fromEntries(r.report.map((c) => [c.id, c.state]));
const good = () => a([...row(20, 34.81, 32.02), ...row(1, 35.05, 32.05, 500), ...row(1, 34.2, 31.2, 600)]);
const saved = (built) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cities-'));
  writeBuild(dir, built, NOW);
  return dir;
};

test('every station goes to its own city, and one in no city is named, not hidden', () => {
  const r = run({ a: good(), b });
  assert.deepEqual(states(r), { east: 'fresh', park: 'fresh', soon: 'not-live-yet', other: 'fresh' });
  assert.deepEqual(r.report.map((c) => c.counts?.spots ?? null), [20, 1, null, 3]);
  assert.deepEqual(r.unassigned.map((s) => s.number), [600]);
});

test('one server down: its city keeps the last good list, the others still update', () => {
  const dir = saved(run({ a: good(), b }));
  const r = run({ a: a([...row(21, 34.81, 32.02), ...row(1, 35.05, 32.05, 500)]), b: new Error('HTTP 502') }, readPrevious(dir));
  assert.equal(states(r).other, 'kept-last-good');
  assert.equal(r.report.find((c) => c.id === 'other').counts.spots, 3);
  assert.equal(r.report.find((c) => c.id === 'east').counts.spots, 21);
});

test('a list that shrank is not believed; a person can accept it', () => {
  const previous = readPrevious(saved(run({ a: good(), b })));
  const half = { a: a([...row(10, 34.81, 32.02), ...row(1, 35.05, 32.05, 500)]), b };
  const r = run(half, previous);
  assert.equal(states(r).east, 'kept-last-good');
  assert.equal(r.report[0].counts.spots, 20);
  assert.equal(states(buildCities({ cities: CITIES, servers: half, previous, now: NOW, acceptCounts: true })).east, 'fresh');
});

test('nothing to fall back on: the city is missing, never empty', () => {
  const r = run({ a: a(row(2, 34.81, 32.02)), b });
  assert.equal(states(r).east, 'missing');
  assert.equal(r.parts.some((p) => p.id === 'east'), false);
});

test('the same data gives the same version, and a damaged last build is refused', () => {
  const one = saved(run({ a: good(), b }));
  const two = saved(run({ a: good(), b }));
  const version = (d) => JSON.parse(fs.readFileSync(path.join(d, 'manifest.json'), 'utf8')).version;
  assert.equal(version(one), version(two));
  fs.appendFileSync(path.join(one, 'cities.json'), ' ');
  assert.throws(() => readPrevious(one), /does not match/);
});

test('neighbours share a pin, and no spot is lost in the grouping', () => {
  const near = [0, 0.00005, 0.0001, 0.01].map((d, i) => ({ id: `${i}`, number: i, name: `n${i}`, at: [34.8 + d, 32] }));
  const pads = groupStations('x', near);
  assert.deepEqual(pads.map((p) => p.properties.cells).sort(), [1, 3]);
});

test('a city whose limits cover all of it is stations only', () => {
  const zone = (type, rings) => ({ type, rings });
  assert.equal(ruleOf({}, [zone('CityLimits', square(0, 0, 1))]), 'dockless-outside-limits');
  assert.equal(ruleOf({}, [zone('CityLimits', square(0, 0, 1)), zone('ParkingLimit', square(0, 0, 1))]), 'stations-only');
  assert.equal(ruleOf({}, []), 'stations-only');
});

test('half an answer from the server is an error, not a short list', () => {
  assert.throws(() => parseServer({ map: { stations: [] }, generalData: { zones: [] } }), /no stations/);
  assert.throws(() => parseServer({ map: { stations: row(1, 1, 1) }, generalData: {} }), /no zones/);
});

test('a pin list that lost a spot fails its check', () => {
  const pad = { id: 'p', properties: { cells: 1, spread_m: 0 } };
  assert.match(checkPart({ pads: [pad], counts: { spots: 2, zones: 0 } }, null).join(), /1 spots in the pins, 2/);
});

test('a list that moved, doubled or fell on one point is not believed, and neither is a big zone that vanished', () => {
  const previous = readPrevious(saved(run({ a: good(), b })));
  const park = row(1, 35.05, 32.05, 500);
  const state = (stations, zones = generalData.zones) => states(run({ a: parseServer({ map: { stations: [...stations, ...park] }, generalData: { zones } }), b }, previous)).east;
  assert.equal(state(row(20, 34.81, 32.02)), 'fresh');
  assert.equal(state(row(20, 34.81, 32.03)), 'kept-last-good');
  assert.equal(state([...row(20, 34.81, 32.02), ...row(20, 34.81, 32.02, 100)]), 'kept-last-good');
  assert.equal(state(row(20, 34.81, 32.02).map((s) => ({ ...s, location: { lat: 32.04, lng: 34.85 } }))), 'kept-last-good');
  assert.equal(state(row(20, 34.81, 32.02), generalData.zones.slice(0, 1)), 'kept-last-good');
});

test('Tel Aviv files that are not the checked ones are refused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlv-'));
  for (const name of ['tlv-zones.json', 'tlv-pads.json', 'tlv-zone-points.json', 'tlv-enforcement.json']) fs.writeFileSync(path.join(dir, name), '{"features":[]}');
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ version: '0'.repeat(16), gates: [{ name: 'g', ok: true }] }));
  const r = buildCities({ cities: [{ id: 'tlv', app: 'a', source: 'city-gis' }], tlvDir: dir, servers: {}, now: NOW });
  assert.match(r.report[0].problems[0], /not the ones that were checked/);
});

test('a school circle is drawn once: not inside an area that is already closed, not outside the city', () => {
  const zone = (name, rings, type = 'ParkingLimit') => ({ name, type, rings });
  const closed = { properties: { kind: 'no-park' }, geometry: { type: 'Polygon', coordinates: square(34.8, 32, 0.01) } };
  const outline = { type: 'Polygon', coordinates: square(34.7, 31.9, 0.2) };
  const got = schoolZones([zone('Institution at a', square(34.85, 32.05, 0.0005)), zone('Institution at b', square(34.802, 32.002, 0.0005)), zone('Institution at c', square(35.5, 32, 0.0005)), zone('Limited', square(34.86, 32.05, 0.0005))], outline, [closed]);
  assert.deepEqual(got.map((f) => [f.properties.reason, f.geometry.coordinates[0][0]]), [['school', [34.85, 32.05]]]);
});

test('a new city whose line is up but whose stations are not is reported, not hidden as "not live yet"', () => {
  const zones = [...generalData.zones, { name: 'SOON', type: 'CityLimits', polygon: { points: points(square(35.3, 32, 0.1)) } }];
  const r = run({ a: parseServer({ map: { stations: [...row(20, 34.81, 32.02), ...row(1, 35.05, 32.05, 500)] }, generalData: { zones } }), b });
  assert.equal(states(r).soon, 'missing');
});
