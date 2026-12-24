import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const SCHEMA = 1;
export const KEEP_VERSIONS = 30;
/** What a version is made of. The first four are the map; the last is for a server that enforces the rules. */
export const DATA_FILES = ['tlv-zones.json', 'tlv-pads.json', 'tlv-zone-points.json', 'tlv-enforcement.json'];
export const VERSION_FILES = ['manifest.json', ...DATA_FILES];
export const VERSION = /^[0-9a-f]{16}$/;

export const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
export const readJson = (file, fallback = null) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
};
export const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
};

/**
 * Is this folder a whole, healthy build? Recomputes the version from the data
 * files themselves, so a truncated or hand-edited file can never be published.
 */
export function checkBuild(dir) {
  const manifest = readJson(path.join(dir, 'manifest.json'));
  if (!manifest || !VERSION.test(manifest.version ?? '')) throw new Error('manifest.json: missing, or no valid version');
  const texts = DATA_FILES.map((name) => fs.readFileSync(path.join(dir, name), 'utf8'));
  const version = sha256(texts.join('\n')).slice(0, 16);
  if (version !== manifest.version) throw new Error(`the data files hash to ${version}, the manifest says ${manifest.version}`);
  const failed = (manifest.gates ?? []).filter((g) => !g.ok && !g.soft).map((g) => g.name);
  if (!manifest.gates?.length || failed.length) throw new Error(`hard gates missing or failed: ${failed.join(', ')}`);
  return manifest;
}

/** The day the city loaded the data this was built from, `YYYY-MM-DD`, from the layers' `date_import` (`DD/MM/YYYY …`). */
export function importDate(manifest) {
  const days = Object.values(manifest.source?.layers ?? {})
    .map((l) => /^(\d{2})\/(\d{2})\/(\d{4})/.exec(String(l.date_import ?? '')))
    .filter(Boolean)
    .map(([, d, m, y]) => `${y}-${m}-${d}`)
    .sort();
  return days.at(-1) ?? null;
}
