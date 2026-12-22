#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFindings } from './parse-findings.mjs';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');
const slash = p => p.replace(/\\/g, '/');
const WIN = process.platform === 'win32';

function parseArgs(argv) {
  const a = {};
  const flags = new Set();
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!k.startsWith('--')) throw new Error('unexpected argument: ' + k);
    const name = k.slice(2);
    if (flags.has(name)) { a[name] = true; continue; }
    const v = argv[++i];
    if (v === undefined) throw new Error('missing value for ' + k);
    a[name] = v;
  }
  for (const req of ['repo', 'findings', 'scope', 'work-root']) if (!a[req]) throw new Error('--' + req + ' is required');
  return a;
}

function git(cwd, args, opts = {}) {
  const r = spawnSync('git', ['-C', cwd, ...args], {
    windowsHide: true, encoding: 'utf8', maxBuffer: 1 << 28, env: { ...process.env, ...(opts.env || {}) },
  });
  if (opts.allowFail) return r;
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed (' + r.status + '): ' + r.stderr);
  return r.stdout.trim();
}

function withIds(findings) {
  const haveIds = findings.every(f => Number.isInteger(f.id)) && new Set(findings.map(f => f.id)).size === findings.length;
  return haveIds ? findings : findings.map(({ id, ...f }, i) => ({ id: i + 1, ...f }));
}

function snapshotTree(repo) {
  const gitDir = git(repo, ['rev-parse', '--absolute-git-dir']);
  const idx = path.join(gitDir, 'slop-verify-index-' + process.pid + '-' + Math.random().toString(16).slice(2, 6));
  const env = { GIT_INDEX_FILE: idx };
  try {
    git(repo, ['read-tree', 'HEAD'], { env });
    git(repo, ['add', '-A'], { env });
    return git(repo, ['write-tree'], { env });
  } finally {
    fs.rmSync(idx, { force: true });
  }
}

function snapshotCommit(repo) {
  const tree = snapshotTree(repo);
  const who = { GIT_AUTHOR_NAME: 'slop-verify', GIT_AUTHOR_EMAIL: 'slop-verify@localhost',
    GIT_COMMITTER_NAME: 'slop-verify', GIT_COMMITTER_EMAIL: 'slop-verify@localhost' };
  return git(repo, ['commit-tree', tree, '-p', 'HEAD', '-m', 'slop-verify snapshot'], { env: who });
}

function originalState(repo) {
  const ref = git(repo, ['symbolic-ref', '-q', 'HEAD'], { allowFail: true });
  return { head: git(repo, ['rev-parse', 'HEAD']), ref: ref.status === 0 ? ref.stdout.trim() : null, tree: snapshotTree(repo) };
}

function compareOriginal(repo, before) {
  const after = originalState(repo);
  const changed = before.tree === after.tree ? []
    : git(repo, ['diff-tree', '-r', '--name-only', before.tree, after.tree]).split('\n').filter(Boolean);
  const headMoved = before.head !== after.head;
  const refChanged = before.ref !== after.ref;
  return { unchanged: !headMoved && !refChanged && changed.length === 0, headMoved, refChanged, changed: changed.slice(0, 50), after };
}

function repoSetup(repo) {
  const cfgPath = path.join(repo, '.claude', 'slop-verify.json');
  const cfg = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : {};
  const venv = ['.venv/Scripts/python.exe', '.venv/bin/python'].map(p => path.join(repo, p)).find(p => fs.existsSync(p));
  const python = cfg.python ? slash(path.resolve(repo, cfg.python)) : venv ? slash(venv) : null;
  const pythonpath = cfg.pythonpath ?? (fs.existsSync(path.join(repo, 'src')) ? 'src' : '.');
  const ignoredPy = () => git(repo, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '--', pythonpath])
    .split('\n').map(s => s.trim()).filter(f => f.endsWith('.py'));
  return {
    python, pythonpath,
    copyIgnored: cfg.copyIgnored ?? (python ? ignoredPy() : []),
    submodules: cfg.submodules ?? fs.existsSync(path.join(repo, '.gitmodules')),
    rules: cfg.rules ?? [],
    sandboxReadonly: cfg.sandboxReadonly ?? [],
    config: fs.existsSync(cfgPath) ? slash(cfgPath) : null,
  };
}

function copyIgnored(files, repo, wt) {
  const copied = [];
  for (const rel of files) {
    const src = path.join(repo, rel);
    const dst = path.join(wt, rel);
    if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.cpSync(src, dst, { recursive: true });
    copied.push(rel);
  }
  return copied;
}

function newRunId() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds())
    + '-' + Math.random().toString(16).slice(2, 6);
}

