#!/usr/bin/env node
/**
 * node tools/publish.mjs <build folder> <site folder>
 *
 * Puts a finished build on the site: the version's files first, then the
 * pointer. A version's files are never changed once they are there. The site
 * is committed as one unit, so nobody can read half a version.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { KEEP_VERSIONS, SCHEMA, VERSION_FILES, checkBuild, importDate, readJson, sha256, writeJson } from './lib.mjs';

export function publish(build, site, now = new Date()) {
  const manifest = checkBuild(build);
  const { version } = manifest;
  const v1 = path.join(site, 'v1');
  const live = readJson(path.join(v1, 'manifest.json'));
  if (live?.version === version) return { changed: false, version };

  const dir = path.join(v1, version);
  fs.mkdirSync(dir, { recursive: true });
  const files = {};
  for (const name of VERSION_FILES) {
    const target = path.join(dir, name);
    if (!fs.existsSync(target)) fs.copyFileSync(path.join(build, name), target);
    const bytes = fs.readFileSync(target);
    files[name] = { bytes: bytes.length, sha256: sha256(bytes) };
  }
  checkBuild(dir);

  const publishedAt = now.toISOString();
  const sourceImportDate = importDate(manifest);
  const history = readJson(path.join(v1, 'versions.json'), { versions: [] }).versions.filter((v) => v.version !== version);
  const versions = [{ version, publishedAt, sourceImportDate }, ...history];
  for (const old of versions.slice(KEEP_VERSIONS)) fs.rmSync(path.join(v1, old.version), { recursive: true, force: true });
  writeJson(path.join(v1, 'versions.json'), { schema: SCHEMA, versions: versions.slice(0, KEEP_VERSIONS) });

  writeJson(path.join(v1, 'manifest.json'), {
    schema: SCHEMA,
    version,
    previousVersion: live?.version ?? null,
    generatedAt: manifest.generatedAt,
    publishedAt,
    sourceImportDate,
    credit: manifest.source?.credit ?? null,
    counts: manifest.counts,
    enforcement: manifest.enforcement,
    files,
  });
  return { changed: true, version, previous: live?.version ?? null };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [build, site] = process.argv.slice(2);
  if (!build || !site) {
    console.error('usage: node tools/publish.mjs <build folder> <site folder>');
    process.exit(2);
  }
  console.log(JSON.stringify(publish(build, site)));
}
