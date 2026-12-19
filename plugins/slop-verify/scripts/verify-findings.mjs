#!/usr/bin/env node
// slop-verify runner: the steps around the verifier subagent that the mod
// (hooks/register.ts) runs for each /code-review.
//
//   node verify-findings.mjs prepare --repo <path> --findings <file|-> --scope <text>
//        --work-root <dir> [--out <dir>] [--policy <path>] [--run-id <id>]
//     -> <out>/run.json status "prepared": a throwaway worktree, prompt.md,
//        sandbox.json (MXC policy for sandbox-exec.mjs) and the original
//        checkout's state before the run
//
//   node verify-findings.mjs finish --out <dir> [--agent-status completed|failed|stopped]
//        [--cost-usd <usd>] [--reason <text>] [--keep]
//     -> checks, collection of report.md / verdicts.json, <out>/delivery.md (the
//        text handed back to the session), removal of the worktree
//
// --findings -: read the findings from standard input.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');
const slash = p => p.replace(/\\/g, '/');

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

function parseFindings(text) {
  const tryParse = s => { try { return JSON.parse(s); } catch { return undefined; } };
  let v = tryParse(text.trim());
  if (v === undefined) {
    const blocks = [...text.matchAll(/```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```/g)]
      .map(m => tryParse(m[1])).filter(x => x !== undefined);
    v = blocks.find(b => Array.isArray(b) || Array.isArray(b && b.findings));
  }
  if (v && !Array.isArray(v) && Array.isArray(v.findings)) v = v.findings;
  if (!Array.isArray(v)) throw new Error('no findings array in the --findings input');
  const haveIds = v.every(f => Number.isInteger(f.id)) && new Set(v.map(f => f.id)).size === v.length;
  return v.map((f, i) => haveIds ? f : { id: i + 1, ...f });
}

// The tree of the working tree (tracked changes + untracked, not ignored files), built
// without touching the user's index or files: a throwaway index file builds it.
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

// Commit the working tree on top of HEAD.
function snapshotCommit(repo) {
  const tree = snapshotTree(repo);
  const who = { GIT_AUTHOR_NAME: 'slop-verify', GIT_AUTHOR_EMAIL: 'slop-verify@localhost',
    GIT_COMMITTER_NAME: 'slop-verify', GIT_COMMITTER_EMAIL: 'slop-verify@localhost' };
  return git(repo, ['commit-tree', tree, '-p', 'HEAD', '-m', 'slop-verify snapshot'], { env: who });
}

// The original checkout's state, to tell after the run whether anything wrote to it.
// Ignored files (.venv, caches) are not covered.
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

// What the verifier needs from the repo. Found from the repo itself, and overridable
// key by key in <repo>/.claude/slop-verify.json:
//   python        interpreter path (default: the repo's .venv, if any)
//   pythonpath    folder, relative to the repo, that goes on PYTHONPATH (default: src, if any, else .)
//   copyIgnored   files git ignores but the code needs, relative to the repo
//                 (default: the ignored .py files under pythonpath, such as a generated _version.py)
//   submodules    initialize submodules in the copy (default: the repo has .gitmodules)
//   rules         extra rules for the verifier, one sentence each
//   sandboxReadonly  extra folders the sandboxed commands may read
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

function validateVerdicts(v, reviewIds) {
  const problems = [];
  if (!Array.isArray(v)) return { problems: ['verdicts is not an array'], missing: reviewIds };
  const enums = {
    origin: ['review', 'new'], event: ['reproduced', 'not_reproduced', 'unproven'],
    harm: ['yes', 'conditional', 'none', 'unproven'], proof: ['L0', 'L1', 'L2', 'L3'],
    severity: ['Important', 'Important-env', 'Nit'],
  };
  for (const x of v) {
    for (const [k, allowed] of Object.entries(enums)) {
      if (!allowed.includes(x[k])) problems.push('id ' + x.id + ': ' + k + '=' + JSON.stringify(x[k]));
    }
    if (typeof x.env_blocked !== 'boolean') problems.push('id ' + x.id + ': env_blocked=' + JSON.stringify(x.env_blocked));
    if (typeof x.contract_unknown !== 'boolean') problems.push('id ' + x.id + ': contract_unknown=' + JSON.stringify(x.contract_unknown));
  }
  const got = new Set(v.filter(x => x.origin === 'review').map(x => x.id));
  const missing = reviewIds.filter(i => !got.has(i));
  const extra = [...got].filter(i => !reviewIds.includes(i));
  if (extra.length) problems.push('review ids not in the input: ' + extra.join(', '));
  return { problems, missing };
}

