import { spawn } from 'node:child_process';
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { type ProcessRow, psColumns, readProcesses } from '../src/control/process-table.ts';
import { run } from '../src/control/run.ts';
import { runsGit, StopDriver } from '../src/control/stop.ts';
import type { Session } from '../src/model.ts';
import { temporaryDirectory } from './support/daemon.ts';
import { session } from './support/sessions.ts';

/** The sessions on record: as they were, unless a test says otherwise. */
const records = new Map<string, Session>();
const current = (id: string) => records.get(id);
const on = (over: Partial<Session>): Session => {
  const made = session(over);
  records.set(made.id, made);
  return made;
};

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
  return { pid, exited, own: on({ pid, pidStartedAt: row.startedAt }) };
}

describe('a real process', () => {
  test('ends, and no other', async () => {
    const [one, other] = [await child('sleep 30; true'), await child('sleep 30; true')];
    records.set(one.own.id, one.own); // both go by one id here
    expect(await new StopDriver({ current, run, lookMs: 50 }).send('stop', one.own)).toEqual({
      outcome: 'done',
    });
    await one.exited;
    expect(exists(one.pid)).toBe(false);
    expect(exists(other.pid)).toBe(true);
  });

  test('that came later under the same number is left alone', async () => {
    const { pid, own } = await child('sleep 30; true');
    const earlier = on({ ...own, pidStartedAt: (own.pidStartedAt ?? 0) - 60_000 });
    expect(await new StopDriver({ current, run }).send('stop', earlier)).toMatchObject({
      outcome: 'done',
      reason: expect.stringMatching(/already/),
    });
    expect(
      await new StopDriver({ current, run }).send('stop', on({ pid, pidStartedAt: null })),
    ).toMatchObject({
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
    expect(await new StopDriver({ current, run, kill, lookMs: 100 }).send('stop', own)).toEqual({
      outcome: 'done',
    });
    expect(signalled).toBeGreaterThan(1000);
  });

  test('is signalled all the same when git does not end', async () => {
    const { own } = await child('git 30; true');
    const start = performance.now();
    const driver = new StopDriver({ current, run, lookMs: 50, gitMs: 400 });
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
    const own = on({ pid: below.pid, pidStartedAt: below.startedAt });
    expect(await new StopDriver({ current, run, lookMs: 50, exitMs: 2000 }).send('stop', own)).toEqual({
      outcome: 'done',
    });
  });

  test('is left alone when it holds another session by the time git is done', async () => {
    const { pid, own } = await child('git 0.5; sleep 30');
    const stopped = new StopDriver({ current, run, lookMs: 50 }).send('stop', own);
    records.set(own.id, { ...own, state: 'ended' });
    expect(await stopped).toMatchObject({ outcome: 'done', reason: expect.stringMatching(/already/) });
    expect(exists(pid)).toBe(true);
  });

  test('that will not end is reported, and not forced', async () => {
    const { pid, own } = await child('trap "" TERM; while true; do sleep 0.1; done');
    await new Promise((resolve) => setTimeout(resolve, 100));
    const driver = new StopDriver({ current, run, lookMs: 50, exitMs: 300 });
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
