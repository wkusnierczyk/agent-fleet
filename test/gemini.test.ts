import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { geminiProvider } from '../src/providers/gemini/adapter.ts';
import { chatOwner, readChatLine } from '../src/providers/gemini/chat.ts';
import { call, temporaryDirectory, testDaemon } from './support/daemon.ts';
import { append, lines, write } from './support/transcript.ts';

const id = '11112222-3333-4444-5555-666677778888';
const agent = '99990000-3333-4444-5555-666677778888';
const context = { sessionId: id, cwd: '/' };
const owner = { sessionId: id, agentId: null };
const t = (second: number) => `2026-12-09T18:00:${String(second).padStart(2, '0')}.000Z`;

/** Records in the shape of Gemini CLI 0.73.0's source, made up for the tests. */
const meta = (sessionId = id) => ({ sessionId, projectHash: 'abc', startTime: t(0), lastUpdated: t(0) });
const user = (at: string) => ({ id: 'u1', timestamp: at, type: 'user', content: [{ text: 'SECRET' }] });
const reply = (at: string, over: object = {}) => ({
  ...{ id: 'm1', timestamp: at, type: 'gemini', content: 'SECRET', model: 'gemini-x' },
  thoughts: [{ subject: 'SECRET', description: 'SECRET', timestamp: at }],
  tokens: { input: 100, output: 7, cached: 60, thoughts: 5, tool: 2, total: 114 },
  ...over,
});
const tool = (name: string, status: string, file_path: string) => ({
  ...{ id: 'c1', name, status, timestamp: t(1), args: { file_path, content: 'SECRET' }, result: 'SECRET' },
});

test.each([
  ['app/chats/session-2026-12-09T18-00-11112222.jsonl', id, { sessionId: id, agentId: null }],
  [`app/chats/${id}/${agent}.jsonl`, agent, { sessionId: id, agentId: agent }],
  ['app/chats/session-2026-12-09T18-00-11112222.jsonl', null, null],
  ['app/logs.jsonl', id, null],
])('%s belongs to its session', (path, sessionId, expected) => {
  expect(chatOwner(path, { sessionId, cwd: null })).toEqual(expected);
});

describe('a line', () => {
  const read = (record: object) => readChatLine(JSON.stringify(record), owner, context);

  test.each<[string, object, string | null]>([
    ['the beginning', meta(), 'started'],
    ['a prompt', user(t(1)), 'prompted'],
    ['a reply that calls a tool', reply(t(2), { toolCalls: [tool('read_file', 'success', '/a')] }), 'busy'],
    ['a reply that calls none', reply(t(3)), 'finished'],
    ['a warning', { id: 'w', timestamp: t(1), type: 'warning', content: 'SECRET' }, null],
    ['a change of what was written', { $set: { lastUpdated: t(1) } }, null],
    ['a way back', { $rewindTo: 'm1' }, null],
  ])('%s', (_, record, kind) => {
    const entry = read(record);
    expect(entry?.signal?.kind ?? null).toBe(kind);
    expect(JSON.stringify(entry)).not.toContain('SECRET');
  });

  test('gives a reply’s tokens, the cached ones apart from the input', () => {
    expect(read(reply(t(1)))?.usage).toMatchObject({
      ...{ requestId: 'm1', model: 'gemini-x', input: 42, cacheRead: 60, cacheWrite: 0, output: 12 },
    });
    expect(read(reply(t(1), { tokens: null }))?.usage).toBeNull();
  });

  test('tells of the files it wrote', () => {
    const toolCalls = [
      tool('write_file', 'success', '/a.ts'),
      tool('replace', 'error', '/b.ts'),
      tool('read_file', 'success', '/c.ts'),
      tool('write_file', 'success', 'relative.ts'),
      null,
    ];
    expect(read(reply(t(1), { toolCalls }))?.findings).toMatchObject([{ kind: 'file', link: '/a.ts' }]);
  });

  test.each(['', 'nonsense', '[]', '{"type":"gemini"}'])('%j says nothing', (line) => {
    expect(readChatLine(line, owner, context)).toBeNull();
  });
});

test('its sessions and usage show, with their agents, and the limits are unknown', async () => {
  const directory = join(temporaryDirectory(), '.gemini');
  const project = join(directory, 'tmp', 'app');
  const file = join(project, 'chats', 'session-2026-12-09T18-00-11112222.jsonl');
  mkdirSync(project, { recursive: true });
  write(join(project, '.project_root'), '/\n');
  const at = (ago: number) => new Date(Date.now() - ago).toISOString();
  const told = at(2000);
  const calling = reply(told, { toolCalls: [tool('write_file', 'success', '/a.ts')] });
  // A reply is written, and written again with the tool it calls.
  write(file, lines(meta(), user(at(3000)), reply(told), calling));
  write(join(project, 'chats', id, `${agent}.jsonl`), lines(meta(agent), reply(at(1000), { id: 'm2' })));
  const daemon = await testDaemon({
    providers: [geminiProvider()],
    accounts: [{ provider: 'gemini', directory }],
  });
  await vi.waitFor(() => expect(daemon.store.agents({ sessionId: id })).toHaveLength(1), 5000);
  expect(daemon.store.sessions()).toMatchObject([
    {
      ...{ id, provider: 'gemini', state: 'working', cwd: '/', model: 'gemini-x' },
      tokens: { input: 84, output: 24, cacheRead: 120 },
    },
  ]);
  expect(daemon.store.agents({ sessionId: id })).toMatchObject([{ id: agent, state: 'ended' }]);
  append(file, lines(reply(at(0), { id: 'm3' })));
  await vi.waitFor(() => expect(daemon.store.session(id)?.state).toBe('idle'), 8000);
  expect(await (await call(daemon, 'GET', '/api/limits')).json()).toMatchObject([
    { source: null, windows: [] },
  ]);
}, 15_000);

test('a session is taken up with Gemini’s own command, in its own home', () => {
  const provider = geminiProvider();
  const nothing = { store: {}, correlator: {}, home: '', log: () => {} } as never;
  const resume = (directory: string) => provider.open({ provider: 'gemini', directory }, nothing).resume(id);
  expect(provider.defaultDirectory({})).toBe(join(homedir(), '.gemini'));
  expect(provider.defaultDirectory({ GEMINI_CLI_HOME: '/work' })).toBe('/work/.gemini');
  expect(resume(join(homedir(), '.gemini'))).toEqual({ env: {}, command: ['gemini', '--resume', id] });
  expect(resume('/work/.gemini').env).toEqual({ GEMINI_CLI_HOME: '/work' });
});
