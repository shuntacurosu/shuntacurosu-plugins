import assert from 'node:assert/strict';
import { test } from 'node:test';
import { finding, world } from './helpers.mjs';

test('the sandbox may write only to the workspace', t => {
  const run = world(t).prepare([finding(1)]);
  const { policy } = run.command('echo hi');
  assert.deepEqual(policy.filesystem.readwritePaths, [run.worktree]);
});
