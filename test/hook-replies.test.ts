import { describe, expect, test } from 'vitest';
import { Dispatcher } from '../src/control/dispatcher.ts';
import type { Action, Session } from '../src/model.ts';
import { readHookEvent } from '../src/providers/claude/hook-event.ts';
import { HookReplies } from '../src/providers/claude/hook-replies.ts';
import { Store } from '../src/store/store.ts';
import { call, hook, post, testDaemon } from './support/daemon.ts';
import { session } from './support/sessions.ts';

const agent = { agent_id: 'a1' };
const stopped = { continue: false, stopReason: expect.any(String) };
const denied = {
  hookEventName: 'PreToolUse',
  permissionDecision: 'deny',
  permissionDecisionReason: expect.any(String),
};

function setup(over: Partial<Session> = {}) {
  const store = new Store(':memory:');
  store.insertSession(session({ state: 'working', pid: 7, ...over }));
  store.addEvent({ sessionId: 's1', at: 1, name: 'PreToolUse', detail: null });
  const replies = new HookReplies(store);
  const signalled: string[] = [];
  const signal = {
    send: async (_: unknown, { id }: Session) => {
      signalled.push(id);
      return { outcome: 'done' } as const;
    },
  };
  const dispatcher = new Dispatcher({
    store,
    live: () => null,
    now: () => 1000,
    drivers: { hook: replies, signal },
  });
  const on = (name: string, over: object = {}, now = 1001) => {
    const event = readHookEvent(hook(name, { ...over }), now);
    if (!event) throw new Error('no event');
    return replies.reply(event, now);
  };
  const log = () => store.actions().map(({ outcome, reason }: Action) => [outcome, reason]);
  return { store, replies, dispatcher, signalled, on, log };
}

describe('an interrupt', () => {
  test.each([
    ['PreToolUse', { ...stopped, hookSpecificOutput: denied }],
    ['PostToolBatch', stopped],
  ])('ends the turn at the next %s, and not the one after', async (name, body) => {
    const { dispatcher, on, log } = setup();
    expect(await dispatcher.send('interrupt', 's1')).toMatchObject({ mechanism: 'hook', outcome: 'pending' });
    expect(on(name)).toEqual({ body, halted: true });
    expect(log()).toEqual([['done', null]]);
    on('UserPromptSubmit', {}, 1500);
    expect(on(name, {}, 1600)).toEqual({ body: {}, halted: false });
  });

  test('denies every call that was made at once, or the others would run', async () => {
    const { replies, dispatcher, on } = setup();
    await dispatcher.send('interrupt', 's1');
    for (const now of [1001, 1002, 1500]) {
      expect(on('PreToolUse', {}, now)).toEqual({
        body: { ...stopped, hookSpecificOutput: denied },
        halted: true,
      });
    }
    expect(on('PreToolUse', agent, 1600).body).toEqual({}); // a background agent is not of this turn
    expect(on('PreToolUse', { session_id: 's2' }, 1600).body).toEqual({});
    replies.sweep(7000);
    expect(on('PreToolUse', {}, 7001).body).toEqual({}); // and no longer than the turn can last
  });

  test('that was overtaken by Escape and a new prompt does not end the new turn', async () => {
    const { dispatcher, on, log } = setup();
    await dispatcher.send('interrupt', 's1');
    on('UserPromptSubmit', {}, 1500);
    expect(on('PreToolUse', {}, 1600)).toEqual({ body: {}, halted: false });
    expect(log()).toEqual([['done', expect.stringMatching(/by itself/)]]);
  });

  test('asked for twice ends one turn', async () => {
    const { dispatcher, on, log } = setup();
    await dispatcher.send('interrupt', 's1');
    await dispatcher.send('interrupt', 's1');
    expect(on('PostToolBatch').halted).toBe(true);
    expect(log().map(([outcome]) => outcome)).toEqual(['done', 'done']);
    on('UserPromptSubmit', {}, 1500);
    expect(on('PreToolUse', {}, 1600).halted).toBe(false);
  });

  test.each(['Notification', 'SubagentStop', 'TaskCreated', 'CwdChanged'])(
    'is not answered at %s',
    async (name) => {
      const { dispatcher, on, log } = setup();
      await dispatcher.send('interrupt', 's1');
      expect(on(name)).toEqual({ body: {}, halted: false });
      expect(log()).toEqual([['pending', null]]);
    },
  );

  test('waits for the session’s own call: to a subagent’s, the reply would end that subagent alone', async () => {
    const { dispatcher, on } = setup();
    await dispatcher.send('interrupt', 's1');
    expect(on('PreToolUse', agent).body).toEqual({});
    expect(on('PostToolBatch', agent).body).toEqual({});
    expect(on('PostToolBatch').halted).toBe(true);
  });

  test('of another session is nobody else’s', async () => {
    const { dispatcher, on } = setup();
    await dispatcher.send('interrupt', 's1');
    expect(on('PreToolUse', { session_id: 's2' }).body).toEqual({});
  });

  test.each<[string, Partial<Session>, number, [string, RegExp]]>([
    ['the turn ended by itself', { state: 'idle' }, 5000, ['done', /by itself/]],
    ['the session ended', { state: 'ended' }, 1001, ['done', /session ended/]],
    ['no tool was called for ten minutes', {}, 1000 + 10 * 60_000 + 1, ['failed', /No tool call/]],
  ])('is closed when %s', async (_, over, now, [outcome, reason]) => {
    const { store, replies, dispatcher, on, log } = setup();
    await dispatcher.send('interrupt', 's1');
    store.updateSession({ id: 's1', ...over });
    replies.sweep(now);
    expect(log()).toEqual([[outcome, expect.stringMatching(reason)]]);
    expect(on('PreToolUse').body).toEqual({}); // and does not fall on a later turn
  });

  test('stays while a question is open', async () => {
    const { store, replies, dispatcher, log } = setup();
    await dispatcher.send('interrupt', 's1');
    store.updateSession({ id: 's1', state: 'waiting', waitingFor: 'permission_prompt' });
    replies.sweep(60_000);
    expect(log()).toEqual([['pending', null]]);
  });
});

