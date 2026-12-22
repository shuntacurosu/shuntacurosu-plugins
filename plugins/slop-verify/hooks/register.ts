import type { Register } from 'claude-code'
import { parseFindings } from '../scripts/parse-findings.mjs'
import type { Part, SubRun } from '../types'

let subLeft = 0
function showStatus($: any) {
  $.ui.status(subLeft ? `verifying: ${subLeft}` : undefined)
}

const skillTexts = new Set<string>()
const reviewers = new Set<string>()
const answers = new Map<string, string>()

function notice(findings: Array<Record<string, unknown>>, out: string): string {
  const by = (s: string) => findings.filter(f => f.severity === s).length
  return [
    `[slop-verify] /code-review is done. A verifier that can run code is checking its ${findings.length} findings (important ${by('important')}, nit ${by('nit')}, pre_existing ${by('pre_existing')}) for event and harm (often 15 to 55 minutes).`,
    'The verified report arrives in a new message as soon as it is done. Until then, do not start acting on the findings of this review.',
    `Verification record: ${out}`,
  ].join('\n')
}

function newRunId(now: number): string {
  const iso = new Date(now).toISOString()
  return iso.slice(0, 10).replaceAll('-', '') + '-' + iso.slice(11, 19).replaceAll(':', '') + '-' + Math.random().toString(16).slice(2, 6)
}

const SUB_KEY = 'subagent-runs'
const TICK_MS = 15_000
const TAKEOVER_TICKS = 8
const SUB_MAX_MS = 120 * 60 * 1000
const STUCK_MS = 15 * 60 * 1000
const SCOPE = 'What the last /code-review looked at (this commit is a copy of the working tree when the review ended)'

const SYSTEM_PROMPT = [
  'You are the slop-verify verifier.',
  'Verify the review findings by following the wrapper, the verification criteria and the target findings in the first message.',
  'Your workspace is a temporary copy (git worktree) made for verification.',
].join('\n')

const GUIDE_BASH = [
  'The Bash tool is not available in this verification (commands run only through the PowerShell tool, inside the sandbox). ',
  'Run the same thing with the PowerShell tool. ',
  'Examples: ls → Get-ChildItem, cat f → Get-Content f, grep -n x f → Select-String -Pattern x -Path f, ',
  'head -n 20 f → Get-Content f -TotalCount 20, python x.py → & \'<the Python named in the wrapper>\' x.py',
].join('')
const GUIDE_BG = 'In this verification, commands cannot run in the background (run_in_background). Run them in the foreground, with a timeout (milliseconds, max 540000) if needed.'
const guideOutside = (wt: string) => 'In this verification, files outside the workspace (' + wt + ') cannot be read or written. Give a path inside the workspace.'
const PATH_KEYS: Record<string, string> = { Read: 'file_path', Write: 'file_path', Edit: 'file_path', NotebookEdit: 'notebook_path', Grep: 'path', Glob: 'path' }
const GUIDE_GITBASH = 'Git Bash (bash.exe, sh.exe) and WSL cannot start inside this sandbox. Write the same thing as PowerShell commands.'

let verifierType: string | undefined
const agentPart = new Map<string, { runId: string, index: number }>()
let ticking = false
const watched = new Map<string, { sessionId: string, beat: number | undefined, ticks: number }>()

async function isOff($: any): Promise<boolean> {
  return (await $.env.get('SLOP_VERIFY_OFF')) === '1' || (await $.env.get('SLOP_VERIFY_CHILD')) === '1'
}

async function allRuns($: any): Promise<Record<string, SubRun>> {
  return ((await $.store.get(SUB_KEY)) ?? {}) as Record<string, SubRun>
}

async function updateRun($: any, runId: string, fn: (r: SubRun | undefined) => SubRun | undefined): Promise<SubRun | undefined> {
  for (let i = 0; i < 8; i++) {
    const held = await $.store.get(SUB_KEY, { isVersioned: true })
    const all = { ...((held.value ?? {}) as Record<string, SubRun>) }
    const next = fn(all[runId])
    if (!next) return all[runId]
    all[runId] = next
    const r = await $.store.set(SUB_KEY, all, { ifVersion: held.version })
    if (r.isSet) return next
  }
  throw new Error('slop-verify: the run store stayed busy')
}

async function setPhase($: any, runId: string, phase: SubRun['phase'], extra: Partial<SubRun> = {}) {
  const at = await $.clock.now()
  return updateRun($, runId, r => (r ? { ...r, ...extra, phase, phaseAt: at } : undefined))
}

