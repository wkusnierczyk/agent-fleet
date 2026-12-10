import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { Dispatcher } from '../src/control/dispatcher.ts';
import { KeyDriver, typeable } from '../src/control/keys.ts';
import { ProcessTable } from '../src/control/process-table.ts';
import { type Run, run } from '../src/control/run.ts';
import { Tmux } from '../src/control/tmux.ts';
import { Correlator } from '../src/core/correlator.ts';
import { ProcessFiles } from '../src/providers/claude/process-files.ts';
import { promptText, showsQuestion } from '../src/providers/claude/screen.ts';
import { Store } from '../src/store/store.ts';
import { temporaryDirectory } from './support/daemon.ts';
import { session } from './support/sessions.ts';

const rule = '─'.repeat(60);
const prompt = (typed = '') => `⏺ Done.\n\n${rule}\n❯ ${typed}\n${rule}\n  wk 71% · ctx 59k\n`;
/** As Claude Code 2.1.332 drew it. */
const permission = `Bash command
  touch /tmp/file
Do you want to proceed?
❯ 1. Yes
  2. Yes, and always allow access to /tmp from this project
  3. No
Esc to cancel · Tab to amend`;

describe('the screen', () => {
  test.each([
    ['a permission prompt', permission, true],
    ['a menu on its second line', 'Select model\n  1. Opus\n❯ 2. Haiku\nEnter to confirm', true],
    ['a prompt', prompt(), false],
    ['a prompt with a text in it', prompt('1. first this'), false],
    ['a reply that ends in a question', `⏺ Do you want me to go on?\n  1. Yes\n${prompt()}`, false],
    ['an earlier prompt that began with a number', `❯ fix 3. first\n${prompt()}`, false],
  ])('with %s', (_, screen, asks) => {
    expect(showsQuestion(screen)).toBe(asks);
  });

  test.each([
    [prompt(), ''],
    [prompt('half a thought'), 'half a thought'],
    [`❯ an earlier prompt\n${prompt()}`, ''],
    [`${rule}\n❯ two\n  lines\n${rule}\n`, 'two\nlines'],
    [permission, null],
    ['', null],
  ])('of %j holds the typed text %j', (screen, typed) => {
    expect(promptText(screen)).toBe(typed);
  });
});

test('a text to type keeps its lines and loses every control character', () => {
  expect(typeable(' a\r\nb\tc\x1b[31m\x03\x1b[201~ ')).toBe('a\nb\tc[31m[201~');
  expect(typeable('\x1b\r')).toBe('');
});

describe('tmux gets', () => {
  /** A runner that notes each command, with a pane that answers as told. */
  function setup({ info = '/dev/ttys004 0 0', screen = prompt(), code = 0 } = {}) {
    const commands: string[][] = [];
    const recording: Run = async (command, args) => {
      commands.push([command, ...args]);
      const out = args[0] === 'display-message' ? `${info}\n` : args[0] === 'capture-pane' ? screen : '';
      return { code, out, err: code ? 'no server running' : '' };
    };
    const keys = () => commands.filter(([, name]) => name === 'send-keys');
    return { tmux: new Tmux(recording), commands, keys };
  }
  const inPane = session({ surface: 'tmux', tty: 'ttys004', pane: '%7' });

  test('exactly these commands', async () => {
    const { tmux, commands, keys } = setup();
    expect(await tmux.screen(inPane)).toBe(prompt());
    expect(commands).toEqual([
      ['tmux', 'display-message', '-p', '-t', '%7', '#{pane_tty} #{pane_in_mode} #{pane_dead}'],
      ['tmux', 'capture-pane', '-p', '-t', '%7'],
    ]);
    await tmux.escape(inPane);
    await tmux.type(inPane, '-t %1 Enter; $(reboot)');
    await tmux.type(inPane, 'two\nlines');
    await tmux.enter(inPane);
    await tmux.reveal(inPane);
    expect(commands.slice(-2)).toEqual([
      ['tmux', 'select-window', '-t', '%7'],
      ['tmux', 'select-pane', '-t', '%7'],
    ]);
    expect(keys()).toEqual([
      ['tmux', 'send-keys', '-t', '%7', 'Escape'],
      ['tmux', 'send-keys', '-t', '%7', '-l', '--', '-t %1 Enter; $(reboot)'],
      ['tmux', 'send-keys', '-t', '%7', '-l', '--', '\x1b[200~two\nlines\x1b[201~'],
      ['tmux', 'send-keys', '-t', '%7', 'Enter'],
    ]);
  });

  test.each([
    ['belongs to another terminal', { info: '/dev/ttys009 0 0' }, /another one/],
    ['is in copy mode', { info: '/dev/ttys004 1 0' }, /copy mode/],
    ['is dead', { info: '/dev/ttys004 0 1' }, /another one/],
    ['is gone', { code: 1 }, /no server running/],
  ])('no key when the pane %s', async (_, world, message) => {
    const { tmux, keys } = setup(world);
    await expect(tmux.escape(inPane)).rejects.toThrow(message);
    await expect(tmux.type(inPane, 'x')).rejects.toThrow(message);
    expect(keys()).toEqual([]);
  });
});

