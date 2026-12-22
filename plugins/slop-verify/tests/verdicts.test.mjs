import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { finding, verdict, world } from './helpers.mjs';

const PROVEN = 'Proven Important (to fix)';
const ENV = 'Important (harm unproven, execution environment; to fix; state that the harm is unproven)';
const OPEN = 'Unproven or contract unknown (needs a human decision)';
const NIT = 'Nit (may be skipped)';
const NEW = 'Other problems found during verification';
const env = { severity: 'Important-env', proof: 'L2', harm: 'unproven', env_blocked: true };
const ids = section => Object.keys(section ?? {}).map(Number);

function verify(t, verdicts, { commands = true } = {}) {
  const review = [...new Set(verdicts.filter(v => v.origin !== 'new').map(v => v.id))];
  const run = world(t).prepare(review.map(id => finding(id)));
  if (commands) run.command('python check_1.py');
  return run.finish(verdicts);
}

test('findings that pytest fixed arrive as proven, next to an environment, a contract and a nit case', t => {
  const cases = JSON.parse(fs.readFileSync(new URL('fixtures/pytest-prs.json', import.meta.url), 'utf8'));
  const run = world(t).prepare(cases.map(c => c.finding));
  run.command('python check_1.py');
  const done = run.finish(cases.map(c => ({ ...c.verdict, repro: 'python slop-exp/repro.py', control: 'slop-exp/control' })));
  assert.equal(done.status, 'ok', JSON.stringify(done.checks));
  const expected = {};
  for (const c of cases) (expected[c.section] ??= []).push(c.verdict.id);
  assert.deepEqual(Object.fromEntries(Object.entries(done.sections).map(([title, items]) => [title, ids(items)])), expected);
});

test('an Important verdict without its proof is invalid and goes to a human', t => {
  const broken = [
    { proof: 'L0', event: 'not_reproduced', harm: 'none' },
    { proof: 'L2' }, { event: 'not_reproduced' }, { event: 'unproven' }, { harm: 'none' }, { harm: 'unproven' }, { contract_unknown: true },
    { ...env, proof: 'L0' }, { ...env, proof: 'L3' }, { ...env, harm: 'none' }, { ...env, env_blocked: false }, { ...env, contract_unknown: true },
  ].map((over, i) => verdict(i + 1, over));
  const good = [verdict(101), verdict(102, { harm: 'conditional' }), verdict(103, env), verdict(104, { ...env, proof: 'L1', event: 'unproven' })];
  const done = verify(t, [...broken, ...good]);
  assert.equal(done.status, 'invalid');
  assert.deepEqual(ids(done.sections[PROVEN]), [101, 102]);
  assert.deepEqual(ids(done.sections[ENV]), [103, 104]);
  assert.deepEqual(ids(done.sections[OPEN]), broken.map(v => v.id));
  for (const v of broken) {
    assert.match(done.sections[OPEN][v.id], new RegExp('reported as ' + v.severity + '\\b.*not support'));
    assert.ok(done.checks.verdictProblems.some(p => p.startsWith('id ' + v.id + ':')), 'no problem reported for id ' + v.id);
  }
});

test('a review verdict with an unknown severity is not dropped', t => {
  const done = verify(t, [verdict(1, { severity: 'Critical' }), verdict(2, { severity: undefined }), verdict(3)]);
  assert.equal(done.status, 'invalid');
  assert.deepEqual(ids(done.sections[OPEN]), [1, 2]);
  assert.match(done.sections[OPEN][1], /Critical/);
  assert.deepEqual(ids(done.sections[PROVEN]), [3]);
});

test('a new problem stays in its own section and says when its proof falls short', t => {
  const done = verify(t, [verdict(1), verdict(2, { origin: 'new', proof: 'L1' }), verdict(3, { origin: 'new' })]);
  assert.equal(done.status, 'invalid');
  assert.deepEqual(ids(done.sections[NEW]), [2, 3]);
  assert.match(done.sections[NEW][2], /not support/);
  assert.doesNotMatch(done.sections[NEW][3], /not support/);
});

test('duplicate ids and empty locations or notes are invalid', t => {
  for (const [name, verdicts] of Object.entries({
    'the same id twice in the review': [verdict(1), verdict(1)],
    'a new problem that reuses a review id': [verdict(1), verdict(1, { origin: 'new' })],
    'no location': [verdict(1, { location: undefined })],
    'a blank location': [verdict(1, { location: ' ' })],
    'no note': [verdict(1, { note: undefined })],
    'a note that is not text': [verdict(1, { note: 7 })],
  })) assert.equal(verify(t, verdicts).status, 'invalid', name);
});

test('a proof by running needs at least one recorded command', t => {
  const nothingRan = verify(t, [verdict(1), verdict(2, env), verdict(3, { ...env, proof: 'L1' })], { commands: false });
  assert.equal(nothingRan.status, 'invalid');
  assert.equal(nothingRan.sections[PROVEN], undefined);
  assert.deepEqual(ids(nothingRan.sections[OPEN]), [1, 2]);
  assert.deepEqual(ids(nothingRan.sections[ENV]), [3]);

  const onlyRead = verify(t, [verdict(1, { ...env, proof: 'L1' }), verdict(2, { severity: 'Nit', proof: 'L1', harm: 'none' })], { commands: false });
  assert.equal(onlyRead.status, 'ok', JSON.stringify(onlyRead.checks));
  assert.deepEqual(ids(onlyRead.sections[NIT]), [2]);
});
