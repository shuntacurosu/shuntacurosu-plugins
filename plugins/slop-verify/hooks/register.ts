import type { Register } from 'claude-code'
import type { SubRun } from '../types'

// slop-verify mod: hold back /code-review's report until a verifier subagent has
// proved (or failed to prove) each finding, then hand back the verified report.
//
// 1. skill.prompt (code-review) -> remember the skill text
// 2. turn.start of a subagent whose text is that skill text -> it is the reviewer
// 3. turn.complete of the reviewer -> keep e.answer (all findings, nits included)
// 4. agent.report of the reviewer -> queue a run in $.store and hand the parent a
//    notice with no findings in it instead of the review's report
// 5. a 15 s tick runs each run through its phases:
//    prepare (bin/verify-findings.mjs prepare: worktree, prompt, MXC policy)
//    -> spawn this plugin's verifier subagent in that worktree (cwd; the engine's
//       worktree isolation is not used: a mod's own spawn never reaches its own
//       vcs.isolate hook, so the engine would make a copy of its own)
//    -> agent.report consumes its report -> finish (checks, delivery.md, cleanup)
//    -> submit delivery.md as a new prompt
// On Windows the verifier's PowerShell commands run in an MXC sandbox (tool.run ->
// bin/sandbox-exec.mjs); Bash is refused with a pointer to PowerShell, and
// Read/Write/Edit/Grep/Glob outside the worktree are refused. Runs left by an ended
// session are finished as stopped and handed back unverified.

let subLeft = 0
function showStatus($: any) {
  $.ui.status(subLeft ? `検証中 ${subLeft} 件` : undefined)
}

const skillTexts = new Set<string>()
const reviewers = new Set<string>()
const answers = new Map<string, string>()

function parseFindings(text: string): Array<Record<string, unknown>> {
  const blocks = [...text.matchAll(/```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```/g)]
  for (const m of blocks) {
    try {
      const v = JSON.parse(m[1] ?? '')
      if (Array.isArray(v)) return v
    } catch { /* not this block */ }
  }
  try {
    const v = JSON.parse(text.trim())
    if (Array.isArray(v)) return v
  } catch { /* none */ }
  return []
}

function notice(findings: Array<Record<string, unknown>>, out: string): string {
  const by = (s: string) => findings.filter(f => f.severity === s).length
  return [
    `[slop-verify] /code-review は終わりました。指摘 ${findings.length} 件（important ${by('important')}、nit ${by('nit')}、pre_existing ${by('pre_existing')}）は、実行できる検証役が事象と実害を検証しています（20 分ほど）。`,
    '検証済みの報告は、終わりしだい新しいメッセージで届きます。それまで、このレビューの指摘への対応は始めないでください。',
    `検証の記録: ${out}`,
  ].join('\n')
}

function newRunId(now: number): string {
  const iso = new Date(now).toISOString()
  return iso.slice(0, 10).replaceAll('-', '') + '-' + iso.slice(11, 19).replaceAll(':', '') + '-' + Math.random().toString(16).slice(2, 6)
}

const SUB_KEY = 'subagent-runs'
const TICK_MS = 15_000
const SUB_MAX_MS = 120 * 60 * 1000
const STUCK_MS = 15 * 60 * 1000
const SCOPE = '直前の /code-review が見た範囲（このコミットは、レビュー終了時の作業ツリーを写したもの）'

const SYSTEM_PROMPT = [
  'あなたは slop-verify の検証役です。',
  '最初のメッセージにある外枠・検証基準・対象の指摘に従って、レビューの指摘を検証してください。',
  '作業場所は、検証のために作った一時的な写し（git worktree）です。',
].join('\n')

const GUIDE_BASH = [
  'Bash ツールは、この検証では使えません（コマンドは PowerShell ツールだけを、サンドボックスに通して実行します）。',
  '同じことを PowerShell ツールで実行してください。',
  '例: ls → Get-ChildItem、cat f → Get-Content f、grep -n x f → Select-String -Pattern x -Path f、',
  'head -n 20 f → Get-Content f -TotalCount 20、python x.py → & \'<外枠に書かれた Python>\' x.py',
].join('')
const GUIDE_BG = 'この検証では、PowerShell をバックグラウンド（run_in_background）で実行できません。前景で、必要なら timeout（ミリ秒、最大 540000）を指定して実行してください。'
const guideOutside = (wt: string) => 'この検証では、作業場所（' + wt + '）の外のファイルは読み書きできません。作業場所の中のパスを指定してください。'
const PATH_KEYS: Record<string, string> = { Read: 'file_path', Write: 'file_path', Edit: 'file_path', NotebookEdit: 'notebook_path', Grep: 'path', Glob: 'path' }
const GUIDE_GITBASH = 'Git Bash（bash.exe・sh.exe）や WSL は、このサンドボックスの中では起動できません。同じことを PowerShell のコマンドで書いてください。'