async function changePart($: any, runId: string, index: number, over: Partial<Part>, extra: Partial<SubRun> = {}) {
  await updateRun($, runId, r => (r?.parts && !r.late && (r.phase === 'preparing' || r.phase === 'spawned')
    ? { ...r, ...extra, parts: r.parts.map((p, i) => (i === index ? { ...p, ...over } : p)) } : undefined))
}

async function partOfAgent($: any, agentId: string | undefined): Promise<{ run: SubRun, part: Part, index: number } | undefined> {
  if (!agentId) return undefined
  const all = await allRuns($)
  if (!agentPart.has(agentId)) {
    for (const run of Object.values(all)) {
      const index = run.parts?.findIndex(p => p.agentId === agentId) ?? -1
      if (index >= 0) agentPart.set(agentId, { runId: run.runId, index })
    }
  }
  const known = agentPart.get(agentId)
  const run = known && all[known.runId]
  const part = known && run?.parts?.[known.index]
  return run && part ? { run, part, index: known.index } : undefined
}

async function sessionCost($: any): Promise<number | undefined> {
  try {
    const u = await $.session.usage()
    return typeof u?.cost?.usd === 'number' ? u.cost.usd : undefined
  } catch { return undefined }
}

function lastJson(text: string): any {
  const t = text.trim()
  try { return JSON.parse(t) } catch {}
  const i = t.lastIndexOf('\n{')
  try { return JSON.parse(i >= 0 ? t.slice(i + 1) : t) } catch { return undefined }
}

async function registerVerifier($: any) {
  const model = (await $.env.get('SLOP_VERIFY_MODEL')) || 'opus'
  const effort = (await $.env.get('SLOP_VERIFY_EFFORT')) || 'xhigh'
  const maxTurns = Number((await $.env.get('SLOP_VERIFY_MAX_TURNS')) || 400)
  const windows = (await $.env.get('OS')) === 'Windows_NT'
  // No isolation: 'worktree'. The engine never passes a mod's own spawn to that mod's
  // vcs.isolate hook (re-entry), so it would copy from origin/main or HEAD instead of
  // the snapshot. The worktree goes in as cwd, and tool.call fences the verifier into it.
  const { agent } = await $.agent.register({
    name: 'verifier',
    description: 'The verifier that slop-verify uses internally. Do not call it yourself.',
    prompt: SYSTEM_PROMPT,
    tools: [windows ? 'PowerShell' : 'Bash', 'Read', 'Write', 'Edit', 'Grep', 'Glob'],
    model,
    effort,
    permissionMode: 'auto',
    maxTurns,
    omitClaudeMd: true,
    background: true,
  })
  verifierType = agent
}

async function writeFallback($: any, run: SubRun, why: string) {
  let findingsJson = ''
  try { findingsJson = await $.fs.read(run.out + '/findings.json') } catch {
    try { findingsJson = await $.fs.read(run.out + '/input.txt') } catch { findingsJson = '[]' }
  }
  const text = [
    '[slop-verify] Verification of the ' + run.count + ' /code-review findings did not finish (' + why + ').',
    'Below are the review findings as they are, unverified.',
    '',
    '```json',
    findingsJson.trim(),
    '```',
    '',
    'Verification record: ' + run.out,
  ].join('\n')
  await $.fs.write(run.out + '/delivery.md', text)
}

