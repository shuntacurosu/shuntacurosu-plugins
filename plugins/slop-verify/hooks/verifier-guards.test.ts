import { expect, mock, test } from 'claude-code/testing'

// The guards on the verifier subagent's tool calls (tool.call in register.ts).
const WT = 'D:/wt/run-1'
const RUN = {
  runId: 'run-1', out: 'D:/out/run-1', cwd: 'D:/repo', sessionId: 's1', profile: 'pytest', count: 1,
  phase: 'spawned', phaseAt: 0, createdAt: 0, agentId: 'verifier-1', worktree: WT, sandbox: true,
}

function world($: any, on: any) {
  mock.store(on, { 'subagent-runs': { 'run-1': RUN } })
  mock.env(on, { OS: 'Windows_NT' })
  // beneath the plugin: a call that gets through is answered here
  on('tool.call', () => ({ result: 'reached' }))
  // sandbox-exec.mjs, as tool.run calls it for the verifier's PowerShell
  on('process.run', () => ({ value: { exitCode: 0, stderr: '',
    stdout: JSON.stringify({ code: 3, stdout: 'in the sandbox', stderr: 'oops', timedOut: false, ms: 5, id: 'x' }) } }))
}

test('the verifier is refused Bash and pointed to PowerShell', async ($, on) => {
  world($, on)
  const r = await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'verifier-1' })
  expect(r.deny).toContain('PowerShell ツールで実行してください')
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
