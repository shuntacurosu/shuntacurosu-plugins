import { expect, mock, test } from 'claude-code/testing'

const WT = 'D:/wt/run-1'
const RUN = {
  runId: 'run-1', out: 'D:/out/run-1', cwd: 'D:/repo', sessionId: 's1', profile: 'pytest', count: 1,
  phase: 'spawned', phaseAt: 0, createdAt: 0, sandbox: true,
  parts: [{ out: 'D:/out/run-1/parts/1', worktree: WT, agentId: 'verifier-1' }, { out: 'D:/out/run-1/parts/2', worktree: 'D:/wt/run-2', agentId: 'verifier-2' }],
}

function world($: any, on: any, { os = 'Windows_NT', sandbox = true }: { os?: string, sandbox?: boolean } = {}) {
  mock.store(on, { 'subagent-runs': { 'run-1': { ...RUN, sandbox } } })
  mock.env(on, os ? { OS: os } : {})
  on('tool.call', () => ({ result: 'reached' }))
  on('process.run', () => ({ value: { exitCode: 0, stderr: '',
    stdout: JSON.stringify({ code: 3, stdout: 'in the sandbox', stderr: 'oops', timedOut: false, ms: 5, id: 'x' }) } }))
}

test('the verifier is refused Bash and pointed to PowerShell', async ($, on) => {
  world($, on)
  const r = await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'verifier-1' })
  expect(r.deny).toContain('Run the same thing with the PowerShell tool')
})

test('the verifier cannot read or write outside its worktree', async ($, on) => {
  world($, on)
  const read = await $.tool.call({ tool: 'Read', file_path: 'D:/repo/README.rst', agentId: 'verifier-1' })
  expect(read.deny).toContain(WT)
  const up = await $.tool.call({ tool: 'Write', file_path: WT + '/../repo/x.txt', content: 'x', agentId: 'verifier-1' })
  expect(up.deny).toContain(WT)
  const grep = await $.tool.call({ tool: 'Grep', pattern: 'x', path: 'D:\\repo', agentId: 'verifier-1' })
  expect(grep.deny).toContain(WT)
})

test('a verifier cannot use the worktree of another one', async ($, on) => {
  world($, on)
  const other = await $.tool.call({ tool: 'Read', file_path: 'D:/wt/run-2/a.py', agentId: 'verifier-1' })
  expect(other.deny).toContain(WT)
  const own = await $.tool.call({ tool: 'Read', file_path: 'D:/wt/run-2/a.py', agentId: 'verifier-2' })
  expect(own.result).toEqual('reached')
})

test('the verifier reads and writes inside its worktree', async ($, on) => {
  world($, on)
  const read = await $.tool.call({ tool: 'Read', file_path: WT + '/src/a.py', agentId: 'verifier-1' })
  expect(read.result).toEqual('reached')
  const rel = await $.tool.call({ tool: 'Write', file_path: 'slop-exp/check.py', content: 'x', agentId: 'verifier-1' })
  expect(rel.result).toEqual('reached')
  const ps = await $.tool.call({ tool: 'PowerShell', command: 'Get-ChildItem', agentId: 'verifier-1' })
  expect(ps.result).toEqual({ stdout: 'in the sandbox', stderr: 'oops\nExit code 3', interrupted: false })
})

test('the verifier may not run PowerShell in the background or start Git Bash', async ($, on) => {
  world($, on)
  const bg = await $.tool.call({ tool: 'PowerShell', command: 'Start-Sleep 1', run_in_background: true, agentId: 'verifier-1' })
  expect(bg.deny).toContain('run_in_background')
  const sh = await $.tool.call({ tool: 'PowerShell', command: "bash -c 'echo hi'", agentId: 'verifier-1' })
  expect(sh.deny).toContain('Git Bash')
  const exe = await $.tool.call({ tool: 'PowerShell', command: "& 'D:/ProgramData/Git/usr/bin/bash.exe' -lc ls", agentId: 'verifier-1' })
  expect(exe.deny).toContain('Git Bash')
  const ok = await $.tool.call({ tool: 'PowerShell', command: 'Get-Content README.rst | Select-String -Pattern sh', agentId: 'verifier-1' })
  expect(ok.deny).toBeUndefined()
})

test('other loops are left alone', async ($, on) => {
  world($, on)
  const ps = await $.tool.call({ tool: 'PowerShell', command: 'Get-ChildItem', agentId: 'someone-else' })
  expect(ps.result).toEqual('reached')
  const other = await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'someone-else' })
  expect(other.result).toEqual('reached')
  const main = await $.tool.call({ tool: 'Read', file_path: 'D:/repo/README.rst' })
  expect(main.result).toEqual('reached')
})

test('on Linux the verifier runs Bash in the sandbox, never in the background', async ($, on) => {
  world($, on, { os: '' })
  const sh = await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'verifier-1' })
  expect(sh.result).toEqual({ stdout: 'in the sandbox', stderr: 'oops\nExit code 3', interrupted: false })
  const bg = await $.tool.call({ tool: 'Bash', command: 'sleep 1', run_in_background: true, agentId: 'verifier-1' })
  expect(bg.deny).toContain('run_in_background')
  const read = await $.tool.call({ tool: 'Read', file_path: '/home/me/repo/README.rst', agentId: 'verifier-1' })
  expect(read.deny).toContain(WT)
})

test('without a sandbox the verifier runs Bash as it is', async ($, on) => {
  world($, on, { os: '', sandbox: false })
  const sh = await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'verifier-1' })
  expect(sh.result).toEqual('reached')
})
