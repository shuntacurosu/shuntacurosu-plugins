#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_INLINE = 30000;
const TIMEOUT_MARK = '__slop_verify_timeout__';
const sq = s => "'" + String(s).replace(/'/g, "'\\''") + "'";

const PLATFORMS = {
  win32: {
    envAllow: ['PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP',
      'USERPROFILE', 'USERNAME', 'USERDOMAIN', 'HOMEDRIVE', 'HOMEPATH', 'HOME', 'APPDATA', 'LOCALAPPDATA',
      'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'COMMONPROGRAMFILES',
      'COMMONPROGRAMFILES(X86)', 'COMMONPROGRAMW6432', 'PUBLIC', 'ALLUSERSPROFILE', 'NUMBER_OF_PROCESSORS',
      'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'PROCESSOR_LEVEL', 'PROCESSOR_REVISION', 'OS',
      'COMPUTERNAME', 'PSMODULEPATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ'],
    trial: shell => ({ commandLine: '"' + shell + '" -NoLogo -NoProfile -NonInteractive -Command "exit 0"', cwd: process.env.SYSTEMROOT }),
    mayNeedDrive: true,
    timeoutSlackMs: 0,
    ui: { allowWindows: true },
    writeCommand(spec, id, command) {
      const ps1 = path.join(spec.cmdDir, id + '.ps1');
      const prelude = [
        "$ErrorActionPreference = 'Continue'",
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
        '$OutputEncoding = [System.Text.Encoding]::UTF8',
        "if ($PSStyle) { $PSStyle.OutputRendering = 'PlainText' }",
        "Set-Location -LiteralPath '" + spec.cwd.replace(/'/g, "''") + "'",
        '',
      ].join('\r\n');
      fs.writeFileSync(ps1, '\u{feff}' + prelude + command.replace(/\r?\n/g, '\r\n') + '\r\n');
      const inner = "& { $slopErrors = $Error.Count; . '" + ps1.replace(/'/g, "''") + "'; if ($LASTEXITCODE) { exit $LASTEXITCODE } elseif ($Error.Count -gt $slopErrors) { exit 1 } }";
      return '"' + spec.shell + '" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "' + inner.replace(/"/g, '\\"') + '"';
    },
    explain(code) {
      if (code !== -1073741502 && code !== 3221225794) return '';
      return '\n[slop-verify] Exit code 0xC0000142: this program cannot start inside this sandbox (for example, Git Bash bash.exe or sh.exe). Write the same thing as PowerShell commands.';
    },
    killLeftovers: () => 0,
  },
  // MXC 0.8.0's timeout kills only the outer bwrap; the inner one (pid 1 of the sandbox) waits for
  // every child, so the command would run on.
  linux: {
    envAllow: ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TZ'],
    trial: () => ({ commandLine: 'true', cwd: '/' }),
    timeoutSlackMs: 5000,
    writeCommand(spec, id, command, timeoutMs) {
      const sh = path.join(spec.cmdDir, id + '.sh');
      fs.writeFileSync(sh, 'cd -- ' + sq(spec.cwd) + ' || exit 125\n' + command.replace(/\r\n/g, '\n') + '\n');
      const run = path.join(spec.cmdDir, id + '.run.sh');
      fs.writeFileSync(run, [
        '"$1" --noprofile --norc "$2" &',
        'main=$!',
        '( sleep "$3"; echo ' + TIMEOUT_MARK + ' >&2; kill -KILL -1 ) 2>/dev/null &',
        'wait "$main"; rc=$?',
        'kill -KILL -1 2>/dev/null',
        'exit "$rc"', ''].join('\n'));
      const sec = Math.max(1, Math.floor(timeoutMs / 1000));
      return 'exec ' + sq(spec.shell) + ' --noprofile --norc ' + sq(run) + ' ' + sq(spec.shell) + ' ' + sq(sh) + ' ' + sec;
    },
    explain: () => '',
    killLeftovers(id) {
      let n = 0;
      for (const p of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(p) || Number(p) === process.pid) continue;
        let cl = '';
        try { cl = fs.readFileSync('/proc/' + p + '/cmdline', 'utf8'); } catch { continue; }
        if (cl.includes(id)) { try { process.kill(Number(p), 'SIGKILL'); n++; } catch {} }
      }
      return n;
    },
  },
};
const OS = PLATFORMS[process.platform];

function sandboxEnv(spec) {
  const pass = new Set(OS.envAllow);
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
  if (!OS) return { loadError: 'the MXC sandbox is not supported on ' + process.platform };
  if (!sdkDir) return { loadError: 'no SDK folder given' };
  const entry = path.join(sdkDir, 'node_modules', '@microsoft', 'mxc-sdk', 'dist', 'index.js');
  try { return await import(pathToFileURL(entry).href); }
  catch (e) { return { loadError: String(e && e.message || e) }; }
}

function spawn(m, config) {
  const child = m.spawnSandboxFromConfig(config, { usePty: false });
  const out = [], err = [];
  child.stdout?.on('data', d => out.push(Buffer.from(d)));
  child.stderr?.on('data', d => err.push(Buffer.from(d)));
  const done = new Promise(res => {
    child.on('close', (c, sig) => res(c ?? (sig ? 128 : -1)));
    child.on('error', e => { err.push(Buffer.from(String(e))); res(-1); });
  });
  return { child, done, stdout: () => Buffer.concat(out).toString('utf8'), stderr: () => Buffer.concat(err).toString('utf8') };
}

// When pwsh is on PATH, MXC adds the root of the system drive to the tools, and with it everything the
// user can read there. Versions before 7.7 may need that to start, so the probe tries without it.
function toolPaths(m, wholeDrive) {
  const paths = m.getAvailableToolsPolicy(process.env).readonlyPaths;
  return wholeDrive ? paths : paths.filter(p => path.parse(p).root !== p);
}

// getPlatformSupport() on Linux checks only the bwrap version: in a default Docker container it says
// "supported" while bwrap cannot create namespaces. There one real run decides.
async function trialRun(m, shell) {
  const config = m.createConfigFromPolicy({
    version: '0.8.0-alpha',
    filesystem: { readonlyPaths: toolPaths(m), readwritePaths: [] },
    timeoutMs: 30000,
    ...(OS.ui ? { ui: OS.ui } : {}),
  });
  Object.assign(config.process, OS.trial(shell));
  const s = spawn(m, config);
  const code = await s.done;
  return code === 0 ? undefined : 'a trial run in the sandbox failed: ' + (s.stderr().trim().slice(0, 500) || 'exit ' + code);
}

async function probe(sdkDir, shell) {
  const m = await sdk(sdkDir);
  if (m.loadError) return { available: false, reason: 'mxc-sdk not installed: ' + m.loadError };
  try {
    const s = m.getPlatformSupport();
    const info = { methods: s.availableMethods, tier: s.isolationTier };
    if (!s.isSupported) return { available: false, reason: s.reason || 'not supported', ...info };
    const failed = await trialRun(m, shell);
    if (failed && OS.mayNeedDrive) return { available: true, wholeDrive: failed, ...info };
    return { available: !failed, reason: failed, ...info };
  } catch (e) { return { available: false, reason: String(e && e.message || e) }; }
}

function clip(text, file) {
  if (text.length <= MAX_INLINE) return { text };
  fs.writeFileSync(file, text);
  const half = MAX_INLINE / 2;
  return { text: text.slice(0, half) + '\n\n[slop-verify] The output is long, so the middle was left out (' + text.length
    + ' characters). Full text: ' + file.replace(/\\/g, '/') + '\n\n' + text.slice(-half), file };
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.probe) { console.log(JSON.stringify(await probe(a['sdk-dir'], a.shell))); return 0; }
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
  const config = m.createConfigFromPolicy({
    version: '0.8.0-alpha',
    filesystem: {
      readonlyPaths: [...toolPaths(m, spec.wholeDrive), ...(spec.ro || [])],
      // Without getTemporaryFilesPolicy(), which grants the user's whole temp folder. MXC gives each
      // sandbox a private one instead.
      readwritePaths: spec.rw || [],
      deniedPaths: spec.deny || [],
    },
    timeoutMs: timeoutMs + OS.timeoutSlackMs,
    ...(OS.ui ? { ui: OS.ui } : {}),
  });
  config.process.commandLine = OS.writeCommand(spec, id, command, timeoutMs);
  config.process.cwd = spec.cwd;
  config.process.env = Object.entries(sandboxEnv(spec)).map(([k, v]) => k + '=' + v);

  const t0 = Date.now();
  const s = spawn(m, config);
  let timedOut = false, killed = 0;
  s.child.on('exit', () => setTimeout(() => { killed += OS.killLeftovers(id); }, 500));
  const guard = setTimeout(() => { timedOut = true; killed += OS.killLeftovers(id); try { s.child.kill('SIGKILL'); } catch {} }, timeoutMs + 15000);
  const code = await s.done;
  clearTimeout(guard);
  const ms = Date.now() - t0;
  if (ms >= timeoutMs) timedOut = true;

  const stdout = s.stdout();
  let stderr = s.stderr();
  if (stderr.includes(TIMEOUT_MARK)) { timedOut = true; stderr = stderr.split(TIMEOUT_MARK + '\n').join(''); }
  stderr += OS.explain(code);
  if (!spec.wholeDrive && stderr.includes('require read-only access to the root drive')) {
    stderr += '\n[slop-verify] MXC adds the message about the root drive to every failed command. PowerShell did start here before, so look for the cause in the rest of the output.';
  }
  if (timedOut) stderr += '\n[slop-verify] Stopped after ' + timeoutMs + ' ms (raise the timeout or split the work; max 540000).';
  const so = clip(stdout, path.join(spec.cmdDir, id + '.stdout.txt'));
  const se = clip(stderr, path.join(spec.cmdDir, id + '.stderr.txt'));
  const res = { code, stdout: so.text, stderr: se.text, timedOut, ms, id, ...(killed ? { killedLeftovers: killed } : {}) };
  if (a.log) {
    fs.mkdirSync(path.dirname(a.log), { recursive: true });
    fs.appendFileSync(a.log, JSON.stringify({ t: new Date().toISOString(), id, code, ms, timedOut,
      stdoutChars: stdout.length, stderrChars: stderr.length, command: command.slice(0, 4000) }) + '\n');
  }
  console.log(JSON.stringify(res));
  return 0;
}

main().then(c => process.exit(c), e => { console.error(String(e && e.stack || e)); process.exit(2); });
