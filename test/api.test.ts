import { request } from 'node:http';
import { describe, expect, test } from 'vitest';
import { type Daemon, startDaemon } from '../src/daemon/daemon.ts';
import { fleet } from './support/cli.ts';
import { call, hook, post, temporaryDirectory, testDaemon } from './support/daemon.ts';

/** A request with exactly these headers; `fetch` does not let a caller set some of them. */
const raw = (daemon: Daemon, path: string, headers: Record<string, string>, method = 'GET') =>
  new Promise<{ status: number; headers: Record<string, unknown> }>((resolve, reject) => {
    request(daemon.url + path, { headers, method }, (reply) => {
      reply.resume();
      resolve({ status: reply.statusCode ?? 0, headers: reply.headers });
    })
      .on('error', reject)
      .end();
  });

async function signIn(daemon: Daemon): Promise<string> {
  const { path } = (await (await call(daemon, 'POST', '/api/login')).json()) as { path: string };
  const reply = await fetch(daemon.url + path, { redirect: 'manual' });
  expect(reply.status).toBe(302);
  const cookie = reply.headers.get('set-cookie') ?? '';
  expect(cookie).toMatch(/HttpOnly/);
  expect(cookie).toMatch(/SameSite=Strict/);
  return cookie.split(';')[0] ?? '';
}

describe('the browser', () => {
  test('signs in with a link that works once, and stays signed in over a restart', async () => {
    const home = temporaryDirectory();
    const daemon = await startDaemon({ home, port: 0 });
    const link = (await fleet(home, 'open', '--print')).out.trim();
    expect(link.startsWith(`${daemon.url}/login?code=`)).toBe(true);
    expect(link).not.toContain(daemon.token);
    expect((await fetch(link, { redirect: 'manual' })).status).toBe(302);
    expect((await fetch(link, { redirect: 'manual' })).status).toBe(403);
    expect((await fetch(`${daemon.url}/login?code=`, { redirect: 'manual' })).status).toBe(403);
    const cookie = await signIn(daemon);
    await daemon.stop();
    const again = await testDaemon({ home });
    const headers = { cookie, 'sec-fetch-site': 'same-origin' };
    expect((await raw(again, '/api/health', headers)).status).toBe(200);
  });

  test('may not use its cookie from anywhere but the console’s pages', async () => {
    const daemon = await testDaemon();
    const cookie = await signIn(daemon);
    const status = async (headers: Record<string, string>, method = 'GET') =>
      (await raw(daemon, method === 'GET' ? '/api/sessions' : '/api/login', { cookie, ...headers }, method))
        .status;
    const origin = daemon.url;
    expect(await status({ 'sec-fetch-site': 'same-origin' })).toBe(200);
    expect(await status({ 'sec-fetch-site': 'same-origin', origin }, 'POST')).toBe(200);
    expect(await status({ origin }, 'POST')).toBe(200); // a browser without fetch metadata
    expect(await status({}, 'POST')).toBe(403);
    for (const site of ['same-site', 'cross-site', 'none']) {
      expect(await status({ 'sec-fetch-site': site })).toBe(403);
    }
    // Another port on this machine is the same site to a browser, but not the same origin.
    expect(await status({ 'sec-fetch-site': 'same-site', origin: 'http://127.0.0.1:3000' }, 'POST')).toBe(
      403,
    );
    expect(await status({ 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1:3000' }, 'POST')).toBe(
      403,
    );
    expect(await status({ 'sec-fetch-site': 'same-origin', host: 'evil.example' })).toBe(403);
  });

  test('gets nothing without its cookie', async () => {
    const daemon = await testDaemon();
    expect((await raw(daemon, '/api/sessions', { 'sec-fetch-site': 'same-origin' })).status).toBe(401);
    const cookie = 'agent_fleet=guess';
    expect((await raw(daemon, '/api/sessions', { cookie, 'sec-fetch-site': 'same-origin' })).status).toBe(
      401,
    );
  });
});

/** The events of the daemon's stream, as they come. */
async function* events(daemon: Daemon): AsyncGenerator<{ event: string; data: unknown }> {
  const abort = new AbortController();
  const headers = { authorization: `Bearer ${daemon.token}` };
  const reply = await fetch(`${daemon.url}/api/events`, { headers, signal: abort.signal });
  expect(reply.headers.get('content-type')).toContain('text/event-stream');
  let text = '';
  try {
    for await (const chunk of reply.body ?? []) {
      text += new TextDecoder().decode(chunk);
      for (let end = text.indexOf('\n\n'); end !== -1; end = text.indexOf('\n\n')) {
        const lines = text.slice(0, end).split('\n');
        text = text.slice(end + 2);
        const field = (name: string) =>
          lines.find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2);
        yield { event: field('event') ?? '', data: JSON.parse(field('data') ?? 'null') };
      }
    }
  } finally {
    abort.abort();
  }
}

describe('the event stream', () => {
  test('tells of a change to a session within a second, once for many', async () => {
    const daemon = await testDaemon();
    const stream = events(daemon);
    const first = (await stream.next()).value;
    expect(first).toEqual({ event: 'change', data: ['sessions', 'projects', 'usage', 'limits', 'work'] });
    const start = performance.now();
    for (const name of ['UserPromptSubmit', 'Notification', 'Stop']) {
      await post(daemon, '/hooks/claude', hook(name, { notification_type: 'permission_prompt', cwd: null }));
    }
    expect((await stream.next()).value).toEqual({ event: 'change', data: ['sessions'] });
    expect(performance.now() - start).toBeLessThan(1000);
    await call(daemon, 'POST', '/api/projects', { name: 'App' });
    expect((await stream.next()).value).toEqual({ event: 'change', data: ['projects'] });
    await stream.return(undefined);
  });

  test('does not hold the daemon up when it stops', async () => {
    const daemon = await startDaemon({ home: temporaryDirectory(), port: 0 });
    const stream = events(daemon);
    await stream.next();
    const next = stream.next().catch(() => 'cut');
    await daemon.stop();
    await next;
  });
});

test('the pages are served with a policy that keeps other scripts out, and hold no data', async () => {
  const daemon = await testDaemon();
  const page = await fetch(daemon.url);
  expect(page.status).toBe(200);
  expect(page.headers.get('content-security-policy')).toMatch(/default-src 'self'.*frame-ancestors 'none'/);
  const html = await page.text();
  expect(html).not.toMatch(/<script(?![^>]*\ssrc=)/); // no inline script, which the policy would stop
  const script = /src="(\/assets\/[^"]+)"/.exec(html)?.[1];
  expect((await fetch(daemon.url + script)).headers.get('content-type')).toContain('javascript');
  expect((await fetch(`${daemon.url}/../package.json`)).status).toBe(404);
});
