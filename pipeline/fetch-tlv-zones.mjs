#!/usr/bin/env node

import * as turf from '@turf/turf';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { addressToEnglish, buildStreetIndex, isCodeStreet, normaliseHe, parseAddressHe } from './addresses-en.mjs';
import { buildEnforcement, stableId } from './enforcement.mjs';
import { byLngLat, mergeTouchingGroups, spreadOf, touchingPairs } from './pads.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');

const argv = process.argv.slice(2);
const hasFlag = (name) => argv.includes(name);
const option = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

if (hasFlag('--help') || hasFlag('-h')) {
  console.log(`Usage: node fetch-tlv-zones.mjs [options]

  (default)        fetch the four city layers and the two street tables live,
                   and write assets/zones/
  --dry-run        run everything, including the gates, but write nothing; then
                   say whether the rebuild is byte-identical to the files in
                   assets/zones/ (or --out DIR)
  --out DIR        write somewhere other than assets/zones/
  --save-raw DIR   also save the raw layers and street tables as fetched (for
                   day-over-day diffs, and for --from)
  --from DIR       rebuild from a --save-raw folder instead of the network (it
                   needs the folder's streets.json)
  --attempts N     tries per city request (default 3, at most 10; the daily
                   job passes 6: the city's server fails often)
  --accept-counts  a person checked a real city change of more than 25%: the
                   raw count gates only warn, for this run (never the boundary)
  --enforcement    also write tlv-enforcement.json, the server's copy of the same
                   pull (enforcement.mjs). Always built and always part of the
                   version; the app does not bundle it, the daily job serves it
  --prod-zones F   production's ParkingLimits for the dockless area (default:
                   production-parking-limits.json here; see
                   vendor-production-zones.mjs)

Exit codes: 0 written or unchanged (a dry run: identical) · 1 a hard gate failed, nothing written
            · 2 crashed · 3 a dry run whose rebuild differs from the bundled files, nothing written`);
  process.exit(0);
}

const FROM_DIR = option('--from');
const SAVE_RAW_DIR = option('--save-raw');
const OUT_DIR = path.resolve(option('--out') ?? path.join(REPO, 'assets', 'zones'));
const DRY_RUN = hasFlag('--dry-run');

const REQUEST_ATTEMPTS = Math.min(10, Math.max(1, Math.floor(Number(option('--attempts'))) || 3));

const ACCEPT_COUNTS = hasFlag('--accept-counts');

const WRITE_ENFORCEMENT = hasFlag('--enforcement');

const PROD_ZONES_FILE = path.resolve(option('--prod-zones') ?? path.join(HERE, 'production-parking-limits.json'));

const SERVICE = 'https://gisn.tel-aviv.gov.il/arcgis/rest/services/IView2/MapServer';

const LAYERS = {
  boundary: { name: 'גבול העיר', geometryType: 'esriGeometryPolygon', expected: 1 },

  rides: { name: 'אזור מוגבל נסיעה וממותן תנועה לכלים שיתופיים', geometryType: 'esriGeometryPolygon', expected: 90 },

  noPark: { name: 'אזור מוגבל חניה לכלים שיתופיים זעירים', geometryType: 'esriGeometryPolygon', expected: 720 },

  cells: { name: 'תאי חניה לכלים זעירים', geometryType: 'esriGeometryPoint', expected: 916 },
};

const STREET_LAYERS = {
  streets: { name: 'צירי רחוב', geometryType: 'esriGeometryPolyline', fields: ['t_rechov', 'shem_angli', 'k_rechov', 't_sug'], expected: 8868 },

  streetNames: { name: 'שמות רחובות', geometryType: 'esriGeometryPolyline', fields: ['t_rechov', 'shem_angli', 't_sug'], expected: 8703 },
};
const ALL_LAYERS = { ...LAYERS, ...STREET_LAYERS };

const OVERRIDES_FILE = path.join(HERE, 'address-overrides-en.json');

const RIDE_CODE_KIND = { 1: 'no-ride', 2: 'low-speed' };

const REVIEWED_RIDE_CODES = ['0', '1', '2'];

const rideCodeKey = (f) => {
  const v = f.properties?.restriction_code;
  if (v === null || v === undefined || String(v).trim() === '') return '(blank)';
  return String(v).trim();
};

const rideKindOf = (f) => (Object.hasOwn(RIDE_CODE_KIND, rideCodeKey(f)) ? RIDE_CODE_KIND[rideCodeKey(f)] : null);

const PARAMS = {
  sliverM2: 20,

  crackWidthM: 6,

  simplifyDeg: 0.00001,

  precision: 6,

  padEpsM: 10,
  padMinPoints: 2,
  maxAddressesPerPad: 3,

  padMergeM: 18,

  padMergeMaxSpreadM: 20,

  labelMinAreaM2: 5000,

  noRideWins: true,

  badgeMergeM: 25,
};

const GATES = {
  countDrift: 0.25,

  bbox: [34.72, 32.02, 34.87, 32.16],
  boundaryKm2: [50, 65],

  maxUnknownRideCodes: 2,
  pads: [400, 900],
  maxZonesGzipBytes: 400_000,

  englishFloor: 0.9,

  englishCoverage: 0.98,

  docklessKm2: [30, 45],

  docklessSampleM: 100,

  docklessInProduction: 0.005,
  noParkAreaDrift: 0.1,
  idChurn: 0.05,
  boundaryAreaDrift: 0.001,
};

const LICENCE =
  'Tel Aviv-Yafo Municipality open data (opendata.tel-aviv.gov.il, datasets 40, 73, 103, 104): ' +
  'may be shared and adapted for any purpose with appropriate credit; provided as is, with no guarantee of continued provision or format.';
const CREDIT = 'Zone data: Tel Aviv-Yafo Municipality (open data)';

const report = { steps: [], gates: [] };
const log = (step, detail) => {
  report.steps.push({ step, ...detail });
  console.log(`· ${step} ${JSON.stringify(detail)}`);
};

const gate = (name, ok, detail, { soft = false } = {}) => {
  report.gates.push({ name, ok: Boolean(ok), ...(soft ? { soft: true } : {}), detail });
  if (!ok) console.log(`${soft ? 'WARN' : 'GATE FAIL'} ${name} ${JSON.stringify(detail)}`);
};
const hardFailures = () => report.gates.filter((g) => !g.ok && !g.soft);

