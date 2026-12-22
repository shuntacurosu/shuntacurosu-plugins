// One verifier with its share of the findings and its own copy of the code.
export type Part = {
  out: string
  worktree: string
  agentId?: string
  // Set when the verifier has ended.
  status?: 'completed' | 'failed' | 'stopped'
  error?: string
}

// A verification run, kept in $.store (across sessions) under 'subagent-runs'.
// queued -> preparing -> spawned -> finishing -> finished -> delivered
export type SubRun = {
  runId: string
  out: string
  workRoot: string
  cwd: string
  sessionId: string
  policy?: string
  count: number
  phase: 'queued' | 'preparing' | 'spawned' | 'finishing' | 'finished' | 'delivered'
  phaseAt: number
  createdAt: number
  beat?: number
  parts?: Part[]
  commit?: string
  sandbox?: boolean
  spawnedAt?: number
  costBefore?: number
  costAfter?: number
  reason?: string
  late?: boolean
}
