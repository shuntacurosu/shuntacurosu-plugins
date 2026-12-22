import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { finding, verdict, world } from './helpers.mjs';

const PROVEN = 'Proven Important (to fix)';
const NEW = 'Other problems found during verification';
const MISSING = 'Not verified (no verdict)';
const ids = section => Object.keys(section ?? {}).map(Number);
const at = (id, file, line) => finding(id, { file, line });

// Two verifiers: findings 1 and 2, then 3 and 4.
function pair(t, options) {
  const run = world(t, options).prepare([1, 2, 3, 4].map(id => at(id, 'a.py', id)), ['--parallel', '2', '--per-verifier', '2']);
  if (options?.sandbox !== false) for (const p of run.parts) p.command('python check_1.py');
  return run;
}

test('findings near each other go to the same verifier, and each verifier has its own copy', t => {
  const run = world(t).prepare([at(1, 'b.py', 9), at(2, 'a.py', 50), at(3, 'b.py', 1), at(4, 'a.py', 2)], ['--parallel', '2', '--per-verifier', '2']);
  assert.deepEqual(run.parts.map(p => p.findings().map(f => f.id)), [[4, 2], [3, 1]]);
  assert.equal(new Set(run.parts.map(p => p.worktree)).size, 2);
  for (const p of run.parts) assert.deepEqual(p.command('echo hi').policy.filesystem.readwritePaths, [p.worktree]);
});

test('few findings need few verifiers, and many findings are shared out up to the limit', t => {
  const count = (n, ...args) => world(t).prepare(Array.from({ length: n }, (_, i) => finding(i + 1)), args).parts.map(p => p.findings().length);
  assert.deepEqual(count(4, '--parallel', '6'), [4]);
  assert.deepEqual(count(9, '--parallel', '6'), [3, 3, 3]);
  assert.deepEqual(count(23, '--parallel', '2'), [12, 11]);
});

test('each verifier knows what the others check and uses its own ids for new problems', t => {
  const [first, second] = pair(t).parts.map(p => p.prompt());
  assert.match(first, /#3 a\.py:3/);
  assert.doesNotMatch(first, /#2 a\.py:2/);
  assert.match(second, /#2 a\.py:2/);
  const next = text => Number(/ids starting at (\d+)/.exec(text)[1]);
  assert.ok(next(first) > 4 && next(second) >= next(first) + 50);
});

test('one report holds the verdicts of all verifiers', t => {
  const run = pair(t);
  run.parts[0].write([verdict(1), verdict(2, { severity: 'Nit' }), verdict(5, { origin: 'new' })]);
  run.parts[1].write([verdict(3), verdict(4, { control: 'slop-exp/missing' })]);
  const done = run.finish();
  assert.equal(done.status, 'ok', JSON.stringify(done.checks));
  assert.deepEqual(ids(done.sections[PROVEN]), [1, 3]);
  assert.deepEqual(ids(done.sections[NEW]), [5]);
  assert.match(done.delivery, /confirmed 3 of 4/);
  assert.ok(run.parts.every(p => !fs.existsSync(p.worktree)));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(run.out, 'verdicts.json'), 'utf8')).map(v => v.id), [1, 2, 5, 3, 4]);
});

test('when one verifier stops, the results of the other still count and the rest is listed as not verified', t => {
  const run = pair(t);
  run.parts[0].write([verdict(1), verdict(2)]);
  const done = run.finish(undefined, { args: ['--agents', 'completed,stopped'] });
  assert.equal(done.status, 'invalid');
  assert.deepEqual(ids(done.sections[PROVEN]), [1, 2]);
  assert.deepEqual(ids(done.sections[MISSING]), [3, 4]);
  assert.match(done.sections[MISSING][3], /a\.py:3.*Finding 3/);
  assert.match(done.delivery, /^Note: .*verifier 2.*did not finish/im);
  assert.ok(!fs.existsSync(run.parts[0].worktree) && fs.existsSync(run.parts[1].worktree));
});

test('one verifier that changes the code does not spoil the proofs of the other', t => {
  const run = pair(t);
  for (const [i, p] of run.parts.entries()) p.write([verdict(2 * i + 1), verdict(2 * i + 2)]);
  fs.writeFileSync(path.join(run.parts[1].worktree, 'a.py'), 'x = 3\n');
  const done = run.finish();
  assert.equal(done.status, 'invalid');
  assert.deepEqual(ids(done.sections[PROVEN]), [1, 2]);
});

test('an id that two verifiers use is invalid', t => {
  const run = pair(t);
  run.parts[0].write([verdict(1), verdict(2)]);
  run.parts[1].write([verdict(3), verdict(4), verdict(1, { origin: 'new' })]);
  assert.equal(run.finish().status, 'invalid');
});

test('when no verifier gives a verdict, the findings are delivered unverified', t => {
  const done = pair(t).finish(undefined, { args: ['--agents', 'failed,stopped'] });
  assert.equal(done.status, 'failed');
  assert.match(done.delivery, /did not finish[\s\S]*unverified[\s\S]*"id": 4/);
});
