// A verification run, kept in $.store (across sessions) under 'subagent-runs'.
// queued -> preparing -> spawned -> reported -> finishing -> finished -> delivered
export type SubRun = {
  runId: string
  out: string
  workRoot: string
  cwd: string
  sessionId: string
  policy?: string
  count: number
  phase: 'queued' | 'preparing' | 'spawned' | 'reported' | 'finishing' | 'finished' | 'delivered'
  phaseAt: number
  createdAt: number
  // Goes up on every tick of the owning session, so other sessions can tell that it is alive.
  beat?: number
  agentId?: string
  worktree?: string
  commit?: string
  sandbox?: boolean
  spawnedAt?: number
  costBefore?: number
  costAfter?: number
  agentStatus?: 'completed' | 'failed' | 'stopped'
  reason?: string
  late?: boolean
}