let verifierType: string | undefined
const agentRun = new Map<string, string>()
let ticking = false

async function allRuns($: any): Promise<Record<string, SubRun>> {
  return ((await $.store.get(SUB_KEY)) ?? {}) as Record<string, SubRun>
}

// Read-modify-write of one run, retried on a concurrent write.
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

async function runOfAgent($: any, agentId: string | undefined): Promise<SubRun | undefined> {
  if (!agentId) return undefined
  const all = await allRuns($)
  const known = agentRun.get(agentId)
  if (known && all[known]) return all[known]
  const hit = Object.values(all).find(r => r.agentId === agentId)
  if (hit) agentRun.set(agentId, hit.runId)
  return hit
}

async function sessionCost($: any): Promise<number | undefined> {
  try {
    const u = await $.session.usage()
    return typeof u?.cost?.usd === 'number' ? u.cost.usd : undefined
  } catch { return undefined }
}

function lastJson(text: string): any {
  const t = text.trim()
  try { return JSON.parse(t) } catch { /* not whole */ }
  const i = t.lastIndexOf('\n{')
  try { return JSON.parse(i >= 0 ? t.slice(i + 1) : t) } catch { return undefined }
}

async function registerVerifier($: any) {
  const model = (await $.env.get('SLOP_VERIFY_MODEL')) || 'opus'
  const effort = (await $.env.get('SLOP_VERIFY_EFFORT')) || 'xhigh'
  const maxTurns = Number((await $.env.get('SLOP_VERIFY_MAX_TURNS')) || 400)
  const windows = (await $.env.get('OS')) === 'Windows_NT'
  const { agent } = await $.agent.register({
    name: 'verifier',
    description: 'slop-verify が内部で使う検証役。自分から呼び出さない。',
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
    '[slop-verify] /code-review の指摘 ' + run.count + ' 件の検証は、完了しませんでした（' + why + '）。',
    '以下はレビューの指摘そのもので、未検証です。',
    '',
    '```json',
    findingsJson.trim(),
    '```',
    '',
    '検証の記録: ' + run.out,
  ].join('\n')
  await $.fs.write(run.out + '/delivery.md', text)
}

async function startRun($: any, run: SubRun) {
  await setPhase($, run.runId, 'preparing')
  const argv = [
    'node', $.plugin.root + '/scripts/verify-findings.mjs', 'prepare',
    '--repo', run.cwd, '--findings', run.out + '/input.txt', '--work-root', run.workRoot,
    '--out', run.out, '--run-id', run.runId, '--scope', SCOPE,
    ...(run.policy ? ['--policy', run.policy] : []),
  ]
  let prepared: any
  try {
    const r = await $.process.run(argv, { cwd: run.cwd, timeoutMs: 10 * 60_000 })
    prepared = lastJson(r.stdout)
    if (!prepared) throw new Error('prepare printed no result (exit ' + r.exitCode + '): ' + r.stderr.slice(-500))
  } catch (err) {
    await writeFallback($, run, '準備に失敗した: ' + String(err))
    await setPhase($, run.runId, 'finished')
    return
  }
  if (prepared.status !== 'prepared') {
    // prepare wrote delivery.md with the findings marked unverified
    await setPhase($, run.runId, 'finished')
    return
  }
  if (!verifierType) await registerVerifier($)
  const prompt = await $.fs.read(run.out + '/prompt.md')
  const costBefore = await sessionCost($)
  let spawned: any
  try {
    spawned = await $.agent.spawn({ subagentType: verifierType, prompt, cwd: prepared.worktree, description: 'slop-verify: 指摘 ' + run.count + ' 件の検証' })
  } catch (err) {
    await $.process.run(['node', $.plugin.root + '/scripts/verify-findings.mjs', 'finish', '--out', run.out,
      '--agent-status', 'failed', '--reason', '検証役を起動できなかった: ' + String(err)], { timeoutMs: 5 * 60_000 }).catch(() => undefined)
    await setPhase($, run.runId, 'finished')
    return
  }
  agentRun.set(spawned.agentId, run.runId)
  await setPhase($, run.runId, 'spawned', {
    agentId: spawned.agentId, worktree: prepared.worktree, commit: prepared.commit,
    sandbox: !!prepared.sandbox?.available, spawnedAt: await $.clock.now(), costBefore,
  })
}

async function finishRun($: any, run: SubRun, status: 'completed' | 'failed' | 'stopped', reason?: string) {
  await setPhase($, run.runId, 'finishing')
  const cost = typeof run.costBefore === 'number' && typeof run.costAfter === 'number' ? run.costAfter - run.costBefore : undefined
  const argv = ['node', $.plugin.root + '/scripts/verify-findings.mjs', 'finish', '--out', run.out, '--agent-status', status,
    ...(cost !== undefined ? ['--cost-usd', cost.toFixed(4)] : []), ...(reason ? ['--reason', reason] : [])]
  try {
    const r = await $.process.run(argv, { cwd: run.cwd, timeoutMs: 5 * 60_000 })
    if (!lastJson(r.stdout)) await writeFallback($, run, '点検に失敗した（exit ' + r.exitCode + '）')
  } catch (err) {
    await writeFallback($, run, '点検に失敗した: ' + String(err))
  }
  await setPhase($, run.runId, 'finished')
}

async function deliverRun($: any, run: SubRun) {
  let text: string
  try { text = await $.fs.read(run.out + '/delivery.md') } catch {
    await writeFallback($, run, '届ける文がなかった')
    text = await $.fs.read(run.out + '/delivery.md')
  }
  const res = await $.prompt.submit({ text })
  if (res && typeof res === 'object' && 'drop' in res) return
  await setPhase($, run.runId, 'delivered')
  $.ui.toast('slop-verify: 検証の結果を届けました')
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
        // left by an ended session: its subagent stopped with it
        if (run.cwd !== cwd) continue
        await updateRun($, run.runId, r => (r ? { ...r, sessionId: sid } : undefined))
        if (run.phase === 'queued' || run.phase === 'preparing') {
          await writeFallback($, run, '前のセッションが終わり、検証を始められなかった')
          await setPhase($, run.runId, 'finished')
        } else if (run.phase === 'spawned' || run.phase === 'finishing') {
          await finishRun($, run, 'stopped', '前のセッションが終わったので、検証役は止まった。')
        }
        continue
      }
      if (run.phase === 'queued') await startRun($, run)
      else if (run.phase === 'spawned' && !run.late && now - (run.spawnedAt ?? run.phaseAt) > SUB_MAX_MS) {
        await updateRun($, run.runId, r => (r ? { ...r, late: true } : undefined))
        await finishRun($, run, 'stopped', '検証役が ' + SUB_MAX_MS / 60000 + ' 分を過ぎても終わらなかったので、結果を待たずに届けた（検証役はまだ動いている）。')
      } else if (run.phase === 'reported') await finishRun($, run, run.agentStatus ?? 'completed')
      else if ((run.phase === 'preparing' || run.phase === 'finishing') && now - run.phaseAt > STUCK_MS) {
        await writeFallback($, run, (run.phase === 'preparing' ? '準備' : '点検') + 'が ' + STUCK_MS / 60000 + ' 分たっても終わらなかった')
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

// Where copies and run records live: this plugin's data folder, kept across updates.
async function workRoot($: any): Promise<string> {
  try {
    const dir = (await $.process.hookEnv()).CLAUDE_PLUGIN_DATA
    if (dir) return dir.replace(/\\/g, '/')
  } catch { /* no data folder: fall back to the temp folder */ }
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

// Whether a path (absolute, or relative to the worktree) stays inside the worktree.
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

// A Git Bash or WSL program where a command starts, or a path to bash.exe / sh.exe.
function looksLikeBash(command: string): boolean {
  if (/(^|[\\/'"\s])(bash|sh|wsl)\.exe\b/i.test(command)) return true
  return /(^|[;|({]\s*|&\s*)(bash|sh|wsl)(\s|$)/im.test(command)
}

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    if (!e.isInteractive) return started
    if ((await $.env.get('SLOP_VERIFY_CHILD')) === '1') return started
    await registerVerifier($)
    $.clock.every(TICK_MS, () => { void tick($) })
    await $.command.register({
      name: 'slop-verify-findings',
      description: 'slop-verify: 指摘の JSON ファイルを、/code-review を経ずに検証役へ渡す',
      argumentHint: '<findings.json>',
    })
    return started
  })

  on('command.run', { command: 'slop-verify-findings' }, async ($, e) => {
    const file = e.args.trim().replace(/^"(.*)"$/, '$1')
    if (!file) return { text: '使い方: /slop-verify-findings <指摘の JSON ファイル>' }
    let answer: string
    try { answer = await $.fs.read(file) } catch (err) { return { text: '読めませんでした: ' + String(err) } }
    const findings = parseFindings(answer)
    if (findings.length === 0) return { text: '指摘の JSON 配列が見つかりませんでした: ' + file }
    const out = await queueRun($, answer, findings.length)
    subLeft += 1
    showStatus($)
    return { text: notice(findings, out) }
  })

  // The verifier type is this plugin's own: keep it out of the model's agent listing.
  on('agent.offer', async ($, e, next) => {
    if (verifierType !== undefined && e.agent === verifierType) return { isOffered: false }
    return next(e)
  })

  // Bash is refused with a pointer to PowerShell; so are background and Git Bash runs,
  // and file tools pointed outside the worktree (the verifier works blind to the rest).
  on('tool.call', async ($, e, next) => {
    if (e.agentId === undefined) return next(e)
    const run = await runOfAgent($, e.agentId)
    if (!run) return next(e)
    const input = e as any
    if (e.tool === 'Bash' && (await $.env.get('OS')) === 'Windows_NT') return { deny: GUIDE_BASH }
    const key = PATH_KEYS[e.tool]
    if (key && run.worktree && typeof input[key] === 'string' && !isInside(run.worktree, input[key])) {
      return { deny: guideOutside(run.worktree) }
    }
    if (e.tool === 'PowerShell') {
      if (input.run_in_background) return { deny: GUIDE_BG }
      if (typeof input.command === 'string' && looksLikeBash(input.command)) return { deny: GUIDE_GITBASH }
    }
    return next(e)
  })

  // Once the call is allowed (auto mode judged the command as written), run it in the
  // MXC sandbox instead of the host shell.
  on('tool.run', { tool: 'PowerShell' }, async ($, e, next) => {
    if (e.agentId === undefined) return next(e)
    const run = await runOfAgent($, e.agentId)
    if (!run || !run.sandbox) return next(e)
    const input = e as any
    const timeoutMs = Math.min(Math.max(Number(input.timeout) || 120_000, 1000), 540_000)
    const r = await $.process.run(['node', $.plugin.root + '/scripts/sandbox-exec.mjs', '--spec', run.out + '/sandbox.json',
      '--timeout-ms', String(timeoutMs), '--log', run.out + '/raw/commands.jsonl'], { stdin: String(input.command ?? ''), timeoutMs: 600_000 })
    const res = lastJson(r.stdout)
    if (!res || res.unavailable) return { deny: 'slop-verify: サンドボックスで実行できませんでした: ' + (res?.unavailable ?? r.stderr.slice(-800)) }
    const stderr = [res.stderr, res.code ? 'Exit code ' + res.code : ''].filter(Boolean).join('\n')
    return { result: { stdout: res.stdout, stderr, interrupted: !!res.timedOut } }
  }).catch(($, e, next) => (next.called ? next(e) : { deny: 'slop-verify: サンドボックスの処理が失敗したので、実行しませんでした。' }))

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
    const mine = await runOfAgent($, e.agentId)
    if (mine) {
      // Not $.prompt.submit here: it would wait on the turn this hook holds. The tick delivers.
      await $.fs.write(mine.out + '/raw/final.txt', e.text)
      const costAfter = await sessionCost($)
      if (mine.phase === 'spawned' && !mine.late) {
        await setPhase($, mine.runId, 'reported', { agentStatus: e.status, ...(costAfter !== undefined ? { costAfter } : {}) })
      }
      return { consumed: 'slop-verify: 検証役の報告は、点検のあと新しいメッセージで届けます' }
    }
    const answer = answers.get(e.agentId)
    if (!reviewers.has(e.agentId) || answer === undefined || e.status !== 'completed') return r
    reviewers.delete(e.agentId)
    answers.delete(e.agentId)
    if ((await $.env.get('SLOP_VERIFY_OFF')) === '1') return r
    if ((await $.env.get('SLOP_VERIFY_CHILD')) === '1') return r
    const findings = parseFindings(answer)
    if (findings.length === 0) return r

    const out = await queueRun($, answer, findings.length)
    subLeft += 1
    showStatus($)
    return { text: notice(findings, out) }
  }).catch(($, e, next) => next(e))
}
