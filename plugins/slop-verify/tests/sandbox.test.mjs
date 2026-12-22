import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { finding, verdict, world } from './helpers.mjs';

const drive = path.parse(os.tmpdir()).root;
const windows = { skip: process.platform !== 'win32' && 'only Windows needs the drive' };

test('the sandbox may write only to the workspace', t => {
  const run = world(t).prepare([finding(1)]);
  const { policy } = run.command('echo hi');
  assert.deepEqual(policy.filesystem.readwritePaths, [run.worktree]);
});

test('the sandbox may read the tools, but not the whole drive', t => {
  const run = world(t).prepare([finding(1)]);
  const { readonlyPaths } = run.command('echo hi').policy.filesystem;
  assert.ok(!readonlyPaths.includes(drive));
  assert.ok(readonlyPaths.includes(path.join(drive, 'some-tool')));
  assert.doesNotMatch(run.finish([verdict(1)]).delivery, /system drive/);
});

test('when PowerShell does not start without the drive, the sandbox may read it and the report says so', windows, t => {
  const run = world(t, { needsDrive: true }).prepare([finding(1)]);
  assert.equal(run.sandbox.available, true);
  assert.ok(run.command('echo hi').policy.filesystem.readonlyPaths.includes(drive));
  assert.match(run.prompt(), /system drive/);
  assert.match(run.finish([verdict(1)]).delivery, /^Note: .*system drive/m);
});

test('git looks for the user settings inside the workspace, because the real ones cannot be read', windows, t => {
  const run = world(t).prepare([finding(1)]);
  const home = run.command('git status').process.env.find(e => e.startsWith('HOME=')).slice('HOME='.length);
  assert.ok(home.startsWith(run.worktree + '/'), home);
});

test('a failed command shows its own error, not the drive warning of MXC', t => {
  const note = 'pwsh.exe versions before 7.7 require read-only access to the root drive (C:\\) to start.';
  const { result } = world(t).prepare([finding(1)]).command('exit 1', 'my own error\n' + note + '{"error":{"message":"' + note + '"}}\n');
  assert.equal(result.code, 1);
  assert.equal(result.stderr, 'my own error\n');
});