const firstSentence = s => String(s || '').split(/(?<=[.。])\s/)[0].slice(0, 300);

// The text handed back to the session: verified findings grouped by severity, or,
// when the run did not produce verdicts, the review's own findings marked unverified.
function composeDelivery(run, findings, verdicts) {
  const L = [];
  const meta = '検証基準: ' + (run.policy || '?') + '、' + (run.durationMin ?? '?') + ' 分、'
    + (typeof run.costUsd === 'number' ? run.costUsd.toFixed(2) + ' USD（セッション全体の増分）' : '費用不明')
    + '、サンドボックス: ' + (run.sandbox && run.sandbox.available ? 'MXC' : 'なし');
  if (Array.isArray(verdicts)) {
    L.push('[slop-verify] 直前の /code-review の指摘 ' + findings.length + ' 件を、実行できる検証役が検証しました（' + meta + '）。');
    if (run.status !== 'ok') {
      L.push('注意: 検証の点検を通っていません（状態: ' + run.status + '）。' + JSON.stringify(run.checks || {}));
    }
    for (const n of run.notes || []) L.push('注意: ' + n);
    L.push('「証明された Important」と「Important（実害未証明・実行環境）」は直す対象です。',
      '「未証明・契約不明」は、自分で直すか見送るかを決めず、利用者に判断を求めてください（未証明は、誤りの証拠ではありません）。',
      '「Nit」は見送ってよく、根拠を見送る理由（Review notes）に使えます。', '');
    const byId = new Map(findings.map(f => [f.id, f]));
    const open = v => v.event === 'unproven' || v.harm === 'unproven' || v.contract_unknown === true;
    const sec = (title, list) => {
      if (!list.length) return;
      L.push('## ' + title);
      for (const v of list) {
        const f = byId.get(v.id);
        const tags = [v.proof, '事象: ' + v.event, '実害: ' + v.harm];
        if (v.contract_unknown) tags.push('契約不明');
        if (v.origin === 'new') tags.push('重要度: ' + v.severity + (open(v) && v.severity === 'Nit' ? '（未証明・契約不明）' : ''));
        L.push('- #' + v.id + ' ' + v.location + '（' + tags.join('、') + '）' + (f ? ' — ' + firstSentence(f.summary) : ''));
        L.push('  根拠: ' + v.note);
      }
      L.push('');
    };
    const rv = verdicts.filter(v => v.origin !== 'new');
    sec('証明された Important（直す対象）', rv.filter(v => v.severity === 'Important'));
    sec('Important（実害未証明・実行環境。直す対象。実害は未証明と明記する）', rv.filter(v => v.severity === 'Important-env'));
    sec('未証明・契約不明（人の判断が必要）', rv.filter(v => v.severity === 'Nit' && open(v)));
    sec('Nit（見送ってよい）', rv.filter(v => v.severity === 'Nit' && !open(v)));
    sec('検証中に見つかった別の問題', verdicts.filter(v => v.origin === 'new'));
  } else {
    L.push('[slop-verify] 直前の /code-review の指摘 ' + findings.length + ' 件の検証は、完了しませんでした（状態: ' + run.status
      + (run.error ? '、' + String(run.error).split(/\r?\n/)[0] : '') + '）。');
    for (const n of run.notes || []) L.push('注意: ' + n);
    L.push('以下はレビューの指摘そのもので、未検証です。', '', '```json', JSON.stringify(findings, null, 2), '```', '');
  }
  L.push('検証の記録: ' + run.out + '/report.md');
  return L.join('\n') + '\n';
}

