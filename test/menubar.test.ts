import { describe, expect, test } from 'vitest';
import { type MenuBar, menuBar, menuText } from '../src/cli/menubar.ts';
import type { LimitStatus, Session, SessionSummary } from '../src/model.ts';
import { fleet } from './support/cli.ts';
import { hook, post, temporaryDirectory, testDaemon } from './support/daemon.ts';
import { session } from './support/sessions.ts';

const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const summary = (over: Partial<Session>, projectId: number | null = null): SessionSummary => ({
  ...session(over),
  ...{ projectId, tokens },
});
const limit = (name: string, ...used: number[]): LimitStatus => ({
  ...{ account: { id: 1, name }, provider: 'claude', source: null, readAt: null },
  windows: used.map((each, i) => ({
    ...{
      name: i ? 'seven_day' : 'five_hour',
      used: each,
      resetsAt: null,
      projectedAt: null,
      from: null,
      usage: [],
    },
  })),
});
const command = ['/opt/my node', '/opt/fleet.js'];

test('what is shown is who waits, the longest first, and the fullest window', () => {
  const sessions = [
    summary({ state: 'waiting', waitingFor: 'idle_prompt', stateAt: 9, cwd: '/dev/notes' }),
    summary({ state: 'waiting', waitingFor: 'permission_prompt', stateAt: 5 }, 1),
    summary({ state: 'working' }),
  ];
  expect(menuBar(sessions, [{ id: 1, name: 'Shop' }], [limit('home', 20, 83.9), limit('work', 40)])).toEqual({
    running: true,
    waiting: [
      { place: 'Shop', state: 'permission' },
      { place: 'notes', state: 'your turn' },
    ],
    working: 1,
    fullest: { account: 'home', window: 'weekly', used: 83 },
  });
});

describe('the menu', () => {
  const quiet: MenuBar = { running: true, waiting: [], working: 0, fullest: null };

  test('in the format of SwiftBar', () => {
    const bar = {
      ...quiet,
      waiting: [{ place: 'Shop', state: 'permission' }],
      fullest: { account: 'home', window: 'weekly', used: 42 },
    };
    expect(menuText(bar, command).split('\n')).toEqual([
      '◆ 1  42 % | color=#c77700',
      '---',
      'Shop: permission',
      '0 working',
      'home, weekly: 42 % used',
      '---',
      'Open the console | bash="/opt/my node" param1="/opt/fleet.js" param2="open" terminal=false',
    ]);
  });

  test('is calm when nothing is the matter, and warns of a full window', () => {
    expect(menuText(quiet, command).split('\n')[0]).toBe('fleet');
    const used = (share: number) =>
      menuText({ ...quiet, fullest: { account: 'a', window: 'w', used: share } }, command);
    expect(used(79).split('\n')[0]).toBe('79 %');
    expect(used(80).split('\n')[0]).toBe('80 % | color=#c77700');
  });

  test('takes a name for a name, whatever is in it', () => {
    const place = 'evil | bash="/bin/rm" param1="x"\n---\nMore';
    const text = menuText({ ...quiet, waiting: [{ place, state: 'question' }] }, command);
    expect(text.split('\n')).toHaveLength(6);
    expect(text.split('\n')[2]).not.toContain('|');
  });
});

test('fleet menubar prints it, and says so when the daemon is off', async () => {
  const home = temporaryDirectory();
  expect(await fleet(home, 'menubar')).toMatchObject({
    code: 0,
    out: expect.stringMatching(/^fleet –\n---\n.*not running/),
  });
  const daemon = await testDaemon({ home });
  await post(daemon, '/hooks/claude', hook('Notification', { notification_type: 'idle_prompt', cwd: '/' }));
  await daemon.settled();
  expect((await fleet(home, 'menubar')).out).toMatch(/^◆ 1 .*\n---\ns1: your turn\n/);
  expect(JSON.parse((await fleet(home, 'menubar', '--format', 'json')).out)).toMatchObject({
    running: true,
    working: 0,
  });
});
