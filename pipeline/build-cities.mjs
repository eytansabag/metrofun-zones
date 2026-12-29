#!/usr/bin/env node

import * as turf from '@turf/turf';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BORDER_M, CITIES } from './cities/config.mjs';
import { distM, edgeDistanceM, inBox, inGeometry } from './geo.mjs';
import { byLngLat, mergeTouchingGroups, spreadOf } from './pads.mjs';
import { readServer } from './server-source.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAD = { epsM: 10, mergeM: 18, maxSpreadM: 20 };

export const MAX_DROP = 0.15;

const MAX_GROWTH = 0.5;

const MOVED_M = 100;
const SMALL_ZONE_M2 = 10_000;
const NORMAL_SPEED = 25;

const hash = (text, n = 10) => crypto.createHash('sha256').update(text).digest('hex').slice(0, n);
const r6 = ([x, y]) => [Number(x.toFixed(6)), Number(y.toFixed(6))];
const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

export function assignStations(stations, cities) {
  const out = new Map(cities.map((c) => [c.id, []]));
  const unassigned = [];
  for (const s of stations) {
    let best = null;
    for (const c of cities) {
      if (c.box ? inBox(s.at, c.box) : c.outline && inGeometry(s.at, c.outline)) {
        best = { id: c.id, d: 0 };
        break;
      }
      if (!c.outline) continue;
      const d = edgeDistanceM(s.at, c.outline);
      if (d <= BORDER_M && (!best || d < best.d)) best = { id: c.id, d };
    }
    if (best) out.get(best.id).push(s);
    else unassigned.push(s);
  }
  return { byCity: out, unassigned };
}

export function groupStations(cityId, stations) {
  const points = stations.map((s) => turf.point(s.at, { s })).sort(byLngLat);
  if (!points.length) return [];
  const clustered = turf.clustersDbscan(turf.featureCollection(points), PAD.epsM, { units: 'meters', minPoints: 2 });
  const groups = new Map();
  clustered.features.forEach((f, i) => {
    const key = f.properties.dbscan === 'noise' ? `s${i}` : `c${f.properties.cluster}`;
    groups.set(key, [...(groups.get(key) ?? []), f]);
  });
  return mergeTouchingGroups([...groups.values()], { mergeM: PAD.mergeM, maxSpreadM: PAD.maxSpreadM })
    .groups.map(({ members, medoid }) => {
      const inOrder = [medoid, ...members.filter((m) => m !== medoid)];
      return {
        type: 'Feature',
        id: `pad-${hash(`${cityId}|${medoid.properties.s.id}`)}`,
        properties: {
          kind: 'parking-pad',
          cells: members.length,
          spread_m: Number(spreadOf(members, medoid).toFixed(1)),
          addressHe: [...new Set(inOrder.map((m) => m.properties.s.name))].slice(0, 3).join(' · '),
          stations: inOrder.map((m) => m.properties.s.number),
        },
        geometry: { type: 'Point', coordinates: r6(medoid.geometry.coordinates) },
      };
    })
    .sort(byId);
}

export function zonesForMap(cityId, zones, stations) {
  const skipped = [];
  const features = [];
  for (const z of zones) {
    const polygon = turf.polygon(z.rings);
    const area = Math.round(turf.area(polygon));
    let properties = null;
    if (z.type === 'ParkingLimit') {
      const holds = stations.some((s) => inGeometry(s.at, polygon.geometry));
      properties = holds ? { kind: 'station-zone' } : { kind: 'no-park', scope: area >= SMALL_ZONE_M2 ? 'area' : 'spot' };
    } else if (z.type === 'NoElectricZone') properties = { kind: 'no-ride', electricOnly: true };
    else if (z.type === 'RestrictedSpeedArea' && z.speedLimit && z.speedLimit < NORMAL_SPEED) properties = { kind: 'low-speed', electricOnly: true, speedLimit: z.speedLimit };
    if (!properties) {
      if (z.type !== 'CityLimits') skipped.push(`${z.type} "${z.name}"${z.speedLimit ? ` ${z.speedLimit} km/h` : ''}`);
      continue;
    }
    const rings = z.rings.map((ring) => ring.map(r6));
    features.push({ type: 'Feature', id: hash(`${cityId}|${JSON.stringify(properties)}|${JSON.stringify(rings)}`, 12), properties: { ...properties, name: z.name, area_m2: area }, geometry: { type: 'Polygon', coordinates: rings } });
  }
  const seen = new Set();
  return { features: features.filter((f) => !seen.has(f.id) && seen.add(f.id)).sort(byId), skipped };
}