const SEVERITY_NEEDS = {
  Important: { proof: ['L3'], event: ['reproduced'], harm: ['yes', 'conditional'], contract_unknown: [false] },
  'Important-env': { proof: ['L1', 'L2'], harm: ['unproven'], env_blocked: [true], contract_unknown: [false] },
  Nit: {},
};

function severityProblem(run, v) {
  if (!Object.hasOwn(SEVERITY_NEEDS, v.severity)) {
    return 'severity=' + JSON.stringify(v.severity) + ' is not one of ' + Object.keys(SEVERITY_NEEDS).join(', ');
  }
  const missed = Object.entries(SEVERITY_NEEDS[v.severity]).filter(([k, allowed]) => !allowed.includes(v[k]))
    .map(([k]) => k + '=' + JSON.stringify(v[k]));
  if (run.parts[v.part - 1].checks.noCommands && ['L2', 'L3'].includes(v.proof)) missed.push('proof=' + JSON.stringify(v.proof) + ' but no command was run');
  return missed.length ? 'reported as ' + v.severity + ', but the proof does not support it: ' + missed.join(', ') : '';
}

function validateVerdicts(run, v, reviewIds) {
  const problems = [];
  const enums = {
    origin: ['review', 'new'], event: ['reproduced', 'not_reproduced', 'unproven'],
    harm: ['yes', 'conditional', 'none', 'unproven'], proof: ['L0', 'L1', 'L2', 'L3'],
  };
  const seen = new Set();
  for (const x of v) {
    if (seen.has(x.id)) problems.push('id ' + x.id + ': used more than once');
    seen.add(x.id);
    for (const [k, allowed] of Object.entries(enums)) {
      if (!allowed.includes(x[k])) problems.push('id ' + x.id + ': ' + k + '=' + JSON.stringify(x[k]));
    }
    if (typeof x.env_blocked !== 'boolean') problems.push('id ' + x.id + ': env_blocked=' + JSON.stringify(x.env_blocked));
    if (typeof x.contract_unknown !== 'boolean') problems.push('id ' + x.id + ': contract_unknown=' + JSON.stringify(x.contract_unknown));
    for (const k of ['location', 'note']) {
      if (typeof x[k] !== 'string' || !x[k].trim()) problems.push('id ' + x.id + ': ' + k + '=' + JSON.stringify(x[k]));
    }
    const p = severityProblem(run, x);
    if (p) problems.push('id ' + x.id + ': ' + p);
  }
  const got = new Set(v.filter(x => x.origin === 'review').map(x => x.id));
  const missing = reviewIds.filter(i => !got.has(i));
  const extra = [...got].filter(i => !reviewIds.includes(i));
  if (extra.length) problems.push('review ids not in the input: ' + extra.join(', '));
  return { problems, missing };
}

const COMMAND_MS = 120_000;
// The mod can wait 10 minutes for one call of finish, and one proof can take over 4.
const RERUN_CALL_MS = 5 * 60_000;
const RERUN_TOTAL_MS = 20 * 60_000;

function runInSandbox(out, command) {
  const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'sandbox-exec.mjs'), '--spec', path.join(out, 'sandbox.json'),
    '--timeout-ms', String(COMMAND_MS), '--log', path.join(out, 'raw', 'reruns.jsonl')], { windowsHide: true });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', d => { stdout += d; });
  child.stderr.setEncoding('utf8').on('data', d => { stderr += d; });
  child.stdin.end(command);
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', () => {
      const line = stdout.trim().split('\n').filter(l => l.startsWith('{')).pop();
      const res = line ? JSON.parse(line) : { unavailable: stderr.slice(-300) };
      if (res.unavailable !== undefined) reject(new Error('the sandbox did not run the repro: ' + res.unavailable));
      else resolve({ code: res.code, timedOut: res.timedOut, ms: res.ms, tail: (res.stdout + '\n' + res.stderr).trim().slice(-1500) });
    });
  });
}

// A link could lead the copy below out of the workspace.
function isPlainFile(root, rel) {
  try {
    const real = fs.realpathSync.native(path.join(root, rel));
    return fs.statSync(real).isFile() && path.relative(real, path.join(fs.realpathSync.native(root), rel)) === '';
  } catch { return false; }
}

