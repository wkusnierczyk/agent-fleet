import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { readConfig, writeSetting } from '../src/config.ts';
import { Limits, type LimitsProvider, projectLimit } from '../src/core/limits.ts';
import type { LimitReading, LimitStatus } from '../src/model.ts';
import { configPath } from '../src/paths.ts';
import {
  accessToken,
  EndpointLimits,
  readRateLimits,
  StatusLineLimits,
} from '../src/providers/claude/limits.ts';
import { Store } from '../src/store/store.ts';
import { fleet } from './support/cli.ts';
import { call, temporaryDirectory, testDaemon } from './support/daemon.ts';
import { session, usage } from './support/sessions.ts';

const minute = 60_000;
const hour = 60 * minute;
const now = 1_796_000_000_000;

describe('what a status line saved', () => {
  test('gives the windows that are there', () => {
    const saved = {
      five_hour: { used_percentage: 23.5, resets_at: 100 },
      seven_day: { used_percentage: 41 },
      seen_at: 50,
    };
    expect(readRateLimits(saved)).toEqual({
      at: 50_000,
      windows: [
        { name: 'five_hour', used: 23.5, resetsAt: 100_000 },
        { name: 'seven_day', used: 41, resetsAt: null },
      ],
    });
  });

  test('may have times that are no whole numbers', () => {
    const saved = { five_hour: { used_percentage: 1, resets_at: 100.0005 }, seen_at: 50.1239 };
    const reading = readRateLimits(saved);
    expect(Number.isInteger(reading?.at)).toBe(true);
    expect(Number.isInteger(reading?.windows[0]?.resetsAt)).toBe(true);
  });

  test.each([
    null,
    3,
    {},
    { seen_at: 5 },
    { five_hour: { used_percentage: 1 } },
    { seen_at: 5, five_hour: 'full' },
  ])('%j says nothing', (saved) => {
    expect(readRateLimits(saved)).toBeNull();
  });

  test('is read from whichever file is newer', async () => {
    const home = temporaryDirectory();
    const [a, b] = [join(home, 'a'), join(home, 'b')];
    const save = (path: string, used: number, seen_at: number) =>
      writeFileSync(path, JSON.stringify({ seven_day: { used_percentage: used }, seen_at }));
    save(a, 10, 1);
    const limits = new StatusLineLimits([a, b]);
    expect((await limits.read())?.windows[0]?.used).toBe(10);
    save(b, 20, 2);
    expect((await limits.read())?.windows[0]?.used).toBe(20);
    writeFileSync(b, 'half a fi');
    expect((await limits.read())?.windows[0]?.used).toBe(10);
  });
});