const round = (x, d = 0) => Math.round(x * 10 ** d) / 10 ** d;
const vertexCount = (geojson) => {
  let n = 0;
  turf.coordEach(geojson, () => n++);
  return n;
};
const sha = (algo, text) => crypto.createHash(algo).update(text).digest('hex');
const inBbox = (bb, [minX, minY, maxX, maxY]) => bb[0] >= minX && bb[1] >= minY && bb[2] <= maxX && bb[3] <= maxY;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function getJson(url, attempts = REQUEST_ATTEMPTS) {
  let lastError;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(90_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (json && json.error) throw new Error(`ArcGIS error ${JSON.stringify(json.error)}`);
      return { json, etag: res.headers.get('etag') };
    } catch (error) {
      lastError = error;

      if (i < attempts - 1) await sleep(Math.min(20_000, 1500 * 2 ** i));
    }
  }
  throw new Error(`${url}: ${lastError?.message ?? lastError}`);
}

async function resolveLayerIds() {
  const { json: root } = await getJson(`${SERVICE}?f=json`);
  const ids = {};
  for (const [key, spec] of Object.entries(ALL_LAYERS)) {
    const hits = (root.layers ?? []).filter((l) => l.name === spec.name);
    const ok = hits.length === 1 && hits[0].geometryType === spec.geometryType;
    gate(`resolve:${key}`, ok, { name: spec.name, hits: hits.map((h) => ({ id: h.id, geometryType: h.geometryType })) });
    if (ok) ids[key] = hits[0].id;
  }
  return ids;
}

async function fetchLayer(key, id) {
  const { json: countJson } = await getJson(`${SERVICE}/${id}/query?where=1%3D1&returnCountOnly=true&f=json`);
  const expectedCount = countJson.count;
  const base = `${SERVICE}/${id}/query?where=1%3D1&outFields=*&returnGeometry=true&outSR=4326&f=geojson`;
  const features = [];
  let exceeded = false;
  let etag = null;
  for (let page = 0; page < 20; page++) {
    const { json, etag: pageEtag } = await getJson(page === 0 ? base : `${base}&resultOffset=${features.length}`);
    etag = etag ?? pageEtag;
    const got = Array.isArray(json.features) ? json.features : [];
    features.push(...got);
    exceeded = Boolean(json.exceededTransferLimit ?? json.properties?.exceededTransferLimit);
    if (!exceeded || got.length === 0) break;
  }
  gate(`complete:${key}`, features.length === expectedCount && !exceeded, { got: features.length, count: expectedCount, exceeded });
  return { id, fc: { type: 'FeatureCollection', features }, etag, count: expectedCount };
}

async function fetchTable(key, id) {
  const spec = STREET_LAYERS[key];
  const { json: info } = await getJson(`${SERVICE}/${id}?f=json`);
  const fields = (info.fields ?? []).map((f) => f.name);
  const oid = (info.fields ?? []).find((f) => f.type === 'esriFieldTypeOID')?.name;
  const missing = spec.fields.filter((f) => !fields.includes(f));
  gate(`fields:${key}`, missing.length === 0 && Boolean(oid), { missing, oid: oid ?? null });
  if (missing.length || !oid) return { id, rows: [], etag: null, count: null };
  const { json: countJson } = await getJson(`${SERVICE}/${id}/query?where=1%3D1&returnCountOnly=true&f=json`);
  const expectedCount = countJson.count;
  const base = `${SERVICE}/${id}/query?where=1%3D1&outFields=${[oid, ...spec.fields].join(',')}&returnGeometry=false&orderByFields=${oid}&resultRecordCount=2000&f=json`;
  const rows = [];
  let exceeded = false;
  let etag = null;
  for (let page = 0; page < 20; page++) {
    if (page > 0) await sleep(500);
    const { json, etag: pageEtag } = await getJson(`${base}&resultOffset=${rows.length}`);
    etag = etag ?? pageEtag;
    const got = Array.isArray(json.features) ? json.features.map((f) => f.attributes ?? {}) : [];
    rows.push(...got);
    exceeded = Boolean(json.exceededTransferLimit);
    if (!exceeded || got.length === 0) break;
  }
  gate(`complete:${key}`, rows.length === expectedCount && !exceeded, { got: rows.length, count: expectedCount, exceeded });
  return { id, rows, etag, count: expectedCount };
}

async function loadLayers() {
  if (FROM_DIR) {
    const index = JSON.parse(fs.readFileSync(path.join(FROM_DIR, 'layers.json'), 'utf8'));
    const out = {};
    for (const key of Object.keys(LAYERS)) {
      const fc = JSON.parse(fs.readFileSync(path.join(FROM_DIR, `${key}.geojson`), 'utf8'));
      const meta = index[key] ?? {};
      gate(`resolve:${key}`, meta.name === LAYERS[key].name, { name: meta.name, id: meta.id, from: FROM_DIR });
      gate(`complete:${key}`, fc.features.length === meta.count, { got: fc.features.length, count: meta.count });
      out[key] = { id: meta.id, fc, etag: meta.etag ?? null, count: meta.count };
    }

    let saved = {};
    try {
      saved = JSON.parse(fs.readFileSync(path.join(FROM_DIR, 'streets.json'), 'utf8'));
    } catch {
      saved = {};
    }
    const streets = {};
    for (const key of Object.keys(STREET_LAYERS)) {
      const t = saved[key] ?? {};
      const rows = Array.isArray(t.rows) ? t.rows : [];
      gate(`resolve:${key}`, t.name === STREET_LAYERS[key].name, { name: t.name ?? null, id: t.id ?? null, from: path.join(FROM_DIR, 'streets.json') });
      gate(`complete:${key}`, rows.length === t.count, { got: rows.length, count: t.count ?? null });
      streets[key] = { id: t.id ?? null, rows, etag: t.etag ?? null, count: t.count ?? null };
    }
    return { layers: out, streets };
  }
  const ids = await resolveLayerIds();
  if (Object.keys(ids).length !== Object.keys(ALL_LAYERS).length) return null;
  const out = {};
  for (const key of Object.keys(LAYERS)) out[key] = await fetchLayer(key, ids[key]);
  const streets = {};
  for (const key of Object.keys(STREET_LAYERS)) streets[key] = await fetchTable(key, ids[key]);
  if (SAVE_RAW_DIR) {
    fs.mkdirSync(SAVE_RAW_DIR, { recursive: true });
    const index = {};
    for (const [key, layer] of Object.entries(out)) {
      fs.writeFileSync(path.join(SAVE_RAW_DIR, `${key}.geojson`), JSON.stringify(layer.fc));
      index[key] = { id: layer.id, name: LAYERS[key].name, etag: layer.etag, count: layer.count };
    }
    fs.writeFileSync(path.join(SAVE_RAW_DIR, 'layers.json'), JSON.stringify(index, null, 2));

    const tables = Object.fromEntries(
      Object.entries(streets).map(([key, t]) => [key, { id: t.id, name: STREET_LAYERS[key].name, etag: t.etag, count: t.count, rows: t.rows }]),
    );
    fs.writeFileSync(path.join(SAVE_RAW_DIR, 'streets.json'), JSON.stringify(tables));
  }
  return { layers: out, streets };
}

