import { open } from 'node:fs/promises';
import { basename } from 'node:path';
import type { SignalKind } from '../../core/session-state.ts';
import type { Finding, LimitReading, LimitWindow, UsageSample } from '../../model.ts';
import type { TranscriptEntry, TranscriptOwner, TranscriptReader } from '../transcript-watcher.ts';

/**
 * Codex CLI writes each session to `<CODEX_HOME>/sessions/<year>/<month>/<day>/rollout-<time>-<id>.jsonl`.
 * The format is not documented; this is what version 0.173.0 writes. What is unfamiliar is passed over.
 */

type Json = Record<string, unknown>;
const object = (value: unknown): Json | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null;
const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);
const count = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;

function parse(line: string): { at: number; type: string; payload: Json } | null {
  try {
    const record = object(JSON.parse(line));
    const payload = object(record?.payload);
    const at = Date.parse(text(record?.timestamp) ?? '');
    const type = text(record?.type);
    return payload && type && !Number.isNaN(at) ? { at, type, payload } : null;
  } catch {
    return null;
  }
}

export function rolloutOwner(path: string): TranscriptOwner | null {
  const id = /^rollout-.*-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/.exec(basename(path))?.[1];
  return id ? { sessionId: id, agentId: null } : null;
}

/** What the first line of a rollout says of the whole. */
export interface RolloutContext {
  /** `codex exec`: one task, after which the process is gone. */
  oneTask: boolean;
}

const firstLineBytes = 1024 * 1024;

async function contextOf(path: string): Promise<RolloutContext | undefined> {
  const file = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(firstLineBytes);
    const { bytesRead } = await file.read(buffer, 0, firstLineBytes, 0);
    const end = buffer.subarray(0, bytesRead).indexOf('\n');
    if (end === -1 && bytesRead < firstLineBytes) return undefined; // still being written
    return { oneTask: parse(buffer.toString('utf8', 0, end))?.payload.source === 'exec' };
  } finally {
    await file.close();
  }
}

/** Bulky lines with nothing of use in them, told by how they start, without parsing them. */
const skipped = /^\{"timestamp":"[^"]*","ordinal":\d+,"type":"(?:response_item|world_state)"/;

function kindOf(type: string, payload: Json, oneTask: boolean): SignalKind | null {
  if (type === 'session_meta') return 'started';
  if (type === 'turn_context') return 'note';
  if (type === 'token_usage_record') return 'activity';
  if (type !== 'event_msg') return null;
  switch (payload.type) {
    case 'task_started':
      return 'prompted';
    case 'item_completed':
      return 'activity';
    case 'task_complete':
    case 'turn_aborted':
      return oneTask ? 'ended' : 'finished';
    default:
      return null;
  }
}

/** One record is one API request. Codex counts cached tokens into the input; the console keeps them apart. */
function usageOf(payload: Json, sessionId: string, at: number): UsageSample | null {
  const usage = object(payload.usage);
  const requestId = text(payload.response_id);
  if (!usage || !requestId) return null;
  const cacheRead = count(usage.cached_input_tokens);
  const cacheWrite = count(usage.cache_write_input_tokens);
  return {
    ...{ sessionId, requestId, at, model: null, agentId: null },
    input: Math.max(0, count(usage.input_tokens) - cacheRead - cacheWrite),
    output: count(usage.output_tokens),
    ...{ cacheRead, cacheWrite, cost: null },
  };
}

function writtenFiles(payload: Json, at: number): Finding[] {
  const item = object(payload.item);
  if (item?.type !== 'FileChange' || item.status !== 'completed') return [];
  return Object.keys(object(item.changes) ?? {}).map((link) => ({
    type: 'artifact',
    at,
    kind: 'file',
    link,
  }));
}

export function readRolloutLine(
  line: string,
  { sessionId }: TranscriptOwner,
  { oneTask }: RolloutContext,
): TranscriptEntry | null {
  if (line === '' || skipped.test(line)) return null;
  const record = parse(line);
  if (!record) return null;
  const { at, type, payload } = record;
  const kind = kindOf(type, payload, oneTask);
  if (!kind) return null;
  return {
    signal: {
      ...{ sessionId, provider: 'codex', at, kind },
      reason: kind === 'ended' ? 'done' : null,
      cwd: text(payload.cwd),
      branch: text(object(payload.git)?.branch),
      model: text(payload.model),
      permissionMode: text(payload.approval_policy),
    },
    usage: type === 'token_usage_record' ? usageOf(payload, sessionId, at) : null,
    findings: payload.type === 'item_completed' ? writtenFiles(payload, at) : [],
  };
}

export const codexRollouts: TranscriptReader<RolloutContext> = {
  version: 1,
  ownerOf: rolloutOwner,
  contextOf,
  readLine: readRolloutLine,
};

const windowNames: Record<number, string> = { 300: 'five_hour', 10080: 'seven_day' };

/** The plan's windows as Codex was told them with its last reply in these lines; null when there are none. */
export function readRolloutLimits(lines: readonly string[]): LimitReading | null {
  for (const line of lines.toReversed()) {
    if (!line.includes('"rate_limits"')) continue;
    const record = parse(line);
    const limits = object(record?.payload.rate_limits);
    if (!record || !limits) continue;
    const windows = ['primary', 'secondary'].flatMap((key): LimitWindow[] => {
      const window = object(limits[key]);
      const minutes = window?.window_minutes;
      if (typeof window?.used_percent !== 'number' || typeof minutes !== 'number') return [];
      const resetsAt = typeof window.resets_at === 'number' ? Math.round(window.resets_at * 1000) : null;
      return [{ name: windowNames[minutes] ?? `${minutes}_minutes`, used: window.used_percent, resetsAt }];
    });
    if (windows.length > 0) return { at: record.at, windows };
  }
  return null;
}
