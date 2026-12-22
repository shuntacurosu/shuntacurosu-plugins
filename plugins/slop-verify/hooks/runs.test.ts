import { expect, mock, test } from 'claude-code/testing'

const TICK = 15_000
const HOUR = 3_600_000

const part = (n: number, over: any = {}) => ({ out: '/out/r1/parts/' + n, worktree: '/w/r1-' + n, agentId: 'verifier-' + n, ...over })

function stored(over: any = {}) {
  return { runId: 'r1', out: '/out/r1', workRoot: '/w', cwd: '/repo', sessionId: 'other', count: 1,
    phase: 'spawned', phaseAt: 0, createdAt: 0, spawnedAt: 0, parts: [part(1)], ...over }
}

function world(on: any, { runs = [], env = {}, file = 'the report', process, spawnFails }: { spawnFails?: string, runs?: any[], env?: Record<string, string>, file?: string, process?: (argv: string[], clock: any) => any } = {}) {
  const clock = mock.clock(on, { now: 10 * HOUR })
  mock.env(on, { OS: 'Windows_NT', ...env })
  const seen = { finished: [] as string[], delivered: [] as string[], registered: [] as string[], spawned: [] as any[], prepared: [] as string[][], timers: 0 }
  const store = { runs: Object.fromEntries(runs.map(r => [r.runId, r])) as Record<string, any>, version: 1, beforeSet: undefined as undefined | (() => void) }
  const change = (runId: string, over: any) => {
    store.runs = { ...store.runs, [runId]: { ...store.runs[runId], ...over } }
    store.version++
  }
  on('store.get', () => ({ value: store.runs, version: store.version }))
  on('store.set', (_: any, e: any) => {
    const before = store.beforeSet
    store.beforeSet = undefined
    before?.()
    if (e.ifVersion !== undefined && e.ifVersion !== store.version) return { value: { isSet: false, version: store.version } }
    store.runs = e.value
    store.version++
    return { value: { isSet: true, version: store.version } }
  })
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'me' }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('session.usage', () => ({ value: {} }))
  on('agent.register', (_: any, e: any) => { seen.registered.push(e.name); return { value: { agent: 'slop-verify:' + e.name } } })
  on('command.register', (_: any, e: any) => { seen.registered.push('/' + e.name); return { value: { command: e.name } } })
  on('skill.prompt', (_: any, e: any) => ({ text: e.text }))
  on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }))
  on('turn.complete', (_: any, e: any) => ({ text: e.answer }))
  on('agent.report', (_: any, e: any) => ({ text: e.text }))
  on('agent.spawn', (_: any, e: any) => {
    if (e.cwd === spawnFails) return { deny: 'no more agents' }
    seen.spawned.push(e)
    return { model: 'opus' }
  })
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.log', (_: any, e: any) => { throw new Error(e.text) })
  on('fs.read', () => ({ value: file }))
  on('fs.write', () => ({ value: undefined }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_DATA: '/w' } }))
  on('process.run', async (_: any, e: any) => {
    if (e.argv[2] === 'finish') seen.finished.push(e.argv[e.argv.indexOf('--agents') + 1])
    if (e.argv[2] === 'prepare') seen.prepared.push(e.argv)
    const out = (await process?.(e.argv, clock)) ?? { status: 'ok' }
    return { value: { exitCode: 0, stdout: JSON.stringify(out), stderr: '' } }
  })
  on('prompt.submit', (_: any, e: any) => { seen.delivered.push(e.text); return { text: e.text } })
  // Only the engine gives agent ids, so the test writes them where the mod keeps them.
  const named = () => change('r1', { parts: store.runs.r1.parts.map((p: any, i: number) => (p.status ? p : { ...p, agentId: 'verifier-' + (i + 1) })) })
  const ticks = async (n: number, before?: () => void) => {
    for (let i = 0; i < n; i++) { before?.(); await clock.advance(TICK) }
  }
  return { store, change, named, seen, ticks, clock }
}

const prepared = (n: number) => ({ status: 'prepared', commit: 'c', sandbox: { available: true },
  parts: Array.from({ length: n }, (_, i) => ({ n: i + 1, out: '/out/r1/parts/' + (i + 1), worktree: '/w/r1-' + (i + 1) })) })
const reports = ($: any, n: number, status = 'completed') =>
  $.agent.report({ agentId: 'verifier-' + n, subagentType: 'slop-verify:verifier', provider: { kind: 'engine' }, status, text: 'verdicts ' + n })

