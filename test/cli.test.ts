import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { sessionTable, shortAge, shortCount, shortPath } from '../src/cli/format.ts';
import { endpointPath } from '../src/paths.ts';
import { hook, post, temporaryDirectory, testDaemon } from './support/daemon.ts';
import { session, usage } from './support/sessions.ts';

const manifest = JSON.parse(readFileSync('package.json', 'utf8'));

/** Runs the built command: `npm run check` builds before it tests. */
const fleet = (home: string, ...args: string[]) =>
  new Promise<{ code: number; out: string; err: string }>((resolve) => {
    const env = { ...process.env, AGENT_FLEET_HOME: home };
    execFile('dist/cli/main.js', args, { env }, (error, out, err) =>
      resolve({ code: Number(error?.code ?? 0), out, err }),
    );
  });

test('fleet --version prints the package version', async () => {
  expect((await fleet(temporaryDirectory(), '--version')).out.trim()).toBe(manifest.version);
});

test('fleet sessions lists what the store holds', async () => {
  const home = temporaryDirectory();
  const daemon = await testDaemon({ home });
  await post(daemon, '/hooks/claude', hook('UserPromptSubmit', { session_id: 'abcdefgh-1' }));
  await post(daemon, '/hooks/claude', hook('SessionEnd', { session_id: 'gone' }));
  await daemon.settled();
  daemon.store.recordUsage(usage({ sessionId: 'abcdefgh-1', output: 12_345 }));

  const listed = await fleet(home, 'sessions');
  expect(listed.code).toBe(0);
  expect(listed.out).toMatch(/abcdefgh\s+working\s+\/work\/app/);
  expect(listed.out).toContain('12.3k');
  expect(listed.out).not.toContain('gone');
  expect(JSON.parse((await fleet(home, 'sessions', '--json')).out)).toEqual(daemon.store.sessions());
  expect((await fleet(home, 'sessions', '--all')).out).toContain('gone');
  expect((await fleet(home, 'status')).out).toContain('1 running, 0 of them waiting; 2 in all');
});

test.each(['sessions', 'status'])('fleet %s with no daemon says how to start one', async (command) => {
  const home = temporaryDirectory();
  const wanted = { code: 1, out: '', err: expect.stringContaining('Start it with: fleet daemon') };
  expect(await fleet(home, command)).toEqual(wanted);
  // A killed daemon leaves its address behind.
  writeFileSync(endpointPath(home), JSON.stringify({ url: 'http://127.0.0.1:9', pid: 1 }));
  writeFileSync(`${home}/token`, 'x');
  expect(await fleet(home, command)).toEqual(wanted);
});

test('the table is aligned and cannot carry control characters', () => {
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const text = sessionTable(
    [
      { ...session({ branch: 'evil\x1b[31m', lastActivityAt: 0 }), tokens },
      { ...session({ state: 'waiting', waitingFor: 'permission_prompt', lastActivityAt: 0 }), tokens },
    ],
    65_000,
  );
  expect(text).not.toContain('\x1b');
  const [head, ...rows] = text.split('\n');
  expect(rows).toHaveLength(2);
  for (const row of rows) expect(row.indexOf('/work/app')).toBe(head?.indexOf('DIRECTORY'));
  expect(rows[1]).toContain('waiting: permission');
  expect(rows[0]).toContain('1m ago');
});

test('short forms', () => {
  expect([0, 999, 1000, 12_345, 999_999, 4_560_000, 2e9].map(shortCount)).toEqual([
    '0',
    '999',
    '1.00k',
    '12.3k',
    '1.00M',
    '4.56M',
    '2.00G',
  ]);
  expect([-5, 59_000, 61_000, 7_200_000, 200_000_000].map(shortAge)).toEqual(['0s', '59s', '1m', '2h', '2d']);
  expect(['/h/me', '/h/me/x', '/h/meow'].map((path) => shortPath(path, '/h/me'))).toEqual([
    '~',
    '~/x',
    '/h/meow',
  ]);
});