const hasTmux = spawnSync('tmux', ['-V']).status === 0;
test.runIf(process.env.WANT_TMUX)('tmux is here, as the workflow says', () => {
  expect(hasTmux).toBe(true);
});

describe.runIf(hasTmux)('in a real tmux pane', () => {
  /** A stand-in for Claude Code in a tmux server of its own, found the way the daemon finds sessions. */
  async function setup() {
    const directory = temporaryDirectory();
    const socket = join(directory, 'tmux');
    const tmux: Run = (command, args, input) =>
      run(command, command === 'tmux' ? ['-S', socket, ...args] : args, input);
    const agent = `'${process.execPath}' '${resolve('test/support/agent.mjs')}' '${directory}' s1`;
    execFileSync('tmux', [
      '-S',
      socket,
      '-f',
      '/dev/null',
      'new-session',
      '-d',
      '-x',
      '100',
      '-y',
      '30',
      agent,
    ]);
    onTestFinished(() => void spawnSync('tmux', ['-S', socket, 'kill-server']));

    const store = new Store(':memory:');
    const files = new ProcessFiles(join(directory, 'sessions'), new Correlator(store));
    await vi.waitFor(() => expect(files.live('s1')).toBe('idle'), 5000);
    await new ProcessTable(store, tmux).poll();
    expect(store.session('s1')).toMatchObject({ surface: 'tmux', pane: expect.stringMatching(/^%\d+$/) });
    const driver = new KeyDriver(new Tmux(tmux), files.live, () => ({ showsQuestion, promptText }));
    const dispatcher = new Dispatcher({ store, live: files.live, drivers: { tmux: driver } });
    const lines = (name: string) =>
      existsSync(join(directory, name))
        ? readFileSync(join(directory, name), 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line))
        : [];
    return { files, dispatcher, prompts: () => lines('prompts.log'), keys: () => lines('keys.log') };
  }

  test('a message is typed and sent off, with its lines, and an interrupt ends the turn', async () => {
    const { files, dispatcher, prompts } = await setup();
    expect(await dispatcher.send('message', 's1', 'do this;\nthen "that" $HOME')).toMatchObject({
      outcome: 'done',
      mechanism: 'tmux',
    });
    expect(prompts()).toEqual(['do this;\nthen "that" $HOME']);
    expect(files.live('s1')).toBe('busy');
    expect(await dispatcher.send('interrupt', 's1')).toMatchObject({ outcome: 'done', mechanism: 'tmux' });
    expect(files.live('s1')).toBe('idle');
  }, 20_000);

  test('a permission prompt gets no key', async () => {
    const { files, dispatcher, keys } = await setup();
    await dispatcher.send('message', 's1', 'ask');
    expect(files.live('s1')).toBe('waiting');
    const before = keys().length;
    for (const operation of ['interrupt', 'message'] as const) {
      expect(await dispatcher.send(operation, 's1', 'yes')).toMatchObject({ outcome: 'refused' });
    }
    expect(keys()).toHaveLength(before);
  }, 20_000);
});
