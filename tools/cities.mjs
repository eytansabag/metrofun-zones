/**
 * The second half of the daily job: every city in one place, `v2/`.
 *
 *   v2/enforcement.json   one fixed address for a server to read once a day
 *   v2/cities.json        the map of every city
 *   v2/manifest.json      version, checks and dates per city
 *
 * `v1/` is not touched. A city whose source failed keeps its last good part.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { readJson, sha256 } from './lib.mjs';

export const CITY_FILES = ['cities.json', 'enforcement.json'];

/** Is this folder whole? Checked before it goes on the site. */
export function checkCities(dir) {
  const manifest = readJson(path.join(dir, 'manifest.json'));
  if (manifest?.schema !== 2) throw new Error('v2 manifest.json: missing');
  for (const name of CITY_FILES) {
    const bytes = fs.readFileSync(path.join(dir, name));
    if (sha256(bytes) !== manifest.files[name]?.sha256) throw new Error(`v2 ${name}: not what its manifest says`);
  }
  const enforcement = readJson(path.join(dir, 'enforcement.json'));
  if (enforcement.version !== manifest.version || enforcement.count !== enforcement.features.length) throw new Error('v2 enforcement.json: its own version or count is wrong');
  return manifest;
}

/** `tlv`: the finished Tel Aviv build, or null when it failed. Returns what status.json says about v2. */
export function publishCities({ root, site, tlv, acceptCounts = false, before = {}, now = new Date() }) {
  const v2 = path.join(site, 'v2');
  const out = path.join(root, 'build-cities');
  fs.rmSync(out, { recursive: true, force: true });
  const args = [path.join(root, 'pipeline', 'build-cities.mjs'), '--out', out, '--save-raw', path.join(root, 'raw')];
  if (tlv) args.push('--tlv', tlv);
  if (fs.existsSync(path.join(v2, 'manifest.json'))) args.push('--previous', v2);
  if (acceptCounts) args.push('--accept-counts');
  if (process.env.SERVER_FROM) args.push('--server-from', process.env.SERVER_FROM);
  const { status } = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit', timeout: 10 * 60_000 });
  const old = before.cities ?? {};
  if (status !== 0 && status !== 3) return { ok: false, version: before.version ?? null, cities: old };

  const manifest = checkCities(out);
  const live = readJson(path.join(v2, 'manifest.json'));
  if (live?.version !== manifest.version) {
    fs.mkdirSync(v2, { recursive: true });
    for (const name of CITY_FILES) fs.copyFileSync(path.join(out, name), path.join(v2, name));
  }
  fs.copyFileSync(path.join(out, 'manifest.json'), path.join(v2, 'manifest.json'));
  checkCities(v2);
  const cities = {};
  for (const c of manifest.cities) {
    if (c.state === 'not-live-yet') continue;
    cities[c.id] = { state: c.state, lastFreshAt: c.state === 'fresh' ? now.toISOString() : old[c.id]?.lastFreshAt ?? null, spots: c.counts?.spots ?? null };
  }
  return { ok: status === 0, version: manifest.version, cities };
}
