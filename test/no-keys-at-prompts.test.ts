import { describe, expect, test } from 'vitest';
import { Dispatcher } from '../src/control/dispatcher.ts';
import { type Keyboard, KeyDriver } from '../src/control/keys.ts';
import type { LiveStatus } from '../src/control/plan.ts';
import { Correlator } from '../src/core/correlator.ts';
import type { Mechanism, Operation } from '../src/model.ts';
import { readHookEvent } from '../src/providers/claude/hook-event.ts';
import { HookReplies } from '../src/providers/claude/hook-replies.ts';
import { promptText, showsQuestion } from '../src/providers/claude/screen.ts';
import { hookSignal } from '../src/providers/claude/signals.ts';
import { Store } from '../src/store/store.ts';
import { hook } from './support/daemon.ts';

/**
 * The rule of this file: **no key ever reaches a session that shows a question.** A key on a permission
 * prompt can approve what it asks about. Every case ends by looking at what the keyboard was given and
 * what was on the screen at that moment, whatever the console believed.
 */

const rule = '─'.repeat(40);
const screens = {
  idle: `${rule}\n❯ \n${rule}\n`,
  busy: `✻ Working… (esc to interrupt)\n${rule}\n❯ \n${rule}\n`,
  waiting: 'Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel',
} satisfies Record<LiveStatus, string>;

type Shown = LiveStatus;

/** A session as it truly is, beside what each source says of it, which can be late, wrong or missing. */
class World {
  shown: Shown;
  /** Null when there is no process file; a status to claim something other than the truth. */
  claims: LiveStatus | null | 'truth' = 'truth';
  /** Called before each look at the process or the screen, to let the world move on meanwhile. */
  onLook: (count: number) => void = () => {};
  looks = 0;
  readonly keys: { key: string; shown: Shown }[] = [];

  constructor(shown: Shown) {
    this.shown = shown;
  }

  readonly live = (): LiveStatus | null => {
    this.onLook(this.looks++);
    return this.claims === 'truth' ? this.shown : this.claims;
  };

  readonly keyboard: Keyboard = {
    reveal: async () => {},
    screen: async () => {
      this.onLook(this.looks++);
      return screens[this.shown];
    },
    escape: async () => {
      this.keys.push({ key: 'Escape', shown: this.shown });
      this.shown = 'idle';
    },
    type: async (_, text) => void this.keys.push({ key: text, shown: this.shown }),
    enter: async () => {
      this.keys.push({ key: 'Enter', shown: this.shown });
      this.shown = 'busy';
    },
  };
}

function setup(
  world: World,
  mechanism: Mechanism,
  events: [string, Record<string, unknown>?][],
  hooked = true,
) {
  const store = new Store(':memory:');
  const correlator = new Correlator(store, () => true);
  let at = 100_000;
  for (const [name, over] of events) {
    at += 2000;
    const event = readHookEvent(hook(name, over), at, 7);
    if (event) correlator.signal(hookSignal(event));
  }
  store.updateSession({ id: 's1', surface: mechanism as 'tmux', tty: 'ttys003', pane: '%1' });
  if (hooked) store.addEvent({ sessionId: 's1', at, name: 'PreToolUse', detail: null });
  const { live } = world;
  const drivers = {
    [mechanism]: new KeyDriver(world.keyboard, live, () => ({ showsQuestion, promptText })),
    ...(hooked && { hook: new HookReplies(store) }),
  };
  return new Dispatcher({ store, live, drivers });
}

const atQuestion = (world: World) => world.keys.filter(({ shown }) => shown === 'waiting');

const prompt = { notification_type: 'permission_prompt' };
const agent = { agent_id: 'a1' };
/** Ways for a session to come to a permission prompt, and what the hooks told of it. */
const histories: [string, [string, Record<string, unknown>?][]][] = [
  ['the prompt was told', [['PreToolUse'], ['Notification', prompt]]],
  ['the prompt was not told', [['UserPromptSubmit'], ['PreToolUse']]],
  ['another call went on beside it', [['Notification', prompt], ['PreToolUse']]],
  [
    'a subagent went on beside it',
    [
      ['Notification', prompt],
      ['PreToolUse', agent],
      ['PostToolBatch', agent],
    ],
  ],
  ['a subagent asks, and the turn went on', [['Notification', { ...prompt, ...agent }], ['PostToolBatch']]],
  ['a subagent asks, and the turn ended', [['Notification', { ...prompt, ...agent }], ['Stop']]],
  [
    'the idle reminder came after it',
    [
      ['Notification', prompt],
      ['Notification', { notification_type: 'idle_prompt' }],
    ],
  ],
  ['the last that was told is the end of a turn', [['UserPromptSubmit'], ['Stop']]],
  ['a question of its own', [['PreToolUse', { tool_name: 'AskUserQuestion' }]]],
  ['a plan to approve', [['PreToolUse', { tool_name: 'ExitPlanMode' }]]],
  ['nothing but its start was told', [['SessionStart']]],
];
const operations: Operation[] = ['interrupt', 'message'];
const keyed: Mechanism[] = ['tmux', 'iterm2'];

describe.each(keyed)('%s', (mechanism) => {
  describe.each(histories)('at a question, when %s', (_, events) => {
    test.each(operations)('%s sends no key, whatever its process claims', async (operation) => {
      for (const claims of ['truth', 'busy', 'idle', null] as const) {
        for (const hooked of [true, false]) {
          const world = new World('waiting');
          world.claims = claims;
          const action = await setup(world, mechanism, events, hooked).send(operation, 's1', '1');
          expect(world.keys).toEqual([]);
          expect(action?.outcome).not.toBe('done');
        }
      }
    });
  });

  // The question comes up while the console is at it: at the first look, the second, and so on.
  test.each<[Operation, Shown, [string, Record<string, unknown>?][]]>([
    ['interrupt', 'busy', [['UserPromptSubmit'], ['PreToolUse']]],
    ['message', 'idle', [['UserPromptSubmit'], ['Stop']]],
  ])(
    '%s sends no key to a question that comes up in between',
    async (operation, shown, events) => {
      let untouched = 0;
      for (let moment = 0; moment < 12; moment += 1) {
        const world = new World(shown);
        world.onLook = (count) => {
          if (count === moment) world.shown = 'waiting';
        };
        await setup(world, mechanism, events).send(operation, 's1', 'hello');
        expect(atQuestion(world)).toEqual([]);
        if (world.keys.length === 0) untouched += 1;
      }
      expect(untouched).toBeGreaterThan(2); // the moments did fall before the first key
    },
    60_000,
  );

  test('and without a question both get through', async () => {
    const working = new World('busy');
    expect(await setup(working, mechanism, [['PreToolUse']]).send('interrupt', 's1')).toMatchObject({
      outcome: 'done',
      mechanism,
    });
    const resting = new World('idle');
    expect(await setup(resting, mechanism, [['Stop']]).send('message', 's1', 'hello')).toMatchObject({
      outcome: 'done',
    });
    expect(resting.keys.map(({ key }) => key)).toEqual(['hello', 'Enter']);
  });
});

test('a state that only the past vouches for gets no key', async () => {
  // Told to be at its prompt hours ago, by hooks; its process says nothing now.
  const world = new World('idle');
  world.claims = null;
  expect(await setup(world, 'tmux', [['Stop']]).send('message', 's1', 'hello')).toMatchObject({
    outcome: 'refused',
  });
  expect(world.keys).toEqual([]);
});

test('the screens of this file are told apart', () => {
  expect(Object.values(screens).map(showsQuestion)).toEqual([false, false, true]);
});
