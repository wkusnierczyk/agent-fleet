import type { AgentState, Finding, TaskState } from '../../model.ts';
import { fileFinding } from './artifacts.ts';

/**
 * Claude Code's hook input, reduced to what the console keeps. This is the only place that sees the
 * whole event: prompts, replies and tool input and output go no further. A task's title does, and the path
 * of a file written.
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
  /** The `claude` process, reported by the console's own script. */
  pid: number | null;
  /** What it says of the agents and tasks inside the session. */
  findings: Finding[];
}

const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

const writingTools = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

const details: Record<string, string> = {
  SessionStart: 'source',
  SessionEnd: 'reason',
  Notification: 'notification_type',
  StopFailure: 'error',
  PreToolUse: 'tool_name',
  SubagentStart: 'agent_type',
  SubagentStop: 'agent_type',
};

/** The paths of the files a batch of tool calls wrote. Nothing else of a tool's input is looked at. */
function writtenFiles(calls: unknown, at: number): Finding[] {
  if (!Array.isArray(calls)) return [];
  return calls.flatMap((call: Record<string, unknown> | null) => {
    const input = call?.tool_input as Record<string, unknown> | null | undefined;
    const path = text(call?.tool_name === 'NotebookEdit' ? input?.notebook_path : input?.file_path);
    return path && writingTools.has(String(call?.tool_name)) ? [fileFinding(path, at)] : [];
  });
}

function findingsOf(name: string, event: Record<string, unknown>, at: number): Finding[] {
  const agentId = text(event.agent_id);
  const agent = (state: AgentState, id = agentId, kind = text(event.agent_type)): Finding[] =>
    id ? [{ type: 'agent', at, id, kind, state }] : [];
  const taskId = text(event.task_id);
  const task = (state: TaskState): Finding[] =>
    taskId ? [{ type: 'task', at, id: taskId, title: text(event.task_subject), state }] : [];
  switch (name) {
    case 'PostToolBatch':
      return [...agent('working'), ...writtenFiles(event.tool_calls, at)];
    case 'SubagentStop':
      return agent('ended');
    case 'TeammateIdle':
      return agent('idle', agentId ?? text(event.teammate_name), 'teammate');
    case 'TaskCreated':
      return task('open');
    case 'TaskCompleted':
      return task('done');
    default:
      return agent('working'); // any other event from inside an agent shows it at work
  }
}

/** Reads a hook event; null when it is not one. An event of an unknown name is still an event. */
export function readHookEvent(input: unknown, at: number, pid = 0): HookEvent | null {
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
    pid: Number.isSafeInteger(pid) && pid > 1 ? pid : null,
    findings: findingsOf(name, event, at),
  };
}
