import type { Options, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, test, vi } from 'vitest';
import { Correlator } from '../src/core/correlator.ts';
import type { ManagedStatus } from '../src/model.ts';
import { findClaude, ManagedSessions, type StartQuery } from '../src/providers/claude/managed.ts';
import { Store } from '../src/store/store.ts';
import { fleet } from './support/cli.ts';
import { call, temporaryDirectory, testDaemon, testOptions } from './support/daemon.ts';

/** Stands in for the SDK: takes the messages, and says what the test tells it to. */
class FakeQuery {
  readonly options: Options;
  readonly heard: string[] = [];
  readonly calls: string[] = [];
  #out: (SDKMessage | Error | null)[] = [];
  #wake = () => {};

  constructor(prompt: AsyncIterable<SDKUserMessage>, options: Options) {
    this.options = options;
    void (async () => {
      for await (const message of prompt) this.heard.push(String(message.message.content));
    })();
  }

  say(message: object | Error | null): void {
    this.#out.push(message as SDKMessage);
    this.#wake();
  }

  readonly reply = (text: string, parent: string | null = null) =>
    this.say({
      type: 'assistant',
      parent_tool_use_id: parent,
      message: { content: [{ type: 'text', text }] },
    });

  async *[Symbol.asyncIterator]() {
    for (;;) {
      const next = this.#out.shift();
      if (next === null) return;
      if (next instanceof Error) throw next;
      if (next) yield next;
      else {
        await new Promise<void>((resolve) => {
          this.#wake = resolve;
        });
      }
    }
  }

  async interrupt(): Promise<void> {
    this.calls.push('interrupt');
  }

  close(): void {
    this.calls.push('close');
    this.say(null);
  }

  /** The session wants to use a tool. Resolves to the answer it gets. */
  ask(id: string, tool: string, input: Record<string, unknown>, signal = new AbortController().signal) {
    const asked = this.options.canUseTool?.(tool, input, { signal, requestId: id, toolUseID: id } as never);
    if (!asked) throw new Error('nobody to ask');
    return asked;
  }
}

async function setup(home = temporaryDirectory()) {
  const queries: FakeQuery[] = [];
  const startQuery: StartQuery = ({ prompt, options }) => {
    const query = new FakeQuery(prompt, options);
    queries.push(query);
    return query as unknown as Query;
  };
  const daemon = await testDaemon({ home, startQuery, processExists: () => false });
  const launch = (over: object = {}) =>
    call(daemon, 'POST', '/api/launch', { cwd: '/', prompt: 'begin', permissionMode: 'default', ...over });
  const start = async (over: object = {}) => {
    const { sessionId } = (await (await launch(over)).json()) as { sessionId: string };
    const query = queries.at(-1);
    if (!query) throw new Error('not started');
    const path = `/api/sessions/${sessionId}`;
    return {
      id: sessionId,
      query,
      session: () => daemon.store.session(sessionId),
      control: async (body: object) => (await call(daemon, 'POST', `${path}/control`, body)).json(),
      answer: async (body: object) => (await call(daemon, 'POST', `${path}/answer`, body)).status,
      status: async () => (await (await call(daemon, 'GET', `${path}/managed`)).json()) as ManagedStatus,
    };
  };
  return { home, daemon, launch, start, queries };
}

const soon = (check: () => void) => vi.waitFor(check, 2000);

test('a session starts where and how it was told, and shows like any other', async () => {
  const { daemon, start } = await setup();
  const { id, query, session, status } = await start({ model: 'haiku', permissionMode: 'plan' });
  expect(query.options).toMatchObject({ cwd: '/', model: 'haiku', permissionMode: 'plan', sessionId: id });
  expect(query.options).not.toHaveProperty('allowDangerouslySkipPermissions');
  await soon(() => expect(query.heard).toEqual(['begin']));
  expect(session()).toMatchObject({ state: 'working', managed: true, cwd: '/', provider: 'claude' });
  query.reply('a subagent speaks', 'toolu_1');
  query.reply('all done');
  query.say({ type: 'result' });
  await soon(() => expect(session()?.state).toBe('idle'));
  expect(await status()).toEqual({ lastReply: 'all done', questions: [] });
  // Without a process on record and long silent, it still runs: the console holds it.
  daemon.store.updateSession({ id, lastActivityAt: 0 });
  await new Promise((resolve) => setTimeout(resolve, 1200));
  expect(session()?.state).toBe('idle');
});