function changedInControl(wt, dir) {
  const rel = path.relative(path.join(wt, 'slop-exp'), dir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return [];
  return git(wt, ['ls-files', '-z']).split('\0').filter(f => f && isPlainFile(dir, f) && isPlainFile(wt, f)
    && !fs.readFileSync(path.join(dir, f)).equals(fs.readFileSync(path.join(wt, f))));
}

// The same command runs twice, so only the control can explain a different result.
async function rerunProof(part, v) {
  const wt = part.worktree;
  const isText = s => typeof s === 'string' && s.trim() !== '';
  const result = { confirmed: false, runs: [] };
  const no = why => ({ ...result, why });
  if (!isText(v.repro)) return no('the verifier gave no repro command');
  if (!isText(v.control)) return no('the verifier gave no control');
  const dir = path.resolve(wt, v.control);
  const late = 'the repro did not finish within ' + COMMAND_MS / 1000 + ' seconds';
  try {
    const plain = await runInSandbox(part.out, v.repro);
    result.runs.push(plain);
    if (plain.timedOut) return no(late);
    if (plain.code === 0) return no('the repro passes on the reviewed code');
    // Checked only now, because the repro could have put links in place.
    result.control = changedInControl(wt, dir);
    if (!result.control.length) return no('the control has no changed copy of a tracked file');
    for (const f of result.control) fs.copyFileSync(path.join(dir, f), path.join(wt, f));
    const fixed = await runInSandbox(part.out, v.repro);
    result.runs.push(fixed);
    if (fixed.timedOut) return no(late + ' with the control');
    if (fixed.code !== 0) return no('the repro still fails with the control (exit code ' + fixed.code + ')');
    return { ...result, confirmed: true };
  } catch (e) {
    return no(String(e && e.message || e));
  } finally {
    git(wt, ['checkout', '-q', '--', '.']);
  }
}

// Returns true while proofs are left, so that the caller can call finish again.
async function rerunProofs(run, part, verdicts, callMs, saveRun) {
  const left = verdicts.filter(v => v.part === part.n && v.severity === 'Important' && !severityProblem(run, v) && !run.reruns[v.id]);
  const blocked = part.agentStatus !== 'completed' ? 'the verifier did not finish'
    : !part.checks.head || part.checks.changedOutsideOutdir.length ? 'the workspace no longer holds the reviewed code' : '';
  const start = Date.now();
  if (left.length && !blocked) git(part.worktree, ['checkout', '-q', '--', '.']);
  for (const [i, v] of left.entries()) {
    if (i > 0 && Date.now() - start >= callMs) return true;
    const why = blocked || (Date.now() - run.rerunStartedAt > RERUN_TOTAL_MS && 'the time limit of ' + RERUN_TOTAL_MS / 60_000 + ' minutes was reached before its turn');
    run.reruns[v.id] = why ? { confirmed: false, why } : await rerunProof(part, v);
    saveRun();
  }
  return false;
}

const firstSentence = s => String(s || '').split(/(?<=[.。])\s/)[0].slice(0, 300);

const brief = f => '#' + f.id + ' ' + f.file + ':' + f.line + ' — ' + firstSentence(f.summary);
const isClean = part => part.agentStatus === 'completed' && part.checks.head && part.checks.changedOutsideOutdir.length === 0;

function composeDelivery(run, findings, verdicts) {
  const L = [];
  const meta = 'criteria: ' + (run.policy || '?') + ', ' + (run.durationMin ?? '?') + ' min, '
    + (typeof run.costUsd === 'number' ? run.costUsd.toFixed(2) + ' USD (increase for the whole session)' : 'cost unknown')
    + ', sandbox: ' + (run.sandbox && run.sandbox.available ? 'MXC' : 'none');
  if (verdicts.length) {
    L.push('[slop-verify] ' + (run.parts.length > 1 ? run.parts.length + ' verifiers' : 'A verifier') + ' that can run code checked the ' + findings.length + ' findings from the last /code-review (' + meta + ').');
    if (run.status !== 'ok') {
      L.push('Note: the verification did not pass its checks (status: ' + run.status + '). ' + JSON.stringify({ ...run.checks, verifiers: run.parts.filter(p => !isClean(p)).map(p => ({ n: p.n, agentStatus: p.agentStatus, ...p.checks })) }));
    }
    for (const n of run.notes || []) L.push('Note: ' + n);
    const reruns = Object.values(run.reruns || {});
    if (reruns.length) L.push('A script ran the proofs of the Important findings again. It confirmed ' + reruns.filter(r => r.confirmed).length + ' of ' + reruns.length + '.');
    L.push('"Proven Important" and "Important (harm unproven, execution environment)" are to be fixed.',
      'For "Unproven or contract unknown" and "Not verified", do not decide by yourself whether to fix or skip. Ask the user to decide (unproven is not evidence of being wrong).',
      '"Nit" may be skipped. Its basis can serve as the reason for skipping (Review notes).', '');
    const byId = new Map(findings.map(f => [f.id, f]));
    const open = v => v.event === 'unproven' || v.harm === 'unproven' || v.contract_unknown === true;
    const rerun = v => (v.severity === 'Important' && !severityProblem(run, v) ? run.reruns?.[v.id] : undefined);
    const problem = v => severityProblem(run, v)
      || (rerun(v) && !rerun(v).confirmed ? 'reported as Important, but the re-run did not confirm it: ' + rerun(v).why : '');
    const sec = (title, list) => {
      if (!list.length) return;
      L.push('## ' + title);
      for (const v of list) {
        const f = byId.get(v.id);
        const tags = [v.proof, 'event: ' + v.event, 'harm: ' + v.harm];
        if (v.contract_unknown) tags.push('contract unknown');
        if (problem(v)) tags.push(problem(v));
        else if (rerun(v)) tags.push('re-run confirmed');
        if (v.origin === 'new') tags.push('severity: ' + v.severity + (open(v) && v.severity === 'Nit' ? ' (unproven or contract unknown)' : ''));
        L.push('- #' + v.id + ' ' + v.location + ' (' + tags.join(', ') + ')' + (f ? ' — ' + firstSentence(f.summary) : ''));
        L.push('  Basis: ' + v.note);
      }
      L.push('');
    };
    const rv = verdicts.filter(v => v.origin !== 'new');
    sec('Proven Important (to fix)', rv.filter(v => v.severity === 'Important' && !problem(v)));
    sec('Important (harm unproven, execution environment; to fix; state that the harm is unproven)', rv.filter(v => v.severity === 'Important-env' && !problem(v)));
    sec('Unproven or contract unknown (needs a human decision)', rv.filter(v => problem(v) || (v.severity === 'Nit' && open(v))));
    const missing = findings.filter(f => run.checks.missingIds.includes(f.id));
    if (missing.length) L.push('## Not verified (no verdict)', ...missing.map(f => '- ' + brief(f)), '');
    sec('Nit (may be skipped)', rv.filter(v => v.severity === 'Nit' && !problem(v) && !open(v)));
    sec('Other problems found during verification', verdicts.filter(v => v.origin === 'new'));
  } else {
    L.push('[slop-verify] Verification of the ' + findings.length + ' findings from the last /code-review did not finish (status: ' + run.status
      + (run.error ? ', ' + String(run.error).split(/\r?\n/)[0] : '') + ').');
    for (const n of run.notes || []) L.push('Note: ' + n);
    L.push('Below are the review findings as they are, unverified.', '', '```json', JSON.stringify(findings, null, 2), '```', '');
  }
  L.push('Verification record: ' + run.out + '/report.md');
  return L.join('\n') + '\n';
}

const MXC_SDK = '@microsoft/mxc-sdk@0.8.0';

function ensureSdk(workRoot) {
  const sdkDir = path.join(workRoot, 'mxc-sdk');
  const marker = path.join(sdkDir, 'node_modules', '@microsoft', 'mxc-sdk', 'package.json');
  if (fs.existsSync(marker)) return { sdkDir };
  const tmp = sdkDir + '.tmp-' + process.pid;
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  const t0 = Date.now();
  const r = spawnSync('npm', ['install', '--prefix', tmp, '--no-audit', '--no-fund', '--no-save', MXC_SDK],
    { windowsHide: true, encoding: 'utf8', shell: WIN });
  const install = { ms: Date.now() - t0, exit: r.status };
  if (r.status !== 0) {
    fs.rmSync(tmp, { recursive: true, force: true });
    return { sdkDir, install, error: 'npm install ' + MXC_SDK + ' failed: ' + ((r.stderr || '') + (r.stdout || '')).trim().slice(-500) };
  }
  try {
    fs.renameSync(tmp, sdkDir);
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (!fs.existsSync(marker)) return { sdkDir, install, error: 'could not move the SDK into ' + sdkDir + ': ' + String(e && e.message || e) };
  }
  return { sdkDir, install };
}

function sandboxProbe(workRoot) {
  if (!WIN && process.platform !== 'linux') return { available: false, reason: 'the MXC sandbox runs on Windows and Linux only in this version' };
  const s = ensureSdk(workRoot);
  if (s.error) return { available: false, reason: s.error, install: s.install };
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'sandbox-exec.mjs'), '--probe', '--sdk-dir', s.sdkDir, '--shell', findShell()],
    { windowsHide: true, encoding: 'utf8' });
  const line = (r.stdout || '').trim().split('\n').filter(l => l.startsWith('{')).pop();
  try { return { ...JSON.parse(line), sdkDir: slash(s.sdkDir), install: s.install }; }
  catch { return { available: false, reason: 'probe failed: ' + (r.stderr || r.stdout || r.status) }; }
}

