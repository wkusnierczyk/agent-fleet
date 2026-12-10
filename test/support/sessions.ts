import type { Session, UsageSample } from '../../src/model.ts';

export const session = (over: Partial<Session> = {}): Session => ({
  id: 's1',
  provider: 'claude',
  state: 'idle',
  stateAt: 1000,
  waitingFor: null,
  waitingAgentId: null,
  cwd: '/work/app',
  startCwd: '/work/app',
  workspace: null,
  branch: 'main',
  transcriptPath: null,
  model: 'claude-opus-5-5',
  permissionMode: 'default',
  pid: null,
  remoteUrl: null,
  startedAt: 1000,
  lastActivityAt: 1000,
  endedAt: null,
  endReason: null,
  ...over,
});

export const usage = (over: Partial<UsageSample> = {}): UsageSample => ({
  sessionId: 's1',
  requestId: 'req_1',
  at: 1000,
  model: 'claude-opus-5-5',
  agentId: null,
  input: 1,
  output: 2,
  cacheRead: 3,
  cacheWrite: 4,
  cost: null,
  ...over,
});
