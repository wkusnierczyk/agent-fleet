import { spawn } from 'node:child_process';
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { type ProcessRow, psColumns, readProcesses } from '../src/control/process-table.ts';
import { run } from '../src/control/run.ts';
import { runsGit, StopDriver } from '../src/control/stop.ts';
import { temporaryDirectory } from './support/daemon.ts';
import { session } from './support/sessions.ts';

const exists = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

/** A shell running `script`, with what the process table says of it. */
async function child(script: string) {
  const directory = temporaryDirectory();
  symlinkSync('/bin/sleep', join(directory, 'git')); // goes by the name of git, and takes its time
  const env = { ...process.env, PATH: `${directory}:${process.env.PATH}` };
  const started = spawn('/bin/sh', ['-c', script], { env, stdio: 'ignore' });
  const pid = started.pid as number;
  onTestFinished(() => void started.kill('SIGKILL'));
  const exited = new Promise<void>((resolve) => started.once('exit', () => resolve()));
  const row = await vi.waitFor(async () => {
    const found = readProcesses((await run('ps', psColumns)).out).get(pid);
    if (!found) throw new Error('not there yet');
    return found;
  });
  return { pid, exited, own: session({ pid, pidStartedAt: row.startedAt }) };
}

describe('a real process', () => {
  test('ends, and no other', async () => {
    const [one, other] = [await child('sleep 30; true'), await child('sleep 30; true')];
    expect(await new StopDriver({ run, lookMs: 50 }).send('stop', one.own)).toEqual({ outcome: 'done' });
    await one.exited;
    expect(exists(one.pid)).toBe(false);
    expect(exists(other.pid)).toBe(true);
  });

  test('that came later under the same number is left alone', async () => {
    const { pid, own } = await child('sleep 30; true');
    const earlier = session({ ...own, pidStartedAt: (own.pidStartedAt ?? 0) - 60_000 });
    expect(await new StopDriver({ run }).send('stop', earlier)).toMatchObject({
      outcome: 'done',
      reason: expect.stringMatching(/already/),
    });
    expect(await new StopDriver({ run }).send('stop', session({ pid, pidStartedAt: null }))).toMatchObject({
      outcome: 'failed',
      reason: expect.stringMatching(/made sure of/),
    });
    expect(exists(pid)).toBe(true);
  });

  test('is not signalled while git runs under it, nor in the moment between two', async () => {
    const { pid, own } = await child('git 0.6; sleep 0.1; git 0.6; sleep 30');
    await vi.waitFor(async () => {
      expect(runsGit(readProcesses((await run('ps', psColumns)).out), pid)).toBe(true);
    });
    const start = performance.now();
    let signalled = 0;
    const kill = (target: number) => {
      signalled = performance.now() - start;
      process.kill(target, 'SIGTERM');
    };
    expect(await new StopDriver({ run, kill, lookMs: 100 }).send('stop', own)).toEqual({ outcome: 'done' });
    expect(signalled).toBeGreaterThan(1000);
  });

  test('is signalled all the same when git does not end', async () => {
    const { own } = await child('git 30; true');
    const start = performance.now();
    const driver = new StopDriver({ run, lookMs: 50, gitMs: 400 });
    expect(await driver.send('stop', own)).toEqual({ outcome: 'done' });
    expect(performance.now() - start).toBeGreaterThan(390);
  });

  test('that has ended, with a parent that takes no note of it, has ended', async () => {
    const parent = await child('sleep 30 & trap "" TERM; while :; do /bin/sleep 5 & wait $!; done');
    const table = async () => readProcesses((await run('ps', psColumns)).out);
    const below = await vi.waitFor(async () => {
      const found = [...(await table()).values()].find(
        (row) => row.parent === parent.pid && row.command.endsWith('sleep'),
      );
      if (!found) throw new Error('not there yet');
      return found;
    });
    const own = session({ pid: below.pid, pidStartedAt: below.startedAt });
    expect(await new StopDriver({ run, lookMs: 50, exitMs: 2000 }).send('stop', own)).toEqual({
      outcome: 'done',
    });
  });

  test('that will not end is reported, and not forced', async () => {
    const { pid, own } = await child('trap "" TERM; while true; do sleep 0.1; done');
    await new Promise((resolve) => setTimeout(resolve, 100));
    const driver = new StopDriver({ run, lookMs: 50, exitMs: 300 });
    expect(await driver.send('stop', own)).toMatchObject({
      outcome: 'failed',
      reason: expect.stringMatching(/still running/),
    });
    expect(exists(pid)).toBe(true);
  });
});

test('git counts only below the session', () => {
  const row = (pid: number, parent: number, command: string): [number, ProcessRow] => [
    pid,
    { pid, parent, command, startedAt: 0, tty: null },
  ];
  const table = new Map([
    row(1, 0, 'init'),
    row(2, 1, 'claude'),
    row(3, 2, 'zsh'),
    row(4, 3, '/usr/bin/git'),
    row(5, 1, 'git'),
  ]);
  expect(runsGit(table, 2)).toBe(true);
  expect(runsGit(table, 4)).toBe(true);
  table.delete(4);
  expect(runsGit(table, 2)).toBe(false);
  expect(runsGit(new Map([row(6, 7, 'git'), row(7, 6, 'zsh')]), 2)).toBe(false); // a circle ends
});
