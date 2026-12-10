import { describe, expect, test } from 'vitest';
import { Dispatcher, type DriverResult } from '../src/control/dispatcher.ts';
import { Parking } from '../src/control/parking.ts';
import type { Run } from '../src/control/run.ts';
import { Store } from '../src/store/store.ts';
import { call, temporaryDirectory, testDaemon } from './support/daemon.ts';
import { session } from './support/sessions.ts';

function fill(store: Store): number {
  const id = store.addProject({ name: 'App', status: 'planned', notes: '', createdAt: 0 });
  store.fileRepo('/app', id);
  for (const path of ['/app', '/other']) {
    store.saveWorkspace({
      path,
      key: path,
      git: false,
      root: path,
      remote: null,
      branch: null,
      worktree: false,
    });
  }
  const add = (name: string, path: string, over: object = {}) => {
    store.insertSession(session({ id: name, pid: 7, startCwd: path, cwd: `${path}/deep`, ...over }));
    store.setSessionWorkspace(name, path);
  };
  add('one', '/app', { state: 'working' });
  add('two', '/app');
  add('past', '/app', { state: 'ended' });
  add('elsewhere', '/other');
  return id;
}

const resume = (id: string) => ({ env: {}, command: ['claude', '--resume', id] });

function setup({ stubborn = [] as string[], tmux = 0 as number | null, gone = false, slow = false } = {}) {
  const store = new Store(':memory:');
  const id = fill(store);
  const commands: string[][] = [];
  const run: Run = async (command, args) => {
    commands.push([command, ...args]);
    return { code: args[0] === 'has-session' ? tmux : 0, out: '', err: '' };
  };
  const signal = {
    send: async (_: unknown, { id }: { id: string }): Promise<DriverResult> => {
      if (slow) await new Promise((resolve) => setTimeout(resolve, 60));
      return stubborn.includes(id) ? { outcome: 'failed', reason: 'Still running.' } : { outcome: 'done' };
    },
  };
  const dispatcher = new Dispatcher({ store, live: () => null, drivers: { signal } });
  const parking = new Parking({ store, dispatcher, run, resume, exists: () => !gone, now: () => 5000 });
  return {
    store,
    id,
    commands,
    parking,
    parked: () =>
      store
        .parkedSessions(id)
        .map((p) => p.sessionId)
        .sort(),
  };
}

describe('parking', () => {
  test('stops the project’s sessions, and no other, and remembers them', async () => {
    const { store, id, parking, parked } = setup();
    const result = await parking.park(id);
    expect(result.stopped.sort()).toEqual(['one', 'two']);
    expect(result.running).toEqual([]);
    expect(store.project(id)?.status).toBe('parked');
    expect(parked()).toEqual(['one', 'two']);
    expect(store.parkedSessions(id)[0]).toMatchObject({ directory: '/app', parkedAt: 5000 });
    expect(store.session('elsewhere')?.state).toBe('idle');
    expect(store.session('one')).toMatchObject({ state: 'ended', endReason: 'parked' });
  });

  test('is in part when a session would not stop, and says why', async () => {
    const { store, id, parking, parked } = setup({ stubborn: ['one'] });
    expect(await parking.park(id)).toEqual({
      stopped: ['two'],
      running: [{ sessionId: 'one', reason: 'Still running.' }],
    });
    expect(parked()).toEqual(['two']);
    // Ended by hand later, it can be resumed like the others.
    store.updateSession({ id: 'one', state: 'ended' });
    expect(parked()).toEqual(['one', 'two']);
  });
});

test('a session that takes its time to stop is not forgotten by the sweep meanwhile', async () => {
  const { store, id, parking, parked } = setup({ slow: true });
  const stopping = parking.park(id);
  for (let i = 0; i < 3; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    store.forgetResumed(); // as the daemon does every second
  }
  expect((await stopping).stopped).toHaveLength(2);
  store.forgetResumed();
  expect(parked()).toEqual(['one', 'two']);
  store.updateSession({ id: 'one', state: 'idle' });
  store.forgetResumed();
  expect(parked()).toEqual(['two']);
});

describe('resuming', () => {
  test('starts each session in a tmux window, where it began, and gives the status back', async () => {
    const { store, id, commands, parking } = setup();
    await parking.park(id);
    const results = await parking.resume(id);
    expect(results.every(({ started }) => started)).toBe(true);
    expect(commands).toContainEqual(['tmux', 'new-window', '-d', '-c', '/app', 'claude', '--resume', 'one']);
    expect(store.project(id)?.status).toBe('planned');
  });

  test('without tmux gives the commands to copy, again and again until the sessions run', async () => {
    const { store, id, parking, parked } = setup({ tmux: null });
    await parking.park(id);
    const commands = async () =>
      (await parking.resume(id)).map(({ command, started }) => [command, started]).sort();
    const expected = [
      ['cd /app && claude --resume one', false],
      ['cd /app && claude --resume two', false],
    ];
    expect(await commands()).toEqual(expected);
    expect(await commands()).toEqual(expected);
    store.updateSession({ id: 'one', state: 'idle' });
    store.forgetResumed();
    expect(parked()).toEqual(['two']);
    store.updateSession({ id: 'one', state: 'ended' });
    expect(parked()).toEqual(['two']); // it ended by itself this time
  });

  test('offers nothing for a directory that is gone', async () => {
    const { id, commands, parking } = setup({ gone: true });
    await parking.park(id);
    expect((await parking.resume(id))[0]).toMatchObject({
      started: false,
      command: null,
      reason: expect.stringMatching(/not there/),
    });
    expect(commands.filter(([, name]) => name === 'new-window')).toEqual([]);
  });

  test('makes a directory one word, and an odd id no command', async () => {
    const { store, parking } = setup({ tmux: null });
    const id = store.addProject({ name: 'Odd', status: 'planned', notes: '', createdAt: 0 });
    for (const [name, startCwd] of [
      ['fine', "/it's; rm -rf x"],
      ['$(reboot)', '/app'],
    ] as const) {
      store.insertSession(session({ id: name, startCwd, state: 'ended' }));
      store.parkSession(name, id, 1);
    }
    const results = new Map((await parking.resume(id)).map((result) => [result.sessionId, result.command]));
    expect(results.get('fine')).toBe("cd '/it'\\''s; rm -rf x' && claude --resume fine");
    expect(results.get('$(reboot)')).toBeNull();
  });
});

test('what can be resumed is still there after the daemon was restarted', async () => {
  const home = temporaryDirectory();
  const none: Run = async () => ({ code: null, out: '', err: '' });
  const first = await testDaemon({ home, run: none, processExists: () => true });
  const id = fill(first.store);
  expect((await call(first, 'POST', `/api/projects/${id}/park`, {})).status).toBe(400); // not confirmed
  for (const name of ['one', 'two']) {
    first.store.updateSession({ id: name, state: 'ended' });
    first.store.parkSession(name, id, 1);
  }
  first.store.markParked(id);
  const second = await testDaemon({ home, run: none });
  expect(await (await call(second, 'GET', `/api/projects/${id}/parked`)).json()).toHaveLength(2);
  expect(await (await call(second, 'GET', '/api/board')).json()).toMatchObject([
    { status: 'parked', resumable: 2 },
  ]);
});
