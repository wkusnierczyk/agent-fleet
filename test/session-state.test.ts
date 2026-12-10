import { describe, expect, test } from 'vitest';
import { Correlator, silentSessionMs } from '../src/core/correlator.ts';
import { readHookEvent } from '../src/providers/claude/hook-event.ts';
import { hookSignal } from '../src/providers/claude/signals.ts';
import { Store } from '../src/store/store.ts';
import { hook, post, testDaemon } from './support/daemon.ts';

/** Feeds hook events to a fresh store, 2 s apart unless the event says when. */
function play(events: [name: string, over?: Record<string, unknown>, at?: number][], alive = true) {
  const store = new Store(':memory:');
  const correlator = new Correlator(store, () => alive);
  let clock = 100_000;
  const states = events.map(([name, over = {}, at]) => {
    clock = at ?? clock + 2000;
    const event = readHookEvent(hook(name, over), clock, over.fleet_pid as number | undefined);
    if (!event) throw new Error('not an event');
    const session = correlator.signal(hookSignal(event));
    expect(store.session('s1')).toEqual(session);
    return session.waitingFor ? `${session.state}:${session.waitingFor}` : session.state;
  });
  return { states, store, correlator, now: clock };
}

const tool = { tool_name: 'Bash' };
const permission = { notification_type: 'permission_prompt' };
const idle = { notification_type: 'idle_prompt' };
const agent = { agent_id: 'a1', agent_type: 'Explore' };
const asking = 'waiting:permission_prompt';

describe('the state after each event', () => {
  test.each<[string, [string, Record<string, unknown>?, number?][], string[]]>([
    [
      'a turn',
      [['SessionStart'], ['UserPromptSubmit'], ['PreToolUse', tool], ['PostToolBatch'], ['Stop']],
      ['idle', 'working', 'working', 'working', 'idle'],
    ],
    [
      'a turn that fails',
      [['UserPromptSubmit'], ['StopFailure', { error: 'rate_limit' }]],
      ['working', 'idle'],
    ],
    [
      'left at its prompt, then used again',
      [['Stop'], ['Notification', idle], ['UserPromptSubmit']],
      ['idle', 'waiting:idle_prompt', 'working'],
    ],
    [
      'a permission prompt, answered',
      [['PreToolUse', tool], ['Notification', permission], ['PostToolBatch']],
      ['working', asking, 'working'],
    ],
    [
      'a permission prompt beside another call, and the idle reminder',
      [
        ['PreToolUse', tool],
        ['Notification', permission],
        ['PreToolUse', tool],
        ['Notification', idle],
      ],
      ['working', asking, asking, asking],
    ],
    [
      'a permission prompt of the session, with an agent at work',
      [
        ['Notification', permission],
        ['PreToolUse', { ...tool, ...agent }],
        ['PostToolBatch', agent],
        ['SubagentStop', agent],
        ['PostToolBatch'],
      ],
      [asking, asking, asking, asking, 'working'],
    ],
    [
      'a permission prompt of an agent, with the session at work',
      [['Notification', { ...permission, ...agent }], ['PostToolBatch'], ['Stop'], ['PostToolBatch', agent]],
      [asking, asking, asking, 'working'],
    ],
    [
      'a question',
      [['PreToolUse', { tool_name: 'AskUserQuestion' }], ['PostToolBatch']],
      ['waiting:question', 'working'],
    ],
    [
      'a notification that only informs',
      [['UserPromptSubmit'], ['Notification', { notification_type: 'auth_success' }]],
      ['working', 'working'],
    ],
    [
      'a background agent beside an idle session',
      [['Stop'], ['PreToolUse', { ...tool, ...agent }], ['SubagentStop', agent]],
      ['idle', 'idle', 'idle'],
    ],
    ['first seen in the middle of a turn', [['PreToolUse', tool]], ['working']],
    ['an unknown event', [['Stop'], ['Invented']], ['idle', 'idle']],
    [
      'a tool’s event just after the end of its turn',
      [
        ['UserPromptSubmit', {}, 5000],
        ['Stop', {}, 9000],
        ['PostToolBatch', {}, 9100],
      ],
      ['working', 'idle', 'idle'],
    ],
    [
      'a turn that goes on after its end',
      [
        ['Stop', {}, 5000],
        ['PreToolUse', tool, 9000],
      ],
      ['idle', 'working'],
    ],
    [
      'an event older than the state',
      [
        ['Stop', {}, 9000],
        ['UserPromptSubmit', {}, 8000],
      ],
      ['idle', 'idle'],
    ],
    [
      'a compaction in the middle of a turn',
      [['UserPromptSubmit'], ['SessionStart', { source: 'compact' }]],
      ['working', 'working'],
    ],
    [
      'ended, then resumed',
      [['SessionEnd', { reason: 'other' }], ['SessionStart', { source: 'resume' }], ['UserPromptSubmit']],
      ['ended', 'idle', 'working'],
    ],
  ])('%s', (_, events, expected) => {
    expect(play(events).states).toEqual(expected);
  });
});

