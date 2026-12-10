import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** Lines in the shape of Claude Code's transcripts (2.1.332), made up for the tests. */
const common = (at: string, over: object = {}) => ({
  isSidechain: false,
  userType: 'external',
  entrypoint: 'cli',
  cwd: '/work/app',
  sessionId: 's1',
  version: '2.1.332',
  gitBranch: 'main',
  uuid: crypto.randomUUID(),
  timestamp: at,
  ...over,
});

export const user = (at: string, content: unknown, over: object = {}) => ({
  ...common(at, over),
  type: 'user',
  message: { role: 'user', content },
});

export const toolResult = (at: string, over: object = {}) =>
  user(at, [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'SECRET output' }], over);

interface Reply {
  requestId?: string;
  output?: number;
  stop?: string | null;
  model?: string;
  content?: unknown[];
}

export const assistant = (at: string, reply: Reply = {}, over: object = {}) => ({
  ...common(at, over),
  type: 'assistant',
  requestId: reply.requestId ?? 'req_1',
  message: {
    id: 'msg_1',
    role: 'assistant',
    model: reply.model ?? 'claude-opus-5-5',
    content: reply.content ?? [{ type: 'text', text: 'SECRET reply' }],
    stop_reason: reply.stop ?? null,
    usage: {
      input_tokens: 10,
      cache_creation_input_tokens: 20,
      cache_read_input_tokens: 30,
      output_tokens: reply.output ?? 5,
      service_tier: 'standard',
    },
  },
});

/** A reply that calls a tool. */
export const toolUse = (at: string, name: string, input: object, over: object = {}) =>
  assistant(at, { stop: 'tool_use', content: [{ type: 'tool_use', id: 'toolu_1', name, input }] }, over);

export const lines = (...records: object[]): string => records.map((r) => `${JSON.stringify(r)}\n`).join('');

export function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

export const append = (path: string, text: string): void => appendFileSync(path, text);
