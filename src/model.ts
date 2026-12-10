/** The domain's records, as the store keeps them and the API returns them. Times are epoch milliseconds. */

export type SessionState = 'working' | 'waiting' | 'idle' | 'ended';

export interface Session {
  /** The provider's own session id; a Claude Code transcript's file name. */
  id: string;
  provider: string;
  state: SessionState;
  /** When the state last changed. */
  stateAt: number;
  /** Why it waits, e.g. `permission_prompt`; set only while waiting. */
  waitingFor: string | null;
  /** The subagent that waits; null when it is the session's own conversation. */
  waitingAgentId: string | null;
  cwd: string | null;
  branch: string | null;
  transcriptPath: string | null;
  model: string | null;
  permissionMode: string | null;
  pid: number | null;
  startedAt: number;
  lastActivityAt: number;
  endedAt: number | null;
  endReason: string | null;
}

/** What is known of a session from one signal. Fields left out keep their stored value. */
export type SessionPatch = Pick<Session, 'id'> & Partial<Omit<Session, 'id'>>;

export interface SessionEvent {
  sessionId: string;
  at: number;
  name: string;
  /** Names the event's kind further: a tool's name, a notification's type, an end reason. Never content. */
  detail: string | null;
}

export interface TokenCounts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface UsageSample extends TokenCounts {
  sessionId: string;
  /** The provider's id for the API request. One request is one sample, whichever source reports it. */
  requestId: string;
  at: number;
  model: string | null;
  /** The subagent that made the request; null for the session itself. */
  agentId: string | null;
}

export interface SessionSummary extends Session {
  tokens: TokenCounts;
}

/** How far a transcript has been read. */
export interface TranscriptPosition {
  path: string;
  inode: number;
  offset: number;
  /** The parser's version; a newer parser reads the file again. */
  parser: number;
}
