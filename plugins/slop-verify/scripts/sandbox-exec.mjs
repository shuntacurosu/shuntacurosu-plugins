#!/usr/bin/env node
// slop-verify: run one shell command of the verifier inside a Microsoft MXC sandbox
// (a process container on Windows), so that it can write only where the spec allows.
//
// Usage:
//   node sandbox-exec.mjs --probe --sdk-dir <dir>
//   node sandbox-exec.mjs --spec <sandbox.json> [--timeout-ms <ms>] [--log <commands.jsonl>]   (command on stdin)
//
// sandbox.json (written by verify-findings.mjs prepare):
//   { cwd, shell, rw: [], ro: [], deny: [], env: {}, cmdDir, sdkDir }
// sdkDir holds node_modules/@microsoft/mxc-sdk, which prepare installs on first use.
// The command is written to <cmdDir>/<id>.ps1 and run by the shell (pwsh) in the sandbox.
// Prints one JSON object: { code, stdout, stderr, timedOut, ms, id }.
// Exit code: 0 when the sandbox ran (the command's own exit code is in "code"),
// 2 on a usage error, 3 when MXC is not available on this machine.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_INLINE = 30000;
const STATUS_DLL_INIT_FAILED = [-1073741502, 3221225794];
const BOM = '\u{feff}';

// Variables passed from this process into the sandbox; everything else (tokens, the
// session's own variables) stays out. A spec may name more in passEnv.
const PASS_ENV = ['PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP',
  'USERPROFILE', 'USERNAME', 'USERDOMAIN', 'HOMEDRIVE', 'HOMEPATH', 'HOME', 'APPDATA', 'LOCALAPPDATA',
  'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)', 'COMMONPROGRAMW6432', 'PUBLIC', 'ALLUSERSPROFILE', 'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'PROCESSOR_LEVEL', 'PROCESSOR_REVISION', 'OS',
  'COMPUTERNAME', 'PSMODULEPATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ'];

function sandboxEnv(spec) {
  const pass = new Set([...PASS_ENV, ...(spec.passEnv || []).map(k => k.toUpperCase())]);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => pass.has(k.toUpperCase())));
  return { ...env, NO_COLOR: '1', ...(spec.env || {}) };
}

function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--probe') { a.probe = true; continue; }
    if (!k.startsWith('--') || argv[i + 1] === undefined) throw new Error('bad argument: ' + k);
    a[k.slice(2)] = argv[++i];
  }
  return a;
}

async function sdk(sdkDir) {
  if (!sdkDir) return { loadError: 'no SDK folder given' };
  const entry = path.join(sdkDir, 'node_modules', '@microsoft', 'mxc-sdk', 'dist', 'index.js');
  try { return await import(pathToFileURL(entry).href); }
  catch (e) { return { loadError: String(e && e.message || e) }; }
}

async function probe(sdkDir) {
  const m = await sdk(sdkDir);
  if (m.loadError) return { available: false, reason: 'mxc-sdk not installed: ' + m.loadError };
  try {
    const s = m.getPlatformSupport();
    return { available: !!s.isSupported, reason: s.isSupported ? undefined : (s.reason || 'not supported'),
      methods: s.availableMethods, tier: s.isolationTier };
  } catch (e) { return { available: false, reason: String(e && e.message || e) }; }
}