const partsOf = (feature) => {
  const g = feature?.geometry;
  if (!g) return [];
  if (g.type === 'Polygon') return [g.coordinates];
  if (g.type === 'MultiPolygon') return g.coordinates;
  return [];
};
const polysOf = (feature) => partsOf(feature);

function canonKey(rings) {
  return rings
    .map((ring) => {
      const pts = ring.slice(0, -1).map(([x, y]) => `${x.toFixed(6)},${y.toFixed(6)}`);
      return [pts, [...pts].reverse()]
        .map((v) => {
          const i = v.indexOf([...v].sort()[0]);
          return v.slice(i).concat(v.slice(0, i)).join(';');
        })
        .sort()[0];
    })
    .sort()
    .join('|');
}

function fillCracks(feature) {
  let filled = 0;
  const keepHoles = ([shell, ...holes]) => [
    shell,
    ...holes.filter((ring) => {
      const width = (2 * turf.area(turf.polygon([ring]))) / turf.length(turf.lineString(ring), { units: 'meters' });
      if (width >= PARAMS.crackWidthM) return true;
      filled++;
      return false;
    }),
  ];
  const g = feature.geometry;
  const coordinates = g.type === 'Polygon' ? keepHoles(g.coordinates) : g.coordinates.map(keepHoles);
  return { feature: { ...feature, geometry: { type: g.type, coordinates } }, filled };
}

const unionAll = (polys) => {
  if (polys.length === 0) return null;
  if (polys.length === 1) return turf.polygon(polys[0]);
  return turf.union(turf.featureCollection(polys.map((p) => turf.polygon(p))));
};

function crossings(polygon) {
  const vertices = [];
  turf.coordEach(polygon, (c) => vertices.push(c));
  return turf.kinks(polygon).features.filter((k) => {
    const [x, y] = k.geometry.coordinates;
    return !vertices.some(([a, b]) => Math.abs(a - x) < 5e-7 && Math.abs(b - y) < 5e-7);
  }).length;
}

function cleanKind({ kind, scope, features, city, subtract }) {
  const label = scope ? `${kind}:${scope}` : kind;
  const s = { featuresIn: features.length, verticesIn: vertexCount(turf.featureCollection(features)) };
  let polys = features.flatMap(partsOf);
  s.partsIn = polys.length;

  polys = polys.filter((p) => turf.area(turf.polygon(p)) >= PARAMS.sliverM2);
  s.afterSliverDrop = polys.length;

  const byKey = new Map();
  for (const p of polys) {
    const key = canonKey(p);
    if (!byKey.has(key)) byKey.set(key, p);
  }
  polys = [...byKey.keys()].sort().map((k) => byKey.get(k));
  s.afterDedupe = polys.length;

  let merged = unionAll(polys);
  s.afterMerge = polysOf(merged).length;

  if (merged) {
    const cracks = fillCracks(merged);
    merged = cracks.feature;
    s.cracksFilled = cracks.filled;
  }

  if (merged) {
    const before = turf.area(merged);
    merged = turf.intersect(turf.featureCollection([merged, city]));
    s.clippedOutside_m2 = round(before - (merged ? turf.area(merged) : 0));
  }

  if (merged && subtract) {
    const before = turf.area(merged);
    merged = turf.difference(turf.featureCollection([merged, subtract]));
    s.subtractedByNoRide_m2 = round(before - (merged ? turf.area(merged) : 0));
  }

  const areaBefore = merged ? turf.area(merged) : 0;
  let out = polysOf(merged)
    .flatMap((p) => {
      const whole = turf.polygon(p);
      try {
        return [turf.simplify(whole, { tolerance: PARAMS.simplifyDeg, highQuality: true, mutate: false })];
      } catch (error) {
        if (turf.area(whole) < PARAMS.sliverM2) return [];
        throw error;
      }
    })
    .filter((p) => turf.area(p) >= PARAMS.sliverM2)
    .map((p) => turf.truncate(p, { precision: PARAMS.precision, coordinates: 2 }));

  let repaired = 0;
  out = out.flatMap((p) => {
    if (crossings(p) === 0) return [p];
    repaired++;
    const fixed = turf.union(turf.featureCollection([p, p]));
    return polysOf(fixed)
      .map((rings) => turf.polygon(rings))
      .filter((q) => turf.area(q) >= PARAMS.sliverM2);
  });
  const areaAfter = out.reduce((a, p) => a + turf.area(p), 0);

  s.featuresOut = out.length;
  s.verticesOut = vertexCount(turf.featureCollection(out));
  s.repaired = repaired;
  s.simplifyAreaDelta_pct = round(((areaAfter - areaBefore) / (areaBefore || 1)) * 100, 3);
  s.area_m2 = round(areaAfter);
  s.touchOnlyKinks = out.filter((p) => turf.kinks(p).features.length > 0 && crossings(p) === 0).length;
  log(`clean:${label}`, s);

  const displayed = out.map((p) => {
    const outer = p.geometry.coordinates[0];
    const id = sha('sha1', `${kind}|${scope ?? ''}|${JSON.stringify(outer.slice(0, 4))}`).slice(0, 12);
    return {
      type: 'Feature',
      id,
      properties: { kind, ...(scope ? { scope } : {}), area_m2: round(turf.area(p)) },
      geometry: p.geometry,
    };
  });
  return { features: displayed, merged, area: areaAfter };
}

