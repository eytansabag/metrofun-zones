import fs from 'node:fs';
import path from 'node:path';

const BASE = 'https://api.fsmctmobility.com/api/mobile';
const TYPES = new Set(['CityLimits', 'ParkingLimit', 'NoElectricZone', 'RestrictedSpeedArea', 'RidingRestriction']);

async function getJson(url, attempts) {
  let last;
  for (let i = 0; i < attempts; i++) {
    if (i) await new Promise((r) => setTimeout(r, 2000 * 2 ** (i - 1)));
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (error) {
      last = error;
    }
  }
  throw new Error(`${url}: ${last?.message ?? last}`);
}

export function parseServer({ map, generalData }) {
  if (!Array.isArray(map?.stations) || !map.stations.length) throw new Error('/map: no stations');
  if (!Array.isArray(generalData?.zones)) throw new Error('/generalData: no zones list');
  const skipped = [];
  const stations = [];
  for (const s of map.stations) {
    const { lat, lng } = s.location ?? {};
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      skipped.push(`station ${s.stationNumber}: no position`);
      continue;
    }

    if (s.stationNumber === 7777) continue;
    stations.push({ id: String(s.id), number: s.stationNumber, name: String(s.name ?? '').trim(), status: s.status, at: [lng, lat] });
  }
  const zones = [];
  generalData.zones.forEach((z, i) => {
    const ring = (z.polygon?.points ?? []).map((p) => [p.lng, p.lat]);
    if (ring.length && (ring[0][0] !== ring.at(-1)[0] || ring[0][1] !== ring.at(-1)[1])) ring.push(ring[0]);
    if (ring.length < 4 || ring.flat().some((n) => !Number.isFinite(n))) {
      skipped.push(`zone ${i} "${z.name}": no usable shape`);
      return;
    }
    if (!TYPES.has(z.type)) skipped.push(`zone ${i} "${z.name}": unknown type ${z.type}`);
    zones.push({ name: String(z.name ?? ''), type: z.type, speedLimit: z.speedLimit || null, rings: [ring] });
  });
  return { stations, zones, skipped };
}

export async function readServer(app, { from, save, attempts = 5 } = {}) {
  const read = async (name) => {
    const file = `${app}_${name}.json`;
    if (from) return JSON.parse(fs.readFileSync(path.join(from, file), 'utf8'));
    const body = await getJson(`${BASE}/${app}/v1/${name}`, attempts);
    if (save) {
      fs.mkdirSync(save, { recursive: true });
      fs.writeFileSync(path.join(save, file), JSON.stringify(body));
    }
    return body;
  };
  const [map, generalData] = await Promise.all([read('map'), read('generalData')]);
  return parseServer({ map, generalData });
}
