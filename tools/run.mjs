#!/usr/bin/env node
/**
 * One run of the daily job: node tools/run.mjs <site folder> [--accept-counts]
 *
 *   1. check pipeline/ is the copy that was synced (PIPELINE_SOURCE.json);
 *   2. start from the live version, so the gates compare against what riders have;
 *   3. fetch the city's layers and build, retrying when the city's server failed;
 *   4. publish, only if every hard gate passed and something changed;
 *   5. put every city together in v2/ (tools/cities.mjs);
 *   6. write v1/status.json either way.
 *
 * Exit 0: healthy (published, or nothing new). 1: a data gate failed, a person
 * should look. 2: the city's server could not be read. 3: a city in
 * v2/ is not fresh. In every failure the last good version stays live.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { publishCities } from './cities.mjs';
import { VERSION_FILES, readJson, sha256, writeJson } from './lib.mjs';
import { publish } from './publish.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WAITS_MIN = [2, 4, 6];

/** The city's server failed (retry), or its data did (do not: it fails the same way every time)? */
export function outcomeOf(code, output) {
  if (code === 0) return { kind: 'ok' };
  if (code !== 1) return { kind: 'source', gates: [] };
  const gates = [...output.matchAll(/^GATE FAIL (\S+)/gm)].map((m) => m[1]);
  const source = gates.length > 0 && gates.every((g) => /^(resolve|complete|fields):/.test(g));
  return { kind: source ? 'source' : 'data', gates };
}

export function assertPipelineIntact(root = ROOT) {
  const { files } = JSON.parse(fs.readFileSync(path.join(root, 'PIPELINE_SOURCE.json'), 'utf8'));
  for (const [name, { sha256: want }] of Object.entries(files)) {
    if (sha256(fs.readFileSync(path.join(root, 'pipeline', name))) !== want) {
      throw new Error(`pipeline/${name} was edited here. Change it in its source and sync (see README).`);
    }
  }
}

const runPipeline = (args) =>
  new Promise((resolve) => {
    let output = '';
    const child = spawn(process.execPath, [path.join(ROOT, 'pipeline', 'fetch-tlv-zones.mjs'), ...args], { cwd: ROOT });
    for (const [from, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
      from.setEncoding('utf8');
      from.on('data', (text) => {
        output += text;
        to.write(text);
      });
    }
    child.on('close', (code) => resolve({ code: code ?? 2, output }));
  });

async function main() {
  const site = path.resolve(process.argv[2] ?? 'site');
  assertPipelineIntact();

  const build = path.join(ROOT, 'build');
  const live = readJson(path.join(site, 'v1', 'manifest.json'));
  fs.rmSync(build, { recursive: true, force: true });
  fs.mkdirSync(build, { recursive: true });
  if (live) for (const name of VERSION_FILES) fs.copyFileSync(path.join(site, 'v1', live.version, name), path.join(build, name));

  const args = ['--out', build, '--enforcement', '--attempts', '6', '--save-raw', path.join(ROOT, 'raw')];
  if (process.argv.includes('--accept-counts')) args.push('--accept-counts');

  let outcome;
  let tries = 0;
  for (;;) {
    tries += 1;
    const { code, output } = await runPipeline(args);
    outcome = outcomeOf(code, output);
    if (outcome.kind !== 'source' || tries > WAITS_MIN.length) break;
    console.log(`The city's server failed (try ${tries}). Waiting ${WAITS_MIN[tries - 1]} min.`);
    await new Promise((r) => setTimeout(r, WAITS_MIN[tries - 1] * 60_000));
  }

  const result = outcome.kind === 'ok' ? publish(build, site) : { changed: false, version: live?.version ?? null };
  const previous = readJson(path.join(site, 'v1', 'status.json'), {});
  let everyCity;
  try {
    everyCity = publishCities({ root: ROOT, site, tlv: outcome.kind === 'ok' ? build : null, acceptCounts: process.argv.includes('--accept-counts'), before: previous.v2 });
  } catch (error) {
    // v1 must never wait for v2.
    console.error(error);
    everyCity = { ...previous.v2, ok: false };
  }
  const checkedAt = new Date().toISOString();
  writeJson(path.join(site, 'v1', 'status.json'), {
    result: outcome.kind === 'ok' ? (result.changed ? 'published' : 'unchanged') : outcome.kind === 'data' ? 'data-gate-failed' : 'source-unavailable',
    checkedAt,
    lastGoodCheckAt: outcome.kind === 'ok' ? checkedAt : previous.lastGoodCheckAt ?? null,
    liveVersion: result.version,
    tries,
    failedGates: outcome.gates ?? [],
    v2: everyCity,
  });
  fs.writeFileSync(path.join(site, '.nojekyll'), '');
  fs.copyFileSync(path.join(ROOT, 'index.html'), path.join(site, 'index.html'));
  console.log(`\n${outcome.kind}: live version ${result.version ?? '(none)'}${result.changed ? ' (new)' : ''}`);
  process.exitCode = outcome.kind === 'ok' ? (everyCity.ok ? 0 : 3) : outcome.kind === 'data' ? 1 : 2;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
