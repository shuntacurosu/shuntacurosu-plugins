import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS = fileURLToPath(new URL('../scripts/', import.meta.url));

// Stands in for @microsoft/mxc-sdk. It records what it is asked to run and starts nothing: on Linux
// the wrapper script runs `kill -KILL -1`, which outside a sandbox kills every process of the user.
const STUB_SDK = `import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const drive = path.parse(os.tmpdir()).root;
const here = name => new URL(name, import.meta.url);
export const getPlatformSupport = () => ({ isSupported: !fs.existsSync(here('unsupported')), reason: 'stub', availableMethods: ['stub'] });
// The first rule in slop-exp/stub.json whose text is in the command decides how the command ends.
function rule(config) {
  const file = path.join(config.process.cwd, 'slop-exp', 'stub.json');
  if (!fs.existsSync(file)) return {};
  const script = /[^'"\\s]+(?<!\\.run)\\.(?:ps1|sh)(?=['"])/.exec(config.process.commandLine)[0];
  const command = fs.readFileSync(script, 'utf8');
  const found = JSON.parse(fs.readFileSync(file, 'utf8')).find(r => command.includes(r.command)) ?? {};
  const fails = found.failsWhile && fs.readFileSync(path.join(config.process.cwd, found.file), 'utf8').includes(found.failsWhile);
  return { code: fails ? 1 : 0, stderr: found.stderr };
}
export const getAvailableToolsPolicy = () => ({ readonlyPaths: [drive, path.join(drive, 'some-tool')] });
export const getTemporaryFilesPolicy = () => ({ readonlyPaths: [], readwritePaths: [os.tmpdir()] });
export const createConfigFromPolicy = policy => ({ policy, process: {} });
export function spawnSandboxFromConfig(config) {
  fs.appendFileSync(here('configs.jsonl'), JSON.stringify(config) + '\\n');
  const refused = fs.existsSync(here('needs-drive')) && !config.policy.filesystem.readonlyPaths.includes(drive);
  const ruled = rule(config);
  const stderr = ruled.stderr ?? (fs.existsSync(here('stderr')) ? fs.readFileSync(here('stderr'), 'utf8') : '');
  const code = ruled.code ?? (refused || stderr ? 1 : 0);
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {} });
  setImmediate(() => { child.stderr.emit('data', stderr); child.emit('exit', code, null); child.emit('close', code, null); });
  return child;
}
`;

function cli(script, args, input = '') {
  const r = spawnSync(process.execPath, [path.join(SCRIPTS, script), ...args], { encoding: 'utf8', windowsHide: true, input });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

function sections(delivery) {
  const found = {};
  let items;
  for (const line of delivery.split('\n')) {
    if (line.startsWith('## ')) items = found[line.slice(3)] = {};
    const item = /^- #(\S+) /.exec(line);
    if (item) items[item[1]] = line;
  }
  return found;
}

export const verdict = (id, over = {}) => ({
  id, origin: 'review', location: 'a.py:1', event: 'reproduced', harm: 'yes', proof: 'L3', env_blocked: false,
  contract_unknown: false, severity: 'Important', reported_severity: 'important', note: 'check_1.py shows it',
  repro: 'python slop-exp/repro.py', control: 'slop-exp/control', ...over,
});

export const finding = (id, over = {}) => ({ id, file: 'a.py', line: 1, summary: 'Finding ' + id + '.', severity: 'important', ...over });

export function world(t, { needsDrive = false, sandbox = true } = {}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'slop-verify-test-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const repo = path.join(dir, 'repo');
  const workRoot = path.join(dir, 'work');
  const sdk = path.join(workRoot, 'mxc-sdk', 'node_modules', '@microsoft', 'mxc-sdk');
  fs.mkdirSync(repo);
  fs.mkdirSync(path.join(sdk, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(sdk, 'package.json'), '{"name":"@microsoft/mxc-sdk","type":"module"}');
  fs.writeFileSync(path.join(sdk, 'dist', 'index.js'), STUB_SDK);
  if (needsDrive) fs.writeFileSync(path.join(sdk, 'dist', 'needs-drive'), '');
  if (!sandbox) fs.writeFileSync(path.join(sdk, 'dist', 'unsupported'), '');
  fs.writeFileSync(path.join(repo, 'a.py'), 'x = 1\n');
  for (const args of [['init', '-q'], ['add', '-A'],
    ['-c', 'user.name=test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'start']]) {
    const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true });
    assert.equal(r.status, 0, r.stderr);
  }

  return {
    // One verifier unless a test asks for more.
    prepare(findings, args = ['--parallel', '1']) {
      const input = path.join(dir, 'input.txt');
      fs.writeFileSync(input, typeof findings === 'string' ? findings : JSON.stringify(findings));
      const run = cli('verify-findings.mjs', ['prepare', '--repo', repo, '--findings', input, '--scope', 'test', '--work-root', workRoot, ...args]);
      const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');
      const put = (part, name, text) => {
        const file = path.join(part.worktree, 'slop-exp', name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
      };
      const parts = (run.parts ?? []).map(part => ({
        ...part,
        prompt: () => read(part.out, 'prompt.md'),
        findings: () => JSON.parse(/# Target findings[\s\S]*?```json\n([\s\S]*?)\n```/.exec(read(part.out, 'prompt.md').replaceAll('\r\n', '\n'))[1]),
        command(text, stderr = '') {
          fs.writeFileSync(path.join(sdk, 'dist', 'stderr'), stderr);
          const result = cli('sandbox-exec.mjs', ['--spec', path.join(part.out, 'sandbox.json'), '--log', path.join(part.out, 'raw', 'commands.jsonl')], text);
          const config = JSON.parse(read(path.join(sdk, 'dist'), 'configs.jsonl').trim().split('\n').pop());
          return { ...config, result };
        },
        // repro.py fails while a.py says x = 1. The control says x = 2.
        write(verdicts, { files = {}, rules = [] } = {}) {
          for (const [name, text] of Object.entries({ 'verdicts.json': JSON.stringify(verdicts), 'control/a.py': 'x = 2\n', ...files,
            'stub.json': JSON.stringify([...rules, { command: 'repro.py', file: 'a.py', failsWhile: 'x = 1' }]) })) put(part, name, text);
        },
      }));
      return {
        ...run,
        ...parts[0],
        out: run.out,
        parts,
        findings: () => JSON.parse(read(run.out, 'findings.json')),
        finish(verdicts, { args = [], ...work } = {}) {
          if (verdicts) parts[0].write(verdicts, work);
          let done, calls = 0;
          do { done = cli('verify-findings.mjs', ['finish', '--out', run.out, ...args]); calls++; } while (done.status === 'rerunning' && calls < 20);
          const delivery = read(run.out, 'delivery.md');
          return { ...done, calls, delivery, sections: sections(delivery) };
        },
      };
    },
  };
}
