import { chmodSync, mkdirSync } from 'node:fs';
import { dirname, sep } from 'node:path';
import Database from 'better-sqlite3';
import type {
  Account,
  Action,
  Agent,
  Artifact,
  FiledWorkspace,
  Finding,
  InboxItem,
  LimitWindow,
  ParkedSession,
  Project,
  RepoStatus,
  RepoWork,
  Scope,
  Session,
  SessionEvent,
  SessionPatch,
  SessionSummary,
  SettableStatus,
  Task,
  TranscriptPosition,
  UsageFilter,
  UsageGroup,
  UsageSample,
  UsageSum,
  WorkItem,
  Workspace,
} from '../model.ts';
import { migrations } from './migrations.ts';

const sessionColumns = {
  provider: 'provider',
  account: 'account',
  state: 'state',
  stateAt: 'state_at',
  waitingFor: 'waiting_for',
  waitingAgentId: 'waiting_agent_id',
  cwd: 'cwd',
  startCwd: 'start_cwd',
  workspace: 'workspace',
  branch: 'branch',
  transcriptPath: 'transcript_path',
  model: 'model',
  permissionMode: 'permission_mode',
  pid: 'pid',
  remoteUrl: 'remote_url',
  pidStartedAt: 'pid_started_at',
  tty: 'tty',
  surface: 'surface',
  pane: 'pane',
  managed: 'managed',
  startedAt: 'started_at',
  lastActivityAt: 'last_activity_at',
  endedAt: 'ended_at',
  endReason: 'end_reason',
} as const satisfies Record<keyof Omit<Session, 'id'>, string>;

const columnEntries = Object.entries(sessionColumns) as [keyof typeof sessionColumns, string][];
const selectSession = ['s.id', ...columnEntries.map(([key, column]) => `s.${column} AS ${key}`)].join(', ');

const projectColumns = {
  name: 'name',
  status: 'status',
  notes: 'notes',
  issueLabel: 'issue_label',
  issueMilestone: 'issue_milestone',
} as const;
export type ProjectChange = Partial<Pick<Project, keyof typeof projectColumns>>;

/** The SQL for what each group sums by. */
const usageKeys: Record<UsageGroup, string> = {
  project: 'w.project_id',
  account: 's.account',
  session: 'u.session_id',
  workspace: 'u.workspace',
  agent: 'u.agent_id',
  model: 'u.model',
  day: "date(u.at / 1000, 'unixepoch', 'localtime')",
};

/** The SQL condition for a scope, over sessions `s` and their workspaces `w`. */
const within = (scope: Scope): string =>
  'sessionId' in scope ? 's.id = @sessionId' : 'w.project_id = @projectId';

/** The console's SQLite file. The daemon is its only writer. */
export class Store {
  readonly db: Database.Database;

  /** Told which kind of record each write changed. */
  readonly #changed: (kind: 'sessions' | 'projects' | 'usage' | 'limits' | 'work') => void;

  /** Opens `path` (`:memory:` in tests) and brings its schema up to date. */
  constructor(
    path: string,
    changed: (kind: 'sessions' | 'projects' | 'usage' | 'limits' | 'work') => void = () => {},
  ) {
    this.#changed = changed;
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
    const row = this.db
      .prepare<[string], Session>(`SELECT ${selectSession} FROM sessions s WHERE s.id = ?`)
      .get(id);
    return row && { ...row, managed: Boolean(row.managed) };
  }

  insertSession(session: Session): void {
    const columns = columnEntries.map(([, column]) => column).join(', ');
    const values = columnEntries.map(([key]) => `@${key}`).join(', ');
    this.db
      .prepare(`INSERT INTO sessions (id, ${columns}) VALUES (@id, ${values})`)
      .run({ ...session, managed: Number(session.managed) });
    this.#changed('sessions');
  }

  updateSession(patch: SessionPatch): void {
    const set = columnEntries.filter(([key]) => patch[key] !== undefined);
    if (set.length === 0) return;
    const assignments = set.map(([key, column]) => `${column} = @${key}`).join(', ');
    this.db
      .prepare(`UPDATE sessions SET ${assignments} WHERE id = @id`)
      .run({ ...patch, managed: Number(patch.managed ?? false) });
    this.#changed('sessions');
  }