async function startRun($: any, run: SubRun) {
  await setPhase($, run.runId, 'preparing')
  const parallel = await $.env.get('SLOP_VERIFY_PARALLEL')
  const argv = [
    'node', $.plugin.root + '/scripts/verify-findings.mjs', 'prepare',
    '--repo', run.cwd, '--findings', run.out + '/input.txt', '--work-root', run.workRoot,
    '--out', run.out, '--run-id', run.runId, '--scope', SCOPE,
    ...(run.policy ? ['--policy', run.policy] : []), ...(parallel ? ['--parallel', parallel] : []),
  ]
  let prepared: any
  try {
    const r = await $.process.run(argv, { cwd: run.cwd, timeoutMs: 10 * 60_000 })
    prepared = lastJson(r.stdout)
    if (!prepared) throw new Error('prepare printed no result (exit ' + r.exitCode + '): ' + r.stderr.slice(-500))
  } catch (err) {
    await writeFallback($, run, 'preparation failed: ' + String(err))
    await setPhase($, run.runId, 'finished')
    return
  }
  if (prepared.status !== 'prepared') {
    await setPhase($, run.runId, 'finished')
    return
  }
  if (!verifierType) await registerVerifier($)
  const parts: Part[] = prepared.parts.map((p: Part) => ({ out: p.out, worktree: p.worktree }))
  // Stored before the first spawn, because the fence and the sandbox of a verifier depend on it.
  await setPhase($, run.runId, 'preparing', { parts, commit: prepared.commit, sandbox: !!prepared.sandbox?.available, costBefore: await sessionCost($) })
  for (const [index, part] of parts.entries()) {
    try {
      const started = await $.agent.spawn({
        subagentType: verifierType, prompt: await $.fs.read(part.out + '/prompt.md'), cwd: part.worktree,
        description: 'slop-verify: verifier ' + (index + 1) + ' of ' + parts.length,
      })
      if (started.deny !== undefined) throw new Error(started.deny)
      agentPart.set(started.agentId, { runId: run.runId, index })
      await changePart($, run.runId, index, { agentId: started.agentId })
    } catch (err) {
      await changePart($, run.runId, index, { status: 'failed', error: 'Could not start verifier ' + (index + 1) + ': ' + String(err) })
    }
  }
  await setPhase($, run.runId, 'spawned', { spawnedAt: await $.clock.now() })
}

// `rest` is the status of the verifiers that have not ended.
async function finishRun($: any, seen: SubRun, rest: 'completed' | 'stopped', reason?: string) {
  const run = (await setPhase($, seen.runId, 'finishing')) ?? seen
  if (!run.parts) {
    await writeFallback($, run, 'an older version of slop-verify started it')
    await setPhase($, run.runId, 'finished')
    return
  }
  const cost = typeof run.costBefore === 'number' && typeof run.costAfter === 'number' ? run.costAfter - run.costBefore : undefined
  const why = [reason, ...run.parts.map(p => p.error)].filter(Boolean).join(' ')
  const argv = ['node', $.plugin.root + '/scripts/verify-findings.mjs', 'finish', '--out', run.out,
    '--agents', run.parts.map(p => p.status ?? rest).join(','),
    ...(cost !== undefined ? ['--cost-usd', cost.toFixed(4)] : []), ...(why ? ['--reason', why] : [])]
  try {
    for (;;) {
      const r = await $.process.run(argv, { cwd: run.cwd, timeoutMs: 10 * 60_000 })
      const done = lastJson(r.stdout)
      if (!done) await writeFallback($, run, 'the checks failed (exit ' + r.exitCode + ')')
      if (done?.status !== 'rerunning') break
      await setPhase($, run.runId, 'finishing')
    }
  } catch (err) {
    await writeFallback($, run, 'the checks failed: ' + String(err))
  }
  await setPhase($, run.runId, 'finished')
}

async function deliverRun($: any, run: SubRun) {
  let text: string
  try { text = await $.fs.read(run.out + '/delivery.md') } catch {
    await writeFallback($, run, 'there was no text to deliver')
    text = await $.fs.read(run.out + '/delivery.md')
  }
  const res = await $.prompt.submit({ text })
  if (res && typeof res === 'object' && 'drop' in res) return
  await setPhase($, run.runId, 'delivered')
  $.ui.toast('slop-verify: delivered the verification result')
}

async function beat($: any) {
  try {
    const sid: string = await $.session.id()
    for (const run of Object.values(await allRuns($))) {
      if (run.sessionId !== sid || run.phase === 'delivered') continue
      await updateRun($, run.runId, r => (r?.sessionId === sid ? { ...r, beat: (r.beat ?? 0) + 1 } : undefined))
    }
  } catch (err) {
    $.ui.log('slop-verify beat failed: ' + String(err), { to: 'debug' })
  }
}

// Counts ticks, not time: after a sleep the clock jumps for a session that is still alive.
function silentTicks(run: SubRun): number {
  const last = watched.get(run.runId)
  const ticks = last?.sessionId === run.sessionId && last.beat === run.beat ? last.ticks + 1 : 1
  watched.set(run.runId, { sessionId: run.sessionId, beat: run.beat, ticks })
  return ticks
}

async function takeOver($: any, seen: SubRun, sid: string): Promise<boolean> {
  const run = await updateRun($, seen.runId, r =>
    (r?.sessionId === seen.sessionId && r.beat === seen.beat ? { ...r, sessionId: sid } : undefined))
  return run?.sessionId === sid
}

