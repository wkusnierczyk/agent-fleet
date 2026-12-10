import { statSync } from 'node:fs';
import { request } from 'node:http';
import { Worker } from 'node:worker_threads';
import { describe, expect, test } from 'vitest';
import type { ProviderEvent } from '../src/core/provider.ts';
import { type Daemon, readEndpoint, startDaemon } from '../src/daemon/daemon.ts';
import { tokenPath } from '../src/paths.ts';
import { readHookEvent } from '../src/providers/claude/hook-event.ts';
import { hook, post, temporaryDirectory, testDaemon } from './support/daemon.ts';

const block = (ms: number) => {
  const end = performance.now() + ms;
  while (performance.now() < end);
};

/**
 * Posts a hook event from a thread of its own, as an agent would from its own process: work that holds
 * up the daemon's event loop must not hold up the clock. The first request only opens the connection.
 */
function timedPost(daemon: Daemon, event: unknown) {
  const code = `
    const { parentPort, workerData: { url, token, hookToken, event } } = require('node:worker_threads');
    const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
    (async () => {
      await (await fetch(url + '/api/health', { headers })).text();
      headers.authorization = 'Bearer ' + hookToken;
      const start = performance.now();
      const reply = await fetch(url + '/hooks/claude', { method: 'POST', headers, body: JSON.stringify(event) });
      const body = await reply.json();
      parentPort.postMessage({ ms: performance.now() - start, status: reply.status, body });
    })();`;
  const worker = new Worker(code, {
    eval: true,
    workerData: { url: daemon.url, token: daemon.token, hookToken: daemon.hookToken, event },
  });
  return new Promise<{ ms: number; status: number; body: unknown }>((resolve, reject) => {
    worker.once('message', resolve).once('error', reject);
  });
}

describe('the hook receiver', () => {
  test('replies at once, with nothing to change, and processes afterwards in order', async () => {
    const seen: string[] = [];
    const daemon = await testDaemon({
      process: (event) => {
        block(120);
        seen.push(event.name);
      },
    });
    const reply = await timedPost(daemon, hook('PreToolUse', { tool_name: 'Bash' }));
    expect(reply).toMatchObject({ status: 200, body: {} });
    expect(reply.ms).toBeLessThan(50);
    await post(daemon, '/hooks/claude', hook('Stop'));
    await daemon.settled();
    expect(seen).toEqual(['PreToolUse', 'Stop']);
  });

  test.each([null, 'wrong', ''])('refuses the token %j and processes nothing', async (token) => {
    const seen: ProviderEvent[] = [];
    const daemon = await testDaemon({ process: (event) => seen.push(event) });
    expect((await post(daemon, '/hooks/claude', hook('Stop'), token)).status).toBe(401);
    await daemon.settled();
    expect(seen).toEqual([]);
  });

  test('has a token of its own, good for nothing else', async () => {
    const daemon = await testDaemon();
    expect((await post(daemon, '/hooks/claude', hook('Stop'), daemon.token)).status).toBe(401);
    const headers = { authorization: `Bearer ${daemon.hookToken}` };
    expect((await fetch(`${daemon.url}/api/health`, { headers })).status).toBe(401);
  });

  test('takes an event it does not know, and refuses what is no event', async () => {
    const seen: ProviderEvent[] = [];
    const daemon = await testDaemon({ process: (event) => seen.push(event) });
    expect((await post(daemon, '/hooks/claude', hook('Invented'))).status).toBe(200);
    expect((await post(daemon, '/hooks/claude', { hello: 1 })).status).toBe(400);
    expect((await post(daemon, '/hooks/claude', 'not json')).status).toBe(400);
    await daemon.settled();
    expect(seen.map((event) => event.name)).toEqual(['Invented']);
  });

  test('goes on after an event that fails', async () => {
    const seen: string[] = [];
    const logged: string[] = [];
    const daemon = await testDaemon({
      log: (line) => logged.push(line),
      process: (event) => {
        if (event.name === 'Bad') throw new Error('no');
        seen.push(event.name);
      },
    });
    await post(daemon, '/hooks/claude', hook('Bad'));
    await post(daemon, '/hooks/claude', hook('Stop'));
    await daemon.settled();
    expect(seen).toEqual(['Stop']);
    expect(logged.some((line) => line.includes('not processed'))).toBe(true);
  });
});

describe('the daemon', () => {
  test.each(['0.0.0.0', '192.168.1.5', '::', 'example.com'])('does not listen on %s', async (host) => {
    await expect(startDaemon({ home: temporaryDirectory(), port: 0, host })).rejects.toThrow(/loopback/);
  });

  test('refuses a request under another name', async () => {
    const daemon = await testDaemon();
    const status = await new Promise((resolve, reject) => {
      const headers = { host: 'evil.example', authorization: `Bearer ${daemon.token}` };
      request(`${daemon.url}/api/health`, { headers }, (reply) => {
        reply.resume();
        resolve(reply.statusCode);
      })
        .on('error', reject)
        .end();
    });
    expect(status).toBe(403);
  });

  test('keeps its token across restarts, for the user alone', async () => {
    const home = temporaryDirectory();
    const first = await startDaemon({ home, port: 0 });
    expect(readEndpoint(home)?.url).toBe(first.url);
    await first.stop();
    expect(readEndpoint(home)).toBeNull();
    const second = await testDaemon({ home });
    expect(second.token).toBe(first.token);
    expect(statSync(tokenPath(home)).mode & 0o777).toBe(0o600);
  });
});

test('what the console keeps of an event leaves the content behind', () => {
  const secret = 'SECRET';
  const contents = {
    prompt: secret,
    last_assistant_message: secret,
    message: secret,
    tool_input: { command: secret },
    tool_response: secret,
    tool_calls: [{ tool_name: 'Bash', tool_input: secret, tool_response: secret }],
    error_details: secret,
  };
  for (const name of [
    'UserPromptSubmit',
    'PreToolUse',
    'PostToolBatch',
    'Stop',
    'StopFailure',
    'Notification',
  ]) {
    expect(JSON.stringify(readHookEvent(hook(name, contents), 1))).not.toContain(secret);
  }
  expect(readHookEvent(hook('CwdChanged', { old_cwd: '/a', new_cwd: '/b' }), 1)?.cwd).toBe('/b');
  expect(readHookEvent(hook('SessionStart', { source: 'resume', model: 'm' }), 7, 42)).toEqual({
    name: 'SessionStart',
    sessionId: 's1',
    at: 7,
    cwd: '/work/app',
    transcriptPath: '/t/s1.jsonl',
    permissionMode: 'default',
    agentId: null,
    detail: 'resume',
    model: 'm',
    pid: 42,
    findings: [],
  });
});