describe('its controls are the SDK’s, never keys', () => {
  test('message, interrupt and stop', async () => {
    const { daemon, start } = await setup();
    const { id, query, session, control } = await start();
    // Whatever terminal it may be said to be in.
    daemon.store.updateSession({ id, surface: 'tmux', tty: 'ttys001', pane: '%1' });
    expect(await control({ operation: 'message', text: 'and this' })).toMatchObject({
      mechanism: 'sdk',
      outcome: 'done',
    });
    await soon(() => expect(query.heard).toEqual(['begin', 'and this']));
    expect(await control({ operation: 'interrupt' })).toMatchObject({ mechanism: 'sdk', outcome: 'done' });
    expect(session()?.state).toBe('idle');
    expect(await control({ operation: 'interrupt' })).toMatchObject({ outcome: 'refused' });
    expect(await control({ operation: 'stop', confirmed: true })).toMatchObject({
      mechanism: 'sdk',
      outcome: 'done',
    });
    expect(query.calls).toEqual(['interrupt', 'close']);
    expect(session()).toMatchObject({ state: 'ended', endReason: 'closed' });
    expect(await control({ operation: 'message', text: 'too late' })).toMatchObject({ outcome: 'refused' });
  });
});

describe('what it asks', () => {
  test('waits for the user, who sees what it is about', async () => {
    const { start } = await setup();
    const { query, session, status, answer } = await start();
    const asked = query.ask('q1', 'Bash', { command: 'rm -r build', description: 'Clean up' });
    expect(session()).toMatchObject({ state: 'waiting', waitingFor: 'permission_prompt' });
    expect((await status()).questions).toMatchObject([
      { id: 'q1', tool: 'Bash', detail: 'rm -r build', choices: [] },
    ]);
    expect(await answer({ question: 'other', allow: true })).toBe(409);
    expect(await answer({ question: 'q1', allow: true })).toBe(204);
    expect(await asked).toEqual({
      behavior: 'allow',
      updatedInput: { command: 'rm -r build', description: 'Clean up' },
    });
    expect(session()?.state).toBe('working');
    expect(await answer({ question: 'q1', allow: true })).toBe(409);
  });

  test('can be refused, and several questions wait each for its own answer', async () => {
    const { start } = await setup();
    const { query, session, answer } = await start();
    const [one, two] = [
      query.ask('q1', 'Write', { file_path: '/a' }),
      query.ask('q2', 'Write', { file_path: '/b' }),
    ];
    await answer({ question: 'q2', allow: false });
    expect(await two).toMatchObject({ behavior: 'deny' });
    expect(session()?.state).toBe('waiting');
    await answer({ question: 'q1', allow: true });
    expect(await one).toMatchObject({ behavior: 'allow' });
    expect(session()?.state).toBe('working');
  });

  test('with answers to choose from gets the chosen one', async () => {
    const { start } = await setup();
    const { query, session, status, answer } = await start();
    const questions = [
      { question: 'Which?', header: 'H', multiSelect: false, options: [{ label: 'A' }, { label: 'B' }] },
    ];
    const asked = query.ask('q1', 'AskUserQuestion', { questions });
    expect(session()?.waitingFor).toBe('question');
    expect((await status()).questions[0]?.choices).toEqual([
      { question: 'Which?', options: ['A', 'B'], several: false },
    ]);
    await answer({ question: 'q1', allow: true, answers: { 'Which?': 'B' } });
    expect(await asked).toEqual({
      behavior: 'allow',
      updatedInput: { questions, answers: { 'Which?': 'B' } },
    });
  });

  test('is withdrawn with its turn', async () => {
    const { start } = await setup();
    const { query, status } = await start();
    const abort = new AbortController();
    const asked = query.ask('q1', 'Bash', { command: 'ls' }, abort.signal);
    abort.abort();
    expect(await asked).toMatchObject({ behavior: 'deny' });
    expect((await status()).questions).toEqual([]);
  });

  test('shows how much was cut when it is very long', async () => {
    const { start } = await setup();
    const { query, status } = await start();
    void query.ask('q1', 'Bash', { command: `echo ok${' '.repeat(5000)}; rm -rf /` });
    expect((await status()).questions[0]?.detail).toMatch(/and \d+ more characters$/);
  });

  test('is never stored, nor is what it says', async () => {
    const { daemon, start } = await setup();
    const { query, status } = await start({ prompt: 'SECRET prompt' });
    query.reply('SECRET reply');
    void query.ask('q1', 'Bash', { command: 'SECRET command' });
    await vi.waitFor(async () => expect((await status()).lastReply).toContain('SECRET'));
    for (const table of ['sessions', 'session_events', 'actions', 'tasks', 'artifacts']) {
      expect(JSON.stringify(daemon.store.db.prepare(`SELECT * FROM ${table}`).all())).not.toContain('SECRET');
    }
  });
});