function buildPads(cellsFc, englishOf, namesAPlace) {
  const cells = cellsFc.features
    .filter((f) => f.geometry?.type === 'Point')
    .map((f) =>
      turf.point(f.geometry.coordinates, {
        address: String(f.properties?.address ?? '').trim(),
        uniqueId: stableId(f),
      }),
    )
    .sort(byLngLat);

  const clustered = turf.clustersDbscan(turf.featureCollection(cells), PARAMS.padEpsM, {
    units: 'meters',
    minPoints: PARAMS.padMinPoints,
  });
  const groups = new Map();
  let solo = 0;
  for (const f of clustered.features) {
    const key = f.properties.dbscan === 'noise' ? `s${solo++}` : `c${f.properties.cluster}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(f);
  }

  const { groups: final, merged } = mergeTouchingGroups([...groups.values()], {
    mergeM: PARAMS.padMergeM,
    maxSpreadM: PARAMS.padMergeMaxSpreadM,
  });

  const codeOnly = [];

  const padOfCell = new Map();
  const pads = final.map(({ members, medoid }) => {
    const spread = spreadOf(members, medoid);
    const coordinates = medoid.geometry.coordinates.map((v) => round(v, PARAMS.precision));
    const id = `pad-${sha('sha1', coordinates.join(',')).slice(0, 10)}`;
    for (const m of members) padOfCell.set(m.properties.uniqueId, id);

    const cityAddresses = [...new Set([medoid, ...members].map((p) => p.properties.address).filter(Boolean))];
    const addressesHe = cityAddresses.filter(namesAPlace).slice(0, PARAMS.maxAddressesPerPad);
    const addressesEn = [...new Set(addressesHe.map(englishOf).filter(Boolean))];
    if (cityAddresses.length > 0 && addressesHe.length === 0) codeOnly.push([id, cityAddresses[0]]);
    return {
      type: 'Feature',
      id,
      properties: {
        kind: 'parking-pad',
        cells: members.length,
        spread_m: round(spread, 1),
        address: addressesEn.join(' · '),
        addressHe: addressesHe.join(' · '),
      },
      geometry: { type: 'Point', coordinates },
    };
  });
  pads.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  log('pads', {
    cellsIn: cells.length,
    pads: pads.length,
    multiCellPads: pads.filter((p) => p.properties.cells > 1).length,
    maxCellsPerPad: Math.max(...pads.map((p) => p.properties.cells)),
    maxSpread_m: Math.max(...pads.map((p) => p.properties.spread_m)),
    mergedTouching: merged.map((d) => round(d, 1)),
    codeStreetOnly: codeOnly.length,
  });
  return { pads, padOfCell, codeOnly: codeOnly.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)) };
}

function readProductionZones() {
  let file = null;
  try {
    file = JSON.parse(fs.readFileSync(PROD_ZONES_FILE, 'utf8'));
  } catch {
    file = null;
  }
  const districts = Array.isArray(file?.districts) ? file.districts.filter((d) => Array.isArray(d?.ring) && d.ring.length >= 4) : [];
  const small = Array.isArray(file?.small) ? file.small.filter((c) => Array.isArray(c) && c.length >= 3) : [];
  const ok = districts.length > 0 && typeof file?.fetchedAt === 'string';
  gate('resolve:productionZones', ok, { file: path.relative(REPO, PROD_ZONES_FILE), fetchedAt: file?.fetchedAt ?? null, districts: districts.length, small: small.length });
  if (!ok) return null;
  return {
    fetchedAt: file.fetchedAt,
    sha256: file.sha256 ?? null,
    districts: districts.map((d) => ({ name: String(d.name), polygon: turf.polygon([d.ring]) })),
    small: small.map(([lng, lat, r, fam]) => ({ at: [lng, lat], r, family: fam === 'I' ? 'institution' : 'limited' })),
  };
}

const DOCKLESS_REFERENCE = [
  { name: 'Rothschild', at: [34.774, 32.064], dockless: false },
  { name: 'Dizengoff Center', at: [34.775, 32.075], dockless: false },
  { name: 'Jaffa clock tower', at: [34.756, 32.055], dockless: false },
  { name: 'Jaffa clock tower (the real spot)', at: [34.7522, 32.0549], dockless: false },
  { name: 'Florentin', at: [34.769, 32.056], dockless: false },
  { name: 'Tel Aviv Port (no riding)', at: [34.773, 32.098], dockless: false },
  { name: 'Ramat Aviv', at: [34.804, 32.113], dockless: true },
  { name: 'Shapira', at: [34.7745, 32.0505], dockless: true },
  { name: 'Kiryat Shalom', at: [34.78, 32.043], dockless: true },
  { name: 'Ajami', at: [34.752, 32.047], dockless: true },
  { name: 'Hatikva', at: [34.793, 32.052], dockless: true },
];

const inFeature = (c, f) => {
  const [w, s, e, n] = turf.bbox(f);
  return c[0] >= w && c[0] <= e && c[1] >= s && c[1] <= n && turf.booleanPointInPolygon(c, f);
};

function buildDockless({ city, cityFeature, noRide, stationZone, noParkArea, production }) {
  const notDockless = [noRide.merged, stationZone.merged, noParkArea.merged, ...production.districts.map((d) => d.polygon)].filter(Boolean);
  const subtract = notDockless.length > 1 ? turf.union(turf.featureCollection(notDockless)) : notDockless[0] ?? null;
  const built = cleanKind({ kind: 'dockless', features: [cityFeature], city, subtract });

  gate('dockless:area', built.area > GATES.docklessKm2[0] * 1e6 && built.area < GATES.docklessKm2[1] * 1e6, {
    km2: round(built.area / 1e6, 2),
    range: GATES.docklessKm2,
  });

  const [w, s, e, n] = turf.bbox(turf.featureCollection(built.features));
  const dLat = GATES.docklessSampleM / 110_574;
  const dLng = GATES.docklessSampleM / (111_320 * Math.cos((((s + n) / 2) * Math.PI) / 180));
  const samples = [];
  for (let y = s + dLat / 2; y < n; y += dLat) {
    for (let x = w + dLng / 2; x < e; x += dLng) {
      const c = [x, y];
      if (built.features.some((f) => inFeature(c, f))) samples.push(c);
    }
  }
  const insideDistricts = {};
  let inDistrict = 0;
  for (const c of samples) {
    const hit = production.districts.find((d) => inFeature(c, d.polygon));
    if (!hit) continue;
    inDistrict += 1;
    insideDistricts[hit.name] = (insideDistricts[hit.name] ?? 0) + 1;
  }
  const insideSmall = { limited: 0, institution: 0 };
  for (const c of samples) {
    const hit = production.small.find((m) => turf.distance(c, m.at, { units: 'meters' }) <= m.r);
    if (hit) insideSmall[hit.family] += 1;
  }
  gate('dockless:productionParkingLimits', inDistrict <= samples.length * GATES.docklessInProduction, {
    samples: samples.length,
    insideDistricts: inDistrict,
    max: round(samples.length * GATES.docklessInProduction, 1),
    byDistrict: insideDistricts,
  });

  const wrong = DOCKLESS_REFERENCE.filter((r) => built.features.some((f) => inFeature(r.at, f)) !== r.dockless).map((r) => r.name);
  gate('soft:docklessReferencePoints', wrong.length === 0, { wrong }, { soft: true });

  const report = {
    production: {
      file: path.basename(PROD_ZONES_FILE),
      fetchedAt: production.fetchedAt,
      sha256: production.sha256,
      districtsSubtracted: production.districts.length,
    },
    sampleM: GATES.docklessSampleM,
    samples: samples.length,
    insideProductionDistricts: inDistrict,

    insideSmallLimits: insideSmall,
  };
  log('dockless', { features: built.features.length, km2: round(built.area / 1e6, 2), ...report });
  return { ...built, report };
}

const fcText = (features) =>
  `{"type":"FeatureCollection","features":[\n${features.map((f) => JSON.stringify(f)).join(',\n')}\n]}\n`;
const gzipBytes = (text) => zlib.gzipSync(text, { level: 9 }).length;

function readPrevious() {
  const read = (name) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(OUT_DIR, name), 'utf8'));
    } catch {
      return null;
    }
  };
  return { manifest: read('manifest.json'), zones: read('tlv-zones.json') };
}

function readOverrides() {
  const file = JSON.parse(fs.readFileSync(OVERRIDES_FILE, 'utf8'));
  return Object.fromEntries(Object.entries(file.streets ?? {}).map(([he, entry]) => [normaliseHe(he), entry]));
}

function writeAtomic(file, text) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

async function main() {
  const started = Date.now();
  const previous = readPrevious();
  const loaded = await loadLayers();
  if (!loaded || hardFailures().length > 0) return finish(null);
  const { layers, streets } = loaded;
  const raw = Object.fromEntries(Object.entries(layers).map(([k, v]) => [k, v.fc]));
  const previousFeatures = (key) => previous.manifest?.source?.layers?.[key]?.features;

  for (const [key, fc] of Object.entries(raw)) {
    const n = fc.features.length;
    const last = previousFeatures(key);
    const expected = typeof last === 'number' ? last : LAYERS[key].expected;
    gate(
      `count:${key}`,
      key === 'boundary' ? n === 1 : n >= expected * (1 - GATES.countDrift) && n <= expected * (1 + GATES.countDrift),
      { n, expected, against: typeof last === 'number' ? 'previous manifest' : 'built-in' },
      { soft: ACCEPT_COUNTS && key !== 'boundary' },
    );
    const types = [...new Set(fc.features.map((f) => f.geometry?.type))];
    gate(
      `geometryType:${key}`,
      key === 'cells' ? types.every((t) => t === 'Point') : types.every((t) => t === 'Polygon' || t === 'MultiPolygon'),
      types,
    );
    if (n > 0) {
      const bb = turf.bbox(fc);
      gate(`bbox:${key}`, inBbox(bb, GATES.bbox), bb.map((v) => round(v, 4)));
    }
  }

  for (const [key, t] of Object.entries(streets)) {
    const n = t.rows.length;
    const last = previousFeatures(key);
    const expected = typeof last === 'number' ? last : STREET_LAYERS[key].expected;
    gate(`count:${key}`, n >= expected * (1 - GATES.countDrift) && n <= expected * (1 + GATES.countDrift), {
      n,
      expected,
      against: typeof last === 'number' ? 'previous manifest' : 'built-in',
    });
  }
  if (hardFailures().length > 0) return finish(null);

  const codes = {};
  for (const f of raw.rides.features) {
    const c = rideCodeKey(f);
    codes[c] = (codes[c] ?? 0) + 1;
  }
  const leftOut = raw.rides.features.filter((f) => rideKindOf(f) === null).length;
  gate(
    'rides:codes',
    (codes['1'] ?? 0) > 0 && (codes['2'] ?? 0) > 0 && leftOut <= GATES.maxUnknownRideCodes,
    { codes, leftOut, max: GATES.maxUnknownRideCodes },
  );
  const unreviewed = Object.keys(codes).filter((c) => !REVIEWED_RIDE_CODES.includes(c));
  gate('soft:rideCodes', unreviewed.length === 0, { unreviewed, reviewed: REVIEWED_RIDE_CODES }, { soft: true });

  const city = turf.polygon(raw.boundary.features[0].geometry.coordinates);
  const cityArea = turf.area(city);
  gate('boundary:area', cityArea > GATES.boundaryKm2[0] * 1e6 && cityArea < GATES.boundaryKm2[1] * 1e6, `${round(cityArea / 1e6, 2)} km²`);
  if (hardFailures().length > 0) return finish(null);

  log(
    'raw',
    Object.fromEntries(
      Object.entries(raw).map(([k, fc]) => [k, { id: layers[k].id, features: fc.features.length, vertices: vertexCount(fc) }]),
    ),
  );

  const streetIndex = buildStreetIndex(streets.streets.rows, streets.streetNames.rows);
  const overrides = readOverrides();
  const english = new Map();
  const cellAddresses = raw.cells.features.map((f) => String(f.properties?.address ?? '').trim()).filter(Boolean);
  for (const he of cellAddresses) if (!english.has(he)) english.set(he, addressToEnglish(he, streetIndex, overrides));
  const englishOf = (he) => english.get(he)?.en ?? null;

  const namesAPlace = (he) => englishOf(he) !== null || !isCodeStreet(he);
  const unresolved = [...english]
    .filter(([, r]) => !r.en)
    .map(([he, r]) => [he, r.how, cellAddresses.filter((a) => a === he).length])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const how = {};
  for (const r of english.values()) how[r.how] = (how[r.how] ?? 0) + 1;
  const streetsUsed = new Set([...english.keys()].flatMap((he) => (parseAddressHe(he)?.street ?? '').split(' פינת ')));
  const unusedOverrides = Object.keys(overrides).filter((k) => !streetsUsed.has(k));
  log('addresses:en', {
    namesWithEnglish: streetIndex.byName.size,
    addresses: english.size,
    named: english.size - unresolved.length,
    how,
    unresolved,
  });

  const excluded = raw.rides.features
    .filter((f) => rideKindOf(f) === null)
    .map((f) => ({
      id: f.id ?? f.properties?.OBJECTID ?? null,
      restriction_code: f.properties?.restriction_code ?? null,
      restriction: f.properties?.restriction ?? null,
      area_m2: round(turf.area(f)),
    }));
  log('rides:excluded', { count: excluded.length, features: excluded });

  const isArea = (f) => Number(f.properties?.rova_no) > 0;

  const cellPoints = raw.cells.features.filter((f) => f.geometry?.type === 'Point').map((f) => f.geometry.coordinates);
  const holdsCell = (f) => {
    const [w, s, e, n] = turf.bbox(f);
    return cellPoints.some((c) => c[0] >= w && c[0] <= e && c[1] >= s && c[1] <= n && turf.booleanPointInPolygon(c, f));
  };
  const rawAreas = raw.noPark.features.filter(isArea);
  const stationRaw = rawAreas.filter(holdsCell);
  const redRaw = rawAreas.filter((f) => !holdsCell(f));
  const rawSpots = raw.noPark.features.filter((f) => !isArea(f));
  log('classify:870', {
    areas: rawAreas.length,
    stationZone: stationRaw.length,
    redArea: redRaw.length,
    spots: rawSpots.length,
    spotsWithCell: rawSpots.filter(holdsCell).length,
  });

  const noRide = cleanKind({ kind: 'no-ride', features: raw.rides.features.filter((f) => rideKindOf(f) === 'no-ride'), city, subtract: null });
  const strict = PARAMS.noRideWins ? noRide.merged : null;
  const stationZone = cleanKind({ kind: 'station-zone', features: stationRaw, city, subtract: strict });

  const blueOrStrict = [strict, stationZone.merged].filter(Boolean);
  const redSubtract = blueOrStrict.length > 1 ? turf.union(turf.featureCollection(blueOrStrict)) : blueOrStrict[0] ?? null;
  const noParkArea = cleanKind({ kind: 'no-park', scope: 'area', features: redRaw, city, subtract: redSubtract });
  const noParkSpot = cleanKind({ kind: 'no-park', scope: 'spot', features: rawSpots, city, subtract: strict });
  const lowSpeed = cleanKind({ kind: 'low-speed', features: raw.rides.features.filter((f) => rideKindOf(f) === 'low-speed'), city, subtract: strict });

  const production = readProductionZones();
  if (!production) return finish(null);
  const dockless = buildDockless({ city, cityFeature: raw.boundary.features[0], noRide, stationZone, noParkArea, production });

  const citySimple = turf.truncate(turf.simplify(city, { tolerance: PARAMS.simplifyDeg, highQuality: true }), {
    precision: PARAMS.precision,
    coordinates: 2,
  });
  const boundaryArea = turf.area(citySimple);
  const boundary = { type: 'Feature', id: 'tlv-boundary', properties: { kind: 'boundary' }, geometry: citySimple.geometry };
  log('clean:boundary', {
    verticesIn: vertexCount(city),
    verticesOut: vertexCount(citySimple),
    areaDelta_pct: round(((boundaryArea - cityArea) / cityArea) * 100, 4),
  });

  const polygons = [...dockless.features, ...noRide.features, ...stationZone.features, ...noParkArea.features, ...noParkSpot.features, ...lowSpeed.features];
  const kindOrder = ['dockless', 'no-ride', 'station-zone', 'no-park', 'low-speed'];
  polygons.sort(
    (a, b) =>
      kindOrder.indexOf(a.properties.kind) - kindOrder.indexOf(b.properties.kind) ||
      String(a.properties.scope ?? '').localeCompare(String(b.properties.scope ?? '')) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const zones = [boundary, ...polygons];

  const stationShapes = stationZone.features;
  const inStationZone = (c) =>
    stationShapes.some((f) => {
      const [w, s, e, n] = turf.bbox(f);
      return c[0] >= w && c[0] <= e && c[1] >= s && c[1] <= n && turf.booleanPointInPolygon(c, f);
    });
  const built = buildPads(raw.cells, englishOf, namesAPlace);
  const pads = built.pads.map((p) => ({
    ...p,
    properties: { ...p.properties, zone: inStationZone(p.geometry.coordinates) ? 'station' : 'dockless' },
  }));

  const at = (f) => turf.pointOnFeature(f).geometry.coordinates.map((v) => round(v, PARAMS.precision));
  const labelled = (f) => f.properties.area_m2 >= PARAMS.labelMinAreaM2 && f.properties.scope !== 'spot';
  const points = [];

  for (const f of noParkArea.features) {
    points.push({ type: 'Feature', id: `${f.id}-pt`, properties: { kind: 'no-park', scope: 'area', badge: true, label: labelled(f) }, geometry: { type: 'Point', coordinates: at(f) } });
  }

  const spotPts = noParkSpot.features.map((f) => ({ id: f.id, c: at(f) }));
  const groupOf = spotPts.map((_, i) => i);
  const root = (i) => (groupOf[i] === i ? i : (groupOf[i] = root(groupOf[i])));
  for (let i = 0; i < spotPts.length; i++) {
    for (let j = i + 1; j < spotPts.length; j++) {
      if (turf.distance(spotPts[i].c, spotPts[j].c, { units: 'meters' }) <= PARAMS.badgeMergeM) groupOf[root(j)] = root(i);
    }
  }
  const groups = new Map();
  spotPts.forEach((p, i) => {
    const r = root(i);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(p);
  });
  for (const members of groups.values()) {
    const mean = [0, 1].map((k) => round(members.reduce((a, m) => a + m.c[k], 0) / members.length, PARAMS.precision));
    points.push({ type: 'Feature', id: `${members[0].id}-pt`, properties: { kind: 'no-park', scope: 'spot', badge: true, label: false }, geometry: { type: 'Point', coordinates: mean } });
  }

  for (const f of [...noRide.features, ...lowSpeed.features].filter(labelled)) {
    points.push({ type: 'Feature', id: `${f.id}-pt`, properties: { kind: f.properties.kind, badge: false, label: true }, geometry: { type: 'Point', coordinates: at(f) } });
  }
  points.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const zonesText = fcText(zones);
  const padsText = fcText(pads);
  const pointsText = fcText(points);

  const enforcement = buildEnforcement({ raw, rideKindOf, padOfCell: built.padOfCell, sliverM2: PARAMS.sliverM2 });
  const enforcementText = fcText(enforcement.features);
  log('enforcement', { ...enforcement.counts, ...enforcement.report });
  const enforcedIds = enforcement.features.map((f) => f.id);
  gate('enforce:uniqueIds', new Set(enforcedIds).size === enforcedIds.length, { ids: enforcedIds.length, unique: new Set(enforcedIds).size });
  gate('enforce:everyCellHasItsPad', enforcement.counts.Station === raw.cells.features.length && enforcement.stationsWithoutPad.length === 0, {
    stations: enforcement.counts.Station,
    cells: raw.cells.features.length,
    withoutPad: enforcement.stationsWithoutPad,
  });
  gate('enforce:everyRulePresent', Object.values(enforcement.counts).every((n) => n > 0), enforcement.counts);

  gate('soft:enforceHoles', enforcement.report.withHoles.length === 0, enforcement.report.withHoles, { soft: true });
  gate('soft:enforceUniqueId', enforcement.report.withoutUniqueId === 0, { withoutUniqueId: enforcement.report.withoutUniqueId }, { soft: true });

  const knownKinds = new Set(['boundary', ...kindOrder]);
  gate(
    'out:kinds',
    zones.every((f) => knownKinds.has(f.properties.kind)) &&
      zones.filter((f) => f.properties.kind === 'no-park').every((f) => f.properties.scope === 'area' || f.properties.scope === 'spot'),
    [...new Set(zones.map((f) => `${f.properties.kind}${f.properties.scope ? ':' + f.properties.scope : ''}`))],
  );
  gate('out:everyKindPresent', dockless.features.length > 0 && noRide.features.length > 0 && stationZone.features.length > 0 && noParkArea.features.length > 0 && noParkSpot.features.length > 0 && lowSpeed.features.length > 0, {
    dockless: dockless.features.length,
    noRide: noRide.features.length,
    stationZone: stationZone.features.length,
    noParkArea: noParkArea.features.length,
    noParkSpot: noParkSpot.features.length,
    lowSpeed: lowSpeed.features.length,
  });
  gate('out:bbox', inBbox(turf.bbox(turf.featureCollection(zones)), GATES.bbox), turf.bbox(turf.featureCollection(zones)).map((v) => round(v, 4)));
  const crossingIds = polygons.filter((f) => crossings(f) > 0).map((f) => f.id);
  gate('out:noCrossings', crossingIds.length === 0, crossingIds);

  const red = [...noParkArea.features, ...noParkSpot.features];
  const padsInRed = pads
    .filter((p) =>
      red.some((f) => {
        const [w, s, e, n] = turf.bbox(f);
        const c = p.geometry.coordinates;
        return c[0] >= w && c[0] <= e && c[1] >= s && c[1] <= n && turf.booleanPointInPolygon(c, f);
      }),
    )
    .map((p) => p.id);
  gate('out:noPadInRed', padsInRed.length === 0, padsInRed);
  const allIds = [...zones, ...pads, ...points].map((f) => f.id);
  gate('out:uniqueIds', new Set(allIds).size === allIds.length, { ids: allIds.length, unique: new Set(allIds).size });
  gate('out:pads', pads.length >= GATES.pads[0] && pads.length <= GATES.pads[1], pads.length);

  const touching = touchingPairs(pads, PARAMS.padMergeM).map(([a, b, d]) => [a, b, round(d, 1)]);
  gate('soft:touchingPads', touching.length === 0, { within_m: PARAMS.padMergeM, pairs: touching }, { soft: true });
  const wide = pads.filter((p) => p.properties.spread_m > PARAMS.padMergeMaxSpreadM).map((p) => [p.id, p.properties.spread_m]);
  gate('soft:padSpread', wide.length === 0, { max_m: PARAMS.padMergeMaxSpreadM, pads: wide }, { soft: true });

  const hebrewInEnglish = pads.filter((p) => /[\u0590-\u05FF]/.test(p.properties.address)).map((p) => p.id);
  gate('out:englishIsEnglish', hebrewInEnglish.length === 0, hebrewInEnglish);

  const withAddress = pads.filter((p) => p.properties.addressHe !== '');
  const firstHe = (p) => p.properties.addressHe.split(' · ')[0];
  const unnamedFirst = [...withAddress.filter((p) => !englishOf(firstHe(p))).map((p) => [p.id, firstHe(p)]), ...built.codeOnly];
  const addressed = withAddress.length + built.codeOnly.length;
  const coverage = addressed ? (addressed - unnamedFirst.length) / addressed : 1;
  const coverageDetail = {
    coverage_pct: round(coverage * 100, 1),
    pads: addressed,
    english: addressed - unnamedFirst.length,
  };
  gate('out:englishFloor', coverage >= GATES.englishFloor, { ...coverageDetail, floor_pct: GATES.englishFloor * 100 });
  gate(
    'soft:englishAddresses',
    coverage >= GATES.englishCoverage,
    { ...coverageDetail, target_pct: GATES.englishCoverage * 100, unnamedFirst, unresolved },
    { soft: true },
  );

  gate('soft:overridesUsed', unusedOverrides.length === 0, { unused: unusedOverrides }, { soft: true });
  gate('out:zonesSize', gzipBytes(zonesText) < GATES.maxZonesGzipBytes, { bytes: Buffer.byteLength(zonesText), gzip: gzipBytes(zonesText) });

  const lastAreas = previous.manifest?.areas_m2;
  if (lastAreas) {
    const noParkNow = stationZone.area + noParkArea.area + noParkSpot.area;
    const noParkThen = (lastAreas['station-zone'] ?? 0) + (lastAreas['no-park:area'] ?? 0) + (lastAreas['no-park:spot'] ?? 0);
    gate('soft:noParkArea', noParkThen > 0 && Math.abs(noParkNow - noParkThen) / noParkThen <= GATES.noParkAreaDrift, { now: round(noParkNow), then: round(noParkThen) }, { soft: true });
    const boundaryThen = lastAreas.boundary ?? 0;
    gate('soft:boundaryArea', boundaryThen > 0 && Math.abs(boundaryArea - boundaryThen) / boundaryThen <= GATES.boundaryAreaDrift, { now: round(boundaryArea), then: round(boundaryThen) }, { soft: true });
  }
  if (Array.isArray(previous.zones?.features)) {
    const then = new Set(previous.zones.features.map((f) => f.id));
    const now = new Set(zones.map((f) => f.id));
    const churn = [...now].filter((id) => !then.has(id)).length + [...then].filter((id) => !now.has(id)).length;
    gate('soft:idChurn', churn / Math.max(1, then.size) <= GATES.idChurn, { appeared_or_gone: churn, of: then.size }, { soft: true });
  }

  if (hardFailures().length > 0) return finish(null);

  const fullHash = sha('sha256', `${zonesText}\n${padsText}\n${pointsText}\n${enforcementText}`);
  const count = (list, kind, scope) => list.filter((f) => f.properties.kind === kind && (scope === undefined || f.properties.scope === scope)).length;
  const manifest = {
    version: fullHash.slice(0, 16),
    sha256: fullHash,
    generatedAt: new Date().toISOString(),
    source: {
      service: SERVICE,
      licence: LICENCE,
      credit: CREDIT,
      layers: Object.fromEntries([
        ...Object.entries(layers).map(([key, layer]) => [
          key,
          {
            id: layer.id,
            name: LAYERS[key].name,
            geometryType: LAYERS[key].geometryType,
            features: layer.fc.features.length,
            date_import: layer.fc.features[0]?.properties?.date_import ?? null,
            etag: layer.etag ?? null,
          },
        ]),

        ...Object.entries(streets).map(([key, t]) => [
          key,
          {
            id: t.id,
            name: STREET_LAYERS[key].name,
            geometryType: STREET_LAYERS[key].geometryType,
            features: t.rows.length,
            fields: STREET_LAYERS[key].fields,
            etag: t.etag ?? null,
          },
        ]),
      ]),
    },
    counts: {
      zones: zones.length,
      boundary: count(zones, 'boundary'),
      dockless: count(zones, 'dockless'),
      'no-ride': count(zones, 'no-ride'),
      'station-zone': count(zones, 'station-zone'),
      'no-park:area': count(zones, 'no-park', 'area'),
      'no-park:spot': count(zones, 'no-park', 'spot'),
      'low-speed': count(zones, 'low-speed'),
      pads: pads.length,
      'pads:station': pads.filter((p) => p.properties.zone === 'station').length,
      'pads:dockless': pads.filter((p) => p.properties.zone === 'dockless').length,
      'pads:address': withAddress.length,
      'pads:addressEn': coverageDetail.english,
      cells: raw.cells.features.length,
      points: points.length,
      'points:badge': points.filter((p) => p.properties.badge).length,
      'points:label': points.filter((p) => p.properties.label).length,
      'raw870:station-zone': stationRaw.length,
      'raw870:no-park-area': redRaw.length,
    },

    enforcement: enforcement.counts,
    areas_m2: {
      boundary: round(boundaryArea),
      dockless: round(dockless.area),
      'no-ride': round(noRide.area),
      'station-zone': round(stationZone.area),
      'no-park:area': round(noParkArea.area),
      'no-park:spot': round(noParkSpot.area),
      'low-speed': round(lowSpeed.area),
    },
    excludedRideFeatures: excluded,

    dockless: dockless.report,

    addressesEn: {
      coverage_pct: coverageDetail.coverage_pct,
      how,
      overrides: Object.keys(overrides).length,
      codeStreetOnly: built.codeOnly,
      unresolved,
    },
    params: PARAMS,
    gateThresholds: GATES,
    gates: report.gates,
    files: {
      'tlv-zones.json': { features: zones.length, vertices: vertexCount(turf.featureCollection(zones)), bytes: Buffer.byteLength(zonesText), gzip: gzipBytes(zonesText) },
      'tlv-pads.json': { features: pads.length, bytes: Buffer.byteLength(padsText), gzip: gzipBytes(padsText) },
      'tlv-zone-points.json': { features: points.length, bytes: Buffer.byteLength(pointsText), gzip: gzipBytes(pointsText) },
      'tlv-enforcement.json': { features: enforcement.features.length, bytes: Buffer.byteLength(enforcementText), gzip: gzipBytes(enforcementText) },
    },
    elapsedMs: Date.now() - started,
  };
  log('out', manifest.files);
  return finish({ manifest, zonesText, padsText, pointsText, enforcementText, previousVersion: previous.manifest?.version ?? null, previousManifest: previous.manifest });
}

const DATA_FILES = ['tlv-zones.json', 'tlv-pads.json', 'tlv-zone-points.json'];
const EXIT_DIFFERS = 3;

const RAW_WORDS = {
  boundary: 'boundary',
  rides: 'riding',
  noPark: 'no parking',
  cells: 'parking cells',
  streets: 'street segments',
  streetNames: 'street names',
};

function verifyAgainstBundled({ manifest, zonesText, padsText, pointsText, previousManifest }) {
  const built = { 'tlv-zones.json': zonesText, 'tlv-pads.json': padsText, 'tlv-zone-points.json': pointsText };
  const bytesOf = (name) => {
    try {
      return fs.readFileSync(path.join(OUT_DIR, name));
    } catch {
      return null;
    }
  };
  const differing = DATA_FILES.filter((name) => !bytesOf(name)?.equals(Buffer.from(built[name])));
  const bundled = previousManifest?.version ?? null;
  const same = bundled === manifest.version && differing.length === 0;
  const inRepo = path.relative(REPO, OUT_DIR);
  const where = inRepo && !inRepo.startsWith('..') && !path.isAbsolute(inRepo) ? inRepo : OUT_DIR;

  const [source, sourceWord] = FROM_DIR ? ['SAVED SNAPSHOT', 'snapshot'] : ['LIVE CITY DATA', 'live'];

  const now = manifest.source.layers;

  const then = previousManifest?.source?.layers;
  const raw = Object.keys(ALL_LAYERS).map((key) => {
    const was = then?.[key]?.features;
    return `${now[key].id} ${RAW_WORDS[key]} ${now[key].features}${!then || was === now[key].features ? '' : ` (bundled ${was ?? '?'})`}`;
  });
  const imported = [...new Set(Object.values(now).map((l) => String(l.date_import ?? '').split(' ')[0]).filter(Boolean))];

  console.log('');
  console.log(same ? `${source} = BUNDLED (version ${manifest.version}, byte-identical)` : `DIFFERS: ${sourceWord} ${manifest.version} vs bundled ${bundled ?? '(none)'}`);
  console.log(`  raw city features: ${raw.join(' · ')}${imported.length ? ` (city import ${imported.join(', ')})` : ''}`);
  console.log(`  compared with ${where}/ (${DATA_FILES.join(', ')})`);
  if (same) return;

  if (differing.length) console.log(`  files that differ: ${differing.join(', ')}`);
  if (!previousManifest) console.log(`  there is no manifest.json in ${where}/ to compare with.`);
  else if (differing.length === 0) console.log('  the data files match, but manifest.json does not: the manifest was changed after it was built.');
  else if (bundled === manifest.version) console.log('  the version matches but the files do not: a bundled file was changed after it was built.');
  else console.log("  the city's layers (or this pipeline) changed since the bundle was built; `npm run zones` rebuilds assets/zones/ from them.");

  process.exitCode = EXIT_DIFFERS;
}

function finish(result) {
  const failed = hardFailures();
  const warned = report.gates.filter((g) => !g.ok && g.soft);
  if (!result || failed.length > 0) {
    console.error(`\n✗ ${failed.length} hard gate(s) failed: ${failed.map((g) => g.name).join(', ') || '(the layers could not be loaded)'} — nothing written.`);
    process.exit(1);
  }
  const { manifest, zonesText, padsText, pointsText, enforcementText, previousVersion } = result;
  console.log(`\n✓ all hard gates passed${warned.length ? ` (${warned.length} warning(s): ${warned.map((g) => g.name).join(', ')})` : ''} — version ${manifest.version}`);
  console.log(`  counts ${JSON.stringify(manifest.counts)}`);
  if (DRY_RUN) {
    console.log('  --dry-run: nothing written.');
    verifyAgainstBundled(result);
    return;
  }
  if (previousVersion === manifest.version) {
    console.log(`  unchanged since the last run (${OUT_DIR}) — nothing written.`);
    return;
  }
  fs.mkdirSync(OUT_DIR, { recursive: true });
  writeAtomic(path.join(OUT_DIR, 'tlv-zones.json'), zonesText);
  writeAtomic(path.join(OUT_DIR, 'tlv-pads.json'), padsText);
  writeAtomic(path.join(OUT_DIR, 'tlv-zone-points.json'), pointsText);
  if (WRITE_ENFORCEMENT) writeAtomic(path.join(OUT_DIR, 'tlv-enforcement.json'), enforcementText);

  fs.rmSync(path.join(OUT_DIR, 'tlv-zone-labels.json'), { force: true });
  writeAtomic(path.join(OUT_DIR, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  if (WRITE_ENFORCEMENT) console.log('  wrote tlv-enforcement.json');
  console.log(`  wrote ${path.relative(process.cwd(), OUT_DIR) || '.'}/{tlv-zones,tlv-pads,tlv-zone-points,manifest}.json`);
}

main().catch((error) => {
  console.error(`\n✗ crashed: ${error?.stack ?? error} — nothing written.`);
  process.exit(2);
});