async function tick($: any) {
  if (ticking) return
  ticking = true
  try {
    const sid = await $.session.id()
    const cwd = await $.session.cwd()
    const now = await $.clock.now()
    for (const run of Object.values(await allRuns($))) {
      if (run.phase === 'delivered') continue
      if (run.sessionId !== sid) {
        if (run.cwd !== cwd) continue
        if (silentTicks(run) < TAKEOVER_TICKS || !(await takeOver($, run, sid))) continue
        if (run.phase === 'queued' || run.phase === 'preparing') {
          await writeFallback($, run, 'the previous session ended before verification could start')
          await setPhase($, run.runId, 'finished')
        } else if (run.phase === 'spawned' || run.phase === 'finishing') {
          await finishRun($, run, 'stopped', 'The previous session ended, so the verifiers stopped.')
        }
        continue
      }
      if (run.phase === 'queued') await startRun($, run)
      else if (run.phase === 'spawned' && !run.late && now - (run.spawnedAt ?? run.phaseAt) > SUB_MAX_MS) {
        await updateRun($, run.runId, r => (r ? { ...r, late: true } : undefined))
        await finishRun($, run, 'stopped', 'Not every verifier finished within ' + SUB_MAX_MS / 60000 + ' minutes, so this was delivered without waiting for the rest (they are still running).')
      } else if (run.phase === 'spawned' && (run.parts ?? []).every(p => p.status)) await finishRun($, run, 'completed')
      else if ((run.phase === 'preparing' || run.phase === 'finishing') && now - run.phaseAt > STUCK_MS) {
        await writeFallback($, run, (run.phase === 'preparing' ? 'preparation' : 'the checks') + ' did not finish within ' + STUCK_MS / 60000 + ' minutes')
        await setPhase($, run.runId, 'finished')
      } else if (run.phase === 'finished') await deliverRun($, run)
    }
    subLeft = Object.values(await allRuns($)).filter(r => r.sessionId === sid && r.phase !== 'delivered').length
    showStatus($)
  } catch (err) {
    $.ui.log('slop-verify tick failed: ' + String(err), { to: 'debug' })
  } finally {
    ticking = false
  }
}

async function workRoot($: any): Promise<string> {
  try {
    const dir = (await $.process.hookEnv()).CLAUDE_PLUGIN_DATA
    if (dir) return dir.replace(/\\/g, '/')
  } catch {}
  const tmp = (await $.env.get('TEMP')) ?? (await $.env.get('TMPDIR')) ?? '/tmp'
  return tmp.replace(/\\/g, '/') + '/slop-verify'
}

async function queueRun($: any, answer: string, count: number): Promise<string> {
  const root = await workRoot($)
  const now = await $.clock.now()
  const runId = newRunId(now)
  const out = root + '/runs/' + runId
  await $.fs.write(out + '/input.txt', answer)
  const policy = await $.env.get('SLOP_VERIFY_POLICY')
  const run: SubRun = {
    runId, out, workRoot: root, cwd: await $.session.cwd(), sessionId: await $.session.id(),
    ...(policy ? { policy } : {}), count, phase: 'queued', phaseAt: now, createdAt: now,
  }
  await updateRun($, runId, () => run)
  return out
}