  /** Sessions with their token totals, the most recently active first. */
  sessions(options: { ended?: boolean } = {}): SessionSummary[] {
    const rows = this.db
      .prepare<
        [],
        Session & {
          projectId: number | null;
          input: number;
          output: number;
          cacheRead: number;
          cacheWrite: number;
        }
      >(
        `SELECT ${selectSession}, w.project_id AS projectId,
                coalesce(sum(u.input), 0) AS input, coalesce(sum(u.output), 0) AS output,
                coalesce(sum(u.cache_read), 0) AS cacheRead, coalesce(sum(u.cache_write), 0) AS cacheWrite
           FROM sessions s LEFT JOIN workspaces w ON w.path = s.workspace
                LEFT JOIN usage_samples u ON u.session_id = s.id
          ${options.ended ? '' : "WHERE s.state <> 'ended'"}
          GROUP BY s.id ORDER BY s.last_activity_at DESC, s.id`,
      )
      .all();
    return rows.map(({ input, output, cacheRead, cacheWrite, ...session }) => ({
      ...session,
      managed: Boolean(session.managed),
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
    this.#changed('usage');
    this.db
      .prepare(
        `INSERT INTO usage_samples (session_id, request_id, at, model, agent_id, input, output, cache_read, cache_write, cost, workspace)
         VALUES (@sessionId, @requestId, @at, @model, @agentId, @input, @output, @cacheRead, @cacheWrite, @cost,
                 (SELECT workspace FROM sessions WHERE id = @sessionId))
         ON CONFLICT (request_id) DO UPDATE SET
           at = min(at, excluded.at),
           model = coalesce(model, excluded.model),
           agent_id = coalesce(agent_id, excluded.agent_id),
           input = max(input, excluded.input),
           output = max(output, excluded.output),
           cache_read = max(cache_read, excluded.cache_read),
           cache_write = max(cache_write, excluded.cache_write),
           cost = coalesce(excluded.cost, cost)`,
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

  /** Adds a workspace or brings it up to date, and files it under the project that has its repository. */
  saveWorkspace(workspace: Workspace): void {
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO workspaces (path, key, git, root, remote, branch, worktree)
           VALUES (@path, @key, @git, @root, @remote, @branch, @worktree)
           ON CONFLICT (path) DO UPDATE SET key = excluded.key, git = excluded.git, root = excluded.root,
             remote = excluded.remote, branch = excluded.branch, worktree = excluded.worktree`,
        )
        .run({ ...workspace, git: Number(workspace.git), worktree: Number(workspace.worktree) });
      this.#file(workspace.path);
    });
  }

  workspace(path: string): FiledWorkspace | undefined {
    return this.#workspaces('WHERE path = ?', path)[0];
  }

  workspaces(): FiledWorkspace[] {
    return this.#workspaces('ORDER BY path');
  }

  #workspaces(clause: string, ...values: unknown[]): FiledWorkspace[] {
    const rows = this.db
      .prepare<unknown[], Omit<FiledWorkspace, 'git' | 'worktree'> & { git: number; worktree: number }>(
        `SELECT path, key, git, root, remote, branch, worktree, project_id AS projectId FROM workspaces ${clause}`,
      )
      .all(...values);
    return rows.map((row) => ({ ...row, git: row.git === 1, worktree: row.worktree === 1 }));
  }

  /** Puts a session in a workspace. Its usage so far goes there too, unless it ran in an earlier one. */
  setSessionWorkspace(sessionId: string, path: string): void {
    this.#changed('sessions');
    this.transaction(() => {
      this.db.prepare('UPDATE sessions SET workspace = ? WHERE id = ?').run(path, sessionId);
      this.db
        .prepare('UPDATE usage_samples SET workspace = ? WHERE session_id = ? AND workspace IS NULL')
        .run(path, sessionId);
    });
  }

  /** Works out the project of one workspace, or of all: the owner of its key, or of the nearest directory above. */
  #file(path?: string): void {
    this.#changed('projects');
    const rules = this.db
      .prepare<[], { key: string; projectId: number }>(
        'SELECT key, project_id AS projectId FROM project_repos',
      )
      .all();
    const update = this.db.prepare('UPDATE workspaces SET project_id = ? WHERE path = ?');
    for (const workspace of path === undefined
      ? this.workspaces()
      : this.#workspaces('WHERE path = ?', path)) {
      const under = (key: string) =>
        key === workspace.key || (!workspace.git && workspace.key.startsWith(key + sep));
      const owner = rules.filter((rule) => under(rule.key)).sort((a, b) => b.key.length - a.key.length)[0];
      update.run(owner?.projectId ?? null, workspace.path);
    }
  }

  projects(): Project[] {
    const repos = this.db
      .prepare<[], { key: string; projectId: number }>(
        'SELECT key, project_id AS projectId FROM project_repos ORDER BY key',
      )
      .all();
    return this.db
      .prepare<[], Omit<Project, 'repos'>>(
        `SELECT id, name, status, notes, created_at AS createdAt, issue_label AS issueLabel,
                issue_milestone AS issueMilestone FROM projects ORDER BY name`,
      )
      .all()
      .map((project) => ({
        ...project,
        repos: repos.filter((repo) => repo.projectId === project.id).map((repo) => repo.key),
      }));
  }

  project(id: number): Project | undefined {
    return this.projects().find((project) => project.id === id);
  }

  addProject(project: { name: string; status: SettableStatus; notes: string; createdAt: number }): number {
    this.#changed('projects');
    const { lastInsertRowid } = this.db
      .prepare(
        'INSERT INTO projects (name, status, notes, created_at) VALUES (@name, @status, @notes, @createdAt)',
      )
      .run(project);
    return Number(lastInsertRowid);
  }

  updateProject(id: number, change: ProjectChange): void {
    this.#changed('projects');
    const columns = Object.entries(projectColumns).filter(
      ([key]) => change[key as keyof ProjectChange] !== undefined,
    );
    if (columns.length === 0) return;
    const set = columns.map(([key, column]) => `${column} = @${key}`).join(', ');
    this.db.prepare(`UPDATE projects SET ${set} WHERE id = @id`).run({ ...change, id });
  }

  /** Deletes a project. Its workspaces go back to the inbox; their sessions and usage stay. */
  removeProject(id: number): void {
    this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    this.#file();
  }

  /** Gives a repository or directory to a project, taking it from the one that had it. Null takes it away. */
  fileRepo(key: string, projectId: number | null): void {
    this.transaction(() => {
      if (projectId === null) this.db.prepare('DELETE FROM project_repos WHERE key = ?').run(key);
      else
        this.db
          .prepare('INSERT OR REPLACE INTO project_repos (key, project_id) VALUES (?, ?)')
          .run(key, projectId);
      this.#file();
    });
  }

  /** What no project has, the most recently used first. */
  inbox(): InboxItem[] {
    return this.db
      .prepare<[], { key: string; paths: string; sessions: number; lastActivityAt: number }>(
        `SELECT w.key, json_group_array(DISTINCT w.path) AS paths, count(*) AS sessions,
                max(s.last_activity_at) AS lastActivityAt
           FROM workspaces w JOIN sessions s ON s.workspace = w.path
          WHERE w.project_id IS NULL GROUP BY w.key ORDER BY lastActivityAt DESC`,
      )
      .all()
      .map((item) => ({ ...item, paths: JSON.parse(item.paths) as string[] }));
  }

  /** Sums usage by `group`, the largest output first; days in order. */
  usage(group: UsageGroup, filter: UsageFilter = {}): UsageSum[] {
    return this.db
      .prepare<[Record<string, unknown>], UsageSum>(
        `SELECT ${usageKeys[group]} AS key, count(*) AS requests,
                sum(u.input) AS input, sum(u.output) AS output,
                sum(u.cache_read) AS cacheRead, sum(u.cache_write) AS cacheWrite,
                coalesce(sum(u.cost), 0) AS cost, count(u.cost) AS costedRequests
           FROM usage_samples u LEFT JOIN workspaces w ON w.path = u.workspace
                JOIN sessions s ON s.id = u.session_id
          WHERE u.at >= @from AND u.at < @to
            ${filter.sessionId === undefined ? '' : 'AND u.session_id = @sessionId'}
            ${filter.projectId === undefined ? '' : 'AND w.project_id = @projectId'}
            ${filter.accountId === undefined ? '' : 'AND s.account = @accountId'}
          GROUP BY 1 ORDER BY ${group === 'day' ? '1' : 'output DESC, 1'}`,
      )
      .all({ from: 0, to: Number.MAX_SAFE_INTEGER, ...filter });
  }

  addLimitReading(reading: {
    account: number;
    window: string;
    at: number;
    used: number;
    resetsAt: number | null;
  }): void {
    const { changes } = this.db
      .prepare(
        `INSERT OR IGNORE INTO limit_readings (account, window, at, used, resets_at)
         VALUES (@account, @window, @at, @used, @resetsAt)`,
      )
      .run(reading);
    if (changes > 0) this.#changed('limits');
  }

  /** What was read since `since` of this very window, not of the ones before it. */
  limitReadings(account: number, window: LimitWindow, since: number): { at: number; used: number }[] {
    return this.db
      .prepare<unknown[], { at: number; used: number }>(
        `SELECT at, used FROM limit_readings
          WHERE account = ? AND window = ? AND at >= ? AND resets_at IS ? ORDER BY at`,
      )
      .all(account, window.name, since, window.resetsAt);
  }

  pruneLimitReadings(before: number): void {
    this.db.prepare('DELETE FROM limit_readings WHERE at < ?').run(before);
  }

  /** The repositories that belong to a project, by key. */
  filedRepos(): string[] {
    return this.db
      .prepare<[], string>('SELECT key FROM project_repos ORDER BY key')
      .pluck()
      .all() as string[];
  }

  trackedRepos(): RepoStatus[] {
    return this.db
      .prepare<[], RepoStatus>(
        `SELECT repo, checked_at AS checkedAt, error, open_issues AS openIssues, open_prs AS openPrs,
                closed_issues AS closedIssues, merged_prs AS mergedPrs FROM tracked_repos ORDER BY repo`,
      )
      .all();
  }

  /** Replaces what is known of a repository's work. */
  saveWork(repo: string, work: RepoWork, at: number): void {
    this.#changed('work');
    const { items, ...counts } = work;
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO tracked_repos (repo, checked_at, error, open_issues, open_prs, closed_issues, merged_prs)
           VALUES (@repo, @at, NULL, @openIssues, @openPrs, @closedIssues, @mergedPrs)
           ON CONFLICT (repo) DO UPDATE SET checked_at = @at, error = NULL, open_issues = @openIssues,
             open_prs = @openPrs, closed_issues = @closedIssues, merged_prs = @mergedPrs`,
        )
        .run({ repo, at, ...counts });
      this.db.prepare('DELETE FROM work_items WHERE repo = ?').run(repo);
      const insert = this.db.prepare(
        `INSERT INTO work_items (repo, kind, number, title, url, updated_at, labels, milestone, draft, branch, checks, review)
         VALUES (@repo, @kind, @number, @title, @url, @updatedAt, @labels, @milestone, @draft, @branch, @checks, @review)`,
      );
      for (const item of items)
        insert.run({ ...item, labels: JSON.stringify(item.labels), draft: Number(item.draft) });
    });
  }

  /** Notes an attempt that brought nothing new: the work is as it was, or could not be had. */
  noteWork(repo: string, at: number, error: string | null): void {
    const known = this.trackedRepos().find((tracked) => tracked.repo === repo);
    if (!known || known.error !== error) this.#changed('work');
    if (error === null) {
      this.db.prepare('UPDATE tracked_repos SET checked_at = ?, error = NULL WHERE repo = ?').run(at, repo);
    } else {
      this.db
        .prepare(
          `INSERT INTO tracked_repos (repo, checked_at, error) VALUES (?, 0, ?)
           ON CONFLICT (repo) DO UPDATE SET error = excluded.error`,
        )
        .run(repo, error);
    }
  }

  forgetWork(repo: string): void {
    this.#changed('work');
    this.db.prepare('DELETE FROM tracked_repos WHERE repo = ?').run(repo);
  }

  workItems(repos: string[]): WorkItem[] {
    return this.db
      .prepare<[string], Omit<WorkItem, 'labels' | 'draft'> & { labels: string; draft: number }>(
        `SELECT repo, kind, number, title, url, updated_at AS updatedAt, labels, milestone, draft, branch, checks, review
           FROM work_items WHERE repo IN (SELECT value FROM json_each(?)) ORDER BY updated_at DESC, number DESC`,
      )
      .all(JSON.stringify(repos))
      .map((row) => ({ ...row, labels: JSON.parse(row.labels) as string[], draft: row.draft === 1 }));
  }

  /** Records what was found inside a session. What is older than the record changes only what it lacks. */
  addFinding(sessionId: string, finding: Finding): void {
    this.#changed('sessions');
    if (finding.type === 'agent') {
      this.db
        .prepare(
          `INSERT INTO agents (session_id, id, kind, state, started_at, last_activity_at)
           VALUES (@sessionId, @id, @kind, @state, @at, @at)
           ON CONFLICT (session_id, id) DO UPDATE SET
             kind = coalesce(kind, excluded.kind),
             state = iif(@at >= last_activity_at, excluded.state, state),
             started_at = min(started_at, @at),
             last_activity_at = max(last_activity_at, @at)`,
        )
        .run({ sessionId, ...finding });
    } else if (finding.type === 'artifact') {
      this.db
        .prepare(
          `INSERT INTO artifacts (session_id, kind, link, first_at, last_at) VALUES (@sessionId, @kind, @link, @at, @at)
           ON CONFLICT (session_id, kind, link) DO UPDATE SET
             first_at = min(first_at, @at), last_at = max(last_at, @at)`,
        )
        .run({ sessionId, ...finding });
    } else {
      this.db
        .prepare(
          `INSERT INTO tasks (session_id, id, title, state, created_at, updated_at)
           VALUES (@sessionId, @id, @title, coalesce(@state, 'open'), @at, @at)
           ON CONFLICT (session_id, id) DO UPDATE SET
             title = iif(@at >= updated_at, coalesce(@title, title), coalesce(title, @title)),
             state = iif(@at >= updated_at, coalesce(@state, state), state),
             created_at = min(created_at, @at),
             updated_at = max(updated_at, @at)`,
        )
        .run({ sessionId, ...finding });
    }
  }

  /** The agents of a session or project. Those of a session that has ended have too. */
  agents(scope: Scope): Agent[] {
    return this.db
      .prepare<[Scope], Agent>(
        `SELECT a.session_id AS sessionId, a.id, a.kind, iif(s.state = 'ended', 'ended', a.state) AS state,
                a.started_at AS startedAt, a.last_activity_at AS lastActivityAt
           FROM agents a JOIN sessions s ON s.id = a.session_id LEFT JOIN workspaces w ON w.path = s.workspace
          WHERE ${within(scope)} ORDER BY a.started_at, a.id`,
      )
      .all(scope);
  }

  tasks(scope: Scope): Task[] {
    return this.db
      .prepare<[Scope], Task>(
        `SELECT t.session_id AS sessionId, t.id, t.title, t.state, t.created_at AS createdAt, t.updated_at AS updatedAt
           FROM tasks t JOIN sessions s ON s.id = t.session_id LEFT JOIN workspaces w ON w.path = s.workspace
          WHERE ${within(scope)} AND t.state <> 'deleted' ORDER BY t.created_at, t.id`,
      )
      .all(scope);
  }

  /** The most recent first. */
  artifacts(scope: Scope): Artifact[] {
    return this.db
      .prepare<[Scope], Artifact>(
        `SELECT a.session_id AS sessionId, a.kind, a.link, a.first_at AS firstAt, a.last_at AS lastAt
           FROM artifacts a JOIN sessions s ON s.id = a.session_id LEFT JOIN workspaces w ON w.path = s.workspace
          WHERE ${within(scope)} ORDER BY a.last_at DESC, a.link LIMIT 2000`,
      )
      .all(scope);
  }

  /** Whether the session's hooks report here. */
  hasHooks(sessionId: string): boolean {
    return (
      this.db.prepare('SELECT 1 FROM session_events WHERE session_id = ? LIMIT 1').get(sessionId) !==
      undefined
    );
  }

  addAction(action: Omit<Action, 'id'>): Action {
    this.#changed('sessions');
    const { lastInsertRowid } = this.db
      .prepare(
        `INSERT INTO actions (session_id, operation, mechanism, outcome, reason, requested_at, finished_at)
         VALUES (@sessionId, @operation, @mechanism, @outcome, @reason, @requestedAt, @finishedAt)`,
      )
      .run(action);
    return { id: Number(lastInsertRowid), ...action };
  }

  updateAction(action: Action): void {
    this.#changed('sessions');
    this.db
      .prepare(
        'UPDATE actions SET mechanism = @mechanism, outcome = @outcome, reason = @reason, finished_at = @finishedAt WHERE id = @id',
      )
      .run(action);
  }

  /** The log, the latest first. */
  actions(scope?: Scope): Action[] {
    return this.db
      .prepare<[Record<string, unknown>], Action>(
        `SELECT a.id, a.session_id AS sessionId, a.operation, a.mechanism, a.outcome, a.reason,
                a.requested_at AS requestedAt, a.finished_at AS finishedAt
           FROM actions a JOIN sessions s ON s.id = a.session_id LEFT JOIN workspaces w ON w.path = s.workspace
          WHERE ${scope ? within(scope) : 'TRUE'} ORDER BY a.id DESC LIMIT 500`,
      )
      .all({ ...scope });
  }

  /** Marks a project as parked, and remembers its status from before. */
  markParked(projectId: number): void {
    this.#changed('projects');
    this.db
      .prepare(
        "UPDATE projects SET parked_from = status, status = 'parked' WHERE id = ? AND status <> 'parked'",
      )
      .run(projectId);
  }

  /** Gives a parked project the status it had before. */
  unmarkParked(projectId: number): void {
    this.#changed('projects');
    this.db
      .prepare(
        "UPDATE projects SET status = coalesce(parked_from, 'planned'), parked_from = NULL WHERE id = ? AND status = 'parked'",
      )
      .run(projectId);
  }

  parkSession(sessionId: string, projectId: number, parkedAt: number): void {
    this.#changed('projects');
    this.db
      .prepare(
        `INSERT OR REPLACE INTO parked_sessions (session_id, project_id, directory, parked_at, ended)
         SELECT id, ?, coalesce(start_cwd, cwd), ?, state = 'ended' FROM sessions WHERE id = ?`,
      )
      .run(projectId, parkedAt, sessionId);
  }

  /** The sessions parked with a project that do not run again yet. */
  parkedSessions(projectId: number): ParkedSession[] {
    return this.db
      .prepare<[number], ParkedSession>(
        `SELECT p.session_id AS sessionId, p.directory, p.parked_at AS parkedAt
           FROM parked_sessions p JOIN sessions s ON s.id = p.session_id
          WHERE p.project_id = ? AND s.state = 'ended' ORDER BY s.last_activity_at DESC`,
      )
      .all(projectId);
  }

  /**
   * Forgets that sessions were parked once they run again. One that has not ended yet is still being
   * stopped, or would not stop, and is kept.
   */
  forgetResumed(): void {
    const having = (state: string) => `session_id IN (SELECT id FROM sessions WHERE state ${state} 'ended')`;
    this.db.prepare(`UPDATE parked_sessions SET ended = 1 WHERE ended = 0 AND ${having('=')}`).run();
    const { changes } = this.db
      .prepare(`DELETE FROM parked_sessions WHERE ended = 1 AND ${having('<>')}`)
      .run();
    if (changes > 0) this.#changed('projects');
  }

  accounts(): Account[] {
    return this.db
      .prepare<[], Account>(
        'SELECT id, name, provider, directory, plan, created_at AS createdAt FROM accounts ORDER BY id',
      )
      .all();
  }

  addAccount(account: Omit<Account, 'id'>): number {
    this.#changed('limits');
    const { lastInsertRowid } = this.db
      .prepare(
        `INSERT INTO accounts (name, provider, directory, plan, created_at)
         VALUES (@name, @provider, @directory, @plan, @createdAt)`,
      )
      .run(account);
    return Number(lastInsertRowid);
  }

  removeAccount(id: number): void {
    this.#changed('limits');
    this.#changed('sessions');
    this.db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
  }

  /** Whether this is the first time something is to be told; it then counts as told. */
  tellOnce(name: string, now: number): boolean {
    this.db.prepare('DELETE FROM told WHERE at < ?').run(now - 60 * 24 * 60 * 60 * 1000);
    return this.db.prepare('INSERT OR IGNORE INTO told (name, at) VALUES (?, ?)').run(name, now).changes > 0;
  }

  /** The running sessions, but for one, that are on record with a process. */
  othersOn(pid: number, sessionId: string): string[] {
    return this.db
      .prepare<unknown[], string>("SELECT id FROM sessions WHERE pid = ? AND id <> ? AND state <> 'ended'")
      .pluck()
      .all(pid, sessionId) as string[];
  }
}