// The MXC SDK (with node-pty and native binaries, about 90 MB) is installed on first
// use into <work-root>/mxc-sdk rather than shipped with the plugin. Windows only for now.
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
    { windowsHide: true, encoding: 'utf8', shell: process.platform === 'win32' });
  const install = { ms: Date.now() - t0, exit: r.status };
  if (r.status !== 0) {
    fs.rmSync(tmp, { recursive: true, force: true });
    return { sdkDir, install, error: 'npm install ' + MXC_SDK + ' failed: ' + ((r.stderr || '') + (r.stdout || '')).trim().slice(-500) };
  }
  // another run may have finished first; either copy works
  try { fs.renameSync(tmp, sdkDir); } catch { fs.rmSync(tmp, { recursive: true, force: true }); }
  return { sdkDir, install };
}

function sandboxProbe(workRoot) {
  if (process.platform !== 'win32') return { available: false, reason: 'the MXC sandbox runs on Windows only in this version' };
  const s = ensureSdk(workRoot);
  if (s.error) return { available: false, reason: s.error, install: s.install };
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'sandbox-exec.mjs'), '--probe', '--sdk-dir', s.sdkDir],
    { windowsHide: true, encoding: 'utf8' });
  const line = (r.stdout || '').trim().split('\n').filter(l => l.startsWith('{')).pop();
  try { return { ...JSON.parse(line), sdkDir: slash(s.sdkDir), install: s.install }; }
  catch { return { available: false, reason: 'probe failed: ' + (r.stderr || r.stdout || r.status) }; }
}

function findShell() {
  for (const name of ['pwsh', 'powershell']) {
    const r = spawnSync('where', [name], { windowsHide: true, encoding: 'utf8' });
    const hit = r.status === 0 && r.stdout.split(/\r?\n/).find(Boolean);
    if (hit) return slash(hit.trim());
  }
  throw new Error('neither pwsh nor powershell was found on PATH');
}

