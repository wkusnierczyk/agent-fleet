import { spawn } from 'node:child_process';
import { expect, onTestFinished, test } from 'vitest';
import { type Run, run } from '../src/control/run.ts';
import type { Daemon } from '../src/daemon/daemon.ts';
import { fleet } from './support/cli.ts';
import { hook, post, temporaryDirectory, testDaemon } from './support/daemon.ts';

async function working(daemon: Daemon, id: string, over: object = {}): Promise<void> {
  await post(daemon, '/hooks/claude', hook('UserPromptSubmit', { session_id: id, cwd: '/', ...over }));
  await daemon.settled();
}

test('a session is interrupted and told something, by the first characters of its id', async () => {
  const home = temporaryDirectory();
  const daemon = await testDaemon({ home });
  await working(daemon, 'abc-1');
  await working(daemon, 'abd-2');
  expect(await fleet(home, 'interrupt', 'ab')).toMatchObject({
    code: 1,
    err: expect.stringContaining('More than one'),
  });
  expect(await fleet(home, 'interrupt', 'x')).toMatchObject({
    code: 1,
    err: expect.stringContaining('No running session'),
  });
  expect((await fleet(home, 'send', 'abd', 'look', 'here')).out).toBe(
    'Message waits for its next tool call.\n',
  );
  expect((await fleet(home, 'interrupt', 'abc')).out).toBe('Interrupt waits for its next tool call.\n');
  const reply = await post(daemon, '/hooks/claude', hook('PostToolBatch', { session_id: 'abd-2', cwd: '/' }));
  expect(JSON.stringify(await reply.json())).toContain('look here');
  const log = (await fleet(home, 'log')).out;
  expect(log).toMatch(/abc-1 +Interrupt waits/);
  expect(log).toMatch(/abd-2 +Message delivered through hooks/);
});

test('stopping and parking want a yes; a project is parked and resumed', async () => {
  const home = temporaryDirectory();
  // Without tmux, or resuming would open a window in whichever one runs on this machine.
  const noTmux: Run = async (command, args, input) =>
    command === 'tmux' ? { code: null, out: '', err: '' } : run(command, args, input);
  const daemon = await testDaemon({ home, run: noTmux, claudeDir: '/no/claude' });
  const child = spawn('/bin/sleep', ['60']);
  onTestFinished(() => void child.kill('SIGKILL'));
  await fleet(home, 'projects', 'add', 'App', '/');
  await working(daemon, 'abc-1');
  daemon.store.updateSession({ id: 'abc-1', state: 'idle', pid: child.pid as number });
  for (const command of [
    ['stop', 'abc'],
    ['park', 'app'],
  ]) {
    expect(await fleet(home, ...command)).toMatchObject({
      code: 1,
      err: expect.stringContaining('add --yes'),
    });
  }
  expect(child.exitCode ?? child.signalCode).toBeNull();

  // Its process has to be on record first; the daemon looks every five seconds.
  await expect.poll(() => daemon.store.session('abc-1')?.pidStartedAt, { timeout: 8000 }).toBeTruthy();
  expect(await fleet(home, 'park', 'app', '--yes')).toMatchObject({
    code: 0,
    out: 'App is parked; 1 session(s) stopped.\n',
  });
  expect(child.signalCode).toBe('SIGTERM');
  expect((await fleet(home, 'projects')).out).toMatch(/App +parked/);
  expect((await fleet(home, 'resume', 'app')).out).toMatch(
    /cd \/ && CLAUDE_CONFIG_DIR=\/no\/claude claude --resume abc-1/,
  );
  expect((await fleet(home, 'projects')).out).toMatch(/App +pending/);
}, 20_000);
