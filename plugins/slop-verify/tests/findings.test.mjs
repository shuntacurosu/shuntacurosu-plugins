import assert from 'node:assert/strict';
import { test } from 'node:test';
import { finding, world } from './helpers.mjs';

test('prepare accepts an array or an object that holds it, bare or in a code block', t => {
  const w = world(t);
  const list = [finding(1), finding(2)];
  const block = v => 'Review done.\n\n```json\n' + JSON.stringify(v, null, 2) + '\n```\n';
  for (const input of [JSON.stringify(list), JSON.stringify({ findings: list }), block(list), block({ findings: list })]) {
    assert.deepEqual(w.prepare(input).findings(), list);
  }
});

test('prepare refuses an input without findings', t => {
  const run = world(t).prepare('No problems found.');
  assert.equal(run.status, 'failed');
  assert.match(run.error, /no findings array/);
});

test('every finding gets a unique whole-number id, and new problems start after the last one', t => {
  const w = world(t);
  for (const [given, expected, next] of [
    [[5, 9], [5, 9], 10],
    [[1, 1], [1, 2], 3],
    [['a', 'b'], [1, 2], 3],
    [[1.5, 2], [1, 2], 3],
    [[undefined, undefined], [1, 2], 3],
  ]) {
    const run = w.prepare(given.map(id => finding(id)));
    assert.deepEqual(run.findings().map(f => f.id), expected);
    assert.ok(run.findings().every(f => Object.keys(f)[0] === 'id'));
    assert.match(run.prompt(), new RegExp('ids starting at ' + next + ','));
  }
});
