import { describe, expect, test } from 'vitest';
import { Dispatcher, type Driver, type DriverResult } from '../src/control/dispatcher.ts';
import { type LiveStatus, planControl } from '../src/control/plan.ts';
import { startDaemon } from '../src/daemon/daemon.ts';
import type { Action, Mechanism, Operation, Session } from '../src/model.ts';
import { Store } from '../src/store/store.ts';
import { call, hook, post, temporaryDirectory, testDaemon } from './support/daemon.ts';
import { session } from './support/sessions.ts';

const asking = { state: 'waiting', waitingFor: 'permission_prompt' } as const;
const atPrompt = { state: 'waiting', waitingFor: 'idle_prompt' } as const;

describe('the plan', () => {
  type Case = [string, Operation, Partial<Session>, LiveStatus | null, boolean, Mechanism[] | RegExp];
  test.each<Case>([
    // what, operation, session, its process says, hooked, how or why not
    ['in tmux, working', 'interrupt', { state: 'working', surface: 'tmux' }, 'busy', true, ['tmux', 'hook']],
    [
      'in iTerm2, working, no hooks',
      'interrupt',
      { state: 'working', surface: 'iterm2' },
      'busy',
      false,
      ['iterm2'],
    ],
    [
      'in a terminal, working',
      'interrupt',
      { state: 'working', surface: 'terminal' },
      'busy',
      true,
      ['hook'],
    ],
    [
      'in a terminal, working, no hooks',
      'interrupt',
      { state: 'working', surface: 'terminal' },
      'busy',
      false,
      /neither/,
    ],
    ['working, its process silent', 'interrupt', { state: 'working', surface: 'tmux' }, null, true, ['hook']],
    [
      'working, its process silent, no hooks',
      'interrupt',
      { state: 'working', surface: 'tmux' },
      null,
      false,
      /neither/,
    ],
    ['idle', 'interrupt', { state: 'idle', surface: 'tmux' }, 'idle', true, /not working/],
    [
      'idle, its process busy already',
      'interrupt',
      { state: 'idle', surface: 'tmux' },
      'busy',
      true,
      ['tmux', 'hook'],
    ],
    ['asking', 'interrupt', { ...asking, surface: 'tmux' }, 'waiting', true, ['hook']],
    ['asking, no hooks', 'interrupt', { ...asking, surface: 'tmux' }, 'waiting', false, /question on screen/],
    [
      'asking, though its process says busy',
      'interrupt',
      { ...asking, surface: 'tmux' },
      'busy',
      false,
      /question/,
    ],
    [
      'asking only by its process',
      'interrupt',
      { state: 'working', surface: 'tmux' },
      'waiting',
      false,
      /question/,
    ],
    ['ended', 'interrupt', { state: 'ended', surface: 'tmux' }, null, true, /ended/],

    ['idle', 'message', { state: 'idle', surface: 'tmux' }, 'idle', true, ['tmux']],
    ['at its prompt for long', 'message', { ...atPrompt, surface: 'iterm2' }, 'idle', false, ['iterm2']],
    [
      'idle, its process silent',
      'message',
      { state: 'idle', surface: 'tmux' },
      null,
      true,
      /cannot be typed into/,
    ],
    [
      'idle, in a terminal',
      'message',
      { state: 'idle', surface: 'terminal' },
      'idle',
      true,
      /cannot be typed into/,
    ],
    ['working', 'message', { state: 'working', surface: 'tmux' }, 'busy', true, ['hook']],
    ['working, no hooks', 'message', { state: 'working', surface: 'tmux' }, 'busy', false, /wait until/],
    ['asking', 'message', { ...asking, surface: 'tmux' }, 'waiting', true, ['hook']],
    ['asking, no hooks', 'message', { ...asking, surface: 'tmux' }, 'waiting', false, /question/],
    [
      'asking, though its process says idle',
      'message',
      { ...asking, surface: 'tmux' },
      'idle',
      false,
      /question/,
    ],

    ['working', 'stop', { state: 'working', pid: 7 }, 'busy', true, ['hook', 'signal']],
    ['working, no hooks', 'stop', { state: 'working', pid: 7 }, 'busy', false, ['signal']],
    ['idle', 'stop', { state: 'idle', pid: 7 }, 'idle', true, ['signal']],
    ['asking', 'stop', { ...asking, pid: 7 }, 'waiting', true, ['signal']],
    ['with no process known', 'stop', { state: 'working' }, null, true, /not known/],
  ])('for a session %s: %s', (_, operation, over, live, hooked, expected) => {
    const plan = planControl(operation, session(over), { live, hooked, managed: false });
    if (expected instanceof RegExp) expect(plan).toEqual({ refused: expect.stringMatching(expected) });
    else expect(plan).toEqual({ mechanisms: expected });
  });
});