const start = ($: any) => $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
const send = ($: any) => $.command.run({ command: 'slop-verify-findings', args: '/findings.json', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })

async function review($: any, answer: string) {
  await $.skill.prompt({ skill: 'code-review', text: 'Review the diff.' })
  await $.turn.start({ agentId: 'reviewer-1', turnId: 't1', text: 'Review the diff.' })
  await $.turn.complete({ agentId: 'reviewer-1', turnId: 't1', answer, reason: 'answer', durationMs: 1 })
  return $.agent.report({ agentId: 'reviewer-1', subagentType: 'fork', provider: { kind: 'engine' }, status: 'completed', text: answer })
}

test('a run that another live session owns is left alone', async ($, on) => {
  const w = world(on, { runs: [stored({ beat: 1 })] })
  await start($)
  await w.ticks(40, () => w.change('r1', { beat: w.store.runs.r1.beat + 1 }))
  expect(w.store.runs.r1).toMatchObject({ sessionId: 'other', phase: 'spawned' })
  expect(w.seen.finished).toEqual([])
  expect(w.seen.delivered).toEqual([])
})

for (const [name, beat] of [['with a beat', { beat: 7 }], ['written by the old version, without a beat', {}]] as const) {
  test('a run whose session is gone is taken over after 8 ticks and delivered (' + name + ')', async ($, on) => {
    const w = world(on, { runs: [stored(beat)] })
    await start($)
    await w.ticks(7)
    expect(w.store.runs.r1).toMatchObject({ sessionId: 'other', phase: 'spawned' })
    expect(w.seen.finished).toEqual([])
    await w.ticks(2)
    expect(w.seen.finished).toEqual(['stopped'])
    expect(w.seen.delivered).toEqual(['the report'])
    expect(w.store.runs.r1).toMatchObject({ sessionId: 'me', phase: 'delivered' })
  })
}

test('one beat starts the count again', async ($, on) => {
  const w = world(on, { runs: [stored({ beat: 1 })] })
  await start($)
  await w.ticks(7)
  w.change('r1', { beat: 2 })
  await w.ticks(7)
  expect(w.store.runs.r1.sessionId).toBe('other')
  await w.ticks(1)
  expect(w.store.runs.r1.sessionId).toBe('me')
})

for (const [name, write] of [
  ['its owner beats', { beat: 2 }],
  ['another session takes it over', { sessionId: 'third' }],
] as const) {
  test('a takeover is given up, and the count starts again, when ' + name + ' at the last moment', async ($, on) => {
    const w = world(on, { runs: [stored({ beat: 1 })] })
    await start($)
    await w.ticks(7)
    w.store.beforeSet = () => w.change('r1', write)
    await w.ticks(8)
    expect(w.store.runs.r1).toMatchObject({ sessionId: 'other', phase: 'spawned', ...write })
    expect(w.seen.finished).toEqual([])
    expect(w.seen.delivered).toEqual([])
  })
}

test('the owner beats on every tick until delivery, also while prepare is still running', async ($, on) => {
  const w = world(on, {
    runs: [stored({ sessionId: 'me', phase: 'queued' }), stored({ runId: 'r2', sessionId: 'me', phase: 'delivered', beat: 5 })],
    process: async (argv, clock) => {
      if (argv[2] !== 'prepare') return undefined
      await clock.sleep(20 * TICK)
      return prepared(1)
    },
  })
  await start($)
  const beats: number[] = []
  const phases = new Set<string>()
  for (let i = 0; i < 25; i++) {
    await w.ticks(1)
    beats.push(w.store.runs.r1.beat)
    phases.add(w.store.runs.r1.phase)
  }
  expect(beats).toEqual(beats.map((_, i) => beats[0]! + i))
  expect([...phases]).toEqual(['preparing', 'spawned'])
  expect(w.store.runs.r2.beat).toBe(5)
})

test('finish is called again while proofs are still being run, and the report is delivered once', async ($, on) => {
  const answers = ['rerunning', 'rerunning', 'ok']
  const w = world(on, {
    runs: [stored({ sessionId: 'me', parts: [part(1, { status: 'completed' })] })],
    process: async (_, clock) => { await clock.sleep(TICK / 3); return { status: answers.shift() } },
  })
  await start($)
  await w.ticks(4)
  expect(w.seen.finished).toEqual(['completed', 'completed', 'completed'])
  expect(w.seen.delivered).toEqual(['the report'])
  expect(w.store.runs.r1.phase).toBe('delivered')
})

