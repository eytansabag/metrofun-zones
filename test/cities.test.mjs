import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { checkCities } from '../tools/cities.mjs';
import { sha256 } from '../tools/lib.mjs';

const make = (enforcement) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-'));
  const files = { 'cities.json': '{"cities":[]}', 'enforcement.json': JSON.stringify(enforcement) };
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ schema: 2, version: 'v', files: Object.fromEntries(Object.entries(files).map(([n, t]) => [n, { sha256: sha256(t) }])) }));
  return dir;
};

test('a whole v2 folder passes; a cut file or a wrong count never goes online', () => {
  checkCities(make({ version: 'v', count: 1, features: [{}] }));
  assert.throws(() => checkCities(make({ version: 'v', count: 2, features: [{}] })), /count/);
  const cut = make({ version: 'v', count: 1, features: [{}] });
  fs.truncateSync(path.join(cut, 'enforcement.json'), 5);
  assert.throws(() => checkCities(cut), /not what its manifest says/);
});