describe('a message', () => {
  test.each(['PostToolBatch', 'Stop'])('is told at the next %s, with those before it', async (name) => {
    const { dispatcher, on, log } = setup();
    await dispatcher.send('message', 's1', 'first');
    await dispatcher.send('message', 's1', 'second');
    expect(on('PreToolUse').body).toEqual({});
    expect(on(name, agent).body).toEqual({});
    const { body, halted } = on(name);
    expect(body).toEqual({
      hookSpecificOutput: {
        hookEventName: name,
        additionalContext: expect.stringMatching(/first[\s\S]*second/),
      },
    });
    expect(halted).toBe(false);
    expect(log()).toEqual([
      ['done', null],
      ['done', null],
    ]);
  });

  test('that comes too late is told to have failed', async () => {
    const { store, replies, dispatcher, log } = setup();
    await dispatcher.send('message', 's1', 'hello');
    store.updateSession({ id: 's1', state: 'idle' });
    replies.sweep(5000);
    expect(log()).toEqual([['failed', expect.stringMatching(/before it could be delivered/)]]);
  });
});

describe('a stop', () => {
  test('ends subagents on the way, then the turn, and then goes on to the process', async () => {
    const { dispatcher, signalled, on } = setup();
    const done = dispatcher.send('stop', 's1');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(on('PreToolUse', agent)).toEqual({
      body: { ...stopped, hookSpecificOutput: denied },
      halted: false,
    });
    expect(signalled).toEqual([]);
    expect(on('PostToolBatch').halted).toBe(true);
    expect(await done).toMatchObject({ mechanism: 'signal', outcome: 'done' });
    expect(signalled).toEqual(['s1']);
  });

  test('stands when a new turn begins meanwhile', async () => {
    const { dispatcher, signalled, on } = setup();
    const done = dispatcher.send('stop', 's1');
    await new Promise((resolve) => setTimeout(resolve, 0));
    on('UserPromptSubmit', {}, 1500);
    expect(on('PreToolUse', {}, 1600).halted).toBe(true);
    expect(await done).toMatchObject({ outcome: 'done' });
    expect(signalled).toEqual(['s1']);
  });

  test('does not wait long for a tool call', async () => {
    const { replies, dispatcher, signalled } = setup();
    const done = dispatcher.send('stop', 's1');
    await new Promise((resolve) => setTimeout(resolve, 0));
    replies.sweep(1000 + 10_000);
    expect(signalled).toEqual([]);
    replies.sweep(1000 + 10_001);
    expect(await done).toMatchObject({ mechanism: 'signal', outcome: 'done' });
  });
});

test('through the daemon: the turn ends, and the session is at its prompt', async () => {
  const daemon = await testDaemon();
  const say = async (name: string, over: object = {}) =>
    (await (await post(daemon, '/hooks/claude', hook(name, { cwd: null, ...over }))).json()) as object;
  await say('UserPromptSubmit');
  await daemon.settled();
  const reply = await call(daemon, 'POST', '/api/sessions/s1/control', { operation: 'interrupt' });
  expect(await reply.json()).toMatchObject({ outcome: 'pending', mechanism: 'hook' });
  expect(await say('PreToolUse', { tool_name: 'Bash' })).toMatchObject({ continue: false });
  await daemon.settled();
  expect(daemon.store.session('s1')?.state).toBe('idle');
  expect(await say('UserPromptSubmit')).toEqual({});
  expect(await say('PreToolUse', { tool_name: 'Bash' })).toEqual({});
});

test('with nothing to say the reply is empty and quick', async () => {
  const daemon = await testDaemon();
  await post(daemon, '/hooks/claude', hook('UserPromptSubmit', { cwd: null }));
  const times: number[] = [];
  for (let i = 0; i < 50; i += 1) {
    const start = performance.now();
    const reply = await post(daemon, '/hooks/claude', hook('PreToolUse', { cwd: null, tool_name: 'Bash' }));
    expect(await reply.json()).toEqual({});
    times.push(performance.now() - start);
  }
  expect(times.sort((a, b) => a - b)[25]).toBeLessThan(50);
});
