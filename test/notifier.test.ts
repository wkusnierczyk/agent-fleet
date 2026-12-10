import { describe, expect, test, vi } from 'vitest';
import { type Config, readConfig } from '../src/config.ts';
import { type Notice, Notifier, showNotice } from '../src/daemon/notifier.ts';
import type { LimitStatus, Session } from '../src/model.ts';
import { Store } from '../src/store/store.ts';
import { fleet } from './support/cli.ts';
import { hook, post, temporaryDirectory, testDaemon } from './support/daemon.ts';
import { session } from './support/sessions.ts';

const minute = 60_000;
const start = 1_796_000_000_000;

function setup(over: Partial<Config> = {}) {
  const store = new Store(':memory:');
  const shown: string[] = [];
  const config = { ...readConfig('/none'), ...over };
  const show = ({ title, text }: Notice) => void shown.push(`${title}: ${text}`);
  const notifier = new Notifier({ store, config: () => config, show, since: start });
  const wait = (waitingFor: string, stateAt: number, more: Partial<Session> = {}) =>
    store.updateSession({ id: 's1', state: 'waiting', waitingFor, stateAt, ...more });
  store.insertSession(session({ cwd: '/Users/me/dev/shop' }));
  return { store, shown, notifier, wait, config };
}

describe('a session that begins to wait', () => {
  test('is told of once, however long it waits, and again the next time', () => {
    const { store, shown, notifier, wait } = setup();
    wait('idle_prompt', start);
    for (let at = start; at < start + 60 * minute; at += minute) notifier.sessions(at);
    expect(shown).toEqual(['shop: Your turn']);
    store.updateSession({ id: 's1', state: 'working', waitingFor: null });
    notifier.sessions(start + 61 * minute);
    wait('question', start + 62 * minute);
    notifier.sessions(start + 63 * minute);
    expect(shown).toEqual(['shop: Your turn', 'shop: Has a question']);
  });

  test('goes by its project’s name', () => {
    const { store, shown, notifier, wait } = setup();
    const path = '/Users/me/dev/shop';
    const id = store.addProject({ name: 'The shop', status: 'pending', notes: '', createdAt: 0 });
    store.saveWorkspace({
      path,
      key: path,
      git: false,
      root: path,
      remote: null,
      branch: null,
      worktree: false,
    });
    store.fileRepo(path, id);
    store.setSessionWorkspace('s1', path);
    wait('idle_prompt', start);
    notifier.sessions(start);
    expect(shown).toEqual(['The shop: Your turn']);
  });

  test('is not told of when its question is answered at once', () => {
    const { store, shown, notifier, wait } = setup();
    wait('permission_prompt', start);
    notifier.sessions(start + 4000);
    store.updateSession({ id: 's1', state: 'working', waitingFor: null });
    notifier.sessions(start + 6000);
    expect(shown).toEqual([]);
    wait('permission_prompt', start + minute);
    notifier.sessions(start + minute + 5000);
    expect(shown).toEqual(['shop: Asks for permission']);
  });

  test('is not told of when it waited before the daemon started, or when turned off', () => {
    const { shown, notifier, wait, config } = setup();
    wait('idle_prompt', start - 1);
    notifier.sessions(start);
    config['notify.waiting'] = false;
    wait('idle_prompt', start + 1);
    notifier.sessions(start + 2);
    config['notify.waiting'] = true; // what was missed is not told later
    notifier.sessions(start + 3);
    expect(shown).toEqual([]);
  });
});

describe('a window that fills up', () => {
  const status = (used: number, resetsAt: number | null = start + 60 * minute, id = 1): LimitStatus => ({
    ...{ account: { id, name: id === 1 ? 'home' : 'work' }, provider: 'claude', source: 's', readAt: start },
    windows: [{ name: 'five_hour', used, resetsAt, projectedAt: null, from: null, usage: [] }],
  });

  test('is told of once per reset, also when it hovers and after a restart', () => {
    const { store, shown, notifier, config } = setup();
    for (const used of [79.9, 80, 79, 81.6, 85]) notifier.limits([status(used)], start);
    notifier.limits([status(90, start + 60 * minute + 2000)], start); // the same reset, told a little differently
    const again = new Notifier({
      store,
      config: () => config,
      since: start,
      show: ({ text }) => void shown.push(text),
    });
    again.limits([status(95)], start);
    expect(shown).toEqual(['home: 5-hour window: 80 % used']);
    notifier.limits([status(83, start + 6 * 60 * minute)], start);
    expect(shown).toHaveLength(2);
  });

  test('is told of for each account, from the share the user set', () => {
    const { shown, notifier, config } = setup({ 'notify.limit-percent': 50 });
    notifier.limits([status(55), status(60, start + 60 * minute, 2), status(40, start, 3)], start);
    expect(shown).toEqual(['home: 5-hour window: 55 % used', 'work: 5-hour window: 60 % used']);
    config['notify.limit-percent'] = 0;
    notifier.limits([status(100, start + 99 * 60 * minute)], start);
    expect(shown).toHaveLength(2);
  });
});

test('a notice is shown with its words as arguments', async () => {
  const run = vi.fn(async () => ({ code: 0, out: '', err: '' }));
  const notice = { title: '" & evil', text: '--help' };
  await showNotice(run, notice, 'darwin');
  expect(run).toHaveBeenLastCalledWith(
    'osascript',
    ['-', '" & evil', '--help'],
    expect.not.stringContaining('evil'),
  );
  await showNotice(run, notice, 'linux');
  expect(run).toHaveBeenLastCalledWith('notify-send', ['--app-name=agent-fleet', '--', '" & evil', '--help']);
});

test('through the daemon: the notice names the place, and nothing of what was said', async () => {
  const notices: Notice[] = [];
  const daemon = await testDaemon({ notify: (notice) => void notices.push(notice) });
  const over = { notification_type: 'idle_prompt', message: 'SECRET', cwd: '/' };
  await post(daemon, '/hooks/claude', hook('Notification', over));
  await vi.waitFor(() => expect(notices).toEqual([{ title: 'A session', text: 'Your turn' }]), 5000);
});

test('the settings can be changed', async () => {
  const home = temporaryDirectory();
  expect((await fleet(home, 'config', 'notify.limit-percent', '90')).out).toContain('= 90');
  expect((await fleet(home, 'config', 'notify.limit-percent', '900')).code).toBe(1);
  expect((await fleet(home, 'config')).out).toMatch(/notify\.waiting = true/);
});
