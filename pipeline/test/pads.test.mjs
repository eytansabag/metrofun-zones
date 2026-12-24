import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as turf from '@turf/turf';

import { medoidOf, mergeTouchingGroups, spreadOf, touchingPairs } from '../pads.mjs';

const ORIGIN = [34.7743, 32.0847];

const cell = (east, north = 0) => {
  const e = turf.destination(ORIGIN, Math.abs(east), east >= 0 ? 90 : -90, { units: 'meters' });
  return turf.point(turf.destination(e, Math.abs(north), north >= 0 ? 0 : 180, { units: 'meters' }).geometry.coordinates);
};
const OPTS = { mergeM: 18, maxSpreadM: 20 };

test('two single cells whose pins would touch become one pad', () => {
  const { groups, merged } = mergeTouchingGroups([[cell(0)], [cell(15)]], OPTS);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].members.length, 2);
  assert.deepEqual(merged.map((d) => Math.round(d)), [15]);
});

test('pads farther apart than mergeM stay apart', () => {
  const { groups, merged } = mergeTouchingGroups([[cell(0)], [cell(25)]], OPTS);
  assert.equal(groups.length, 2);
  assert.deepEqual(merged, []);
});

test('a merge that would leave a cell beyond maxSpreadM of the pin is refused', () => {
  const wide = [cell(0), cell(0, 22)];
  const { groups } = mergeTouchingGroups([wide, [cell(15)]], OPTS);
  assert.equal(groups.length, 2);
});

test('merges the closest pair first', () => {
  const { groups, merged } = mergeTouchingGroups([[cell(0)], [cell(12)], [cell(40)], [cell(55)]], OPTS);
  assert.equal(groups.length, 2);
  assert.deepEqual(merged.map((d) => Math.round(d)), [12, 15]);
});

test('is the same whatever order the cells of a group come in', () => {
  const one = mergeTouchingGroups([[cell(0), cell(3)], [cell(16)]], OPTS);
  const two = mergeTouchingGroups([[cell(3), cell(0)], [cell(16)]], OPTS);
  assert.deepEqual(one.groups.map((g) => g.medoid.geometry.coordinates), two.groups.map((g) => g.medoid.geometry.coordinates));
});

test('the pin stands on a real cell, and spread is its farthest cell', () => {
  const members = [cell(0), cell(4), cell(9)];
  const medoid = medoidOf(members);
  assert.ok(members.includes(medoid));
  assert.equal(Math.round(spreadOf(members, medoid)), 5);
});

test('touchingPairs lists pads still within mergeM', () => {
  const pad = (id, c) => ({ id, geometry: c.geometry });
  const pairs = touchingPairs([pad('a', cell(0)), pad('b', cell(12)), pad('c', cell(40))], 18);
  assert.deepEqual(pairs.map(([x, y]) => [x, y]), [['a', 'b']]);
});