function clip(text, file) {
  if (text.length <= MAX_INLINE) return { text };
  fs.writeFileSync(file, text);
  const half = MAX_INLINE / 2;
  return { text: text.slice(0, half) + '\n\n[slop-verify] 出力が長いので中ほどを省いた（' + text.length
    + ' 文字）。全文: ' + file.replace(/\\/g, '/') + '\n\n' + text.slice(-half), file };
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.probe) { console.log(JSON.stringify(await probe(a['sdk-dir']))); return 0; }
  if (!a.spec) throw new Error('--spec is required');
  const spec = JSON.parse(fs.readFileSync(a.spec, 'utf8'));
  const command = fs.readFileSync(0, 'utf8');
  const timeoutMs = Math.max(1000, Number(a['timeout-ms'] || 120000));
  const m = await sdk(spec.sdkDir);
  const support = m.loadError ? { isSupported: false } : m.getPlatformSupport();
  if (!support.isSupported) {
    console.log(JSON.stringify({ unavailable: m.loadError || support.reason || 'MXC is not supported here' }));
    return 3;
  }

  const id = Date.now().toString(36) + '-' + Math.random().toString(16).slice(2, 6);
  fs.mkdirSync(spec.cmdDir, { recursive: true });
  const ps1 = path.join(spec.cmdDir, id + '.ps1');
  const prelude = [
    "$ErrorActionPreference = 'Continue'",
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$OutputEncoding = [System.Text.Encoding]::UTF8',
    "if ($PSStyle) { $PSStyle.OutputRendering = 'PlainText' }",
    "Set-Location -LiteralPath '" + spec.cwd.replace(/'/g, "''") + "'",
    '',
  ].join('\r\n');
  fs.writeFileSync(ps1, BOM + prelude + command.replace(/\r?\n/g, '\r\n') + '\r\n');
  // exit code: the last native command's, else 1 when the command wrote any PowerShell error.
  const inner = "& { $slopErrors = $Error.Count; . '" + ps1.replace(/'/g, "''") + "'; if ($LASTEXITCODE) { exit $LASTEXITCODE } elseif ($Error.Count -gt $slopErrors) { exit 1 } }";
  const commandLine = '"' + spec.shell + '" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "' + inner.replace(/"/g, '\\"') + '"';

  const tools = m.getAvailableToolsPolicy(process.env);
  const temp = m.getTemporaryFilesPolicy();
  const config = m.createConfigFromPolicy({
    version: '0.8.0-alpha',
    filesystem: {
      readonlyPaths: [...tools.readonlyPaths, ...(spec.ro || [])],
      readwritePaths: [...temp.readwritePaths, ...(spec.rw || [])],
      deniedPaths: spec.deny || [],
    },
    timeoutMs,
    ui: { allowWindows: true },
  });
  config.process.commandLine = commandLine;
  config.process.cwd = spec.cwd;
  config.process.env = Object.entries(sandboxEnv(spec)).map(([k, v]) => k + '=' + v);

  const t0 = Date.now();
  const child = m.spawnSandboxFromConfig(config, { usePty: false });
  const out = [], err = [];
  child.stdout?.on('data', d => out.push(Buffer.from(d)));
  child.stderr?.on('data', d => err.push(Buffer.from(d)));
  let timedOut = false;
  const guard = setTimeout(() => { timedOut = true; try { child.kill(); } catch { /* gone */ } }, timeoutMs + 15000);
  const code = await new Promise(res => { child.on('close', c => res(c)); child.on('error', e => { err.push(Buffer.from(String(e))); res(-1); }); });
  clearTimeout(guard);
  const ms = Date.now() - t0;
  if (ms >= timeoutMs) timedOut = true;

  const stdout = Buffer.concat(out).toString('utf8');
  let stderr = Buffer.concat(err).toString('utf8');
  if (STATUS_DLL_INIT_FAILED.includes(code)) {
    stderr += '\n[slop-verify] 終了コード 0xC0000142: このサンドボックスの中では起動できないプログラムです（Git Bash の bash.exe・sh.exe など）。同じことを PowerShell のコマンドで書いてください。';
  }
  if (timedOut) stderr += '\n[slop-verify] ' + timeoutMs + ' ミリ秒で打ち切った（timeout を大きくするか、処理を分けてください。最大 540000）。';
  const so = clip(stdout, path.join(spec.cmdDir, id + '.stdout.txt'));
  const se = clip(stderr, path.join(spec.cmdDir, id + '.stderr.txt'));
  const res = { code, stdout: so.text, stderr: se.text, timedOut, ms, id };
  if (a.log) {
    fs.mkdirSync(path.dirname(a.log), { recursive: true });
    fs.appendFileSync(a.log, JSON.stringify({ t: new Date().toISOString(), id, code, ms, timedOut,
      stdoutChars: stdout.length, stderrChars: stderr.length, command: command.slice(0, 4000) }) + '\n');
  }
  console.log(JSON.stringify(res));
  return 0;
}

main().then(c => process.exit(c), e => { console.error(String(e && e.stack || e)); process.exit(2); });
