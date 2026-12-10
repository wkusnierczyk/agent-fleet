import { open, readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, sep } from 'node:path';
import type { SignalKind } from '../../core/session-state.ts';
import type { Finding, UsageSample } from '../../model.ts';
import type { TranscriptEntry, TranscriptOwner, TranscriptReader } from '../transcript-watcher.ts';

/**
 * Gemini CLI writes each session to `<.gemini>/tmp/<project>/chats/session-<time>-<id>.jsonl`, and a
 * subagent's to `chats/<session>/<agent>.jsonl`. This is read off the source of version 0.73.0, see
 * `docs/providers/gemini.md`; no real file was at hand. What is unfamiliar is passed over.
 */

type Json = Record<string, unknown>;
const object = (value: unknown): Json | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null;
const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);
const count = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;

function parse(line: string): Json | null {
  try {
    return object(JSON.parse(line));
  } catch {
    return null;
  }
}

/** What the first line and the files around a chat say of it. */
export interface ChatContext {
  /** The name of the file has only the beginning of the id. */
  sessionId: string | null;
  /** The chat does not say where it ran; a file beside its directory does. */
  cwd: string | null;
}

const firstLineBytes = 64 * 1024;

async function contextOf(path: string): Promise<ChatContext | undefined> {
  const file = await open(path, 'r');
  let line: string;
  try {
    const buffer = Buffer.alloc(firstLineBytes);
    const { bytesRead } = await file.read(buffer, 0, firstLineBytes, 0);
    const end = buffer.subarray(0, bytesRead).indexOf('\n');
    if (end === -1 && bytesRead < firstLineBytes) return undefined; // still being written
    line = buffer.toString('utf8', 0, end === -1 ? bytesRead : end);
  } finally {
    await file.close();
  }
  const chats = path.lastIndexOf(`${sep}chats${sep}`);
  const project = chats === -1 ? dirname(path) : path.slice(0, chats);
  const root = (await readFile(join(project, '.project_root'), 'utf8').catch(() => '')).trim();
  return { sessionId: text(parse(line)?.sessionId), cwd: isAbsolute(root) ? root : null };
}

/** `path` is relative to `tmp`. */
export function chatOwner(path: string, { sessionId }: ChatContext): TranscriptOwner | null {
  const [, chats, first = '', second, ...rest] = path.split(sep);
  if (chats !== 'chats' || rest.length > 0 || !sessionId) return null;
  if (second === undefined) return /^session-.+\.jsonl$/.test(first) ? { sessionId, agentId: null } : null;
  return second === `${sessionId}.jsonl` ? { sessionId: first, agentId: sessionId } : null;
}

/** Gemini counts cached tokens into the input, and its thoughts beside the output. */
function usageOf(message: Json, { sessionId, agentId }: TranscriptOwner, at: number): UsageSample | null {
  const tokens = object(message.tokens);
  const id = text(message.id);
  if (!tokens || !id) return null;
  const cacheRead = count(tokens.cached);
  return {
    ...{ sessionId, requestId: id, at, model: text(message.model), agentId },
    input: Math.max(0, count(tokens.input) - cacheRead) + count(tokens.tool),
    output: count(tokens.output) + count(tokens.thoughts),
    ...{ cacheRead, cacheWrite: 0, cost: null },
  };
}

const writingTools = new Set(['write_file', 'replace']);

function writtenFiles(calls: Json[], at: number): Finding[] {
  return calls.flatMap((call): Finding[] => {
    const path = text(object(call.args)?.file_path);
    const wrote = writingTools.has(String(call.name)) && call.status === 'success';
    return wrote && path && isAbsolute(path) ? [{ type: 'artifact', at, kind: 'file', link: path }] : [];
  });
}

export function readChatLine(
  line: string,
  owner: TranscriptOwner,
  { cwd }: ChatContext,
): TranscriptEntry | null {
  const record = line === '' ? null : parse(line);
  if (!record) return null;
  const { sessionId, agentId } = owner;
  const begins = text(record.sessionId) !== null && text(record.startTime) !== null;
  const at = Date.parse(text(begins ? record.startTime : record.timestamp) ?? '');
  if (Number.isNaN(at)) return null;

  const calls = Array.isArray(record.toolCalls)
    ? record.toolCalls.map(object).filter((call) => call !== null)
    : [];
  let kind: SignalKind;
  if (begins) kind = 'started';
  else if (record.type === 'user') kind = 'prompted';
  // A reply is written as it comes, and again once it calls tools. One that calls none ends the turn.
  else if (record.type === 'gemini') kind = calls.length > 0 ? 'busy' : 'finished';
  else return null;

  const findings = writtenFiles(calls, at);
  if (agentId) {
    findings.push({
      type: 'agent',
      at,
      id: agentId,
      kind: null,
      state: kind === 'finished' ? 'ended' : 'working',
    });
    kind = kind === 'busy' ? 'activity' : 'note';
  }
  return {
    signal: { sessionId, provider: 'gemini', at, kind, agentId, cwd, model: text(record.model) },
    usage: record.type === 'gemini' ? usageOf(record, owner, at) : null,
    findings,
  };
}

export const geminiChats: TranscriptReader<ChatContext> = {
  version: 1,
  contextOf,
  ownerOf: chatOwner,
  readLine: readChatLine,
};
