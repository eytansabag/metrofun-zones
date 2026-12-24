#!/usr/bin/env node
/**
 * node tools/sync-from-source.mjs <path to the private app repo>
 *
 * Refreshes pipeline/ from its source of truth (`scripts/zones` there). This
 * repo is public, and the comments are working notes, so none are copied; the
 * reasoning lives with the source.
 * ⚠️ ONLY COMMENTS MAY CHANGE: each script's syntax tree must be identical
 * before and after, or nothing is written.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse } from '@babel/parser';

import { sha256, writeJson } from './lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = path.resolve(process.argv[2] ?? '');
const from = path.join(app, 'scripts', 'zones');
const names = JSON.parse(fs.readFileSync(path.join(app, 'scripts', 'zones-public-names.json'), 'utf8')).map(([re, flags, to]) => [new RegExp(re, flags), to]);
/** Not copied: the private README, and two tools that only make sense beside the app. */
const SKIP = new Set(['README.md', 'pull-published.mjs', 'vendor-production-zones.mjs']);

const DROP = new Set(['start', 'end', 'loc', 'range', 'extra', 'comments', 'leadingComments', 'trailingComments', 'innerComments', 'errors']);
const tree = (code) => JSON.stringify(parse(code, { sourceType: 'module' }).program, (key, value) => (DROP.has(key) ? undefined : value));

/** Every comment goes, and the blank lines it leaves. Then the names table, as a second net for strings. */
const clean = (text) => {
  let out = text;
  for (const c of [...parse(text, { sourceType: 'module' }).comments].reverse()) out = out.slice(0, c.start) + out.slice(c.end);
  for (const [re, to] of names) out = out.replace(re, to);
  return `${out.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').replace(/([{[(]\n)\n+/g, '$1').trimStart()}`;
};

const files = {};
const out = new Map();
for (const name of execFileSync('git', ['-C', app, 'ls-files', 'scripts/zones'], { encoding: 'utf8' }).trim().split('\n').map((f) => path.relative('scripts/zones', f))) {
  if (SKIP.has(name)) continue;
  const source = fs.readFileSync(path.join(from, name), 'utf8');
  let copy = source;
  if (name.endsWith('.mjs')) {
    copy = clean(source);
    if (tree(copy) !== tree(source)) throw new Error(`${name}: cleaning the comments changed the code`);
  } else if (name === 'production-parking-limits.json') {
    // The pipeline reads only these; where the copy came from stays private.
    const { fetchedAt, sha256: hash, districtMinM2, counts, districts, small } = JSON.parse(source);
    copy = `${JSON.stringify({ fetchedAt, sha256: hash, districtMinM2, counts, districts, small })}\n`;
  }
  out.set(name, copy);
  files[name] = { sha256: sha256(copy), sourceSha256: sha256(source) };
}
fs.rmSync(path.join(ROOT, 'pipeline'), { recursive: true, force: true });
for (const [name, copy] of out) {
  const target = path.join(ROOT, 'pipeline', name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, copy);
}
const commit = execFileSync('git', ['-C', app, 'log', '-1', '--format=%H', '--', 'scripts/zones'], { encoding: 'utf8' }).trim();
writeJson(path.join(ROOT, 'PIPELINE_SOURCE.json'), { sourceCommit: commit, files });
console.log(`pipeline/ is now ${commit.slice(0, 9)} (${out.size} files)`);
