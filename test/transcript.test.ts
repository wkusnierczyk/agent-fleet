import { mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { Correlator } from '../src/core/correlator.ts';
import { ProcessFiles } from '../src/providers/claude/process-files.ts';
import {
  claudeTranscripts,
  readTranscriptLine,
  transcriptOwner,
} from '../src/providers/claude/transcript.ts';
import { TranscriptWatcher } from '../src/providers/transcript-watcher.ts';
import { Store } from '../src/store/store.ts';
import { hook, post, temporaryDirectory, testDaemon } from './support/daemon.ts';
import { append, assistant, lines, toolResult, user, write } from './support/transcript.ts';

const owner = { sessionId: 's1', agentId: null };
const read = (record: object) => readTranscriptLine(JSON.stringify(record), owner);
const t = (second: number) => `2026-12-01T10:00:${String(second).padStart(2, '0')}.000Z`;
const ms = (second: number) => Date.parse(t(second));

test.each([
  ['-work-app/s1.jsonl', { sessionId: 's1', agentId: null }],
  ['-work-app/s1/subagents/agent-a7.jsonl', { sessionId: 's1', agentId: 'a7' }],
  ['-work-app/s1/subagents/workflows/w1/agent-a7.jsonl', { sessionId: 's1', agentId: 'a7' }],
  ['-work-app/s1/subagents/workflows/w1/journal.jsonl', null],
  ['-work-app/memory/notes.md', null],
  ['loose.jsonl', null],
])('%s belongs to %j', (path, expected) => {
  expect(transcriptOwner(path)).toEqual(expected);
});

describe('a line', () => {
  test.each<[string, object, string]>([
    ['a prompt', user(t(1), 'SECRET prompt'), 'prompted'],
    ['a prompt with an image', user(t(1), [{ type: 'image' }, { type: 'text', text: 'SECRET' }]), 'prompted'],
    ['a tool’s result', toolResult(t(1)), 'activity'],
    ['the result of a tool that ends the turn', toolResult(t(1), { toolEndsTurn: true }), 'finished'],
    ['an interrupt', user(t(1), [{ type: 'text', text: '[Request interrupted by user]' }]), 'finished'],
    ['a refusal', user(t(1), '[Request interrupted by user for tool use]'), 'finished'],
    ['text the program wrote', user(t(1), 'SECRET caveat', { isMeta: true }), 'note'],
    ['a step of a reply', assistant(t(1), { stop: 'tool_use' }), 'activity'],
    ['the end of a reply', assistant(t(1), { stop: 'end_turn' }), 'finished'],
    ['the end of a subagent’s reply', assistant(t(1), { stop: 'end_turn' }, { agentId: 'a1' }), 'note'],
  ])('%s', (_, record, kind) => {
    const entry = read(record);
    expect(entry?.signal).toMatchObject({ kind, at: ms(1), cwd: '/work/app', branch: 'main' });
    expect(JSON.stringify(entry)).not.toContain('SECRET');
  });

  test('gives the usage of its request', () => {
    expect(read(assistant(t(1)))?.usage).toEqual({
      sessionId: 's1',
      requestId: 'req_1',
      at: ms(1),
      model: 'claude-opus-5-5',
      agentId: null,
      input: 10,
      output: 5,
      cacheRead: 30,
      cacheWrite: 20,
      cost: null,
    });
    expect(read(assistant(t(1), { model: '<synthetic>' }))).toMatchObject({
      usage: null,
      signal: { model: null },
    });
  });

  test.each([
    '',
    'not json',
    '[]',
    'null',
    '{"type":"user"}',
    '{"type":"user","message":{},"timestamp":"never"}',
    '{"type":"invented","message":{},"timestamp":"2026-12-01T10:00:00Z"}',
    '{"type":"api-request","message":{},"timestamp":"2026-12-01T10:00:00Z"}',
  ])('%j is passed over', (line) => {
    expect(readTranscriptLine(line, owner)).toBeNull();
  });
});

describe('the watcher', () => {
  function setup(options: { rescanMs?: number } = {}) {
    const root = join(temporaryDirectory(), 'projects');
    const store = new Store(':memory:');
    const correlator = new Correlator(store);
    const watcher = () => {
      const made = new TranscriptWatcher({ store, correlator, root, reader: claudeTranscripts, ...options });
      onTestFinished(() => made.stop());
      return made;
    };
    return { root, store, watcher, file: join(root, '-work-app', 's1.jsonl') };
  }
  const output = (store: Store) => store.sessions()[0]?.tokens.output;

  test('reads sessions and usage, each request once, a subagent’s under its session', async () => {
    const { root, store, watcher, file } = setup();
    write(
      file,
      lines(
        user(t(1), 'go'),
        assistant(t(2), { output: 1 }),
        assistant(t(3), { output: 7, stop: 'tool_use' }),
        toolResult(t(4)),
        assistant(t(5), { requestId: 'req_2', output: 100, stop: 'end_turn' }),
      ),
    );
    write(
      join(root, '-work-app', 's1', 'subagents', 'agent-a1.jsonl'),
      lines(
        assistant(
          t(4),
          { requestId: 'req_3', output: 1000, model: 'haiku' },
          { agentId: 'a1', cwd: '/tree' },
        ),
      ),
    );
    await watcher().scan();
    expect(store.sessions()).toMatchObject([
      {
        id: 's1',
        state: 'idle',
        cwd: '/work/app',
        branch: 'main',
        model: 'claude-opus-5-5',
        transcriptPath: file,
        startedAt: ms(1),
        lastActivityAt: ms(5),
        tokens: { input: 30, output: 1107, cacheRead: 90, cacheWrite: 60 },
      },
    ]);
  });

  test('leaves a line still being written for the next time', async () => {
    const { store, watcher, file } = setup();
    const whole = lines(assistant(t(2), { requestId: 'req_2', output: 10 }));
    write(file, lines(assistant(t(1))) + whole.slice(0, 80));
    const tail = watcher();
    await tail.scan();
    expect(output(store)).toBe(5);
    append(file, whole.slice(80));
    await tail.scan();
    expect(output(store)).toBe(15);
  });

  test('goes on where it was after a restart', async () => {
    const { store, watcher, file } = setup();
    write(file, lines(assistant(t(1))));
    const first = watcher();
    await first.scan();
    await first.stop();
    const before = store.transcriptPosition(file);
    append(file, lines(assistant(t(2), { requestId: 'req_2' })));
    await watcher().scan();
    expect(output(store)).toBe(10);
    expect(store.transcriptPosition(file)?.offset).toBe(2 * (before?.offset ?? 0));
  });

  test('reads a replaced file from its start, counting nothing twice', async () => {
    const { store, watcher, file } = setup();
    write(file, lines(user(t(1), 'a long first line to be gone'), assistant(t(1))));
    await watcher().scan();
    write(`${file}.new`, lines(assistant(t(1)), assistant(t(2), { requestId: 'req_2' })));
    renameSync(`${file}.new`, file);
    await watcher().scan();
    expect(output(store)).toBe(10);
  });

  test('reads lines longer than a chunk', async () => {
    const { store, watcher, file } = setup();
    const long = user(t(1), 'é'.repeat(1_700_000));
    write(file, lines(long, assistant(t(2)), long, assistant(t(3), { requestId: 'req_2' })));
    await watcher().scan();
    expect(output(store)).toBe(10);
  });

  test('follows a directory that appears later, and files as they grow', async () => {
    const { store, watcher, file } = setup({ rescanMs: 50 });
    watcher().start();
    await new Promise((resolve) => setTimeout(resolve, 80));
    write(file, lines(assistant(t(1))));
    await vi.waitFor(() => expect(output(store)).toBe(5), 2000);
    append(file, lines(assistant(t(2), { requestId: 'req_2' })));
    await vi.waitFor(() => expect(output(store)).toBe(10), 2000);
  });
});

describe('the process files', () => {
  function setup() {
    const directory = temporaryDirectory();
    const store = new Store(':memory:');
    const running = new Set([50, 51]);
    const exists = (pid: number) => running.has(pid);
    const correlator = new Correlator(store, exists);
    const files = new ProcessFiles(directory, correlator, exists);
    const put = (entry: object, pid = 50) =>
      write(
        join(directory, `${pid}.json`),
        JSON.stringify({ pid, sessionId: 's1', cwd: '/work/app', ...entry }),
      );
    return { directory, store, running, correlator, files, put, state: () => store.session('s1')?.state };
  }

  test('show a session, its process and each change of its status', () => {
    const { store, files, put, state } = setup();
    put({ status: 'busy', statusUpdatedAt: 1000 });
    files.poll();
    expect(store.session('s1')).toMatchObject({ pid: 50, cwd: '/work/app', state: 'working' });
    put({ status: 'waiting', waitingFor: 'permission prompt', statusUpdatedAt: 2000 });
    files.poll();
    expect(store.session('s1')).toMatchObject({ state: 'waiting', waitingFor: 'permission_prompt' });
    put({ status: 'busy', statusUpdatedAt: 3000 });
    files.poll();
    expect(state()).toBe('working');
    put({ status: 'idle', statusUpdatedAt: 4000 });
    files.poll();
    expect(state()).toBe('idle');
    put({ status: 'busy', statusUpdatedAt: 4100 });
    files.poll();
    expect(state()).toBe('working');
  });

  test('end the session a process held before, so that it is not stopped in the place of the new one', () => {
    const { store, correlator, files, put } = setup();
    put({ status: 'idle', statusUpdatedAt: 1000 });
    files.poll();
    put({ sessionId: 's2', status: 'idle', statusUpdatedAt: 2000 });
    files.poll();
    expect(store.session('s1')).toMatchObject({ state: 'ended', endReason: 'replaced', endedAt: 2000 });
    expect(store.session('s2')).toMatchObject({ state: 'idle', pid: 50 });
    // And back, by `/resume` in the same process.
    put({ status: 'idle', statusUpdatedAt: 3000 });
    files.poll();
    expect(store.session('s1')).toMatchObject({ state: 'idle', endedAt: null });
    expect(store.session('s2')?.state).toBe('ended');
    // The same when the daemon was not there to see the change.
    correlator.signal({ sessionId: 's3', provider: 'claude', kind: 'busy', at: 4000, pid: 50 });
    expect(store.sessions().map(({ id }) => id)).toEqual(['s3']);
  });

  test('show a session that was resumed and is at its prompt', () => {
    const { store, correlator, files, put, state } = setup();
    correlator.signal({ sessionId: 's1', provider: 'claude', kind: 'ended', at: 1000, pid: 49 });
    put({ status: 'idle', statusUpdatedAt: 2000 });
    files.poll();
    expect(state()).toBe('idle');
    expect(store.session('s1')?.pid).toBe(50);
  });

  test('tell when the process started, so that another with its number is not taken for it', () => {
    const { store, files, put } = setup();
    put({ status: 'idle', statusUpdatedAt: 1000, procStart: 'Wed Dec  9 23:16:45 2026' });
    put({ sessionId: 's2', status: 'idle', statusUpdatedAt: 1000, procStart: '18273645' }, 51);
    files.poll();
    expect(store.session('s1')?.pidStartedAt).toBe(Date.UTC(2026, 11, 9, 23, 16, 45));
    expect(store.session('s2')?.pidStartedAt).toBeNull();
  });

  test('link to the Remote Control page while it is on', () => {
    const { store, files, put } = setup();
    const url = () => store.session('s1')?.remoteUrl;
    put({ status: 'busy', statusUpdatedAt: 1000, bridgeSessionId: 'session_01Ab' });
    files.poll();
    expect(url()).toBe('https://claude.ai/code/session_01Ab');
    put({ status: 'busy', statusUpdatedAt: 1000, bridgeSessionId: '../elsewhere' });
    files.poll();
    expect(url()).toBeNull();
  });

  test('do not close a question they were never seen to show', () => {
    const { store, correlator, files, put } = setup();
    put({ status: 'idle', statusUpdatedAt: 1000 });
    files.poll();
    const waiting = { kind: 'waiting', reason: 'permission_prompt', at: 2000 } as const;
    correlator.signal({ sessionId: 's1', provider: 'claude', ...waiting });
    put({ status: 'busy', statusUpdatedAt: 2500 });
    files.poll();
    expect(store.session('s1')).toMatchObject({ state: 'waiting', waitingFor: 'permission_prompt' });
  });

  test('of a dead process, in an unknown shape or of another kind are passed over', () => {
    const { directory, store, files, put } = setup();
    put({ status: 'busy', statusUpdatedAt: 1000 }, 99);
    write(join(directory, '51.json'), '{"pid":51}');
    write(join(directory, '50.json'), 'nonsense');
    write(join(directory, '50.abc.key'), 'not ours to read');
    files.poll();
    expect(store.sessions({ ended: true })).toEqual([]);
  });

  test('shorten the silence after which an unlisted session is over', () => {
    const { store, correlator, files, put } = setup();
    correlator.signal({ sessionId: 'old', provider: 'claude', kind: 'finished', at: 0 });
    put({ status: 'busy', statusUpdatedAt: 1000 });
    files.poll();
    correlator.sweep(11 * 60 * 1000);
    expect(store.sessions().map((s) => s.id)).toEqual(['s1']);
  });
});

test('a session known from its hooks and its transcript is one session', async () => {
  const claudeDir = temporaryDirectory();
  const file = join(claudeDir, 'projects', '-work-app', 's1.jsonl');
  mkdirSync(join(claudeDir, 'projects'));
  const daemon = await testDaemon({ claudeDir });
  await post(daemon, '/hooks/claude', hook('UserPromptSubmit', { transcript_path: file }));
  write(file, lines(assistant(new Date().toISOString(), { stop: 'tool_use' })));
  await vi.waitFor(() => expect(daemon.store.sessions()[0]?.tokens.output).toBe(5), 8000);
  expect(daemon.store.sessions()).toHaveLength(1);
  expect(daemon.store.sessions()[0]).toMatchObject({ state: 'working', transcriptPath: file });
  rmSync(file);
}, 10_000);