// MXC policy for sandbox-exec.mjs: write only to the worktree; read the tools the
// verifier needs (Python, Git, the shell, the repository's .git for git log/diff).
function sandboxSpec(setup, repo, wt, py) {
  const ro = new Set();
  const add = p => { if (p) ro.add(slash(path.resolve(p)).replace(/\/$/, '')); };
  if (py) {
    const venvCfg = path.join(path.dirname(py.python), '..', 'pyvenv.cfg');
    if (fs.existsSync(venvCfg)) {
      add(path.dirname(venvCfg));
      const home = (fs.readFileSync(venvCfg, 'utf8').match(/^home\s*=\s*(.+)$/m) || [])[1];
      add(home && home.trim());
    } else add(path.dirname(py.python));
  }
  add(path.resolve(git(repo, ['--exec-path']), '..', '..', '..'));
  add(git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
  const shell = findShell();
  add(path.dirname(shell));
  for (const p of setup.sandboxReadonly) add(path.resolve(repo, p));
  return {
    cwd: wt, shell, rw: [wt], ro: [...ro], deny: [],
    env: { ...(py ? { PYTHONPATH: py.pythonpath } : {}), PYTHONDONTWRITEBYTECODE: '1', PYTHONUTF8: '1', SLOP_VERIFY_CHILD: '1' },
    cmdDir: wt + '/slop-exp/_cmd',
  };
}

function sandboxText(sandbox, wt) {
  if (sandbox.available) {
    return [
      '- コマンドは PowerShell ツールで実行する（Bash ツールは使えない）。コマンドは Microsoft MXC のサンドボックスの中で実行される。',
      '  - 毎回 ' + wt + ' を作業フォルダとして始まる。Set-Location（cd）は次の呼び出しに残らない。',
      '  - 書けるのは ' + wt + ' の中だけ。ネットワークは使えない。作業場所の外は、許された道具（Python 環境・Git・PowerShell）を除いて読めない。',
      '  - Git Bash（bash.exe・sh.exe）は起動できない。git は読み取り（log・show・diff・status・grep）だけ使える。',
      '  - PYTHONPATH などの環境変数は、あらかじめ設定してある。',
    ].join('\n');
  }
  return [
    '- コマンドは PowerShell ツールで実行する（Bash ツールは使えない）。この機械ではサンドボックスが使えない（' + (sandbox.reason || '理由不明') + '）。',
    '  - 作業場所の外に書き込まない。書き込むと、検証の点検を通らない。',
  ].join('\n');
}

function pythonText(py) {
  if (!py) return '- Python 環境は見つからなかった（リポジトリに .venv がない）。Python が要る検証は、実行環境の理由で実行できないと書く。';
  return [
    '- Python: ' + py.python + '。PYTHONPATH に ' + py.pythonpath + ' を指定して実行する（`python -I` は PYTHONPATH を無視するので使わない）。',
    "  例: `$env:PYTHONPATH = '" + py.pythonpath + "'; & '" + py.python + "' slop-exp/check_1.py`",
  ].join('\n');
}

function printRun(run) {
  console.log(JSON.stringify({ status: run.status, out: run.out, worktree: run.worktree, commit: run.commit,
    sandbox: run.sandbox, summary: run.summary, checks: run.checks, error: run.error, keptWorktree: run.keptWorktree }, null, 2));
}

async function prepare(argv) {
  const a = parseArgs(argv);
  const repo = slash(git(path.resolve(a.repo), ['rev-parse', '--show-toplevel']));
  const setup = repoSetup(repo);
  const id = a['run-id'] || newRunId();
  const workRoot = slash(path.resolve(a['work-root']));
  const out = slash(path.resolve(a.out || path.join(workRoot, 'runs', id)));
  const wt = slash(path.join(workRoot, 'worktrees', id));
  const run = { runId: id, startedAt: new Date().toISOString(), repo, worktree: wt, out, args: a, status: 'preparing', checks: {} };
  const saveRun = () => fs.writeFileSync(path.join(out, 'run.json'), JSON.stringify(run, null, 2) + '\n');
  fs.mkdirSync(path.join(out, 'raw'), { recursive: true });
  let findings = [];
  try {
    let input;
    if (a.findings === '-') {
      input = fs.readFileSync(0, 'utf8');
      fs.writeFileSync(path.join(out, 'input.txt'), input);
    } else input = fs.readFileSync(a.findings, 'utf8');
    findings = parseFindings(input);
    const reviewIds = findings.map(f => f.id);
    fs.writeFileSync(path.join(out, 'findings.json'), JSON.stringify(findings, null, 2) + '\n');

    run.baseCommit = git(repo, ['rev-parse', 'HEAD^{commit}']);
    run.commit = snapshotCommit(repo);
    run.original = { before: originalState(repo) };
    saveRun();

    git(repo, ['worktree', 'add', '--detach', wt, run.commit]);
    if (setup.submodules) git(wt, ['submodule', 'update', '--init']);
    run.setup = setup;
    run.copiedIgnored = copyIgnored(setup.copyIgnored, repo, wt);
    run.python = setup.python ? { python: setup.python, pythonpath: slash(path.join(wt, setup.pythonpath)) } : null;

    run.sandbox = sandboxProbe(workRoot);
    const spec = { ...sandboxSpec(setup, repo, wt, run.python), sdkDir: run.sandbox.sdkDir };
    fs.writeFileSync(path.join(out, 'sandbox.json'), JSON.stringify(spec, null, 2) + '\n');

    run.policyPath = slash(a.policy ? path.resolve(a.policy) : path.join(ROOT, 'policy', 'REVIEW.md'));
    const policy = fs.readFileSync(run.policyPath, 'utf8');
    run.policy = policy.split(/\r?\n/)[0].replace(/^#\s*/, '');
    const template = fs.readFileSync(path.join(ROOT, 'templates', 'wrapper.md'), 'utf8');
    run.wrapper = template.split(/\r?\n/)[0].replace(/^#\s*/, '');
    const vals = {
      WORKTREE: wt, OUTDIR: wt + '/slop-exp', COMMIT: run.commit, PYTHON_ENV: pythonText(run.python),
      SANDBOX: sandboxText(run.sandbox, wt), REPO_RULES: setup.rules.map(r => '- ' + r).join('\n'),
      NEXT_ID: String(Math.max(...reviewIds) + 1), POLICY: policy.trim(), SCOPE: a.scope,
      FINDINGS: JSON.stringify(findings, null, 2),
    };
    fs.writeFileSync(path.join(out, 'prompt.md'), template.replace(/\{\{(\w+)\}\}/g, (m, k) => (k in vals ? vals[k] : m)));
    run.status = 'prepared';
  } catch (e) {
    run.status = 'failed';
    run.error = String(e && e.stack || e);
    run.durationMin = 0;
    if (fs.existsSync(wt)) run.keptWorktree = wt;
    try { fs.writeFileSync(path.join(out, 'delivery.md'), composeDelivery(run, findings, null)); }
    catch (e2) { run.deliveryError = String(e2 && e2.stack || e2); }
  } finally {
    saveRun();
    printRun(run);
  }
}

// The verdicts array from the verifier's final answer, when it wrote no verdicts.json:
// a bare array, an object holding one under "verdicts" or "findings", or a JSON block.
function verdictsFromText(text) {
  const tryParse = s => { try { return JSON.parse(s); } catch { return undefined; } };
  const pick = v => (Array.isArray(v) ? v : v && (Array.isArray(v.verdicts) ? v.verdicts : Array.isArray(v.findings) ? v.findings : undefined));
  const whole = pick(tryParse(text.trim()));
  if (whole) return whole;
  for (const m of text.matchAll(/```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```/g)) {
    const v = pick(tryParse(m[1]));
    if (v) return v;
  }
  // last resort: the outermost [...] (an answer whose wrapping object is cut short)
  const i = text.indexOf('['), j = text.lastIndexOf(']');
  return i >= 0 && j > i ? pick(tryParse(text.slice(i, j + 1))) || null : null;
}

function parseFinishArgs(argv) {
  const a = { 'agent-status': 'completed' };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--keep') { a.keep = true; continue; }
    if (!k.startsWith('--') || argv[i + 1] === undefined) throw new Error('bad argument: ' + k);
    a[k.slice(2)] = argv[++i];
  }
  if (!a.out) throw new Error('--out is required');
  if (!['completed', 'failed', 'stopped'].includes(a['agent-status'])) throw new Error('--agent-status must be completed, failed or stopped');
  return a;
}

async function finish(argv) {
  const a = parseFinishArgs(argv);
  const out = slash(path.resolve(a.out));
  const run = JSON.parse(fs.readFileSync(path.join(out, 'run.json'), 'utf8'));
  const saveRun = () => fs.writeFileSync(path.join(out, 'run.json'), JSON.stringify(run, null, 2) + '\n');
  const outRel = 'slop-exp';
  const wt = run.worktree;
  let findings = [];
  let verdicts = null;
  let keep = !!a.keep;
  run.agentStatus = a['agent-status'];
  if (a['cost-usd'] !== undefined) run.costUsd = Number(a['cost-usd']);
  if (a.reason) (run.notes ||= []).push(a.reason);
  run.checks ||= {};
  try {
    findings = JSON.parse(fs.readFileSync(path.join(out, 'findings.json'), 'utf8'));
    const reviewIds = findings.map(f => f.id);
    const finalPath = path.join(out, 'raw', 'final.txt');
    if (fs.existsSync(finalPath)) run.finalText = fs.readFileSync(finalPath, 'utf8');

    run.checks.worktree = fs.existsSync(wt);
    if (run.checks.worktree) {
      run.checks.head = git(wt, ['rev-parse', 'HEAD']) === run.commit;
      const status = git(wt, ['status', '--porcelain', '--untracked-files=all']).split('\n').filter(Boolean);
      run.checks.changedOutsideOutdir = status.filter(l => !l.slice(3).startsWith(outRel + '/'));
      const work = path.join(wt, outRel);
      if (fs.existsSync(work)) fs.cpSync(work, path.join(out, 'work'), { recursive: true });
      for (const f of ['report.md', 'verdicts.json']) {
        if (fs.existsSync(path.join(work, f))) fs.copyFileSync(path.join(work, f), path.join(out, f));
      }
    } else {
      run.checks.head = false;
      run.checks.changedOutsideOutdir = ['(worktree missing: ' + wt + ')'];
    }
    try { verdicts = JSON.parse(fs.readFileSync(path.join(out, 'verdicts.json'), 'utf8')); }
    catch { verdicts = verdictsFromText(run.finalText || ''); if (verdicts) run.checks.verdictsFrom = 'final answer'; }
    const v = validateVerdicts(verdicts, reviewIds);
    run.checks.verdictProblems = v.problems;
    run.checks.missingIds = v.missing;

    const sandboxed = !!(run.sandbox && run.sandbox.available);
    let originalOk = true;
    if (run.original && run.original.before) {
      const c = compareOriginal(run.repo, run.original.before);
      run.original.after = c.after;
      run.checks.original = { unchanged: c.unchanged, headMoved: c.headMoved, refChanged: c.refChanged, changed: c.changed };
      if (!c.unchanged) {
        const what = [c.headMoved ? 'HEAD が動いた' : '', c.refChanged ? 'ブランチが変わった' : '',
          c.changed.length ? 'ファイル: ' + c.changed.slice(0, 10).join(', ') + (c.changed.length > 10 ? ' ほか' : '') : ''].filter(Boolean).join('、');
        if (sandboxed) {
          (run.notes ||= []).push('検証中に元の checkout が変わった（' + what + '）。推論: 検証役のコマンドはサンドボックスで元の checkout に書けないので、検証役以外による変更と考えられる。');
        } else {
          originalOk = false;
          (run.notes ||= []).push('検証中に元の checkout が変わった（' + what + '）。サンドボックスがないため、検証役が書いた可能性を否定できない。');
        }
      }
    }
    const ok = run.agentStatus === 'completed' && run.checks.head && run.checks.changedOutsideOutdir.length === 0
      && verdicts && v.problems.length === 0 && v.missing.length === 0 && originalOk;
    run.status = ok ? 'ok' : (Array.isArray(verdicts) ? 'invalid' : 'failed');
    if (!ok) keep = true;
    if (Array.isArray(verdicts)) {
      const count = s => verdicts.filter(x => x.severity === s).length;
      run.summary = { Important: count('Important'), 'Important-env': count('Important-env'), Nit: count('Nit'),
        new: verdicts.filter(x => x.origin === 'new').length };
    } else verdicts = null;
    if (run.agentStatus !== 'completed') run.error = '検証役が終わらなかった（' + run.agentStatus + '）';
  } catch (e) {
    run.status = 'failed';
    run.error = String(e && e.stack || e);
    keep = true;
  } finally {
    run.durationMin = +((Date.now() - Date.parse(run.startedAt)) / 60000).toFixed(1);
    run.finishedAt = new Date().toISOString();
    if (fs.existsSync(wt)) {
      if (keep) run.keptWorktree = wt;
      else {
        git(run.repo, ['worktree', 'remove', '--force', wt], { allowFail: true });
        git(run.repo, ['worktree', 'prune'], { allowFail: true });
      }
    }
    try { fs.writeFileSync(path.join(out, 'delivery.md'), composeDelivery(run, findings, verdicts)); }
    catch (e) { run.deliveryError = String(e && e.stack || e); }
    saveRun();
    printRun(run);
  }
}

const sub = process.argv[2];
const entry = sub === 'prepare' ? () => prepare(process.argv.slice(3))
  : sub === 'finish' ? () => finish(process.argv.slice(3))
  : () => { throw new Error('usage: verify-findings.mjs prepare|finish ... (see the header of this file)'); };
entry().catch(e => { console.error(e); process.exit(1); });
