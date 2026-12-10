/**
 * The schema, one step per entry; `user_version` counts the steps applied. Never edit a step that has
 * shipped: add one. Metadata and counts only: `test/store.test.ts` lists every column the schema may
 * have, so a new one is added there with its reason.
 */
export const migrations: readonly string[] = [
  `
  CREATE TABLE sessions (
    id               TEXT PRIMARY KEY,
    provider         TEXT NOT NULL,
    state            TEXT NOT NULL CHECK (state IN ('working', 'waiting', 'idle', 'ended')),
    state_at         INTEGER NOT NULL,
    waiting_for      TEXT,
    cwd              TEXT,
    branch           TEXT,
    transcript_path  TEXT,
    model            TEXT,
    permission_mode  TEXT,
    pid              INTEGER,
    started_at       INTEGER NOT NULL,
    last_activity_at INTEGER NOT NULL,
    ended_at         INTEGER,
    end_reason       TEXT
  ) STRICT;
  CREATE INDEX sessions_by_activity ON sessions (last_activity_at);

  CREATE TABLE session_events (
    id         INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    at         INTEGER NOT NULL,
    name       TEXT NOT NULL,
    detail     TEXT
  ) STRICT;
  CREATE INDEX session_events_by_session ON session_events (session_id, at);

  CREATE TABLE usage_samples (
    session_id  TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    request_id  TEXT NOT NULL,
    at          INTEGER NOT NULL,
    model       TEXT,
    agent_id    TEXT,
    input       INTEGER NOT NULL,
    output      INTEGER NOT NULL,
    cache_read  INTEGER NOT NULL,
    cache_write INTEGER NOT NULL,
    PRIMARY KEY (session_id, request_id)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX usage_samples_by_time ON usage_samples (at);
  `,
  // The subagent whose question is open, when it is not the session's own.
  `
  ALTER TABLE sessions ADD COLUMN waiting_agent_id TEXT;
  `,
  // A request counts once over all sessions: a forked session's transcript repeats the original's.
  // Nothing has shipped with the earlier table, so its rows are not carried over.
  `
  DROP TABLE usage_samples;
  CREATE TABLE usage_samples (
    request_id  TEXT PRIMARY KEY,
    session_id  TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    at          INTEGER NOT NULL,
    model       TEXT,
    agent_id    TEXT,
    input       INTEGER NOT NULL,
    output      INTEGER NOT NULL,
    cache_read  INTEGER NOT NULL,
    cache_write INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX usage_samples_by_time ON usage_samples (at);
  CREATE INDEX usage_samples_by_session ON usage_samples (session_id);

  -- How far each transcript has been read, and by which version of the parser.
  CREATE TABLE transcripts (
    path    TEXT PRIMARY KEY,
    inode   INTEGER NOT NULL,
    offset  INTEGER NOT NULL,
    parser  INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID;
  `,
  // Projects, and the workspaces sessions run in.
  `
  CREATE TABLE projects (
    id         INTEGER PRIMARY KEY,
    name       TEXT NOT NULL UNIQUE COLLATE NOCASE,
    -- What the user set. 'progressing' is derived from the sessions and never stored.
    status     TEXT NOT NULL CHECK (status IN ('pending', 'planned', 'parked', 'complete')),
    notes      TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  ) STRICT;

  -- What belongs to a project: a repository by its key, or a directory that is none by its path.
  CREATE TABLE project_repos (
    key        TEXT PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects (id) ON DELETE CASCADE
  ) STRICT, WITHOUT ROWID;

  CREATE TABLE workspaces (
    path       TEXT PRIMARY KEY,
    key        TEXT NOT NULL,
    git        INTEGER NOT NULL CHECK (git IN (0, 1)),
    root       TEXT NOT NULL,
    remote     TEXT,
    branch     TEXT,
    worktree   INTEGER NOT NULL CHECK (worktree IN (0, 1)),
    project_id INTEGER REFERENCES projects (id) ON DELETE SET NULL
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX workspaces_by_project ON workspaces (project_id);

  ALTER TABLE sessions ADD COLUMN start_cwd TEXT;
  UPDATE sessions SET start_cwd = cwd;
  ALTER TABLE sessions ADD COLUMN workspace TEXT REFERENCES workspaces (path);
  CREATE INDEX sessions_by_workspace ON sessions (workspace);

  ALTER TABLE usage_samples ADD COLUMN workspace TEXT REFERENCES workspaces (path);
  CREATE INDEX usage_samples_by_workspace ON usage_samples (workspace, at);
  `,
  // What a request would cost at the API's prices. Only telemetry says it.
  `
  ALTER TABLE usage_samples ADD COLUMN cost REAL;
  `,
  `
  CREATE TABLE limit_readings (
    provider  TEXT NOT NULL,
    window    TEXT NOT NULL,
    at        INTEGER NOT NULL,
    used      REAL NOT NULL,
    resets_at INTEGER,
    PRIMARY KEY (provider, window, at)
  ) STRICT, WITHOUT ROWID;
  `,
  // Open issues and pull requests, as the tracker last gave them.
  `
  ALTER TABLE projects ADD COLUMN issue_label TEXT;
  ALTER TABLE projects ADD COLUMN issue_milestone TEXT;

  CREATE TABLE tracked_repos (
    repo          TEXT PRIMARY KEY,
    checked_at    INTEGER NOT NULL,
    error         TEXT,
    open_issues   INTEGER NOT NULL DEFAULT 0,
    open_prs      INTEGER NOT NULL DEFAULT 0,
    closed_issues INTEGER NOT NULL DEFAULT 0,
    merged_prs    INTEGER NOT NULL DEFAULT 0
  ) STRICT, WITHOUT ROWID;

  CREATE TABLE work_items (
    repo       TEXT NOT NULL REFERENCES tracked_repos (repo) ON DELETE CASCADE,
    kind       TEXT NOT NULL CHECK (kind IN ('issue', 'pr')),
    number     INTEGER NOT NULL,
    title      TEXT NOT NULL,
    url        TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    labels     TEXT NOT NULL,
    milestone  TEXT,
    draft      INTEGER NOT NULL CHECK (draft IN (0, 1)),
    branch     TEXT,
    checks     TEXT,
    review     TEXT,
    PRIMARY KEY (repo, kind, number)
  ) STRICT, WITHOUT ROWID;
  `,
  // What is inside a session. 'deleted' tasks stay, so that an older record does not bring them back.
  `
  CREATE TABLE agents (
    session_id       TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    id               TEXT NOT NULL,
    kind             TEXT,
    state            TEXT NOT NULL CHECK (state IN ('working', 'idle', 'ended')),
    started_at       INTEGER NOT NULL,
    last_activity_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, id)
  ) STRICT, WITHOUT ROWID;

  CREATE TABLE tasks (
    session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    id         TEXT NOT NULL,
    title      TEXT,
    state      TEXT NOT NULL CHECK (state IN ('open', 'working', 'done', 'deleted')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, id)
  ) STRICT, WITHOUT ROWID;
  `,
  `
  CREATE TABLE artifacts (
    session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    kind       TEXT NOT NULL CHECK (kind IN ('file', 'plan', 'pr', 'page')),
    link       TEXT NOT NULL,
    first_at   INTEGER NOT NULL,
    last_at    INTEGER NOT NULL,
    PRIMARY KEY (session_id, kind, link)
  ) STRICT, WITHOUT ROWID;
  `,
  `
  ALTER TABLE sessions ADD COLUMN remote_url TEXT;
  `,
  // Which process a session is, and where it can be reached.
  `
  ALTER TABLE sessions ADD COLUMN pid_started_at INTEGER;
  ALTER TABLE sessions ADD COLUMN tty TEXT;
  ALTER TABLE sessions ADD COLUMN surface TEXT CHECK (surface IN ('tmux', 'iterm2', 'terminal'));
  ALTER TABLE sessions ADD COLUMN pane TEXT;
  `,
  // Everything done to a session. The text of a message is not kept.
  `
  CREATE TABLE actions (
    id           INTEGER PRIMARY KEY,
    session_id   TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    operation    TEXT NOT NULL CHECK (operation IN ('interrupt', 'stop', 'message')),
    mechanism    TEXT,
    outcome      TEXT NOT NULL CHECK (outcome IN ('pending', 'done', 'refused', 'failed')),
    reason       TEXT,
    requested_at INTEGER NOT NULL,
    finished_at  INTEGER
  ) STRICT;
  CREATE INDEX actions_by_session ON actions (session_id, requested_at);
  `,
  // What parking a project stopped, and the status to give it back when it is resumed.
  `
  ALTER TABLE projects ADD COLUMN parked_from TEXT;

  CREATE TABLE parked_sessions (
    session_id TEXT PRIMARY KEY REFERENCES sessions (id) ON DELETE CASCADE,
    project_id INTEGER NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    directory  TEXT,
    parked_at  INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID;
  `,
  `
  ALTER TABLE sessions ADD COLUMN managed INTEGER NOT NULL DEFAULT 0 CHECK (managed IN (0, 1));
  `,
  // Accounts. Limits are read per account from here on; nobody is to miss the readings from before.
  `
  CREATE TABLE accounts (
    id         INTEGER PRIMARY KEY,
    name       TEXT NOT NULL UNIQUE COLLATE NOCASE,
    provider   TEXT NOT NULL,
    directory  TEXT NOT NULL,
    plan       TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE (provider, directory)
  ) STRICT;

  ALTER TABLE sessions ADD COLUMN account INTEGER REFERENCES accounts (id) ON DELETE SET NULL;
  CREATE INDEX sessions_by_account ON sessions (account);

  DROP TABLE limit_readings;
  CREATE TABLE limit_readings (
    account   INTEGER NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    window    TEXT NOT NULL,
    at        INTEGER NOT NULL,
    used      REAL NOT NULL,
    resets_at INTEGER,
    PRIMARY KEY (account, window, at)
  ) STRICT, WITHOUT ROWID;
  `,
  // What the user was told once and is not to be told again, by a name such as 'limit:1:five_hour:498872'.
  `
  CREATE TABLE told (
    name TEXT PRIMARY KEY,
    at   INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID;
  `,
  // Whether a parked session has been seen to end; only then does its running mean that it was resumed.
  `
  ALTER TABLE parked_sessions ADD COLUMN ended INTEGER NOT NULL DEFAULT 0 CHECK (ended IN (0, 1));
  `,
];
