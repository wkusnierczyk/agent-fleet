import type { Session, SessionPatch, SessionState } from '../model.ts';

export type SignalKind =
  /** The session exists and is at its prompt. */
  | 'started'
  /** A turn began. */
  | 'prompted'
  /** The session is busy now. Unlike `activity`, it is never a late arrival from an ended turn. */
  | 'busy'
  /** A tool call is about to run. */
  | 'activity'
  /** Every tool call of a batch has its result, so no question about one is open any more. */
  | 'batch'
  | 'waiting'
  /** The turn ended, or the user interrupted it. */
  | 'finished'
  /** Its running process says that it is at its prompt; so it runs, whatever was known before. */
  | 'resting'
  | 'ended'
  /** Says something about the session, nothing about its state. */
  | 'note';

/** One observation of a session, from whichever source: a hook, its transcript, its process. */
export interface Signal {
  sessionId: string;
  provider: string;
  at: number;
  kind: SignalKind;
  /** The subagent observed, when it is not the session's own conversation. */
  agentId?: string | null;
  /** For `waiting`: what for, e.g. `permission_prompt`. For `ended`: why. */
  reason?: string | null;
  cwd?: string | null;
  branch?: string | null;
  transcriptPath?: string | null;
  permissionMode?: string | null;
  model?: string | null;
  pid?: number | null;
  /** When that process started, where the source tells. */
  pidStartedAt?: number | null;
  /** Null says that there is none, and left out that nothing is known. */
  remoteUrl?: string | null;
  /** Set when the console itself runs the session. */
  managed?: boolean;
  account?: number | null;
}

/** A wait for the next prompt. Every other wait is a question on screen, where a keystroke is an answer. */
export const idlePrompt = 'idle_prompt';

/** Whether the session shows a question, such as a permission prompt. */
export const isAsking = (session: Pick<Session, 'state' | 'waitingFor'>): boolean =>
  session.state === 'waiting' && session.waitingFor !== idlePrompt;

/**
 * Hooks are sent in parallel, so a tool's event can arrive just after the end of the turn it belongs
 * to. This soon after the end, such an event does not set the session working again.
 */
export const lateEventMs = 1000;

type Condition = Pick<Session, 'state' | 'waitingFor' | 'waitingAgentId'>;

const plain = (state: SessionState): Condition => ({ state, waitingFor: null, waitingAgentId: null });

function next(session: Session, signal: Signal): Condition {
  const stay: Condition = session;
  const agentId = signal.agentId ?? null;
  const late = signal.at - session.stateAt < lateEventMs;

  // Other calls and other agents go on beside an open question. Only the agent that asked shows it was
  // answered, by the end of its batch or of its turn.
  if (isAsking(session) && session.waitingAgentId !== agentId) {
    if (signal.kind === 'activity' || signal.kind === 'batch' || signal.kind === 'finished') return stay;
  }

  switch (signal.kind) {
    case 'note':
      return stay;
    case 'ended':
      return plain('ended');
    case 'prompted':
      return plain('working');
    case 'busy':
      return isAsking(session) ? stay : plain('working');
    case 'started':
      // A compaction "starts" the session again in the middle of a turn.
      return session.state === 'ended' ? plain('idle') : stay;
    case 'finished':
      if (session.state === 'ended') return stay;
      if (agentId) return isAsking(session) ? plain('working') : stay;
      return plain('idle');
    case 'resting':
      return plain('idle');
    case 'waiting': {
      const waitingFor = signal.reason ?? idlePrompt;
      if (session.state === 'ended' && late) return stay;
      // The reminder that the session is idle does not close a question on screen.
      if (waitingFor === idlePrompt && (isAsking(session) || agentId)) return stay;
      return { state: 'waiting', waitingFor, waitingAgentId: agentId };
    }
    case 'activity':
    case 'batch':
      if (isAsking(session)) return signal.kind === 'batch' ? plain('working') : stay;
      if (session.state === 'working' || late) return stay;
      // A background agent goes on while the session is at its prompt.
      return agentId && session.state !== 'ended' ? stay : plain('working');
  }
}

