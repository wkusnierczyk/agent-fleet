import { describe, expect, test } from 'vitest';
import { costCell } from '../src/cli/usage.ts';
import { burnRate, dayStart } from '../src/core/usage.ts';
import { type UsageSample, type UsageSum, usageGroups, type Workspace } from '../src/model.ts';
import { Store } from '../src/store/store.ts';
import { fleet } from './support/cli.ts';
import { call, temporaryDirectory, testDaemon } from './support/daemon.ts';
import { session, usage } from './support/sessions.ts';

const place = (path: string): Workspace => ({
  ...{ path, key: path, git: true, root: path, remote: null, branch: null, worktree: false },
});

/** A small generator with a seed, so that a failing case can be run again. */
function random(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return Math.floor((state / 2147483648) * below);
  };
}

const counts = ['input', 'output', 'cacheRead', 'cacheWrite', 'cost'] as const;
const total = (rows: (UsageSample | UsageSum)[]) =>
  Object.fromEntries(counts.map((key) => [key, rows.reduce((sum, row) => sum + (row[key] ?? 0), 0)]));

test.each([1, 2, 3, 4, 5])('every way of summing adds up to the samples (seed %i)', (seed) => {
  const next = random(seed);
  const store = new Store(':memory:');
  const places = ['/a', '/b', '/c', '/d'];
  for (const path of places) store.saveWorkspace(place(path));
  for (const name of ['One', 'Two']) store.addProject({ name, status: 'pending', notes: '', createdAt: 0 });
  store.fileRepo('/a', 1);
  store.fileRepo('/b', 1);
  store.fileRepo('/c', 2); // and /d stays in the inbox
  for (const id of ['s1', 's2', 's3']) {
    store.insertSession(session({ id }));
    store.setSessionWorkspace(id, '/a');
  }

  const samples: UsageSample[] = [];
  const owner: Record<string, number | null> = {};
  for (let i = 0; i < 300; i += 1) {
    const sessionId = `s${1 + next(3)}`;
    if (next(5) === 0) store.setSessionWorkspace(sessionId, places[next(4)] as string); // it moves
    const sample = usage({
      sessionId,
      requestId: `req_${i}`,
      at: Date.UTC(2026, 10, 1 + next(20), next(24)),
      model: ['opus', 'haiku', null][next(3)] as string | null,
      agentId: next(2) ? `a${next(4)}` : null,
      input: next(1000),
      output: next(1000),
      cacheRead: next(1000),
      cacheWrite: next(1000),
      cost: next(2) ? next(100) : null,
    });
    store.recordUsage(sample);
    samples.push(sample);
    const at = store.session(sessionId)?.workspace ?? '';
    owner[sample.requestId] = store.workspace(at)?.projectId ?? null;
  }
  for (const group of usageGroups) {
    const sums = store.usage(group);
    expect(total(sums)).toEqual(total(samples));
    expect(sums.reduce((n, sum) => n + sum.requests, 0)).toBe(samples.length);
  }
  const from = Date.UTC(2026, 10, 5);
  const to = Date.UTC(2026, 10, 9);
  const within = samples.filter((sample) => sample.at >= from && sample.at < to);
  expect(total(store.usage('model', { from, to }))).toEqual(total(within));
  const ofSession = samples.filter((sample) => sample.sessionId === 's2');
  expect(total(store.usage('agent', { sessionId: 's2' }))).toEqual(total(ofSession));

  for (const id of [1, 2]) {
    const ofProject = samples.filter((sample) => owner[sample.requestId] === id);
    expect(total(store.usage('session', { projectId: id }))).toEqual(total(ofProject));
  }
});

test('each request counts where it was made, also after the session moved', () => {
  const store = new Store(':memory:');
  for (const path of ['/a', '/b']) store.saveWorkspace(place(path));
  for (const name of ['One', 'Two']) store.addProject({ name, status: 'pending', notes: '', createdAt: 0 });
  store.fileRepo('/a', 1);
  store.fileRepo('/b', 2);
  store.insertSession(session());
  store.setSessionWorkspace('s1', '/a');
  store.recordUsage(usage({ requestId: 'r1', output: 1 }));
  store.setSessionWorkspace('s1', '/b');
  store.recordUsage(usage({ requestId: 'r2', output: 10 }));
  store.recordUsage(usage({ requestId: 'r1', output: 2 })); // the first one's final count, reported late
  const sums = store.usage('project').map(({ key, output }) => [key, output]);
  expect(sums).toEqual([
    [2, 10],
    [1, 2],
  ]);
});

describe('time', () => {
  test('the burn rate is over the last half hour', () => {
    const store = new Store(':memory:');
    store.insertSession(session());
    const now = 10_000_000;
    store.recordUsage(usage({ requestId: 'old', at: now - 31 * 60_000, output: 9999 }));
    store.recordUsage(usage({ requestId: 'a', at: now - 29 * 60_000, output: 300 }));
    store.recordUsage(usage({ requestId: 'b', at: now, output: 600, cacheRead: 3000 }));
    expect(burnRate(store, now)).toMatchObject({ minutes: 30, output: 30 });
    expect(burnRate(new Store(':memory:'), now)).toMatchObject({ output: 0, cacheRead: 0 });
  });

  test('a day starts at local midnight', () => {
    const noon = new Date(2026, 11, 10, 12).getTime();
    expect(dayStart(noon)).toBe(new Date(2026, 11, 10).getTime());
    expect(dayStart(noon, 45)).toBe(new Date(2026, 9, 26).getTime()); // over a change of the clocks, where there is one
  });
});

test('a cost that is partly unknown reads as the least it can be', () => {
  const sum = { key: 1, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 2, cost: 1.234 };
  expect(costCell({ ...sum, costedRequests: 2 })).toBe('$1.23');
  expect(costCell({ ...sum, costedRequests: 1 })).toBe('≥$1.23');
  expect(costCell({ ...sum, costedRequests: 0, cost: 0 })).toBe('-');
});

test('fleet usage names the projects, and the rest as the inbox', async () => {
  const home = temporaryDirectory();
  const daemon = await testDaemon({ home });
  const { store } = daemon;
  store.saveWorkspace(place('/a'));
  store.addProject({ name: 'App', status: 'pending', notes: '', createdAt: 0 });
  store.fileRepo('/a', 1);
  store.insertSession(session({ pid: process.pid, cwd: null }));
  store.setSessionWorkspace('s1', '/a');
  const at = Date.now();
  store.recordUsage(usage({ requestId: 'r1', at, output: 5000, cost: 0.5 }));
  store.insertSession(session({ id: 's2', pid: process.pid, cwd: null }));
  store.recordUsage(usage({ requestId: 'r2', at, sessionId: 's2' }));
  store.recordUsage(usage({ requestId: 'r3', at: at - 3 * 24 * 60 * 60 * 1000, sessionId: 's2' }));
  const { out } = await fleet(home, 'usage');
  expect(out).toMatch(/App +1 +1 +5\.00k +3 +4 +\$0\.50/);
  expect(out).toMatch(/\(inbox\) +1 +1 +2 +3 +4 +-/);
  expect((await fleet(home, 'usage', '--days', '0')).out).toMatch(/\(inbox\) +2/);
  expect((await call(daemon, 'GET', '/api/usage?by=mood')).status).toBe(400);
});
