import { request } from 'node:http';
import type { NetworkInterfaceInfo } from 'node:os';
import { describe, expect, test, vi } from 'vitest';
import { writeSetting } from '../src/config.ts';
import type { Daemon } from '../src/daemon/daemon.ts';
import { findTailnetAddress, inTailnet } from '../src/daemon/tailnet.ts';
import { fleet } from './support/cli.ts';
import { hook, temporaryDirectory, testDaemon } from './support/daemon.ts';
import { session } from './support/sessions.ts';

test.each([
  ['100.64.0.1', true],
  ['100.127.255.254', true],
  ['::ffff:100.101.102.103', true],
  ['fd7a:115c:a1e0::1', true],
  ['100.63.255.255', false],
  ['100.128.0.1', false],
  ['127.0.0.1', false],
  ['0.0.0.0', false],
  ['::', false],
  ['192.168.1.5', false],
  ['fd7b:115c:a1e0::1', false],
  ['100.100.100.100.evil.example', false],
  ['', false],
  [undefined, false],
])('whether %s is in the tailnet: %s', (address, expected) => {
  expect(inTailnet(address)).toBe(expected);
});

test('this machine’s address is found by its range and its interface', () => {
  const at = (address: string, family: 'IPv4' | 'IPv6' = 'IPv4') => [
    { address, family } as NetworkInterfaceInfo,
  ];
  const lan = { lo0: at('127.0.0.1'), en0: at('192.168.1.5') };
  expect(findTailnetAddress({ ...lan, utun4: at('100.101.102.103') })).toBe('100.101.102.103');
  expect(findTailnetAddress({ ...lan, tailscale0: at('100.101.102.103') })).toBe('100.101.102.103');
  expect(findTailnetAddress(lan)).toBeNull();
  expect(findTailnetAddress({ ...lan, utun3: at('10.8.0.2') })).toBeNull(); // another VPN
  expect(findTailnetAddress({ en0: at('100.101.102.103') })).toBeNull(); // an internet provider's
});

/** Stands in for another machine: loopback counts as the tailnet here, and the port tells them apart. */
async function setup({ listen = true, control = false, includes = (_?: string): boolean => true } = {}) {
  const home = temporaryDirectory();
  if (listen) writeSetting(home, 'remote.listen', 'true');
  if (control) writeSetting(home, 'remote.control', 'true');
  const logged: string[] = [];
  const log = (line: string) => void logged.push(line);
  const world = { address: '127.0.0.1' as string | null };
  const daemon = await testDaemon({ home, log, tailnet: { find: () => world.address, includes } });
  daemon.store.insertSession(session({ id: 's1', state: 'ended' }));
  const remote = async () => {
    const line = await vi.waitFor(() => {
      const found = logged.findLast((each) => each.startsWith('listening for your tailnet on '));
      if (!found) throw new Error('not yet');
      return found;
    }, 5000);
    return line.slice('listening for your tailnet on '.length);
  };
  return { home, daemon, logged, world, remote };
}

const ask = (origin: string, path: string, { method = 'GET', headers = {}, body = '' } = {}) =>
  new Promise<{ status: number; body: string; cookie: string }>((resolve, reject) => {
    request(origin + path, { method, headers: { ...headers, 'content-length': body.length } }, (reply) => {
      let text = '';
      reply.on('data', (chunk) => {
        text += chunk;
        if (path === '/api/events') reply.destroy();
      });
      const done = () =>
        resolve({
          status: reply.statusCode ?? 0,
          body: text,
          cookie: reply.headers['set-cookie']?.[0]?.split(';')[0] ?? '',
        });
      reply.on('close', done);
    })
      .on('error', reject)
      .end(body);
  });

async function signIn(home: string, origin: string) {
  const { out } = await fleet(home, 'open', '--remote');
  const link = out.split('\n')[0] ?? '';
  expect(link.startsWith(`${origin}/login?code=`)).toBe(true);
  const { status, cookie } = await ask(origin, link.slice(origin.length));
  expect(status).toBe(302);
  // What a browser sends to an origin it does not trust: no `Sec-Fetch-Site`, and an `Origin` only with
  // what is no plain read.
  return { cookie };
}

/** Every route that does something, taken from the routes themselves, so that a new one is covered. */
async function actionRoutes(): Promise<[string, string][]> {
  const { readdirSync, readFileSync } = await import('node:fs');
  const files = readdirSync('src/daemon/routes').map((name) => `src/daemon/routes/${name}`);
  const found = files.flatMap((path) =>
    [...readFileSync(path, 'utf8').matchAll(/app\.(post|put|patch|delete)\('([^']+)'/g)].map(
      ([, method = '', route = '']): [string, string] => [
        method.toUpperCase(),
        `/api${route.replace(/:(?:id|project)\b/, '1').replace(/:session\b/, 's1')}`,
      ],
    ),
  );
  return [...found, ['POST', '/api/login']];
}

test('nothing is served to other machines until it is turned on, and then without a restart', async () => {
  const { home, logged, remote } = await setup({ listen: false });
  expect(await fleet(home, 'open', '--remote')).toMatchObject({
    code: 1,
    err: expect.stringContaining('remote.listen true'),
  });
  expect(logged.filter((line) => line.includes('tailnet'))).toEqual([]);
  await fleet(home, 'config', 'remote.listen', 'true');
  const origin = await remote();
  const headers = await signIn(home, origin);
  expect((await ask(origin, '/api/sessions', { headers })).status).toBe(200);
  await fleet(home, 'config', 'remote.listen', 'false');
  await vi.waitFor(() => expect(ask(origin, '/api/sessions', { headers })).rejects.toThrow(), 5000);
}, 20_000);