export function ruleOf(city, zones) {
  if (city.rule) return city.rule;
  const limits = zones.filter((z) => z.type === 'CityLimits');
  if (!limits.length) return 'stations-only';
  const cityArea = limits.reduce((sum, z) => sum + turf.area(turf.polygon(z.rings)), 0);
  const covered = Math.max(0, ...zones.filter((z) => z.type === 'ParkingLimit').map((z) => turf.area(turf.polygon(z.rings))));
  return covered >= 0.98 * cityArea ? 'stations-only' : 'dockless-outside-limits';
}

export function schoolZones(serverZones, outline, zones) {
  const areas = zones.filter((z) => ['no-park', 'station-zone'].includes(z.properties.kind));
  return serverZones
    .filter((z) => z.type === 'ParkingLimit' && /^Institution\b/.test(z.name))
    .map((z) => turf.polygon(z.rings.map((ring) => ring.map(r6))))
    .filter((f) => {
      const corners = f.geometry.coordinates[0];
      if (!inGeometry(turf.centroid(f).geometry.coordinates, outline)) return false;
      return !areas.some((a) => corners.every((c) => inGeometry(c, a.geometry)));
    })
    .map((f) => ({ type: 'Feature', id: hash(`school|${JSON.stringify(f.geometry.coordinates)}`, 12), properties: { kind: 'no-park', scope: 'spot', reason: 'school', from: 'server', area_m2: Math.round(turf.area(f)) }, geometry: f.geometry }))
    .sort(byId);
}

export function checkPart(part, previous, { minStations = 1, acceptCounts = false } = {}) {
  const problems = [];
  if (part.counts.spots < minStations && !acceptCounts) problems.push(`${part.counts.spots} spots, expected at least ${minStations}`);
  const before = previous?.counts;
  if (before && !acceptCounts) {
    for (const key of ['spots', 'zones']) {
      if (part.counts[key] < before[key] * (1 - MAX_DROP) && before[key] - part.counts[key] > 2) problems.push(`${key} fell from ${before[key]} to ${part.counts[key]}`);
    }
    if (part.counts.spots > before.spots * (1 + MAX_GROWTH) && part.counts.spots - before.spots > 10) problems.push(`spots jumped from ${before.spots} to ${part.counts.spots}`);
    for (const [type, n] of Object.entries(before.rules ?? {})) {
      const now = part.counts.rules?.[type] ?? 0;
      if (now < n * (1 - MAX_DROP)) problems.push(`${type} in the server file fell from ${n} to ${now}`);
    }
    const area = (p, kind) => p.zones.filter((z) => z.properties.kind === kind).reduce((sum, z) => sum + z.properties.area_m2, 0);
    for (const kind of new Set(previous.zones.map((z) => z.properties.kind))) {
      const [was, is] = [area(previous, kind), area(part, kind)];
      if (is < was * (1 - MAX_DROP)) problems.push(`${kind} zones shrank from ${was} to ${is} m²`);
    }
    const old = previous.pads.map((p) => p.geometry.coordinates);
    const moved = part.pads.filter(({ geometry: { coordinates: c } }) => !old.some((o) => Math.abs(o[1] - c[1]) < 0.002 && distM(o, c) <= MOVED_M)).reduce((n, p) => n + p.properties.cells, 0);
    if (moved > 2 && moved > part.counts.spots * MAX_DROP) problems.push(`${moved} of ${part.counts.spots} spots are nowhere near a pin of the last run`);
    if (previous.outline && !part.outline) problems.push('the city line is gone');
  }
  if (new Set(part.pads.map((p) => p.id)).size !== part.pads.length) problems.push('two pins share an id');
  const grouped = part.pads.reduce((n, p) => n + p.properties.cells, 0);
  if (grouped !== part.counts.spots) problems.push(`${grouped} spots in the pins, ${part.counts.spots} in the list`);
  const wide = part.pads.filter((p) => p.properties.spread_m > PAD.maxSpreadM);
  if (wide.length) problems.push(`${wide.length} pins stand more than ${PAD.maxSpreadM} m from one of their spots`);
  return problems;
}

