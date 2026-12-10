import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import type { DriverResult } from '../src/control/dispatcher.ts';
import type { AccountAdapter, ProviderAdapter } from '../src/core/provider.ts';
import { allProviders } from '../src/providers/index.ts';
import { call, post, temporaryDirectory, testDaemon } from './support/daemon.ts';
import { usage } from './support/sessions.ts';

/** The code of a file, without its comments: those may say where a rule comes from. */
const code = (path: string): string =>
  readFileSync(path, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|\s)\/\/.*$/gm, '');

test('no module outside the adapters names a provider', () => {
  const names = new RegExp(['claude', 'anthropic', 'codex', 'openai', 'gemini'].join('|'), 'i');
  const files = readdirSync('src', { recursive: true, encoding: 'utf8' })
    .filter((path) => path.endsWith('.ts') && !path.startsWith('providers/'))
    .map((path) => join('src', path));
  expect(files.length).toBeGreaterThan(30);
  const naming = files.flatMap((path) =>
    code(path)
      .split('\n')
      .flatMap((line) => (names.test(line) ? [`${path}: ${line.trim()}`] : [])),
  );
  expect(naming).toEqual([]);
});

test('each provider has a name of its own, fit for an address', () => {
  const names = allProviders().map(({ name }) => name);
  expect(new Set(names).size).toBe(names.length);
  for (const name of names) expect(name).toMatch(/^[a-z]+$/);
});

test('a provider that nobody has heard of works from end to end', async () => {
  const done = async (): Promise<DriverResult> => ({ outcome: 'done' });
  const heard: string[] = [];
  const account: AccountAdapter = {
    start: () => void heard.push('start'),
    stop: async () => void heard.push('stop'),
    poll: () => {},
    live: (id) => (id === 'toy-1' ? 'busy' : null),
    limits: [
      {
        source: 'a toy',
        read: async (now) => ({ at: now, windows: [{ name: 'daily', used: 12, resetsAt: null }] }),
      },
    ],
    managed: {
      has: (id) => id === 'toy-2',
      launch: async ({ prompt }) => {
        heard.push(prompt);
        return 'toy-2';
      },
      status: () => ({ lastReply: 'hello', questions: [] }),
      answer: () => true,
      stop: async () => {},
      send: done,
    },
    resume: (id) => ({ env: {}, command: ['toy', 'again', id] }),
  };
  const toy: ProviderAdapter = {
    name: 'toy',
    directoryVariable: 'TOY_HOME',
    defaultDirectory: () => '/toy',
    open: ({ directory }) => {
      heard.push(directory);
      return account;
    },
    readHook: (input, at) => {
      const { id } = input as { id: string };
      const signal = { sessionId: id, provider: 'toy', at, kind: 'prompted' } as const;
      return { name: 'Began', sessionId: id, at, agentId: null, detail: null, signal, findings: [] };
    },
    openReplies: () => ({
      send: async () => ({ outcome: 'pending' }),
      reply: () => ({ body: { toy: 'go on' }, halted: false }),
      sweep: () => {},
      close: () => {},
    }),
    readTelemetry: (body) =>
      (body as { toy?: true }).toy ? [usage({ sessionId: 'toy-1', at: Date.now() })] : [],
  };
  const home = temporaryDirectory();
  const daemon = await testDaemon({
    home,
    providers: [toy],
    accounts: [{ provider: 'toy', directory: '/toys' }],
  });

  const reply = await post(daemon, '/hooks/toy', { id: 'toy-1' });
  expect(await reply.json()).toEqual({ toy: 'go on' });
  expect((await post(daemon, '/hooks/other', { id: 'x' })).status).toBe(404);
  await post(daemon, '/otlp/v1/logs', { toy: true }, daemon.hookToken);
  await daemon.settled();
  const get = async (path: string) => (await call(daemon, 'GET', path)).json();
  expect(await get('/api/sessions')).toMatchObject([
    { id: 'toy-1', provider: 'toy', state: 'working', tokens: { output: 2 } },
  ]);
  await expect
    .poll(() => get('/api/limits'))
    .toMatchObject([{ provider: 'toy', windows: [{ name: 'daily', used: 12 }] }]);
  expect(await get('/api/sessions/toy-1/control')).toMatchObject({ interrupt: { mechanisms: ['hook'] } });
  // Nobody told how to read its screen, so no key may go there.
  daemon.store.updateSession({ id: 'toy-1', surface: 'tmux', tty: 't', pane: '%1' });
  const interrupted = await call(daemon, 'POST', '/api/sessions/toy-1/control', { operation: 'interrupt' });
  expect(await interrupted.json()).toMatchObject({ mechanism: 'hook', outcome: 'pending' });

  const launched = await call(daemon, 'POST', '/api/launch', {
    cwd: '/',
    prompt: 'play',
    permissionMode: 'default',
  });
  expect(await launched.json()).toEqual({ sessionId: 'toy-2' });
  expect(await get('/api/sessions/toy-2/managed')).toMatchObject({ lastReply: 'hello' });
  expect(heard).toEqual(['/toys', 'start', 'play']);
});