function findShell() {
  const [finder, names] = WIN ? ['where', ['pwsh', 'powershell']] : ['which', ['bash']];
  for (const name of names) {
    const r = spawnSync(finder, [name], { windowsHide: true, encoding: 'utf8' });
    const hit = r.status === 0 && r.stdout.split(/\r?\n/).find(Boolean);
    if (hit) return slash(hit.trim());
  }
  throw new Error(names.join(' or ') + ' was not found on PATH');
}

function sandboxSpec(setup, repo, wt, py) {
  const ro = new Set();
  const add = p => { if (p) ro.add(slash(path.resolve(p)).replace(/\/$/, '')); };
  if (py) {
    const r = spawnSync(py.python, ['-c', 'import sys; print(sys.prefix); print(sys.base_prefix)'], { windowsHide: true, encoding: 'utf8' });
    const prefixes = r.status === 0 ? r.stdout.split(/\r?\n/).filter(Boolean) : [];
    if (prefixes.length) prefixes.forEach(add);
    else add(path.dirname(py.python));
  }
  add(git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
  const shell = findShell();
  if (WIN) {
    add(path.resolve(git(repo, ['--exec-path']), '..', '..', '..'));
    add(path.dirname(shell));
  }
  for (const p of setup.sandboxReadonly) add(path.resolve(repo, p));
  return {
    cwd: wt, shell, rw: [wt], ro: [...ro], deny: [],
    // Git stops when it is refused its settings in the real home folder.
    env: { ...(WIN ? { HOME: wt + '/slop-exp/_home' } : {}), ...(py ? { PYTHONPATH: py.pythonpath } : {}), PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1', SLOP_VERIFY_CHILD: '1' },
    cmdDir: wt + '/slop-exp/_cmd',
  };
}

function sandboxText(sandbox, wt) {
  const tool = WIN ? 'with the PowerShell tool (the Bash tool is not available)' : 'with the Bash tool';
  const long = '  - For long jobs, set the tool timeout (milliseconds, max 540000). Commands cannot run in the background (run_in_background).';
  if (!sandbox.available) {
    return [
      '- Run commands ' + tool + '. The sandbox is not available on this machine (' + (sandbox.reason || 'reason unknown') + ').',
      '  - Do not write outside the workspace. If you do, the verification fails its checks.',
      long,
    ].join('\n');
  }
  return [
    '- Run commands ' + tool + '. Commands run inside the Microsoft MXC sandbox.',
    '  - Each call starts in ' + wt + ' as the working folder. ' + (WIN ? 'Set-Location (cd)' : 'cd') + ' does not carry over to the next call.',
    '  - You can write only inside ' + wt + '. There is no network. ' + (sandbox.wholeDrive
      ? 'Outside the workspace you can read the allowed tools (the Python environment, Git, PowerShell). The sandbox also leaves the system drive readable, because PowerShell needs it, but do not read other files there.'
      : 'Outside the workspace you can read nothing except the allowed tools (the Python environment, Git, ' + (WIN ? 'PowerShell' : 'system commands') + ').'),
    ...(WIN ? [
      '  - Git Bash (bash.exe, sh.exe) cannot start. You can use git only to read (log, show, diff, status, grep).',
    ] : [
      '  - Writes outside the workspace (including /tmp) vanish when the command ends, even if they seem to succeed. Write what you want to keep in ' + wt + '/slop-exp.',
      '  - You can use git only to read (log, show, diff, status, grep). git restore, checkout and stash do not work. To restore a file, use `git show HEAD:<file> > <file>`.',
    ]),
    '  - PYTHONPATH and the other environment variables are already set.',
    long,
  ].join('\n');
}

function pythonText(py) {
  if (!py) return '- No Python environment was found (the repository has no .venv). For checks that need Python, write that they cannot run for execution-environment reasons.';
  const example = WIN ? "$env:PYTHONPATH = '" + py.pythonpath + "'; & '" + py.python + "' slop-exp/check_1.py"
    : "PYTHONPATH='" + py.pythonpath + "' '" + py.python + "' slop-exp/check_1.py";
  return [
    '- Python: ' + py.python + '. Run it with PYTHONPATH set to ' + py.pythonpath + ' (do not use `python -I`; it ignores PYTHONPATH).',
    '  Example: `' + example + '`',
  ].join('\n');
}

function reproTexts(py) {
  const run = file => (py ? (WIN ? "& '" + py.python + "' " : "'" + py.python + "' ") : '<command> ') + file;
  return {
    REPRO_EXAMPLE: run('slop-exp/repro_8.py'),
    TRY_CONTROL: py ? 'For example, copy the whole source folder into `slop-exp/`, put the changed files over that copy, and run `repro` with PYTHONPATH set to the copy.'
      : 'For example, run `repro` in a copy of the sources in `slop-exp/` with the changed files put over it.',
  };
}

function printRun(run) {
  console.log(JSON.stringify({ status: run.status, out: run.out, parts: run.parts.map(({ n, out, worktree }) => ({ n, out, worktree })), commit: run.commit,
    sandbox: run.sandbox, summary: run.summary, checks: run.checks, error: run.error, keptWorktrees: run.keptWorktrees }, null, 2));
}

const PER_VERIFIER = 4;
const MAX_VERIFIERS = Math.min(6, Math.max(1, Math.floor(os.availableParallelism() * 3 / 4)));

// Neighbours go to the same verifier, because they often share the setup and the cause.
function shareOut(findings, parallel, perVerifier) {
  const line = f => Number(f.line) || 0;
  const sorted = [...findings].sort((a, b) => String(a.file).localeCompare(String(b.file)) || line(a) - line(b));
  const n = Math.max(1, Math.min(parallel, Math.ceil(sorted.length / perVerifier)));
  return Array.from({ length: n }, (_, i) => sorted.slice(Math.round(i * sorted.length / n), Math.round((i + 1) * sorted.length / n)));
}

function othersText(others) {
  if (!others.length) return '';
  return ['', 'Other verifiers check the findings below at the same time, each in its own copy. Leave these findings to them, and do not report them as new problems.',
    'Their commands run on the same machine, so do not draw conclusions from absolute run times.', '', ...others.map(f => '- ' + brief(f)), ''].join('\n');
}

async function prepare(argv) {
  const a = parseArgs(argv);
  const repo = slash(git(path.resolve(a.repo), ['rev-parse', '--show-toplevel']));
  const setup = repoSetup(repo);
  const id = a['run-id'] || newRunId();
  const workRoot = slash(path.resolve(a['work-root']));
  const out = slash(path.resolve(a.out || path.join(workRoot, 'runs', id)));
  const run = { runId: id, startedAt: new Date().toISOString(), repo, out, args: a, status: 'preparing', parts: [], checks: {} };
  const saveRun = () => fs.writeFileSync(path.join(out, 'run.json'), JSON.stringify(run, null, 2) + '\n');
  fs.mkdirSync(out, { recursive: true });
  let findings = [];
  try {
    let input;
    if (a.findings === '-') {
      input = fs.readFileSync(0, 'utf8');
      fs.writeFileSync(path.join(out, 'input.txt'), input);
    } else input = fs.readFileSync(a.findings, 'utf8');
    const parsed = parseFindings(input);
    if (!parsed) throw new Error('no findings array in the --findings input');
    findings = withIds(parsed);
    const reviewIds = findings.map(f => f.id);
    fs.writeFileSync(path.join(out, 'findings.json'), JSON.stringify(findings, null, 2) + '\n');

    run.baseCommit = git(repo, ['rev-parse', 'HEAD^{commit}']);
    run.commit = snapshotCommit(repo);
    run.original = { before: originalState(repo) };
    saveRun();

    run.setup = setup;
    run.sandbox = sandboxProbe(workRoot);
    if (run.sandbox.wholeDrive) {
      run.notes = ['The sandbox let the verifier read the whole system drive, because PowerShell did not start without that. PowerShell 7.7 or later should not need it.'];
    }
    run.policyPath = slash(a.policy ? path.resolve(a.policy) : path.join(ROOT, 'policy', 'REVIEW.md'));
    const policy = fs.readFileSync(run.policyPath, 'utf8');
    run.policy = policy.split(/\r?\n/)[0].replace(/^#\s*/, '');
    const template = fs.readFileSync(path.join(ROOT, 'templates', 'wrapper.md'), 'utf8');
    run.wrapper = template.split(/\r?\n/)[0].replace(/^#\s*/, '');

    const groups = shareOut(findings, Number(a.parallel) || MAX_VERIFIERS, Number(a['per-verifier']) || PER_VERIFIER);
    for (const [i, group] of groups.entries()) {
      const wt = slash(path.join(workRoot, 'worktrees', id + '-' + (i + 1)));
      const part = { n: i + 1, ids: group.map(f => f.id), out: out + '/parts/' + (i + 1), worktree: wt };
      run.parts.push(part);
      fs.mkdirSync(path.join(part.out, 'raw'), { recursive: true });
      git(repo, ['worktree', 'add', '--detach', wt, run.commit]);
      if (setup.submodules) git(wt, ['submodule', 'update', '--init']);
      part.copiedIgnored = copyIgnored(setup.copyIgnored, repo, wt);
      const python = setup.python ? { python: setup.python, pythonpath: slash(path.join(wt, setup.pythonpath)) } : null;
      const spec = { ...sandboxSpec(setup, repo, wt, python), sdkDir: run.sandbox.sdkDir, wholeDrive: !!run.sandbox.wholeDrive };
      fs.writeFileSync(path.join(part.out, 'sandbox.json'), JSON.stringify(spec, null, 2) + '\n');
      const vals = {
        WORKTREE: wt, OUTDIR: wt + '/slop-exp', COMMIT: run.commit, PYTHON_ENV: pythonText(python),
        SANDBOX: sandboxText(run.sandbox, wt), REPO_RULES: setup.rules.map(r => '- ' + r).join('\n'),
        // Each verifier has 100 ids for new problems, so that two of them do not use the same one.
        NEXT_ID: String(Math.max(...reviewIds) + 1 + 100 * i), POLICY: policy.trim(), SCOPE: a.scope,
        OTHERS: othersText(findings.filter(f => !part.ids.includes(f.id))),
        FINDINGS: JSON.stringify(group, null, 2), ...reproTexts(python),
      };
      fs.writeFileSync(path.join(part.out, 'prompt.md'), template.replace(/\{\{(\w+)\}\}/g, (m, k) => (k in vals ? vals[k] : m)));
    }
    run.status = 'prepared';
  } catch (e) {
    run.status = 'failed';
    run.error = String(e && e.stack || e);
    run.durationMin = 0;
    run.keptWorktrees = run.parts.map(p => p.worktree).filter(p => fs.existsSync(p));
    try { fs.writeFileSync(path.join(out, 'delivery.md'), composeDelivery(run, findings, [])); }
    catch (e2) { run.deliveryError = String(e2 && e2.stack || e2); }
  } finally {
    saveRun();
    printRun(run);
  }
}

function verdictsFromText(text) {
  const tryParse = s => { try { return JSON.parse(s); } catch { return undefined; } };
  const pick = v => (Array.isArray(v) ? v : v && (Array.isArray(v.verdicts) ? v.verdicts : Array.isArray(v.findings) ? v.findings : undefined));
  const whole = pick(tryParse(text.trim()));
  if (whole) return whole;
  for (const m of text.matchAll(/```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```/g)) {
    const v = pick(tryParse(m[1]));
    if (v) return v;
  }
  const i = text.indexOf('['), j = text.lastIndexOf(']');
  return i >= 0 && j > i ? pick(tryParse(text.slice(i, j + 1))) || null : null;
}

function parseFinishArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--keep') { a.keep = true; continue; }
    if (!k.startsWith('--') || argv[i + 1] === undefined) throw new Error('bad argument: ' + k);
    a[k.slice(2)] = argv[++i];
  }
  if (!a.out) throw new Error('--out is required');
  return a;
}

// Runs once, before the re-runs: they run commands of the verifier in the same workspace.
function collect(run, part) {
  const wt = part.worktree;
  const work = path.join(wt, 'slop-exp');
  const exists = fs.existsSync(wt);
  const status = exists ? git(wt, ['status', '--porcelain', '--untracked-files=all']).split('\n').filter(Boolean) : [];
  part.checks = {
    head: exists && git(wt, ['rev-parse', 'HEAD']) === run.commit,
    changedOutsideOutdir: exists ? status.filter(l => !l.slice(3).startsWith('slop-exp/')) : ['(worktree missing: ' + wt + ')'],
    // sandbox-exec.mjs adds one line to this log per command.
    noCommands: !!run.sandbox.available && !fs.existsSync(path.join(part.out, 'raw', 'commands.jsonl')),
  };
  if (fs.existsSync(work)) fs.cpSync(work, path.join(part.out, 'work'), { recursive: true });
  for (const f of ['report.md', 'verdicts.json']) {
    if (fs.existsSync(path.join(work, f))) fs.copyFileSync(path.join(work, f), path.join(part.out, f));
  }
}

function readVerdicts(part) {
  const read = name => { try { return fs.readFileSync(path.join(part.out, name), 'utf8'); } catch { return ''; } };
  const found = verdictsFromText(read('verdicts.json')) || verdictsFromText(read('raw/final.txt')) || [];
  return found.filter(v => v && typeof v === 'object').map(v => ({ ...v, part: part.n }));
}

function checkOriginal(run) {
  const c = compareOriginal(run.repo, run.original.before);
  run.original.after = c.after;
  run.checks.original = { unchanged: c.unchanged, headMoved: c.headMoved, refChanged: c.refChanged, changed: c.changed };
  if (c.unchanged) return true;
  const what = [c.headMoved ? 'HEAD moved' : '', c.refChanged ? 'the branch changed' : '',
    c.changed.length ? 'files: ' + c.changed.slice(0, 10).join(', ') + (c.changed.length > 10 ? ' and more' : '') : ''].filter(Boolean).join('; ');
  run.notes.push('The original checkout changed during verification (' + what + '). ' + (run.sandbox.available
    ? 'Inference: the sandbox keeps the verifier\'s commands from writing to the original checkout, so something other than the verifier likely made the change.'
    : 'There is no sandbox, so we cannot rule out that the verifier made the change.'));
  return !!run.sandbox.available;
}

async function finish(argv) {
  const a = parseFinishArgs(argv);
  const out = slash(path.resolve(a.out));
  const run = JSON.parse(fs.readFileSync(path.join(out, 'run.json'), 'utf8'));
  const saveRun = () => fs.writeFileSync(path.join(out, 'run.json'), JSON.stringify(run, null, 2) + '\n');
  const statuses = a.agents ? a.agents.split(',') : run.parts.map(() => 'completed');
  if (statuses.length !== run.parts.length || !statuses.every(s => ['completed', 'failed', 'stopped'].includes(s))) {
    throw new Error('--agents needs completed, failed or stopped for each of the ' + run.parts.length + ' verifiers');
  }
  if (a['cost-usd'] !== undefined) run.costUsd = Number(a['cost-usd']);
  let findings = [];
  let verdicts = [];
  let keep = () => true;
  try {
    findings = JSON.parse(fs.readFileSync(path.join(out, 'findings.json'), 'utf8'));
    run.parts.forEach((p, i) => { p.agentStatus = statuses[i]; });
    for (const p of run.parts) if (!p.checks) collect(run, p);
    verdicts = run.parts.flatMap(readVerdicts);
    const v = validateVerdicts(run, verdicts, findings.map(f => f.id));
    run.checks = { verdictProblems: v.problems, missingIds: v.missing };

    if (run.sandbox.available) {
      run.reruns ||= {};
      run.rerunStartedAt ||= Date.now();
      saveRun();
      const callMs = Number(a['rerun-ms'] ?? RERUN_CALL_MS);
      const left = await Promise.all(run.parts.map(p => rerunProofs(run, p, verdicts, callMs, saveRun)));
      if (left.some(Boolean)) {
        run.status = 'rerunning';
        saveRun();
        printRun(run);
        return;
      }
    }

    run.notes ||= [];
    if (a.reason) run.notes.push(a.reason);
    for (const p of run.parts) {
      if (p.agentStatus !== 'completed') run.notes.push('Verifier ' + p.n + ' of ' + run.parts.length + ' did not finish (' + p.agentStatus + ').');
    }
    if (!run.sandbox.available && verdicts.some(x => x.severity === 'Important')) run.notes.push('The proofs were not run again, because there is no sandbox.');
    const originalOk = checkOriginal(run);
    const ok = originalOk && run.parts.every(isClean) && !v.problems.length && !v.missing.length;
    run.status = ok ? 'ok' : verdicts.length ? 'invalid' : 'failed';
    keep = p => a.keep || !originalOk || !isClean(p);
    const count = s => verdicts.filter(x => x.severity === s).length;
    run.summary = { Important: count('Important'), 'Important-env': count('Important-env'), Nit: count('Nit'),
      new: verdicts.filter(x => x.origin === 'new').length, confirmed: Object.values(run.reruns || {}).filter(r => r.confirmed).length };
    if (!verdicts.length) run.error = 'no verifier gave a verdict';
    fs.writeFileSync(path.join(out, 'verdicts.json'), JSON.stringify(verdicts, null, 2) + '\n');
    const reports = run.parts.filter(p => fs.existsSync(path.join(p.out, 'report.md')))
      .map(p => '# Verifier ' + p.n + ' of ' + run.parts.length + ' (findings ' + p.ids.join(', ') + ')\n\n' + fs.readFileSync(path.join(p.out, 'report.md'), 'utf8'));
    fs.writeFileSync(path.join(out, 'report.md'), reports.join('\n\n'));
  } catch (e) {
    run.status = 'failed';
    run.error = String(e && e.stack || e);
  }
  run.durationMin = +((Date.now() - Date.parse(run.startedAt)) / 60000).toFixed(1);
  run.finishedAt = new Date().toISOString();
  for (const p of run.parts) if (!keep(p)) git(run.repo, ['worktree', 'remove', '--force', p.worktree], { allowFail: true });
  git(run.repo, ['worktree', 'prune'], { allowFail: true });
  run.keptWorktrees = run.parts.map(p => p.worktree).filter(p => fs.existsSync(p));
  try { fs.writeFileSync(path.join(out, 'delivery.md'), composeDelivery(run, findings, run.status === 'failed' ? [] : verdicts)); }
  catch (e) { run.deliveryError = String(e && e.stack || e); }
  saveRun();
  printRun(run);
}

const USAGE = [
  'usage:',
  '  verify-findings.mjs prepare --repo <path> --findings <file|-> --scope <text> --work-root <dir>',
  '      [--out <dir>] [--policy <path>] [--run-id <id>] [--parallel <n>] [--per-verifier <n>]',
  '  verify-findings.mjs finish --out <dir> [--agents <completed|failed|stopped>,... one per verifier]',
  '      [--cost-usd <usd>] [--reason <text>] [--keep] [--rerun-ms <ms>]',
  '      Call finish again while it prints the status "rerunning".',
].join('\n');

const sub = process.argv[2];
const entry = sub === 'prepare' ? () => prepare(process.argv.slice(3))
  : sub === 'finish' ? () => finish(process.argv.slice(3))
  : () => { throw new Error(USAGE); };
entry().catch(e => { console.error(e); process.exit(1); });
