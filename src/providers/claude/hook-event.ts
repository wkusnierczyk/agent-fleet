/**
 * Claude Code's hook input, reduced to what the console keeps. This is the only place that sees the
 * whole event: prompts, replies and tool input and output go no further.
 * https://code.claude.com/docs/en/hooks
 */
export interface HookEvent {
  name: string;
  sessionId: string;
  at: number;
  cwd: string | null;
  transcriptPath: string | null;
  permissionMode: string | null;
  /** Set when the event comes from inside a subagent or teammate. */
  agentId: string | null;
  /** The event's kind: a tool's name, a notification's type, why a session started or ended, an API error. */
  detail: string | null;
  model: string | null;
  /** The `claude` process, reported by the console's own `SessionStart` script. */
  pid: number | null;
}

const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

const details: Record<string, string> = {
  SessionStart: 'source',
  SessionEnd: 'reason',
  Notification: 'notification_type',
  StopFailure: 'error',
  PreToolUse: 'tool_name',
  SubagentStart: 'agent_type',
  SubagentStop: 'agent_type',
};

/** Reads a hook event; null when it is not one. An event of an unknown name is still an event. */
export function readHookEvent(input: unknown, at: number): HookEvent | null {
  if (typeof input !== 'object' || input === null) return null;
  const event = input as Record<string, unknown>;
  const name = text(event.hook_event_name);
  const sessionId = text(event.session_id);
  if (!name || !sessionId) return null;
  const detail = details[name];
  return {
    name,
    sessionId,
    at,
    cwd: text(name === 'CwdChanged' ? event.new_cwd : event.cwd) ?? text(event.cwd),
    transcriptPath: text(event.transcript_path),
    permissionMode: text(event.permission_mode),
    agentId: text(event.agent_id),
    detail: detail ? text(event[detail]) : null,
    model: text(event.model),
    pid:
      Number.isSafeInteger(event.fleet_pid) && Number(event.fleet_pid) > 1 ? Number(event.fleet_pid) : null,
  };
}
