import * as turf from '@turf/turf';
import crypto from 'node:crypto';

const partsOf = (f) => {
  const g = f?.geometry;
  if (g?.type === 'Polygon') return [g.coordinates];
  if (g?.type === 'MultiPolygon') return g.coordinates;
  return [];
};
const blank = (v) => v === null || v === undefined || String(v).trim() === '';
const shapeKey = (coordinates) => crypto.createHash('sha1').update(JSON.stringify(coordinates)).digest('hex').slice(0, 10);
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function stableId(feature) {
  const id = feature?.properties?.UniqueId;
  return blank(id) ? `shape-${shapeKey(feature?.geometry?.coordinates ?? null)}` : String(id).trim();
}

const RIDE_RULE = {
  'no-ride': { type: 'RidingRestriction', noElectricBikes: true, speedLimit: null },
  'low-speed': { type: 'RidingRestriction', noElectricBikes: false, speedLimit: 15 },
};

export function buildEnforcement({ raw, rideKindOf, padOfCell, sliverM2 }) {
  const zones = new Map();
  const report = { sliversDropped: 0, duplicatesDropped: 0, withHoles: [], withoutUniqueId: 0 };

  const add = (feature, rule) => {
    const uniqueId = stableId(feature);
    if (blank(feature.properties?.UniqueId)) report.withoutUniqueId += 1;
    partsOf(feature).forEach((rings, i) => {
      if (turf.area(turf.polygon(rings)) < sliverM2) {
        report.sliversDropped += 1;
        return;
      }
      const ruleKey = JSON.stringify(rule);
      const key = `${ruleKey}|${JSON.stringify(rings)}`;
      const entry = { uniqueId, part: i + 1, rule, rings, also: [] };
      const seen = zones.get(key);
      if (!seen) {
        zones.set(key, entry);
        return;
      }

      report.duplicatesDropped += 1;
      const [keep, drop] = byText(seen.uniqueId, uniqueId) <= 0 ? [seen, entry] : [entry, seen];
      keep.also = [...new Set([...seen.also, ...entry.also, drop.uniqueId])].filter((id) => id !== keep.uniqueId).sort(byText);
      zones.set(key, keep);
    });
  };

  for (const f of raw.boundary.features) add(f, { type: 'CityLimits' });
  for (const f of raw.noPark.features) add(f, { type: 'ParkingLimit', scope: Number(f.properties?.rova_no) > 0 ? 'area' : 'spot' });
  for (const f of raw.rides.features) {
    const kind = rideKindOf(f);
    if (kind) add(f, RIDE_RULE[kind]);
  }

  const order = ['CityLimits', 'ParkingLimit', 'RidingRestriction'];
  const zoneFeatures = [...zones.values()]
    .sort((a, b) => order.indexOf(a.rule.type) - order.indexOf(b.rule.type) || byText(a.uniqueId, b.uniqueId) || a.part - b.part)
    .map(({ uniqueId, part, rule, rings, also }) => {
      const id = `${uniqueId}/${part}`;
      if (rings.length > 1) report.withHoles.push(id);
      return {
        type: 'Feature',
        id,
        properties: { ...rule, uniqueId, part, ...(also.length ? { alsoUniqueIds: also } : {}) },
        geometry: { type: 'Polygon', coordinates: rings },
      };
    });

  const stations = raw.cells.features
    .filter((f) => f.geometry?.type === 'Point')
    .map((f) => {
      const uniqueId = stableId(f);
      if (blank(f.properties?.UniqueId)) report.withoutUniqueId += 1;
      return {
        type: 'Feature',
        id: uniqueId,
        properties: { type: 'Station', uniqueId, padId: padOfCell.get(uniqueId) ?? null, addressHe: String(f.properties?.address ?? '').trim() },
        geometry: { type: 'Point', coordinates: f.geometry.coordinates.slice(0, 2) },
      };
    })
    .sort((a, b) => byText(a.id, b.id));

  const count = (type) => zoneFeatures.filter((f) => f.properties.type === type).length;
  return {
    features: [...zoneFeatures, ...stations],
    counts: {
      CityLimits: count('CityLimits'),
      ParkingLimit: count('ParkingLimit'),
      'RidingRestriction:noElectricBikes': zoneFeatures.filter((f) => f.properties.noElectricBikes === true).length,
      'RidingRestriction:speedLimit15': zoneFeatures.filter((f) => f.properties.speedLimit === 15).length,
      Station: stations.length,
    },
    stationsWithoutPad: stations.filter((s) => !s.properties.padId).map((s) => s.id),
    report,
  };
}
