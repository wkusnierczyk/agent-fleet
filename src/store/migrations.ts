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
];
