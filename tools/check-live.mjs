#!/usr/bin/env node
/**
 * node tools/check-live.mjs <base url> <site folder>
 * Reads the public address the way a phone does, and checks it serves exactly
 * the version just written: the pointer, then every file's size and sha256.
 * GitHub Pages takes a minute or two to catch up, so it waits up to 8.
 */
import path from 'node:path';

import { VERSION_FILES, readJson, sha256 } from './lib.mjs';

const [base, site] = process.argv.slice(2);
const want = readJson(path.join(site, 'v1', 'manifest.json'));
const wantStatus = readJson(path.join(site, 'v1', 'status.json'));
const get = async (name) => {
  const res = await fetch(`${base}/v1/${name}?t=${Date.now()}`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
};
const check = async () => {
  const pointer = JSON.parse(await get('manifest.json'));
  if (pointer.version !== want.version) throw new Error(`the site serves ${pointer.version}, not ${want.version}`);
  const status = JSON.parse(await get('status.json'));
  if (status.checkedAt !== wantStatus.checkedAt) throw new Error(`the site has not deployed this run yet (${status.checkedAt})`);
  for (const name of VERSION_FILES) {
    const bytes = await get(`${want.version}/${name}`);
    if (bytes.length !== pointer.files[name].bytes || sha256(bytes) !== pointer.files[name].sha256) throw new Error(`${name}: not what the pointer says`);
  }
};
const until = Date.now() + 8 * 60_000;
for (;;) {
  try {
    await check();
    console.log(`Live: ${base}/v1/manifest.json serves ${want.version}, all ${VERSION_FILES.length} files match.`);
    break;
  } catch (error) {
    if (Date.now() > until) {
      console.error(`Not live: ${error.message}`);
      process.exit(1);
    }
    console.log(`Waiting: ${error.message}`);
    await new Promise((r) => setTimeout(r, 20_000));
  }
}