test('the session keeps what its events say, and not what its agents’ do', () => {
  const { store } = play([
    ['SessionStart', { model: 'opus', fleet_pid: 77 }],
    ['CwdChanged', { old_cwd: '/work/app', new_cwd: '/work/app/web' }],
    ['PreToolUse', { ...tool, ...agent, cwd: '/elsewhere', permission_mode: 'plan' }],
    ['SessionEnd', { cwd: '/work/app/web', reason: 'logout' }],
  ]);
  expect(store.session('s1')).toMatchObject({
    model: 'opus',
    pid: 77,
    cwd: '/work/app/web',
    permissionMode: 'default',
    transcriptPath: '/t/s1.jsonl',
    state: 'ended',
    endReason: 'logout',
    endedAt: 108_000,
  });
});

test('a session first heard of in passing believes the first that tells its state, however old', () => {
  const store = new Store(':memory:');
  const correlator = new Correlator(store, () => true);
  const signal = { sessionId: 's1', provider: 'claude' } as const;
  correlator.signal({ ...signal, kind: 'note', agentId: 'a1', at: 9000 });
  correlator.signal({ ...signal, kind: 'prompted', at: 5000 });
  expect(store.session('s1')).toMatchObject({ state: 'working', stateAt: 5000, startedAt: 5000 });
  correlator.signal({ ...signal, kind: 'finished', at: 4000 });
  expect(store.session('s1')?.state).toBe('working');
});

describe('a session that ends without saying so', () => {
  const start: [string, Record<string, unknown>][] = [['SessionStart', { fleet_pid: 77 }]];

  test('ends when its process is gone', () => {
    const { store, correlator, now } = play(start, false);
    correlator.sweep(now + 1);
    expect(store.session('s1')).toMatchObject({
      state: 'ended',
      endReason: 'process_gone',
      endedAt: now + 1,
    });
  });

  test('stays while its process runs, however quiet', () => {
    const { store, correlator, now } = play(start);
    correlator.sweep(now + 10 * silentSessionMs);
    expect(store.session('s1')?.state).toBe('idle');
  });

  test('with no process on record, ends after a long silence', () => {
    const { store, correlator, now } = play([['Stop']]);
    correlator.sweep(now + silentSessionMs);
    expect(store.session('s1')?.state).toBe('idle');
    correlator.sweep(now + silentSessionMs + 1);
    expect(store.session('s1')).toMatchObject({ state: 'ended', endReason: 'silent', endedAt: now });
  });
});

test('a hook sent to the daemon reaches the store, with its event', async () => {
  const daemon = await testDaemon();
  await post(daemon, '/hooks/claude', hook('PreToolUse', tool));
  await daemon.settled();
  expect(daemon.store.session('s1')).toMatchObject({ state: 'working', cwd: '/work/app' });
  expect(daemon.store.events('s1')).toMatchObject([{ name: 'PreToolUse', detail: 'Bash' }]);
});