describe('the dispatcher', () => {
  function setup(drivers: Partial<Record<Mechanism, Driver['send']>>, over: Partial<Session> = {}) {
    const store = new Store(':memory:');
    store.insertSession(session({ state: 'working', surface: 'tmux', ...over }));
    store.addEvent({ sessionId: 's1', at: 1, name: 'PreToolUse', detail: null });
    const world = { live: 'busy' as LiveStatus | null };
    const dispatcher = new Dispatcher({
      store,
      live: () => world.live,
      now: () => 5000,
      drivers: Object.fromEntries(Object.entries(drivers).map(([name, send]) => [name, { send }])),
    });
    return { store, world, dispatcher, log: () => store.actions() };
  }
  const answers = (result: DriverResult) => async () => result;

  test('does a thing the first way, and logs it', async () => {
    const { dispatcher, log } = setup({ tmux: answers({ outcome: 'done' }) });
    const action = await dispatcher.send('interrupt', 's1');
    expect(action).toEqual<Action>({
      ...{ id: 1, sessionId: 's1', operation: 'interrupt', mechanism: 'tmux' },
      ...{ outcome: 'done', reason: null, requestedAt: 5000, finishedAt: 5000 },
    });
    expect(log()).toEqual([action]);
  });

  test('goes on to the next way when one fails', async () => {
    const { dispatcher } = setup({
      tmux: answers({ outcome: 'failed', reason: 'No such pane.' }),
      hook: answers({ outcome: 'pending' }),
    });
    expect(await dispatcher.send('interrupt', 's1')).toMatchObject({ mechanism: 'hook', outcome: 'pending' });
  });

  test('says why every way failed', async () => {
    const { dispatcher } = setup({
      tmux: answers({ outcome: 'failed', reason: 'No such pane.' }),
      hook: () => Promise.reject(new Error('Broken.')),
    });
    expect(await dispatcher.send('interrupt', 's1')).toMatchObject({
      outcome: 'failed',
      reason: 'No such pane. Broken.',
    });
  });

  test('looks again before each way: a question may have come up meanwhile', async () => {
    const { dispatcher, world } = setup({
      hook: async () => {
        world.live = 'waiting';
        return { outcome: 'failed', reason: 'No.' };
      },
      tmux: async () => {
        world.live = 'waiting';
        return { outcome: 'failed', reason: 'Late.' };
      },
    });
    // After tmux failed, only the hook is still right; after that, nothing is.
    expect(await dispatcher.send('interrupt', 's1')).toMatchObject({
      outcome: 'failed',
      reason: 'Late. No.',
    });
  });

  test('logs what it refuses, with the reason, and sends nothing', async () => {
    let sent = 0;
    const send = async (): Promise<DriverResult> => {
      sent += 1;
      return { outcome: 'done' };
    };
    const { dispatcher, log } = setup({ tmux: send, hook: send }, { state: 'ended' });
    for (const operation of ['interrupt', 'stop', 'message'] as const) {
      expect(await dispatcher.send(operation, 's1', 'hello')).toMatchObject({
        outcome: 'refused',
        mechanism: null,
      });
    }
    expect(sent).toBe(0);
    expect(log()).toHaveLength(3);
  });

  test('does one thing at a time to a session', async () => {
    const order: string[] = [];
    const { dispatcher } = setup({
      tmux: async () => {
        order.push('begin');
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push('end');
        return { outcome: 'done' };
      },
    });
    await Promise.all([dispatcher.send('interrupt', 's1'), dispatcher.send('interrupt', 's1')]);
    expect(order).toEqual(['begin', 'end', 'begin', 'end']);
  });

  test('closes what a stopped daemon left open', () => {
    const { store } = setup({});
    const open = { sessionId: 's1', operation: 'interrupt', mechanism: 'hook', reason: null } as const;
    store.addAction({ ...open, outcome: 'pending', requestedAt: 1, finishedAt: null });
    const dispatcher = new Dispatcher({ store, live: () => null, drivers: {}, now: () => 9 });
    expect(store.actions()).toMatchObject([{ outcome: 'pending' }]); // another daemon may hold it
    dispatcher.recover();
    expect(store.actions()).toMatchObject([
      { outcome: 'failed', reason: expect.stringContaining('restarted'), finishedAt: 9 },
    ]);
  });

  test('never logs the text of a message', async () => {
    const { dispatcher, store } = setup({ hook: answers({ outcome: 'done' }) });
    await dispatcher.send('message', 's1', 'SECRET');
    expect(JSON.stringify(store.db.prepare('SELECT * FROM actions').all())).not.toContain('SECRET');
  });
});

test('the API wants a confirmation to stop, a text to send, and a session that exists', async () => {
  const daemon = await testDaemon();
  daemon.store.insertSession(session({ state: 'ended' }));
  const status = async (id: string, body: object) =>
    (await call(daemon, 'POST', `/api/sessions/${id}/control`, body)).status;
  expect(await status('s1', { operation: 'stop' })).toBe(400);
  expect(await status('s1', { operation: 'message', text: ' ' })).toBe(400);
  expect(await status('s1', { operation: 'dance' })).toBe(400);
  expect(await status('nobody', { operation: 'interrupt' })).toBe(404);
  expect(daemon.store.actions()).toEqual([]);
  expect(await status('s1', { operation: 'stop', confirmed: true })).toBe(200);
  expect(await (await call(daemon, 'GET', '/api/actions?session=s1')).json()).toMatchObject([
    { operation: 'stop', outcome: 'refused', reason: 'The session has ended.' },
  ]);
  expect(await (await call(daemon, 'GET', '/api/sessions/s1/control')).json()).toMatchObject({
    interrupt: { refused: 'The session has ended.' },
  });
});

test('a second daemon leaves the first one’s waiting actions alone', async () => {
  const home = temporaryDirectory();
  const first = await testDaemon({ home });
  await post(first, '/hooks/claude', hook('UserPromptSubmit', { cwd: null }));
  await first.settled();
  await call(first, 'POST', '/api/sessions/s1/control', { operation: 'interrupt' });
  const port = Number(new URL(first.url).port);
  await expect(startDaemon({ home, port, accounts: [] })).rejects.toThrow(/EADDRINUSE/);
  expect(first.store.actions()).toMatchObject([{ outcome: 'pending' }]);
});