describe('the endpoint', () => {
  const good = { five_hour: { utilization: 12, resets_at: '2026-12-01T12:00:00Z' }, seven_day_opus: null };
  const setup = (reply: () => Promise<Response>, enabled = true, token: string | null = 'SECRET') => {
    const fetch = vi.fn(reply);
    const switches = { enabled };
    const limits = new EndpointLimits({
      claudeDir: '/none',
      enabled: () => switches.enabled,
      fetch: fetch as typeof globalThis.fetch,
      token: async () => token,
    });
    return { fetch, limits, switches };
  };

  test('is not asked until it is turned on', async () => {
    const { fetch, limits, switches } = setup(async () => Response.json(good), false);
    expect(await limits.read(now)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    switches.enabled = true;
    expect(await limits.read(now)).toEqual({
      at: now,
      windows: [{ name: 'five_hour', used: 12, resetsAt: Date.parse('2026-12-01T12:00:00Z') }],
    });
    switches.enabled = false;
    expect(await limits.read(now + 1)).toBeNull();
  });

  test('is asked at most every five minutes, also after a failure', async () => {
    const { fetch, limits } = setup(async () => new Response('', { status: 500 }));
    for (const at of [0, 1, 4]) expect(await limits.read(now + at * minute)).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    await limits.read(now + 5 * minute);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test.each<[string, () => Promise<Response>]>([
    ['an error', async () => new Response('no', { status: 403 })],
    ['another shape', async () => Response.json({ windows: [1, 2] })],
    ['a figure that cannot be', async () => Response.json({ five_hour: { utilization: '12' } })],
    ['no JSON', async () => new Response('<html>')],
    ['a timeout', () => Promise.reject(new DOMException('late', 'TimeoutError'))],
  ])('that answers with %s leaves the limits unknown', async (_, reply) => {
    expect(await setup(reply).limits.read(now)).toBeNull();
  });

  test('is not asked without a token', async () => {
    const { fetch, limits } = setup(async () => Response.json(good), true, null);
    expect(await limits.read(now)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('the sign-in of an account', () => {
  const signIn = (token: string, expiresAt = now + 1) =>
    JSON.stringify({ claudeAiOauth: { accessToken: token, expiresAt } });
  const keychain = vi.fn(async () => signIn('of the usual account'));

  test('is its own: the Keychain’s is only that of the usual directory', async () => {
    const other = temporaryDirectory();
    expect(await accessToken(other, now, keychain)).toBeNull();
    expect(keychain).not.toHaveBeenCalled();
    writeFileSync(join(other, '.credentials.json'), signIn('of the other account'));
    expect(await accessToken(other, now, keychain)).toBe('of the other account');
    expect(await accessToken(other, now + 2, keychain)).toBeNull(); // run out
    expect(keychain).not.toHaveBeenCalled();
  });
});

describe('the projection', () => {
  const window = { name: 'five_hour', used: 50, resetsAt: now + 3 * hour };
  const readings = (...used: number[]) =>
    used.map((value, i) => ({ at: now - (used.length - 1 - i) * 10 * minute, used: value }));

  test('goes on at the pace of the last half hour', () => {
    // 10 % in 20 minutes: the other 50 % take 100.
    expect(projectLimit(readings(40, 45, 50), window, now)).toBe(now + 100 * minute);
  });

  test.each<[string, { at: number; used: number }[], object]>([
    ['a single reading', readings(50), {}],
    ['no rise', readings(50, 50, 50), {}],
    [
      'readings from long ago',
      [
        { at: now - 2 * hour, used: 10 },
        { at: now, used: 50 },
      ],
      {},
    ],
    ['a window that starts afresh sooner', readings(40, 45, 50), { resetsAt: now + hour }],
  ])('says nothing from %s', (_, history, over) => {
    expect(projectLimit(history, { ...window, ...over }, now)).toBeNull();
  });

  test('of a full window is now', () => {
    expect(projectLimit([], { ...window, used: 100 }, now)).toBe(now);
  });
});

describe('the status', () => {
  const account = (store: Store) => {
    const source = { name: 'mine', provider: 'claude', directory: '/c', plan: null, createdAt: 0 };
    return { id: store.addAccount(source), ...source };
  };
  const provider = (source: string, read: () => LimitReading | null): LimitsProvider => ({
    source,
    read: async () => read(),
  });

  test('is the freshest reading, with the usage of each window', async () => {
    const store = new Store(':memory:');
    const resetsAt = now + hour;
    let used = 10;
    const own = account(store);
    store.insertSession(session({ account: own.id }));
    store.insertSession(session({ id: 'other' }));
    store.recordUsage(usage({ requestId: 'of nobody', sessionId: 'other', at: now - hour }));
    store.recordUsage(usage({ requestId: 'before', at: now - 6 * hour }));
    store.recordUsage(usage({ requestId: 'within', at: now - hour, output: 70 }));
    const limits = new Limits(store, own, [
      provider('old', () => ({ at: now - hour, windows: [{ name: 'five_hour', used: 1, resetsAt }] })),
      provider('new', () => ({ at: now - 10 * minute, windows: [{ name: 'five_hour', used, resetsAt }] })),
      provider('broken', () => {
        throw new Error('no');
      }),
    ]);
    await limits.poll(now);
    used = 99; // the same moment read again adds nothing
    await limits.poll(now);
    const status = limits.status(now);
    expect(status).toMatchObject({ provider: 'claude', source: 'new', readAt: now - 10 * minute });
    expect(status.windows[0]).toMatchObject({ from: now - 4 * hour, usage: [{ key: null, output: 70 }] });
    expect(store.limitReadings(1, { name: 'five_hour', used, resetsAt }, 0)).toHaveLength(1);
    // After the reset nothing is known until somebody says.
    expect(limits.status(resetsAt).windows).toEqual([]);
  });

  test('that comes after its account was removed is dropped', async () => {
    const store = new Store(':memory:');
    const own = account(store);
    let answer: (reading: LimitReading) => void = () => {};
    const read = () =>
      new Promise<LimitReading>((resolve) => {
        answer = resolve;
      });
    const polled = new Limits(store, own, [{ source: 'slow', read }]).poll(now);
    store.removeAccount(own.id);
    answer({ at: now, windows: [{ name: 'five_hour', used: 1, resetsAt: null }] });
    await expect(polled).resolves.toBeUndefined();
  });

  test('is unknown when nobody says', async () => {
    const store = new Store(':memory:');
    const limits = new Limits(store, account(store), [provider('silent', () => null)]);
    await limits.poll(now);
    expect(limits.status(now)).toEqual({
      account: { id: 1, name: 'mine' },
      provider: 'claude',
      source: null,
      readAt: null,
      windows: [],
    });
  });
});

test('fleet statusline hands the limits to the daemon, and never fails', async () => {
  const [home, claudeDir] = [temporaryDirectory(), temporaryDirectory()];
  const run = (input: string, ...args: string[]) => {
    const env = { ...process.env, AGENT_FLEET_HOME: home, CLAUDE_CONFIG_DIR: claudeDir };
    return spawnSync('dist/cli/main.js', ['statusline', ...args], { env, input, encoding: 'utf8' });
  };
  const resets_at = Math.floor(Date.now() / 1000) + 3600;
  const input = JSON.stringify({ rate_limits: { five_hour: { used_percentage: 23.5, resets_at } } });
  expect(run(input)).toMatchObject({ status: 0, stdout: '5-hour 24 %\n' });
  expect(run(input, '--quiet')).toMatchObject({ status: 0, stdout: '' });
  for (const bad of ['', '{}', 'nonsense'])
    expect(run(bad)).toMatchObject({ status: 0, stdout: '', stderr: '' });

  const daemon = await testDaemon({ home, claudeDir });
  const limits = async () => (await (await call(daemon, 'GET', '/api/limits')).json()) as LimitStatus[];
  await vi.waitFor(async () => expect((await limits())[0]?.windows).toMatchObject([{ used: 23.5 }]));
  expect((await fleet(home, 'limits')).out).toMatch(/5-hour +24 % +59m/);
});

describe('the settings', () => {
  test('have defaults, and keep what was changed', async () => {
    const home = temporaryDirectory();
    expect(readConfig(home)['limits.claude-endpoint']).toBe(false);
    expect((await fleet(home, 'config', 'limits.claude-endpoint', 'true')).out).toContain('= true');
    expect(readConfig(home)['limits.claude-endpoint']).toBe(true);
    expect(JSON.parse(readFileSync(configPath(home), 'utf8'))).toEqual({ 'limits.claude-endpoint': true });
  });

  test('refuse a value or a name that makes no sense, and read as their default when the file is broken', async () => {
    const home = temporaryDirectory();
    expect(() => writeSetting(home, 'limits.claude-endpoint', 'perhaps')).toThrow(/boolean/);
    expect(await fleet(home, 'config', 'nope')).toMatchObject({ code: 1 });
    writeFileSync(configPath(home), '{ broken');
    expect(readConfig(home)['limits.claude-endpoint']).toBe(false);
  });
});
