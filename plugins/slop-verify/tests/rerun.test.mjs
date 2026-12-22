import assert from 'node:assert/strict';
import { test } from 'node:test';
import { finding, verdict, world } from './helpers.mjs';

const PROVEN = 'Proven Important (to fix)';
const OPEN = 'Unproven or contract unknown (needs a human decision)';
const NEW = 'Other problems found during verification';
const ids = section => Object.keys(section ?? {}).map(Number);

function verify(t, verdicts, { finish, ...options } = {}) {
  const run = world(t, options).prepare(verdicts.filter(v => v.origin !== 'new').map(v => finding(v.id)));
  if (options.sandbox !== false) run.command('python check_1.py');
  return run.finish(verdicts, finish);
}

test('a proof that fails on the reviewed code and passes with the control is confirmed', t => {
  const done = verify(t, [verdict(1)]);
  assert.equal(done.status, 'ok', JSON.stringify(done.checks));
  assert.match(done.sections[PROVEN][1], /re-run confirmed/);
});

test('a proof that the re-run does not confirm goes to a human, and the run stays ok', t => {
  const cases = {
    'the repro passes on the reviewed code': { repro: 'python slop-exp/other.py' },
    'the control does not help': { control: 'slop-exp/no-help' },
    'no repro': { repro: null },
    'no control': { control: undefined },
    'a control outside slop-exp': { control: '.' },
    'a control that does not exist': { control: 'slop-exp/missing' },
    'a control without a changed copy of a tracked file': { control: 'slop-exp/unrelated' },
    'a repro that does not finish': { repro: 'python slop-exp/slow.py' },
  };
  const done = verify(t, [...Object.values(cases).map((over, i) => verdict(i + 1, over)), verdict(100)], { finish: {
    files: { 'no-help/a.py': 'x = 1 # still\n', 'unrelated/a.py': 'x = 1\n', 'unrelated/b.py': 'y = 1\n' },
    rules: [{ command: 'slow.py', file: 'a.py', failsWhile: 'x = 1', stderr: '__slop_verify_timeout__\n' }],
  } });
  assert.equal(done.status, 'ok', JSON.stringify(done.checks));
  assert.deepEqual(ids(done.sections[OPEN]), Object.keys(cases).map((_, i) => i + 1));
  for (const line of Object.values(done.sections[OPEN])) assert.match(line, /reported as Important, but the re-run did not confirm it: \S/);
  assert.deepEqual(ids(done.sections[PROVEN]), [100]);
});

test('a new problem shows whether the re-run confirmed it', t => {
  const done = verify(t, [verdict(1), verdict(2, { origin: 'new' }), verdict(3, { origin: 'new', repro: null })]);
  assert.match(done.sections[NEW][2], /re-run confirmed/);
  assert.match(done.sections[NEW][3], /did not confirm/);
});

test('only Important needs a proof that can run again', t => {
  const none = { repro: null, control: null };
  const done = verify(t, [verdict(1, { severity: 'Nit', ...none }), verdict(2, { severity: 'Important-env', proof: 'L2', harm: 'unproven', env_blocked: true, ...none })]);
  assert.equal(done.status, 'ok', JSON.stringify(done.checks));
  assert.doesNotMatch(done.delivery, /re-run/);
});

test('finish goes on where the last call stopped until every proof ran again', t => {
  const done = verify(t, [1, 2, 3].map(id => verdict(id)), { finish: { args: ['--rerun-ms', '0'] } });
  assert.equal(done.calls, 3);
  assert.equal(done.status, 'ok', JSON.stringify(done.checks));
  assert.deepEqual(ids(done.sections[PROVEN]), [1, 2, 3]);
});

test('a verifier that did not finish proves nothing', t => {
  const done = verify(t, [verdict(1)], { finish: { args: ['--agent-status', 'stopped'] } });
  assert.equal(done.sections[PROVEN], undefined);
  assert.match(done.sections[OPEN][1], /did not confirm/);
});

test('without a sandbox nothing runs again, and the report says so', t => {
  const done = verify(t, [verdict(1)], { sandbox: false });
  assert.deepEqual(ids(done.sections[PROVEN]), [1]);
  assert.match(done.delivery, /^Note: .*not run again.*sandbox/m);
});