function isInside(root: string, p: string): boolean {
  const norm = (s: string) => {
    const parts: string[] = []
    for (const seg of s.replace(/\\/g, '/').split('/')) {
      if (seg === '' || seg === '.') { if (parts.length === 0) parts.push(''); continue }
      if (seg === '..') { if (parts.length > 1) parts.pop(); continue }
      parts.push(seg)
    }
    return parts.join('/').replace(/^\//, '').toLowerCase()
  }
  const absolute = /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('/') || p.startsWith('\\')
  const r = norm(root)
  const q = norm(absolute ? p : root + '/' + p)
  return q === r || q.startsWith(r + '/')
}

function looksLikeBash(command: string): boolean {
  if (/(^|[\\/'"\s])(bash|sh|wsl)\.exe\b/i.test(command)) return true
  return /(^|[;|({]\s*|&\s*)(bash|sh|wsl)(\s|$)/im.test(command)
}

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    if (!e.isInteractive || (await isOff($))) return started
    await registerVerifier($)
    $.clock.every(TICK_MS, () => { void beat($); void tick($) })
    await $.command.register({
      name: 'slop-verify-findings',
      description: 'slop-verify: send a findings JSON file to the verifier without going through /code-review',
      argumentHint: '<findings.json>',
    })
    return started
  })

  on('command.run', { command: 'slop-verify-findings' }, async ($, e) => {
    if (await isOff($)) return { text: 'slop-verify is off (SLOP_VERIFY_OFF or SLOP_VERIFY_CHILD is set), so nothing was queued.' }
    const file = e.args.trim().replace(/^"(.*)"$/, '$1')
    if (!file) return { text: 'Usage: /slop-verify-findings <findings JSON file>' }
    let answer: string
    try { answer = await $.fs.read(file) } catch (err) { return { text: 'Could not read the file: ' + String(err) } }
    const findings = parseFindings(answer)
    if (!findings?.length) return { text: 'No JSON array of findings found in: ' + file }
    const out = await queueRun($, answer, findings.length)
    subLeft += 1
    showStatus($)
    return { text: notice(findings, out) }
  })

  on('agent.offer', async ($, e, next) => {
    if (verifierType !== undefined && e.agent === verifierType) return { isOffered: false }
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    if (e.agentId === undefined) return next(e)
    const mine = await partOfAgent($, e.agentId)
    if (!mine) return next(e)
    const { worktree } = mine.part
    const input = e as any
    if (e.tool === 'Bash' && (await $.env.get('OS')) === 'Windows_NT') return { deny: GUIDE_BASH }
    const key = PATH_KEYS[e.tool]
    if (key && typeof input[key] === 'string' && !isInside(worktree, input[key])) {
      return { deny: guideOutside(worktree) }
    }
    if ((e.tool === 'PowerShell' || e.tool === 'Bash') && input.run_in_background) return { deny: GUIDE_BG }
    if (e.tool === 'PowerShell' && typeof input.command === 'string' && looksLikeBash(input.command)) return { deny: GUIDE_GITBASH }
    return next(e)
  })

  on('tool.run', { tool: /^(PowerShell|Bash)$/ }, async ($, e, next) => {
    if (e.agentId === undefined) return next(e)
    const mine = await partOfAgent($, e.agentId)
    if (!mine?.run.sandbox) return next(e)
    const input = e as any
    const timeoutMs = Math.min(Math.max(Number(input.timeout) || 120_000, 1000), 540_000)
    const r = await $.process.run(['node', $.plugin.root + '/scripts/sandbox-exec.mjs', '--spec', mine.part.out + '/sandbox.json',
      '--timeout-ms', String(timeoutMs), '--log', mine.part.out + '/raw/commands.jsonl'], { stdin: String(input.command ?? ''), timeoutMs: 600_000 })
    const res = lastJson(r.stdout)
    if (!res || res.unavailable) return { deny: 'slop-verify: could not run in the sandbox: ' + (res?.unavailable ?? r.stderr.slice(-800)) }
    const stderr = [res.stderr, res.code ? 'Exit code ' + res.code : ''].filter(Boolean).join('\n')
    return { result: { stdout: res.stdout, stderr, interrupted: !!res.timedOut } }
  }).catch(($, e, next) => (next.called ? next(e) : { deny: 'slop-verify: the sandbox step failed, so the command did not run.' }))

  on('skill.prompt', async ($, e, next) => {
    const r = await next(e)
    if (e.skill === 'code-review') skillTexts.add(e.text)
    return r
  })

  on('turn.start', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId !== undefined && skillTexts.has(e.text)) {
      skillTexts.delete(e.text)
      reviewers.add(e.agentId)
    }
    return r
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId !== undefined && reviewers.has(e.agentId) && e.reason === 'answer') {
      answers.set(e.agentId, e.answer)
    }
    return r
  })

  on('agent.report', async ($, e, next) => {
    const r = await next(e)
    const mine = await partOfAgent($, e.agentId)
    if (mine) {
      // Not $.prompt.submit here: the engine refuses it while this hook holds the turn,
      // and skips the hook. The tick delivers.
      await $.fs.write(mine.part.out + '/raw/final.txt', e.text)
      const costAfter = await sessionCost($)
      await changePart($, mine.run.runId, mine.index, { status: e.status }, costAfter !== undefined ? { costAfter } : {})
      return { consumed: 'slop-verify: the verifier report will arrive in a new message after the checks' }
    }
    const answer = answers.get(e.agentId)
    if (!reviewers.has(e.agentId) || answer === undefined || e.status !== 'completed') return r
    reviewers.delete(e.agentId)
    answers.delete(e.agentId)
    if (await isOff($)) return r
    const findings = parseFindings(answer)
    if (!findings?.length) return r

    const out = await queueRun($, answer, findings.length)
    subLeft += 1
    showStatus($)
    return { text: notice(findings, out) }
  }).catch(($, e, next) => next(e))
}