test('each part gets its own verifier, and the report comes once all of them are done', async ($, on) => {
  const w = world(on, { runs: [stored({ sessionId: 'me', phase: 'queued', parts: undefined })], env: { SLOP_VERIFY_PARALLEL: '3' },
    process: argv => (argv[2] === 'prepare' ? prepared(3) : undefined) })
  await start($)
  await w.ticks(1)
  expect(w.seen.prepared[0]!.slice(-2)).toEqual(['--parallel', '3'])
  expect(w.seen.spawned.map(e => e.cwd)).toEqual(['/w/r1-1', '/w/r1-2', '/w/r1-3'])
  w.named()
  expect((await reports($, 2)).consumed).toContain('slop-verify')
  expect((await reports($, 1, 'failed')).consumed).toContain('slop-verify')
  await w.ticks(3)
  expect(w.seen.finished).toEqual([])
  await reports($, 3)
  await w.ticks(2)
  expect(w.seen.finished).toEqual(['failed,completed,completed'])
  expect(w.seen.delivered).toEqual(['the report'])
})

test('a verifier that cannot start does not stop the others', async ($, on) => {
  const w = world(on, { runs: [stored({ sessionId: 'me', phase: 'queued', parts: undefined })], spawnFails: '/w/r1-1',
    process: argv => (argv[2] === 'prepare' ? prepared(2) : undefined) })
  await start($)
  await w.ticks(1)
  expect(w.seen.spawned.map(e => e.cwd)).toEqual(['/w/r1-2'])
  w.named()
  await reports($, 2)
  await w.ticks(2)
  expect(w.seen.finished).toEqual(['failed,completed'])
  expect(w.seen.delivered).toEqual(['the report'])
})

test('after 120 minutes the verifiers that are done still count', async ($, on) => {
  const w = world(on, { runs: [stored({ sessionId: 'me', spawnedAt: 7 * HOUR, parts: [part(1, { status: 'completed' }), part(2)] })] })
  await start($)
  await w.ticks(2)
  expect(w.seen.finished).toEqual(['completed,stopped'])
  await reports($, 2)
  await w.ticks(2)
  expect(w.seen.delivered).toEqual(['the report'])
})

test('a run that an older version started is delivered unverified', async ($, on) => {
  const w = world(on, { runs: [stored({ sessionId: 'me', parts: undefined, agentId: 'verifier-1', worktree: '/w/r1', spawnedAt: 7 * HOUR })] })
  await start($)
  await w.ticks(2)
  expect(w.seen.finished).toEqual([])
  expect(w.store.runs.r1.phase).toBe('delivered')
})

const FINDINGS = JSON.stringify([{ id: 1, summary: 'One.', severity: 'important' }, { id: 2, summary: 'Two.', severity: 'nit' }])

test('findings from /code-review and from the command are queued for verification', async ($, on) => {
  const w = world(on, { file: FINDINGS })
  await start($)
  expect(w.seen.registered).toEqual(['verifier', '/slop-verify-findings'])
  expect((await review($, 'Done.\n```json\n' + FINDINGS + '\n```')).text).toContain('its 2 findings')
  expect((await send($)).text).toContain('its 2 findings')
  expect(Object.values(w.store.runs)).toMatchObject([{ phase: 'queued', count: 2 }, { phase: 'queued', count: 2 }])
})

test('the command accepts an object that holds the findings', async ($, on) => {
  const w = world(on, { file: '{"findings": ' + FINDINGS + '}' })
  await start($)
  expect((await send($)).text).toContain('its 2 findings')
  expect(Object.values(w.store.runs)).toMatchObject([{ phase: 'queued', count: 2 }])
})

for (const name of ['SLOP_VERIFY_OFF', 'SLOP_VERIFY_CHILD']) {
  test(name + '=1 registers nothing, queues nothing and leaves stored runs alone', async ($, on) => {
    const runs = [stored()]
    const w = world(on, { runs, file: FINDINGS, env: { [name]: '1' } })
    await start($)
    expect(w.seen.registered).toEqual([])
    expect((await review($, FINDINGS)).text).toBe(FINDINGS)
    expect((await send($)).text).toContain('off')
    await w.ticks(20)
    expect(Object.values(w.store.runs)).toEqual(runs)
  })
}
