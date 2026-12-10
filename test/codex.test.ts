import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { codexProvider } from '../src/providers/codex/adapter.ts';
import { RolloutLimits } from '../src/providers/codex/limits.ts';
import { readRolloutLimits, readRolloutLine, rolloutOwner } from '../src/providers/codex/rollout.ts';
import { call, temporaryDirectory, testDaemon } from './support/daemon.ts';
import { append, lines, write } from './support/transcript.ts';

const id = '01a25be0-a24c-7fd1-b6e9-ead52033d3df';
const path = (day = '09', session = id) =>
  join('2026', '12', day, `rollout-2026-12-${day}T18-36-19-${session}.jsonl`);

/** Records in the shape of Codex CLI 0.173.0, made up for the tests. */
let ordinal = 0;
const record = (type: string, payload: object, at = new Date().toISOString()) => ({
  timestamp: at,
  ordinal: ordinal++,
  type,
  payload,
});
const meta = (source: unknown = 'cli') =>
  record('session_meta', {
    ...{ session_id: id, id, cwd: '/', originator: 'codex-tui', cli_version: '0.173.0', source },
    base_instructions: { text: 'SECRET instructions' },
    git: { commit_hash: 'abc', branch: 'main', repository_url: 'git@github.com:o/app.git' },
  });
const turn = record('turn_context', { cwd: '/', model: 'gpt-x', approval_policy: 'on-request' });
const event = (type: string, over: object = {}) => record('event_msg', { type, turn_id: 't1', ...over });
const tokens = (input: number, cached: number, written: number, output: number) => ({
  ...{ input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: written },
  ...{ output_tokens: output, reasoning_output_tokens: 1, total_tokens: input + output },
});
const usage = (response_id: string) =>
  record('token_usage_record', { session_id: id, response_id, usage: tokens(100, 60, 10, 7) });
const limits = (used: number, at?: string) =>
  record(
    'event_msg',
    {
      type: 'token_count',
      info: null,
      rate_limits: {
        primary: { used_percent: used, window_minutes: 10080, resets_at: 2_000_000_000 },
        secondary: null,
      },
    },
    at,
  );

const owner = { sessionId: id, agentId: null };
const read = (line: object, oneTask = false) => readRolloutLine(JSON.stringify(line), owner, { oneTask });

test('a rollout is named after its session', () => {
  expect(rolloutOwner(path())).toEqual(owner);
  expect(rolloutOwner('2026/12/09/notes.jsonl')).toBeNull();
});

describe('a line', () => {
  test.each<[string, object, boolean, string | null]>([
    ['the beginning', meta(), false, 'started'],
    ['a turn’s beginning', event('task_started'), false, 'prompted'],
    ['a step', event('item_completed', { item: { type: 'Reasoning', text: 'SECRET' } }), false, 'activity'],
    ['a turn’s end', event('task_complete', { last_agent_message: 'SECRET' }), false, 'finished'],
    ['an interrupted turn', event('turn_aborted', { reason: 'interrupted' }), false, 'finished'],
    ['the end of the only task', event('task_complete'), true, 'ended'],
    ['a message', record('response_item', { type: 'message', content: 'SECRET' }), false, null],
    ['something new', event('invented', { text: 'SECRET' }), false, null],
  ])('%s', (_, line, oneTask, kind) => {
    const entry = read(line, oneTask);
    expect(entry?.signal?.kind ?? null).toBe(kind);
    expect(JSON.stringify(entry)).not.toContain('SECRET');
  });

  test('tells of its session, and of files written', () => {
    expect(read(meta())?.signal).toMatchObject({ provider: 'codex', cwd: '/', branch: 'main' });
    expect(read(turn)?.signal).toMatchObject({ model: 'gpt-x', permissionMode: 'on-request' });
    const changes = { '/a.ts': { type: 'add', content: 'SECRET' } };
    const change = (status: string) =>
      event('item_completed', { item: { type: 'FileChange', status, changes } });
    expect(read(change('completed'))?.findings).toMatchObject([{ kind: 'file', link: '/a.ts' }]);
    expect(read(change('failed'))?.findings).toEqual([]);
    expect(JSON.stringify(read(change('completed')))).not.toContain('SECRET');
  });

  test('gives a request’s tokens, the cached ones apart from the input', () => {
    expect(read(usage('resp_1'))?.usage).toMatchObject({
      ...{ requestId: 'resp_1', input: 30, cacheRead: 60, cacheWrite: 10, output: 7, cost: null },
    });
  });

  test.each(['', 'nonsense', '{}', '{"timestamp":"never","type":"event_msg","payload":{}}', '[1]'])(
    '%j says nothing',
    (line) => {
      expect(readRolloutLine(line, owner, { oneTask: false })).toBeNull();
    },
  );
});