test('a session that breaks has ended, and is told of', async () => {
  const { start } = await setup();
  const { query, session } = await start();
  query.say(new Error('no such model'));
  await soon(() => expect(session()).toMatchObject({ state: 'ended', endReason: 'error' }));
});

describe('a launch', () => {
  test('starts a session once, however often it is asked for at once', async () => {
    const started: string[] = [];
    const correlator = new Correlator(new Store(':memory:'), () => false);
    const start: StartQuery = ({ prompt, options }) => {
      started.push(String(options.resume));
      return new FakeQuery(prompt, options) as unknown as Query;
    };
    const sessions = new ManagedSessions({ correlator, start });
    const request = {
      cwd: '/',
      prompt: 'x',
      permissionMode: 'default',
      resume: crypto.randomUUID(),
    } as const;
    const results = await Promise.allSettled([sessions.launch(request), sessions.launch(request)]);
    expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'rejected']);
    expect(started).toHaveLength(1);
    await sessions.stop();
  });

  test('goes on with a session that has ended, and not with one that runs', async () => {
    const { start, launch } = await setup();
    const first = await start();
    expect((await launch({ resume: first.id })).status).toBe(409);
    await first.control({ operation: 'stop', confirmed: true });
    const again = await start({ resume: first.id, prompt: 'go on' });
    expect(again.id).toBe(first.id);
    expect(again.query.options).toMatchObject({ resume: first.id });
    expect(again.query.options).not.toHaveProperty('sessionId');
    expect(again.session()).toMatchObject({ state: 'working', endedAt: null });
    expect((await launch({ resume: crypto.randomUUID() })).status).toBe(404);
  });

  test.each<[string, object]>([
    ['no word on permissions', { permissionMode: undefined }],
    ['every permission', { permissionMode: 'bypassPermissions' }],
    ['a directory that is not there', { cwd: '/no/such/place' }],
    ['a directory that is not whole', { cwd: 'src' }],
    ['nothing to do', { prompt: '  ' }],
    ['a model that is an option', { model: '--dangerously-skip-permissions x' }],
  ])('is refused with %s', async (_, over) => {
    const { launch, queries } = await setup();
    expect((await launch(over)).status).toBe(400);
    expect(queries).toEqual([]);
  });
});

test('sessions end with the daemon', async () => {
  const home = temporaryDirectory();
  const { startDaemon } = await import('../src/daemon/daemon.ts');
  let query: FakeQuery | undefined;
  const startQuery: StartQuery = ({ prompt, options }) => {
    query = new FakeQuery(prompt, options);
    return query as unknown as Query;
  };
  const daemon = await startDaemon(testOptions({ home, startQuery }));
  await call(daemon, 'POST', '/api/launch', { cwd: '/', prompt: 'x', permissionMode: 'default' });
  await daemon.stop();
  expect(query?.calls).toEqual(['close']);
  const next = await testDaemon({ home });
  expect(next.store.sessions()).toEqual([]);
  expect((await fleet(home, 'sessions', '--all')).out).toContain('ended');
});

test('claude is looked for on the path, and else in the usual places', () => {
  expect(findClaude({ PATH: '/no/such/place' })).not.toBe('/no/such/place/claude');
});