const initial: Record<SignalKind, SessionState> = {
  started: 'idle',
  prompted: 'working',
  busy: 'working',
  activity: 'working',
  batch: 'working',
  waiting: 'waiting',
  finished: 'idle',
  resting: 'idle',
  ended: 'ended',
  note: 'idle',
};

/** What is not known of a new process until the process table is read. */
const unplaced = { pidStartedAt: null, tty: null, surface: null, pane: null } as const;

/** A session first seen through `signal`, which may come in the middle of a turn. */
export function createSession(signal: Signal): Session {
  const state = initial[signal.kind];
  const waiting = state === 'waiting';
  const ended = state === 'ended';
  return {
    id: signal.sessionId,
    provider: signal.provider,
    account: signal.account ?? null,
    state,
    // A note does not tell the state, so whatever does, however old, is to be believed.
    stateAt: signal.kind === 'note' ? 0 : signal.at,
    waitingFor: waiting ? (signal.reason ?? idlePrompt) : null,
    waitingAgentId: waiting ? (signal.agentId ?? null) : null,
    cwd: signal.cwd ?? null,
    startCwd: signal.agentId ? null : (signal.cwd ?? null),
    workspace: null,
    branch: signal.branch ?? null,
    transcriptPath: signal.transcriptPath ?? null,
    model: signal.agentId ? null : (signal.model ?? null),
    permissionMode: signal.permissionMode ?? null,
    pid: signal.pid ?? null,
    remoteUrl: signal.remoteUrl ?? null,
    ...unplaced,
    pidStartedAt: signal.pidStartedAt ?? null,
    managed: signal.managed ?? false,
    startedAt: signal.at,
    lastActivityAt: signal.at,
    endedAt: ended ? signal.at : null,
    endReason: ended ? (signal.reason ?? null) : null,
  };
}

/** Facts about the session itself; a subagent may have its own model, mode and work tree. */
const ownFacts = ['cwd', 'branch', 'permissionMode', 'model'] as const;
const sharedFacts = ['transcriptPath', 'pid'] as const;

/** What `signal` changes in `session`. */
export function applySignal(session: Session, signal: Signal): SessionPatch {
  const patch: SessionPatch = { id: session.id };
  const outdated = signal.at < session.lastActivityAt;
  for (const key of signal.agentId ? sharedFacts : [...ownFacts, ...sharedFacts]) {
    const value = signal[key];
    // An older observation fills a gap; it does not replace a newer one.
    if (value == null || value === session[key] || (outdated && session[key] !== null)) continue;
    Object.assign(patch, { [key]: value });
  }
  if (patch.pid !== undefined) {
    Object.assign(patch, unplaced, { pidStartedAt: signal.pidStartedAt ?? null }); // resumed in another process
  } else if (signal.pidStartedAt != null && signal.pid === session.pid && session.pidStartedAt === null) {
    patch.pidStartedAt = signal.pidStartedAt;
  }
  // A session stays with the account it was first seen on.
  if (signal.account != null && session.account === null) patch.account = signal.account;
  if (signal.managed !== undefined && signal.managed !== session.managed) patch.managed = signal.managed;
  if (signal.remoteUrl !== undefined && signal.remoteUrl !== session.remoteUrl)
    patch.remoteUrl = signal.remoteUrl;
  if (signal.at < session.startedAt) patch.startedAt = signal.at;
  if (signal.cwd && !signal.agentId && (session.startCwd === null || signal.at < session.startedAt)) {
    patch.startCwd = signal.cwd;
  }
  if (signal.kind !== 'note' && signal.reason !== idlePrompt && signal.at > session.lastActivityAt) {
    patch.lastActivityAt = signal.at;
  }

  if (signal.at < session.stateAt) return patch;
  const { state, waitingFor, waitingAgentId } = next(session, signal);
  if (
    state === session.state &&
    waitingFor === session.waitingFor &&
    waitingAgentId === session.waitingAgentId
  ) {
    return patch;
  }
  Object.assign(patch, { state, waitingFor, waitingAgentId, stateAt: signal.at });
  if (state === 'ended') Object.assign(patch, { endedAt: signal.at, endReason: signal.reason ?? null });
  else if (session.state === 'ended') Object.assign(patch, { endedAt: null, endReason: null });
  return patch;
}
