import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import type {
  Session,
  SessionEvent,
  SessionPatch,
  SessionSummary,
  TranscriptPosition,
  UsageSample,
} from '../model.ts';
import { migrations } from './migrations.ts';

const sessionColumns = {
  provider: 'provider',
  state: 'state',
  stateAt: 'state_at',
  waitingFor: 'waiting_for',
  waitingAgentId: 'waiting_agent_id',
  cwd: 'cwd',
  branch: 'branch',
  transcriptPath: 'transcript_path',
  model: 'model',
  permissionMode: 'permission_mode',
  pid: 'pid',
  startedAt: 'started_at',
  lastActivityAt: 'last_activity_at',
  endedAt: 'ended_at',
  endReason: 'end_reason',
} as const satisfies Record<keyof Omit<Session, 'id'>, string>;

const columnEntries = Object.entries(sessionColumns) as [keyof typeof sessionColumns, string][];
const selectSession = ['s.id', ...columnEntries.map(([key, column]) => `s.${column} AS ${key}`)].join(', ');

/** The console's SQLite file. The daemon is its only writer. */
export class Store {
  readonly db: Database.Database;

  /** Opens `path` (`:memory:` in tests) and brings its schema up to date. */
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new Database(path);
    if (path !== ':memory:') chmodSync(path, 0o600);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('foreign_keys = ON');
    this.#migrate();
  }

  #migrate(): void {
    const current = this.db.pragma('user_version', { simple: true }) as number;
    if (current > migrations.length) {
      this.db.close();
      throw new Error(
        `The store is at schema ${current}, newer than this version of agent-fleet knows (${migrations.length}).`,
      );
    }
    migrations.slice(current).forEach((sql, i) => {
      this.db.transaction(() => {
        this.db.exec(sql);
        this.db.pragma(`user_version = ${current + i + 1}`);
      })();
    });
  }

  close(): void {
    this.db.close();
  }

  transaction<T>(work: () => T): T {
    return this.db.transaction(work)();
  }

  session(id: string): Session | undefined {
    return this.db
      .prepare<[string], Session>(`SELECT ${selectSession} FROM sessions s WHERE s.id = ?`)
      .get(id);
  }

  insertSession(session: Session): void {
    const columns = columnEntries.map(([, column]) => column).join(', ');
    const values = columnEntries.map(([key]) => `@${key}`).join(', ');
    this.db.prepare(`INSERT INTO sessions (id, ${columns}) VALUES (@id, ${values})`).run(session);
  }

  updateSession(patch: SessionPatch): void {
    const set = columnEntries.filter(([key]) => patch[key] !== undefined);
    if (set.length === 0) return;
    const assignments = set.map(([key, column]) => `${column} = @${key}`).join(', ');
    this.db.prepare(`UPDATE sessions SET ${assignments} WHERE id = @id`).run(patch);
  }

  /** Sessions with their token totals, the most recently active first. */
  sessions(options: { ended?: boolean } = {}): SessionSummary[] {
    const rows = this.db
      .prepare<[], Session & { input: number; output: number; cacheRead: number; cacheWrite: number }>(
        `SELECT ${selectSession},
                coalesce(sum(u.input), 0) AS input, coalesce(sum(u.output), 0) AS output,
                coalesce(sum(u.cache_read), 0) AS cacheRead, coalesce(sum(u.cache_write), 0) AS cacheWrite
           FROM sessions s LEFT JOIN usage_samples u ON u.session_id = s.id
          ${options.ended ? '' : "WHERE s.state <> 'ended'"}
          GROUP BY s.id ORDER BY s.last_activity_at DESC, s.id`,
      )
      .all();
    return rows.map(({ input, output, cacheRead, cacheWrite, ...session }) => ({
      ...session,
      tokens: { input, output, cacheRead, cacheWrite },
    }));
  }

  addEvent(event: SessionEvent): void {
    this.db
      .prepare(
        'INSERT INTO session_events (session_id, at, name, detail) VALUES (@sessionId, @at, @name, @detail)',
      )
      .run(event);
  }

  /** Forgets events older than `before`. */
  pruneEvents(before: number): void {
    this.db.prepare('DELETE FROM session_events WHERE at < ?').run(before);
  }

  events(sessionId: string): SessionEvent[] {
    return this.db
      .prepare<[string], SessionEvent>(
        'SELECT session_id AS sessionId, at, name, detail FROM session_events WHERE session_id = ? ORDER BY at, id',
      )
      .all(sessionId);
  }

  /**
   * Records a request's usage, once per request. A request is reported many times while its reply is
   * written, with the output count growing, so the largest counts seen stand.
   */
  recordUsage(sample: UsageSample): void {
    this.db
      .prepare(
        `INSERT INTO usage_samples (session_id, request_id, at, model, agent_id, input, output, cache_read, cache_write)
         VALUES (@sessionId, @requestId, @at, @model, @agentId, @input, @output, @cacheRead, @cacheWrite)
         ON CONFLICT (request_id) DO UPDATE SET
           at = min(at, excluded.at),
           model = coalesce(model, excluded.model),
           agent_id = coalesce(agent_id, excluded.agent_id),
           input = max(input, excluded.input),
           output = max(output, excluded.output),
           cache_read = max(cache_read, excluded.cache_read),
           cache_write = max(cache_write, excluded.cache_write)`,
      )
      .run(sample);
  }

  transcriptPosition(path: string): TranscriptPosition | undefined {
    return this.db
      .prepare<[string], TranscriptPosition>(
        'SELECT path, inode, offset, parser FROM transcripts WHERE path = ?',
      )
      .get(path);
  }

  setTranscriptPosition(position: TranscriptPosition): void {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO transcripts (path, inode, offset, parser) VALUES (@path, @inode, @offset, @parser)',
      )
      .run(position);
  }
}
