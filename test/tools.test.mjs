import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { DATA_FILES, VERSION_FILES, checkBuild, importDate, readJson, sha256 } from '../tools/lib.mjs';
import { publish } from '../tools/publish.mjs';
import { assertPipelineIntact, outcomeOf } from '../tools/run.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'zones-'));
function build(seed, gates = [{ name: 'a', ok: true }]) {
  const dir = tmp();
  const texts = DATA_FILES.map((name) => `${name} ${seed}\n`);
  DATA_FILES.forEach((name, i) => fs.writeFileSync(path.join(dir, name), texts[i]));
  const version = sha256(texts.join('\n')).slice(0, 16);
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ version, gates, generatedAt: 'x', source: { layers: { a: { date_import: '24/12/2026 01:35' }, b: { date_import: '03/12/2026' } } } }));
  return { dir, version };
}

test('publishes the version’s files, then a pointer that describes them exactly', () => {
  const site = tmp();
  const { dir, version } = build('one');
  assert.deepEqual(publish(dir, site), { changed: true, version, previous: null });
  const pointer = readJson(path.join(site, 'v1', 'manifest.json'));
  assert.equal(pointer.schema, 1);
  assert.equal(pointer.sourceImportDate, '2026-12-24');
  for (const name of VERSION_FILES) {
    const bytes = fs.readFileSync(path.join(site, 'v1', version, name));
    assert.deepEqual(pointer.files[name], { bytes: bytes.length, sha256: sha256(bytes) });
  }
});

test('the same version again changes nothing', () => {
  const site = tmp();
  const { dir } = build('one');
  publish(dir, site);
  const before = fs.readFileSync(path.join(site, 'v1', 'manifest.json'), 'utf8');
  assert.equal(publish(dir, site).changed, false);
  assert.equal(fs.readFileSync(path.join(site, 'v1', 'manifest.json'), 'utf8'), before);
});

test('keeps 30 versions, newest first, and removes the files of older ones', () => {
  const site = tmp();
  const made = Array.from({ length: 32 }, (_, i) => build(`n${i}`));
  for (const b of made) publish(b.dir, site);
  const { versions } = readJson(path.join(site, 'v1', 'versions.json'));
  assert.equal(versions.length, 30);
  assert.equal(versions[0].version, made[31].version);
  assert.equal(fs.existsSync(path.join(site, 'v1', made[0].version)), false);
  assert.equal(fs.existsSync(path.join(site, 'v1', made[2].version)), true);
});

test('refuses an edited file and a failed gate', () => {
  const edited = build('one');
  fs.appendFileSync(path.join(edited.dir, 'tlv-pads.json'), ' ');
  assert.throws(() => checkBuild(edited.dir), /hash to/);
  assert.throws(() => checkBuild(build('two', [{ name: 'out:pads', ok: false }]).dir), /out:pads/);
  assert.doesNotThrow(() => checkBuild(build('three', [{ name: 'a', ok: true }, { name: 'soft:x', ok: false, soft: true }]).dir));
});

test('retries the city’s failures, not its data', () => {
  assert.equal(outcomeOf(0, '').kind, 'ok');
  assert.equal(outcomeOf(2, 'crashed').kind, 'source');
  assert.equal(outcomeOf(1, 'GATE FAIL complete:cells {}\nGATE FAIL resolve:rides {}').kind, 'source');
  assert.equal(outcomeOf(1, 'GATE FAIL complete:cells {}\nGATE FAIL out:noPadInRed []').kind, 'data');
});

test('import date is the newest layer’s', () => assert.equal(importDate({ source: { layers: {} } }), null));
test('pipeline/ is the synced copy, unedited', () => assert.doesNotThrow(() => assertPipelineIntact()));
