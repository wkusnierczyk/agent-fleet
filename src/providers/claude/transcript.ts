import { sep } from 'node:path';
import type { Signal } from '../../core/session-state.ts';
import type { Finding, TaskState, UsageSample } from '../../model.ts';

import { fileFinding, pageFindings, pullFindings } from './artifacts.ts';

/** Raise it when the parser reads more from a line than before: every transcript is then read again. */
export const parserVersion = 3;

/** Whose transcript a file is. */
export interface TranscriptOwner {
  sessionId: string;
  /** Set for a subagent's own file. */
  agentId: string | null;
}

/**
 * A session's transcript is `<project>/<session>.jsonl`, and its subagents' are somewhere under
 * `<project>/<session>/subagents/`. `path` is relative to the `projects` directory.
 */
export function transcriptOwner(path: string): TranscriptOwner | null {
  const [, session, ...rest] = path.split(sep);
  if (!session || !path.endsWith('.jsonl')) return null;
  if (rest.length === 0) return { sessionId: session.slice(0, -'.jsonl'.length), agentId: null };
  const agent = /^agent-(.+)\.jsonl$/.exec(rest.at(-1) ?? '');
  return rest[0] === 'subagents' && agent?.[1] ? { sessionId: session, agentId: agent[1] } : null;
}

/** What one line of a transcript says. */
export interface TranscriptEntry {
  /** Null for a line that only tells of something the session made. */
  signal: Signal | null;
  usage: UsageSample | null;
  findings: Finding[];
}

type Json = Record<string, unknown>;
const object = (value: unknown): Json | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null;
const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);
const count = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;

const interrupted = '[Request interrupted by user';

/** Bulky lines with nothing of use in them, told by how they start, without parsing them. */
const skipped = /^\{"type":"(?:api-request|data-flow|file-history|attachment)/;

function userKind(record: Json, message: Json): Signal['kind'] {
  const blocks = Array.isArray(message.content) ? message.content.map(object) : [];
  const first =
    typeof message.content === 'string'
      ? message.content
      : text(blocks.find((b) => b?.type === 'text')?.text);
  if (first?.startsWith(interrupted)) return 'finished';
  // Some tools end the turn themselves, such as the one a subagent hands its report back with.
  if (record.toolEndsTurn === true) return 'finished';
  if (blocks.some((block) => block?.type === 'tool_result')) return 'activity';
  return record.isMeta === true || record.isCompactSummary === true ? 'note' : 'prompted';
}

function usageOf(record: Json, message: Json, owner: TranscriptOwner, at: number): UsageSample | null {
  const usage = object(message.usage);
  const requestId = text(record.requestId) ?? text(message.id);
  if (!usage || !requestId || message.model === '<synthetic>') return null;
  return {
    sessionId: owner.sessionId,
    requestId,
    at,
    model: text(message.model),
    agentId: owner.agentId ?? text(record.agentId),
    input: count(usage.input_tokens),
    output: count(usage.output_tokens),
    cacheRead: count(usage.cache_read_input_tokens),
    cacheWrite: count(usage.cache_creation_input_tokens),
    cost: null,
  };
}

const taskStates: Record<string, TaskState | 'deleted'> = {
  pending: 'open',
  in_progress: 'working',
  completed: 'done',
  deleted: 'deleted',
};

/** The agents and tasks in a message: what its tool calls ask for, and what a tool's result says. */
function findingsOf(record: Json, message: Json, at: number): Finding[] {
  const found: Finding[] = [];
  for (const block of Array.isArray(message.content) ? message.content.map(object) : []) {
    const input = object(block?.input);
    const taskId = text(input?.taskId);
    if (block?.type === 'tool_use' && block.name === 'TaskUpdate' && taskId) {
      const state = taskStates[text(input?.status) ?? ''] ?? null;
      found.push({ type: 'task', at, id: taskId, title: text(input?.subject), state });
    }
  }
  if (record.type === 'assistant') {
    for (const block of Array.isArray(message.content) ? message.content.map(object) : []) {
      if (block?.type === 'text') found.push(...pageFindings(text(block.text) ?? '', at));
    }
  }
  const result = object(record.toolUseResult);
  // Only the tools that write a file name it here; one that failed has no such result.
  const written = text(result?.filePath) ?? text(result?.notebook_path);
  if (written) found.push(fileFinding(written, at));
  found.push(...pageFindings(text(result?.url) ?? '', at));
  // The result of `TaskCreate` carries the task, with the number it was given.
  const task = object(result?.task);
  const taskId = text(task?.id);
  if (taskId && text(task?.subject)) {
    found.push({ type: 'task', at, id: taskId, title: text(task?.subject), state: null });
  }
  // The result of `Agent`: launched in the background, or done.
  const agentId = text(result?.agentId);
  if (agentId && (result?.status === 'completed' || result?.status === 'async_launched')) {
    const state = result.status === 'completed' ? 'ended' : 'working';
    found.push({ type: 'agent', at, id: agentId, kind: text(result.agentType), state });
  }
  return found;
}

/**
 * Reads one line. The format is not documented and changes between versions, so anything unfamiliar
 * is null, never an error. Message text is looked at only for the mark of an
 * interrupt and for links to published pages.
 */
export function readTranscriptLine(line: string, owner: TranscriptOwner): TranscriptEntry | null {
  if (line === '' || skipped.test(line)) return null;
  let record: Json | null;
  try {
    record = object(JSON.parse(line));
  } catch {
    return null;
  }
  const message = object(record?.message);
  const at = Date.parse(text(record?.timestamp) ?? '');
  if (!record || Number.isNaN(at)) return null;
  if (record.type === 'pr-link' || record.type === 'frame-link') {
    const findings =
      record.type === 'pr-link'
        ? pullFindings(text(record.prUrl) ?? '', at)
        : pageFindings(text(record.frameUrl) ?? '', at);
    return findings.length > 0 ? { signal: null, usage: null, findings } : null;
  }
  if (!message) return null;

  const agentId = owner.agentId ?? text(record.agentId);
  let kind: Signal['kind'];
  let usage: UsageSample | null = null;
  if (record.type === 'user') {
    kind = userKind(record, message);
  } else if (record.type === 'assistant') {
    usage = usageOf(record, message, owner, at);
    const stop = message.stop_reason;
    kind = stop === 'end_turn' || stop === 'stop_sequence' ? 'finished' : 'activity';
  } else {
    return null;
  }
  const findings = findingsOf(record, message, at);
  if (agentId) {
    const state = kind === 'finished' ? 'ended' : 'working';
    findings.push({ type: 'agent', at, id: agentId, kind: text(record.attributionAgent), state });
  }
  // A subagent's own turns are not the session's: they only show that it is alive.
  if (agentId && kind !== 'activity') kind = 'note';

  return {
    signal: {
      sessionId: owner.sessionId,
      provider: 'claude',
      at,
      kind,
      agentId,
      cwd: text(record.cwd),
      branch: text(record.gitBranch),
      model: message.model === '<synthetic>' ? null : text(message.model),
      permissionMode: text(record.permissionMode),
    },
    usage,
    findings,
  };
}
