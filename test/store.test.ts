import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, test } from 'vitest';
import { migrations } from '../src/store/migrations.ts';
import { Store } from '../src/store/store.ts';
import { session, usage } from './support/sessions.ts';

const file = () => join(mkdtempSync(join(tmpdir(), 'fleet-store-')), 'home', 'fleet.db');

/**
 * Every column the store may have. None holds transcript text: a prompt, a reply, a tool's input or
 * its output. A column is added here only with a look at what can end up in it.
 */
const allowed: Record<string, string[]> = {
  sessions: [
    'id',
    'provider',
    'state',
    'state_at',
    'waiting_for',
    'cwd',
    'branch',
    'transcript_path',
    'model',
    'permission_mode',
    'pid',
    'started_at',
    'last_activity_at',
    'ended_at',
    'end_reason',
    'waiting_agent_id',
    'start_cwd',
    'workspace',
    'remote_url',
    'pid_started_at',
    'tty',
    'surface',
    'pane',
    'managed',
    'account',
  ],
  projects: ['id', 'name', 'status', 'notes', 'created_at', 'issue_label', 'issue_milestone', 'parked_from'], // the notes are the user's own, typed in the console
  tracked_repos: ['repo', 'checked_at', 'error', 'open_issues', 'open_prs', 'closed_issues', 'merged_prs'],
  // From the tracker, not from a transcript.
  work_items: [
    'repo',
    'kind',
    'number',
    'title',
    'url',
    'updated_at',
    'labels',
    'milestone',
    'draft',
    'branch',
    'checks',
    'review',
  ],
  project_repos: ['key', 'project_id'],
  workspaces: ['path', 'key', 'git', 'root', 'remote', 'branch', 'worktree', 'project_id'],
  session_events: ['id', 'session_id', 'at', 'name', 'detail'],
  agents: ['session_id', 'id', 'kind', 'state', 'started_at', 'last_activity_at'],
  tasks: ['session_id', 'id', 'title', 'state', 'created_at', 'updated_at'], // the title is the task's subject line
  // The reason is the console's own wording, never the message sent.
  actions: ['id', 'session_id', 'operation', 'mechanism', 'outcome', 'reason', 'requested_at', 'finished_at'],
  artifacts: ['session_id', 'kind', 'link', 'first_at', 'last_at'],
  parked_sessions: ['session_id', 'project_id', 'directory', 'parked_at', 'ended'],
  accounts: ['id', 'name', 'provider', 'directory', 'plan', 'created_at'],
  told: ['name', 'at'],
  limit_readings: ['account', 'window', 'at', 'used', 'resets_at'],
  transcripts: ['path', 'inode', 'offset', 'parser'],
  usage_samples: [
    'request_id',
    'session_id',
    'at',
    'model',
    'agent_id',
    'input',
    'output',
    'cache_read',
    'cache_write',
    'workspace',
    'cost',
  ],
};

describe('schema', () => {
  test('holds only the allowed columns', () => {
    const store = new Store(':memory:');
    const tables = store.db
      .prepare<[], { name: string }>(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      )
      .all();
    const found = Object.fromEntries(
      tables.map(({ name }) => [
        name,
        (store.db.pragma(`table_info(${name})`) as { name: string }[]).map((column) => column.name),
      ]),
    );
    expect(found).toEqual(allowed);
  });

  test.each(migrations.map((_, i) => i))('a file at schema %i opens at the current one', (version) => {
    const path = file();
    new Store(path).close();
    // Rebuild the file as that version left it.
    const db = new Database(path);
    db.pragma('foreign_keys = OFF');
    for (const table of Object.keys(allowed)) db.exec(`DROP TABLE ${table}`);
    for (const sql of migrations.slice(0, version)) db.exec(sql);
    db.pragma(`user_version = ${version}`);
    db.close();

    const store = new Store(path);
    expect(store.db.pragma('user_version', { simple: true })).toBe(migrations.length);
    store.insertSession(session());
    expect(store.session('s1')).toEqual(session());
    store.close();
  });

  test('a file from a newer version is refused, not touched', () => {
    const path = file();
    const store = new Store(path);
    store.db.pragma('user_version = 999');
    store.close();
    expect(() => new Store(path)).toThrow(/newer/);
  });

  test('the file is the user’s alone', () => {
    const path = file();
    new Store(path).close();
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(path, '..')).mode & 0o777).toBe(0o700);
  });
});

describe('sessions', () => {
  test('an update changes only the fields it names', () => {
    const store = new Store(':memory:');
    store.insertSession(session());
    store.updateSession({ id: 's1', state: 'working', stateAt: 2000 });
    store.updateSession({ id: 's1', model: null });
    store.updateSession({ id: 's1' });
    expect(store.session('s1')).toEqual(session({ state: 'working', stateAt: 2000, model: null }));
  });

  test('are listed by activity with their tokens, ended ones only when asked for', () => {
    const store = new Store(':memory:');
    store.insertSession(session({ id: 'old', lastActivityAt: 1 }));
    store.insertSession(session({ id: 'new', lastActivityAt: 2 }));
    store.insertSession(session({ id: 'gone', state: 'ended', lastActivityAt: 3 }));
    store.recordUsage(usage({ sessionId: 'new', requestId: 'a' }));
    store.recordUsage(usage({ sessionId: 'new', requestId: 'b', output: 10 }));
    expect(store.sessions().map((s) => [s.id, s.tokens])).toEqual([
      ['new', { input: 2, output: 12, cacheRead: 6, cacheWrite: 8 }],
      ['old', { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }],
    ]);
    expect(store.sessions({ ended: true }).map((s) => s.id)).toEqual(['gone', 'new', 'old']);
  });
});

test('a request reported again counts once, at its largest', () => {
  const store = new Store(':memory:');
  store.insertSession(session());
  store.recordUsage(usage({ output: 5 }));
  store.recordUsage(usage({ output: 50 }));
  store.recordUsage(usage({ output: 7, agentId: 'a1' }));
  expect(store.sessions()[0]?.tokens).toEqual({ input: 1, output: 50, cacheRead: 3, cacheWrite: 4 });
});

test('a request repeated in a fork of the session stays with the original', () => {
  const store = new Store(':memory:');
  store.insertSession(session({ id: 's1' }));
  store.insertSession(session({ id: 'fork' }));
  store.recordUsage(usage());
  store.recordUsage(usage({ sessionId: 'fork' }));
  expect(Object.fromEntries(store.sessions().map((s) => [s.id, s.tokens.output]))).toEqual({
    s1: 2,
    fork: 0,
  });
});

test('events are kept in order of time', () => {
  const store = new Store(':memory:');
  store.insertSession(session());
  const later = { sessionId: 's1', at: 2, name: 'Stop', detail: null };
  const earlier = { sessionId: 's1', at: 1, name: 'PreToolUse', detail: 'Bash' };
  store.addEvent(later);
  store.addEvent(earlier);
  expect(store.events('s1')).toEqual([earlier, later]);
});