describe('a page on another machine', () => {
  test('looks, and does nothing', async () => {
    const { home, remote, daemon } = await setup();
    const origin = await remote();
    const headers = await signIn(home, origin);
    for (const path of ['/', '/api/health', '/api/sessions', '/api/board', '/api/limits', '/api/events']) {
      expect([path, (await ask(origin, path, { headers })).status]).toEqual([path, 200]);
    }
    const routes = await actionRoutes();
    expect(routes.length).toBeGreaterThan(12);
    for (const [method, path] of routes) {
      expect([
        path,
        (await ask(origin, path, { method, headers: { ...headers, origin }, body: '{}' })).status,
      ]).toEqual([path, 403]);
    }
    expect(daemon.store.actions()).toEqual([]);
  }, 20_000);

  test('acts once it is let, but starts nothing, follows nothing and signs nobody in', async () => {
    const { home, remote, daemon } = await setup({ control: true });
    const origin = await remote();
    const headers = await signIn(home, origin);
    const own = { ...headers, origin };
    const interrupt = { method: 'POST', headers: own, body: '{"operation":"interrupt"}' };
    expect((await ask(origin, '/api/sessions/s1/control', interrupt)).status).toBe(200);
    expect(daemon.store.actions()).toHaveLength(1);
    for (const path of ['/api/launch', '/api/accounts', '/api/login', '/api/accounts/1']) {
      expect((await ask(origin, path, { method: 'POST', headers: own, body: '{}' })).status).toBe(403);
    }
    // From a page that is not the console's, also not then.
    const strangers = [
      { origin: 'http://100.99.99.99:4711' },
      { origin: 'null' },
      {},
      { 'sec-fetch-site': 'cross-site' },
    ];
    for (const stranger of strangers) {
      const foreign = { ...interrupt, headers: { ...headers, ...stranger } };
      expect((await ask(origin, '/api/sessions/s1/control', foreign)).status).toBe(403);
    }
    expect(daemon.store.actions()).toHaveLength(1);
  }, 20_000);

  test('gets nothing without signing in, and no token of this machine helps', async () => {
    const { remote, daemon } = await setup({ control: true });
    const origin = await remote();
    expect((await ask(origin, '/api/sessions')).status).toBe(401);
    for (const token of [daemon.token, daemon.hookToken]) {
      const headers = { authorization: `Bearer ${token}` };
      expect((await ask(origin, '/api/sessions', { headers })).status).toBe(401);
      const event = { method: 'POST', headers, body: JSON.stringify(hook('Stop')) };
      expect((await ask(origin, '/hooks/claude', event)).status).toBe(403);
      expect((await ask(origin, '/otlp/v1/logs', event)).status).toBe(403);
    }
  }, 20_000);

  test('has a cookie that is good there alone, and this machine’s is not', async () => {
    const { home, remote, daemon } = await setup();
    const origin = await remote();
    const headers = await signIn(home, origin);
    expect((await ask(daemon.url, '/api/sessions', { headers })).status).toBe(401);
    const link = (await fleet(home, 'open', '--print')).out.trim();
    const local = await ask(daemon.url, link.slice(daemon.url.length));
    const own = { cookie: local.cookie, 'sec-fetch-site': 'same-origin' };
    expect((await ask(daemon.url, '/api/sessions', { headers: own })).status).toBe(200);
    expect((await ask(origin, '/api/sessions', { headers: own })).status).toBe(401);
  }, 20_000);

  test('is refused under another name, and from outside the tailnet', async () => {
    let known = true;
    const { home, remote } = await setup({ includes: () => known });
    const origin = await remote();
    const headers = await signIn(home, origin);
    const status = async (more: object = {}) =>
      (await ask(origin, '/', { headers: { ...headers, ...more } })).status;
    expect(await status()).toBe(200);
    expect(await status({ host: 'evil.example' })).toBe(403);
    known = false;
    expect(await status()).toBe(403);
  }, 20_000);
});

describe('the second listener', () => {
  test('takes no address but a Tailscale one', async () => {
    const { logged, world } = await setup({ includes: inTailnet });
    await vi.waitFor(
      () => expect(logged).toContainEqual(expect.stringContaining('not a Tailscale address')),
      5000,
    );
    world.address = '0.0.0.0';
    await vi.waitFor(() => expect(logged).toContainEqual(expect.stringContaining('0.0.0.0 is not')), 5000);
    expect(logged.filter((line) => line.startsWith('listening for your tailnet'))).toEqual([]);
  }, 20_000);

  test('goes when the address does, and comes back', async () => {
    const { home, logged, world, remote } = await setup();
    const origin = await remote();
    world.address = null;
    await vi.waitFor(() => expect(ask(origin, '/')).rejects.toThrow(), 5000);
    expect(await fleet(home, 'open', '--remote')).toMatchObject({
      code: 1,
      err: expect.stringContaining('no Tailscale address'),
    });
    world.address = '127.0.0.1';
    await vi.waitFor(
      () => expect(logged.filter((line) => line.startsWith('listening for your tailnet'))).toHaveLength(2),
      5000,
    );
  }, 20_000);
});

test('the first listener is as it was: loopback, whatever is turned on', async () => {
  const { daemon }: { daemon: Daemon } = await setup({ control: true });
  expect(new URL(daemon.url).hostname).toBe('127.0.0.1');
});