function telAvivPart(city, dir) {
  const read = (name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
  const zones = read('tlv-zones.json').features;
  const pads = read('tlv-pads.json').features;
  const manifest = read('manifest.json');
  const failed = (manifest.gates ?? []).filter((g) => !g.ok && !g.soft).map((g) => g.name);
  if (failed.length || !manifest.gates?.length) throw new Error(`the Tel Aviv build has failed checks: ${failed.join(', ') || 'none recorded'}`);

  const texts = ['tlv-zones.json', 'tlv-pads.json', 'tlv-zone-points.json', 'tlv-enforcement.json'].map((name) => fs.readFileSync(path.join(dir, name), 'utf8'));
  if (hash(texts.join('\n'), 16) !== manifest.version) throw new Error('the Tel Aviv files are not the ones that were checked');
  const enforcement = read('tlv-enforcement.json').features;
  const rules = {};
  for (const f of enforcement) rules[f.properties.type] = (rules[f.properties.type] ?? 0) + 1;
  for (const type of ['CityLimits', 'ParkingLimit', 'RidingRestriction', 'Station']) if (!rules[type]) throw new Error(`the Tel Aviv server file has no ${type}`);
  return {
    part: {
      ...head(city, 'dockless-outside-limits'),
      outline: zones.find((f) => f.properties.kind === 'boundary')?.geometry ?? null,
      zones: zones.filter((f) => f.properties.kind !== 'boundary'),
      pads,
      points: read('tlv-zone-points.json').features,
      counts: { spots: enforcement.filter((f) => f.properties.type === 'Station').length, pins: pads.length, zones: zones.length - 1, rules },
    },
    enforcement: enforcement.map((f) => ({ ...f, properties: { city: city.id, ...f.properties } })),
    asOf: manifest.generatedAt,
  };
}
const head = ({ id, en, he, app, source }, rule) => ({ id, en, he, app, source, rule });

function serverPart(city, server, stations, ownZones, asOf) {
  const active = stations.filter((s) => s.status !== 'Disabled');
  const { features, skipped } = zonesForMap(city.id, ownZones, active);
  const pads = groupStations(city.id, active);
  return {
    part: { ...head(city, ruleOf(city, ownZones)), outline: city.fromServer ? city.outline : null, zones: features, pads, points: [], counts: { spots: active.length, pins: pads.length, zones: features.length } },
    enforcement: [],
    asOf,
    notes: skipped,
  };
}

export function buildCities({ cities = CITIES, tlvDir, servers, previous, now, acceptCounts = false, loadArea = (f) => JSON.parse(fs.readFileSync(path.join(HERE, 'cities', f), 'utf8')) }) {
  const report = [];
  const parts = [];
  const enforcement = [];
  const unassigned = [];

  const byApp = new Map();
  for (const app of new Set(cities.map((c) => c.app))) {
    const server = servers[app];
    if (!server || server instanceof Error) continue;
    const local = cities.filter((c) => c.app === app).map((c) => {
      const limit = c.boundaryZone && server.zones.find((z) => z.type === 'CityLimits' && c.boundaryZone.test(z.name));
      if (limit) return { ...c, outline: { type: 'Polygon', coordinates: limit.rings.map((r) => r.map(r6)) }, fromServer: true };
      return { ...c, outline: c.area ? loadArea(c.area) : null, fromServer: false };
    });
    const assigned = assignStations(server.stations, local);
    unassigned.push(...assigned.unassigned.map((s) => ({ app, ...s })));
    byApp.set(app, { server, local: new Map(local.map((c) => [c.id, c])), assigned });
  }

  for (const city of cities) {
    const last = previous?.parts.get(city.id) ?? null;
    let problems = [];
    let made = null;
    let onServer = false;
    try {
      if (city.source === 'city-gis') {
        if (!tlvDir) throw new Error('no city build was given');
        made = telAvivPart(city, tlvDir);
        const server = servers[city.app];
        const isSchool = (z) => z.properties.reason === 'school';

        const schools = !server ? [] : server instanceof Error ? (last?.part.zones ?? []).filter(isSchool) : schoolZones(server.zones, made.part.outline, made.part.zones);
        made.part.zones = [...made.part.zones, ...schools];
        made.part.counts.zones += schools.length;
        made.part.counts.schools = schools.length;
      } else {
        const ctx = byApp.get(city.app);
        if (!ctx) throw servers[city.app] ?? new Error('the server was not read');
        const known = ctx.local.get(city.id);
        onServer = known.fromServer;
        const others = [...ctx.local.values()].filter((c) => c.id !== city.id);

        const own = ctx.server.zones.filter((z) => {
          const p = turf.pointOnFeature(turf.polygon(z.rings)).geometry.coordinates;
          if (known.box) return inBox(p, known.box);
          return Boolean(known.outline) && inGeometry(p, known.outline) && !others.some((o) => o.source === 'city-gis' && o.outline && inGeometry(p, o.outline));
        });
        made = serverPart(known, ctx.server, ctx.assigned.byCity.get(city.id), own, now);
      }
      problems = checkPart(made.part, last?.part, { minStations: city.minStations, acceptCounts });
    } catch (error) {
      problems = [String(error?.message ?? error)];
    }
    const ok = problems.length === 0;
    const use = ok ? made : last;
    if (use) {
      parts.push(use.part);
      enforcement.push(...use.enforcement);
    }
    report.push({ id: city.id, source: city.source, state: ok ? 'fresh' : use ? 'kept-last-good' : city.notLive && !onServer ? 'not-live-yet' : 'missing', asOf: use?.asOf ?? null, counts: use?.part.counts ?? null, problems, ...(made?.notes?.length ? { notes: made.notes } : {}) });
  }
  return { parts, enforcement, report, unassigned };
}

const lines = (head, key, items) => `{${head}"${key}":[\n${items.map((i) => JSON.stringify(i)).join(',\n')}\n]}\n`;

export function writeBuild(out, { parts, enforcement, report, unassigned }, now) {
  if (!parts.length) throw new Error('no city could be built');
  const cities = lines('"schema":2,', 'cities', parts);
  const body = lines('', 'features', enforcement);
  const version = hash(`${cities}\n${body}`, 16);
  const ruled = [...new Set(enforcement.map((f) => f.properties.city))];
  const counts = {};
  for (const { properties: p } of enforcement) (counts[p.city] ??= {})[p.type] = (counts[p.city][p.type] ?? 0) + 1;
  const files = {
    'cities.json': cities,
    'enforcement.json': lines(`"type":"FeatureCollection","schema":2,"version":"${version}","cities":${JSON.stringify(ruled)},"count":${enforcement.length},"counts":${JSON.stringify(counts)},`, 'features', enforcement),
  };
  fs.mkdirSync(out, { recursive: true });
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(out, name), text);
  const manifest = {
    schema: 2,
    version,
    generatedAt: now,
    credit: 'Zone data: Tel Aviv-Yafo Municipality (open data)',
    cities: report,
    unassignedStations: unassigned.map((s) => s.number),
    files: Object.fromEntries(Object.entries(files).map(([name, text]) => [name, { bytes: Buffer.byteLength(text), sha256: hash(text, 64) }])),
  };
  fs.writeFileSync(path.join(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

export function readPrevious(dir) {
  const manifest = dir && readJson(path.join(dir, 'manifest.json'));
  if (manifest?.schema !== 2) return null;
  for (const [name, want] of Object.entries(manifest.files)) {
    if (hash(fs.readFileSync(path.join(dir, name)), 64) !== want.sha256) throw new Error(`${name} in the last build does not match its manifest`);
  }
  const { cities } = readJson(path.join(dir, 'cities.json'));
  const { features } = readJson(path.join(dir, 'enforcement.json'));
  const asOf = new Map(manifest.cities.map((c) => [c.id, c.asOf]));
  return { version: manifest.version, parts: new Map(cities.map((part) => [part.id, { part, asOf: asOf.get(part.id), enforcement: features.filter((f) => f.properties.city === part.id) }])) };
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const out = opt('--out');
  if (!out) throw new Error('--out DIR is needed');
  const servers = {};
  await Promise.all([...new Set(CITIES.map((c) => c.app))].map(async (app) => {
    servers[app] = await readServer(app, { from: opt('--server-from'), save: opt('--save-raw') }).catch((error) => error);
  }));
  const now = new Date().toISOString();
  const built = buildCities({ tlvDir: opt('--tlv'), servers, previous: readPrevious(opt('--previous')), now, acceptCounts: args.includes('--accept-counts') });
  const manifest = writeBuild(out, built, now);
  for (const c of manifest.cities) console.log(`${c.state.padEnd(15)} ${c.id.padEnd(10)} ${c.counts ? `${c.counts.spots} spots, ${c.counts.pins} pins, ${c.counts.zones} zones` : '-'}${c.problems.length ? `  ⚠ ${c.problems.join('; ')}` : ''}`);
  console.log(`version ${manifest.version}; in no city: ${manifest.unassignedStations.join(', ') || 'none'}`);
  process.exitCode = manifest.cities.every((c) => c.state === 'fresh' || c.state === 'not-live-yet') ? 0 : 3;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
