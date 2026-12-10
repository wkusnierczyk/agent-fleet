import { describe, expect, test } from 'vitest';
import {
  findSurface,
  ProcessTable,
  psColumns,
  readPanes,
  readProcesses,
} from '../src/control/process-table.ts';
import { type Run, run } from '../src/control/run.ts';
import { applySignal } from '../src/core/session-state.ts';
import { Store } from '../src/store/store.ts';
import { session } from './support/sessions.ts';

/** In the form macOS gives; 400 runs in iTerm2, 600 in tmux, 700 in Terminal, 800 in no terminal. */
const macos = `
    1     0 Ss   Mon Dec  7 08:38:00 2026     ??       /sbin/launchd
  100     1 Ss   Mon Dec  7 08:39:25 2026     ??       /Applications/iTerm.app/Contents/MacOS/iTerm2
  200     1 Ss   Mon Dec  7 08:39:26 2026     ??       /Users/me/Library/Application Support/iTerm2/iTermServer-3.6.2
  300   200 Ss   Wed Dec  9 23:55:00 2026     ttys000  -zsh
  400   300 Ss   Wed Dec  9 23:55:06 2026     ttys000  claude
  500   300 Ss   Wed Dec  9 23:56:00 2026     ??       tmux
  550   500 Ss   Wed Dec  9 23:56:01 2026     ttys004  -zsh
  600   550 Ss   Wed Dec  9 23:56:06 2026     ttys004  claude
  650     1 Ss   Wed Dec  9 23:57:00 2026     ??       /System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal
  700   650 Ss   Wed Dec  9 23:57:06 2026     ttys005  claude
  800     1 Ss   Wed Dec  9 23:58:06 2026     ??       claude
`;
const linux = `
      1       0 Ss   Mon Dec  7 08:38:00 2026 ?        systemd
    600     550 Ss   Wed Dec  9 23:56:06 2026 pts/4    claude
`;

test('the process table is read as macOS and as Linux give it', () => {
  expect(readProcesses(macos).get(200)?.command).toBe(
    '/Users/me/Library/Application Support/iTerm2/iTermServer-3.6.2',
  );
  expect(readProcesses(macos).get(400)).toEqual({
    pid: 400,
    parent: 300,
    startedAt: Date.UTC(2026, 11, 9, 23, 55, 6),
    tty: 'ttys000',
    command: 'claude',
  });
  expect(readProcesses(linux).get(600)).toMatchObject({ tty: 'pts/4', command: 'claude' });
  expect(readProcesses(linux).get(1)?.tty).toBeNull();
});

test('a process that has ended and was not taken note of is not there', () => {
  expect(readProcesses(macos.replace('600   550 Ss ', '600   550 Z  ')).has(600)).toBe(false);
});

test.each([
  [400, { surface: 'iterm2', tty: 'ttys000', pane: null }],
  [600, { surface: 'tmux', tty: 'ttys004', pane: '%7' }],
  [700, { surface: 'terminal', tty: 'ttys005', pane: null }],
  [800, { surface: null, tty: null, pane: null }],
  [999, { surface: null, tty: null, pane: null }],
])('process %i is reached at %j', (pid, expected) => {
  const panes = readPanes('/dev/ttys004 %7\n/dev/ttys009 %12\nnonsense\n');
  expect(findSurface(readProcesses(macos), panes, pid)).toEqual(expected);
});

test('a tmux pane that could not be read is not taken for the iTerm2 tab its server came from', () => {
  expect(findSurface(readProcesses(macos), new Map(), 600)).toMatchObject({ surface: 'terminal' });
});

describe('a session', () => {
  const own = `  ${process.pid}     1 S+   Wed Dec  9 23:00:00 2026     ??       node\n`;
  const setup = (ps: string, tmux = '/dev/ttys004 %7\n') => {
    const store = new Store(':memory:');
    const texts = { ps, tmux };
    const runner: Run = async (command) => ({ code: 0, out: texts[command as 'ps' | 'tmux'], err: '' });
    return { store, texts, table: new ProcessTable(store, runner) };
  };

  test('has its process’s terminal and start', async () => {
    const { store, table } = setup(macos + own);
    store.insertSession(session({ pid: 600 }));
    await table.poll();
    expect(store.session('s1')).toMatchObject({ surface: 'tmux', tty: 'ttys004', pane: '%7' });
    expect(store.session('s1')?.pidStartedAt).toBe(Date.UTC(2026, 11, 9, 23, 56, 6));
  });

  test('ends when its process’s number belongs to a later process', async () => {
    const { store, texts, table } = setup(macos + own);
    store.insertSession(session({ pid: 600 }));
    await table.poll();
    texts.ps =
      macos.replace('600   550 Ss   Wed Dec  9 23:56:06', '600   550 Ss   Thu Dec 10 08:00:00') + own;
    await table.poll(() => 5000);
    expect(store.session('s1')).toMatchObject({ state: 'ended', endReason: 'process_gone', endedAt: 5000 });
  });

  test('ends when its process is not in the list, even while its number still answers', async () => {
    const { store, texts, table } = setup(macos + own);
    store.insertSession(session({ pid: 600 }));
    await table.poll();
    texts.ps = macos.replace('600   550 Ss ', '600   550 Z  ') + own;
    await table.poll(() => 5000);
    expect(store.session('s1')?.state).toBe('ended');
  });

  test('whose process file names an earlier start is not the process that has its number now', async () => {
    const { store, table } = setup(macos + own);
    store.insertSession(session({ pid: 600, pidStartedAt: Date.UTC(2026, 11, 1) }));
    await table.poll(() => 5000);
    expect(store.session('s1')).toMatchObject({ state: 'ended', endReason: 'process_gone' });
  });

  test('resumed in another process is looked up afresh', () => {
    const known = session({ pid: 600, pidStartedAt: 1, tty: 'ttys004', surface: 'tmux', pane: '%7' });
    const signal = { sessionId: 's1', provider: 'claude', kind: 'started', at: 2000, pid: 400 } as const;
    expect(applySignal(known, signal)).toMatchObject({
      pid: 400,
      pidStartedAt: null,
      surface: null,
      pane: null,
    });
  });

  test('is left alone by a list that cannot be right', async () => {
    const { store, table } = setup('');
    store.insertSession(session({ pid: 600, surface: 'tmux', pane: '%7' }));
    await table.poll();
    expect(store.session('s1')).toMatchObject({ state: 'idle', pane: '%7' });
  });
});

test('this machine’s own process table can be read', async () => {
  const { code, out } = await run('ps', psColumns);
  expect(code).toBe(0);
  const me = readProcesses(out).get(process.pid);
  expect(me?.parent).toBe(process.ppid);
  expect(Math.abs((me?.startedAt ?? 0) - (Date.now() - process.uptime() * 1000))).toBeLessThan(5000);
});

test('start times do not change with the time zone', async () => {
  const before = process.env.TZ;
  const read = async (zone: string) => {
    process.env.TZ = zone;
    return readProcesses((await run('ps', psColumns)).out).get(process.pid)?.startedAt;
  };
  try {
    expect(await read('Asia/Tokyo')).toBe(await read('America/New_York'));
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
});

test('a command that is missing or fails gives its result, and never throws', async () => {
  expect((await run('no-such-command-here', [])).code).toBeNull();
  expect((await run('sh', ['-c', 'echo no >&2; exit 3'])).code).toBe(3);
  expect((await run('cat', [], 'in')).out).toBe('in');
});
