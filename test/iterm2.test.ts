import { existsSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { Dispatcher, type Driver } from '../src/control/dispatcher.ts';
import { ITerm2 } from '../src/control/iterm2.ts';
import { KeyDriver } from '../src/control/keys.ts';
import { type Run, run } from '../src/control/run.ts';
import { promptText, showsQuestion } from '../src/providers/claude/screen.ts';
import { Store } from '../src/store/store.ts';
import { session } from './support/sessions.ts';

const inTab = session({ surface: 'iterm2', tty: 'ttys003' });

function setup(answer: { code?: number; out?: string; err?: string } = {}) {
  const calls: { command: string; args: readonly string[]; input: string }[] = [];
  const recording: Run = async (command, args, input = '') => {
    calls.push({ command, args, input });
    return { code: 0, out: '', err: '', ...answer };
  };
  return { iterm: new ITerm2(recording), calls };
}

test('iTerm2 gets each text as an argument, and always the same script', async () => {
  const { iterm, calls } = setup({ out: 'the screen' });
  expect(await iterm.screen(inTab)).toBe('the screen');
  await iterm.escape(inTab);
  await iterm.type(inTab, '" & (do shell script "reboot") & "');
  await iterm.type(inTab, 'two\nlines');
  await iterm.enter(inTab);
  expect(calls.map(({ command, args }) => [command, ...args])).toEqual([
    ['osascript', '-', 'ttys003'],
    ['osascript', '-', 'ttys003', '\x1b'],
    ['osascript', '-', 'ttys003', '" & (do shell script "reboot") & "'],
    ['osascript', '-', 'ttys003', '\x1b[200~two\nlines\x1b[201~'],
    ['osascript', '-', 'ttys003', '\r'],
  ]);
  expect(new Set(calls.map(({ input }) => input)).size).toBe(1);
});

test('a tab is brought up by a script of its own, which writes nothing', async () => {
  const { iterm, calls } = setup();
  await iterm.reveal(inTab);
  expect(calls).toMatchObject([{ command: 'osascript', args: ['-', 'ttys003'] }]);
  expect(calls[0]?.input).not.toContain('write text');
});

test.each([
  ['52:81: execution error: iTerm2 is not running (-2700)', 'iTerm2 did not do it: iTerm2 is not running.'],
  [
    "0:1: execution error: no tab has the session's terminal (-2700)",
    "iTerm2 did not do it: no tab has the session's terminal.",
  ],
  [
    'execution error: Not authorized to send Apple events to iTerm2. (-1743)',
    /Privacy & Security, Automation/,
  ],
  ['', 'iTerm2 did not do it.'],
])('a failure is told in words: %s', async (err, message) => {
  await expect(setup({ code: 1, err }).iterm.screen(inTab)).rejects.toThrow(message);
});

test.each([
  ['not running', 'execution error: iTerm2 is not running (-2700)', /not running/],
  ['not to be controlled', 'execution error: Not authorized (-1743)', /Automation/],
])(
  'with iTerm2 %s an interrupt goes through the hooks, and without them says why',
  async (_, err, reason) => {
    const send = async (hooked: boolean) => {
      const store = new Store(':memory:');
      store.insertSession({ ...inTab, state: 'working' });
      if (hooked) store.addEvent({ sessionId: 's1', at: 1, name: 'PreToolUse', detail: null });
      const live = () => 'busy' as const;
      const hook: Driver = { send: async () => ({ outcome: 'pending' }) };
      const iterm2 = new KeyDriver(setup({ code: 1, err }).iterm, live, () => ({
        showsQuestion,
        promptText,
      }));
      return new Dispatcher({ store, live, drivers: { hook, iterm2 } }).send('interrupt', 's1');
    };
    expect(await send(true)).toMatchObject({ mechanism: 'hook', outcome: 'pending' });
    expect(await send(false)).toMatchObject({
      mechanism: 'iterm2',
      outcome: 'failed',
      reason: expect.stringMatching(reason),
    });
  },
);

// The compiler knows iTerm2's words only where iTerm2 is installed, which it is not on GitHub's machines.
describe.runIf(existsSync('/Applications/iTerm.app'))('with iTerm2 installed', () => {
  test.each(['screen', 'reveal'] as const)('the script for %s compiles', async (name) => {
    const { iterm, calls } = setup();
    await iterm[name](inTab);
    const { code, err } = await run('osacompile', ['-o', '/dev/null', '-'], calls[0]?.input);
    expect([code, err]).toEqual([0, '']);
  });
});
