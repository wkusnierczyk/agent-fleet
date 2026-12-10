import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import type { Account, LimitStatus, UsageSum } from '../src/model.ts';
import { fleet } from './support/cli.ts';
import { call, hook, post, temporaryDirectory, testDaemon } from './support/daemon.ts';
import { assistant, lines, write } from './support/transcript.ts';

/** A Claude config directory with one session that used `output` tokens, and the plan's limits. */
function configDirectory(sessionId: string, output: number, used: number): string {
  const directory = temporaryDirectory();
  const at = new Date().toISOString();
  const record = assistant(
    at,
    { requestId: `req_${sessionId}`, output, stop: 'end_turn' },
    { sessionId, cwd: '/' },
  );
  write(join(directory, 'projects', '-', `${sessionId}.jsonl`), lines(record));
  const seen_at = Math.floor(Date.now() / 1000);
  const five_hour = { used_percentage: used, resets_at: seen_at + 3600 };
  writeFileSync(join(directory, 'plan-usage.json'), JSON.stringify({ five_hour, seen_at }));
  return directory;
}

async function two() {
  const home = temporaryDirectory();
  const [first, second] = [configDirectory('mine', 10, 20), configDirectory('theirs', 3000, 70)];
  const daemon = await testDaemon({ home, claudeDir: first });
  const add = await fleet(home, 'accounts', 'add', 'Work', second, '--plan', 'Max');
  expect(add).toMatchObject({ code: 0, out: expect.stringContaining('Work: following') });
  await vi.waitFor(() => expect(daemon.store.sessions({ ended: true })).toHaveLength(2), 8000);
  const get = async <T>(path: string) => (await (await call(daemon, 'GET', path)).json()) as T;
  return { home, daemon, first, second, get };
}

describe('two accounts', () => {
  test('have each their own sessions, usage and limits, and none of the other’s', async () => {
    const { home, daemon, get } = await two();
    expect(daemon.store.session('mine')?.account).toBe(1);
    expect(daemon.store.session('theirs')?.account).toBe(2);

    const usage = await get<UsageSum[]>('/api/usage?by=account');
    expect(usage.map(({ key, output }) => [key, output])).toEqual([
      [2, 3000],
      [1, 10],
    ]);
    const limits = await vi.waitFor(async () => {
      const all = await get<LimitStatus[]>('/api/limits');
      expect(all.every(({ windows }) => windows.length === 1)).toBe(true);
      return all;
    });
    expect(
      limits.map(({ account, windows }) => [
        account.name,
        windows[0]?.used,
        windows[0]?.usage.map((sum) => sum.output),
      ]),
    ).toEqual([
      ['claude', 20, [10]],
      ['Work', 70, [3000]],
    ]);
    const shown = (await fleet(home, 'usage', '--by', 'account')).out;
    expect(shown).toMatch(/Work +1 +10 +3\.00k/);
    expect((await fleet(home, 'limits')).out).toMatch(/Work, from the status line/);
  }, 15_000);

  test('are told apart in hook events, by where the transcript is', async () => {
    const { daemon, second } = await two();
    const link = join(temporaryDirectory(), 'link');
    symlinkSync(second, link);
    const send = (session_id: string, transcript_path: string) =>
      post(daemon, '/hooks/claude', hook('UserPromptSubmit', { session_id, transcript_path, cwd: null }));
    await send('new', join(second, 'projects', '-x', 'new.jsonl'));
    await send('nowhere', '/elsewhere/projects/-x/nowhere.jsonl');
    await daemon.settled();
    expect(daemon.store.session('new')?.account).toBe(2);
    expect(daemon.store.session('nowhere')?.account).toBeNull();
    // Told of by another source later, it keeps its account.
    await send('mine', join(second, 'projects', '-x', 'mine.jsonl'));
    await daemon.settled();
    expect(daemon.store.session('mine')?.account).toBe(1);
  }, 15_000);

  test('keep their records when one is not followed any more', async () => {
    const { home, daemon, second, get } = await two();
    expect((await fleet(home, 'accounts', 'remove', 'work')).out).toContain('not followed');
    expect((await get<Account[]>('/api/accounts')).map(({ name }) => name)).toEqual(['claude']);
    expect(daemon.store.session('theirs')).toMatchObject({ account: null });
    expect(await get<UsageSum[]>('/api/usage?by=account')).toContainEqual(
      expect.objectContaining({ key: null, output: 3000 }),
    );
    write(
      join(second, 'projects', '-', 'later.jsonl'),
      lines(assistant(new Date().toISOString(), {}, { cwd: '/' })),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(daemon.store.session('later')).toBeUndefined();
  }, 15_000);
});

test('a session goes on in the config directory of its account', async () => {
  const { daemon, second } = await two();
  const id = daemon.store.addProject({ name: 'App', status: 'planned', notes: '', createdAt: 0 });
  daemon.store.updateSession({ id: 'theirs', state: 'ended' });
  daemon.store.parkSession('theirs', id, 1);
  const reply = await call(daemon, 'POST', `/api/projects/${id}/resume`);
  const [{ command }] = (await reply.json()) as [{ command: string }];
  expect(command).toBe(`cd / && CLAUDE_CONFIG_DIR=${second} claude --resume theirs`);
}, 15_000);

describe('an account', () => {
  test('is there from the start for the usual directory, once', async () => {
    const home = temporaryDirectory();
    const claudeDir = temporaryDirectory();
    const first = await testDaemon({ home, claudeDir });
    expect(first.store.accounts()).toMatchObject([{ id: 1, name: 'claude', directory: claudeDir }]);
    const again = await testDaemon({ home, claudeDir: temporaryDirectory() });
    expect(again.store.accounts()).toHaveLength(1);
  });

  test('is refused without a directory, with a name that is taken, or of an unknown provider', async () => {
    const home = temporaryDirectory();
    const claudeDir = temporaryDirectory();
    await testDaemon({ home, claudeDir });
    const other = temporaryDirectory();
    mkdirSync(join(other, 'x'));
    const add = async (...args: string[]) => (await fleet(home, 'accounts', 'add', ...args)).err;
    expect(await add('Other', '/no/such/place')).toContain('not a directory');
    expect(await add('CLAUDE', other)).toContain('already');
    expect(await add('Same', `${claudeDir}/`)).toContain('already');
    expect(await add('Other', other, '--provider', 'nobody')).toContain('no provider nobody');
    expect(await fleet(home, 'accounts', 'remove', 'nobody')).toMatchObject({ code: 1 });
  });
});