describe('the limits', () => {
  test('are those of the last reply', () => {
    const text = (...records: object[]) => records.map((each) => JSON.stringify(each));
    const at = '2026-12-09T18:00:00.000Z';
    expect(readRolloutLimits(text(limits(10), limits(12, at), event('task_complete')))).toEqual({
      at: Date.parse(at),
      windows: [{ name: 'seven_day', used: 12, resetsAt: 2_000_000_000_000 }],
    });
    expect(readRolloutLimits(text(event('task_complete')))).toBeNull();
    expect(readRolloutLimits(['half a "rate_limits" line'])).toBeNull();
  });

  test('come from the newest session that has any', async () => {
    const root = temporaryDirectory();
    expect(await new RolloutLimits(join(root, 'none')).read()).toBeNull();
    write(join(root, path('08')), lines(meta(), limits(10)));
    write(join(root, path('09')), lines(meta(), event('task_complete')));
    const provider = new RolloutLimits(root);
    expect((await provider.read())?.windows[0]?.used).toBe(10);
    append(join(root, path('09')), lines(limits(20)));
    expect((await provider.read())?.windows[0]?.used).toBe(20);
  });
});

test('its sessions, usage and limits show beside Claude Code’s, and it is not controlled', async () => {
  const directory = temporaryDirectory();
  const file = join(directory, 'sessions', path());
  mkdirSync(join(directory, 'sessions'));
  write(
    file,
    lines(meta(), event('task_started'), turn, usage('resp_1'), usage('resp_2'), usage('resp_2'), limits(33)),
  );
  const daemon = await testDaemon({
    providers: [codexProvider()],
    accounts: [{ provider: 'codex', directory }],
  });
  const get = async (at: string) => (await call(daemon, 'GET', at)).json();
  await expect.poll(() => daemon.store.session(id)?.state, { timeout: 5000 }).toBe('working');
  expect(await get('/api/sessions')).toMatchObject([
    {
      ...{ id, provider: 'codex', account: 1, model: 'gpt-x', branch: 'main', cwd: '/' },
      tokens: { input: 60, cacheRead: 120, cacheWrite: 20, output: 14 },
    },
  ]);
  expect(await get('/api/usage?by=model')).toMatchObject([{ key: 'gpt-x', requests: 2 }]);
  expect(await get('/api/limits')).toMatchObject([{ provider: 'codex', windows: [{ used: 33 }] }]);
  expect(await get(`/api/sessions/${id}/control`)).toMatchObject({
    interrupt: { refused: expect.any(String) },
    message: { refused: expect.any(String) },
    stop: { refused: 'Its process is not known.' },
  });
  append(file, lines(event('task_complete')));
  await vi.waitFor(() => expect(daemon.store.session(id)?.state).toBe('idle'), 8000);
}, 15_000);

test('a one-off `codex exec` is over with its task, also when its file was empty at first', async () => {
  const directory = temporaryDirectory();
  const file = join(directory, 'sessions', path());
  write(file, '');
  const daemon = await testDaemon({
    providers: [codexProvider()],
    accounts: [{ provider: 'codex', directory }],
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  append(file, lines(meta('exec'), event('task_started')));
  await vi.waitFor(() => expect(daemon.store.session(id)?.state).toBe('working'), 8000);
  append(file, lines(event('task_complete')));
  await vi.waitFor(() => expect(daemon.store.session(id)?.state).toBe('ended'), 8000);
}, 20_000);

test('a session is taken up with Codex’s own command, in its own directory', () => {
  const context = { store: {}, correlator: {}, home: '', log: () => {} } as never;
  const resume = (directory: string) =>
    codexProvider().open({ provider: 'codex', directory }, context).resume(id);
  expect(resume('/other')).toEqual({ env: { CODEX_HOME: '/other' }, command: ['codex', 'resume', id] });
  expect(resume(codexProvider().defaultDirectory({}))).toMatchObject({ env: {} });
});
