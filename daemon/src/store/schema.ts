// SQLite schema as ordered migrations. Append new entries; never edit an applied one.

export const MIGRATIONS: { id: number; name: string; sql: string }[] = [
  {
    id: 1,
    name: "init",
    sql: `
CREATE TABLE events (
  session TEXT NOT NULL,
  seq     INTEGER NOT NULL,
  ts      TEXT NOT NULL,
  type    TEXT NOT NULL,
  json    TEXT NOT NULL,
  PRIMARY KEY (session, seq)
) WITHOUT ROWID;

-- Entity tables share one shape: id, owning workspace (nullable), JSON value, update time.
CREATE TABLE workspaces (id TEXT PRIMARY KEY, workspace TEXT, json TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE repos      (id TEXT PRIMARY KEY, workspace TEXT, json TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE tasks      (id TEXT PRIMARY KEY, workspace TEXT, json TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE prs        (id TEXT PRIMARY KEY, workspace TEXT, json TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE plans      (id TEXT PRIMARY KEY, workspace TEXT, json TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE limits     (id TEXT PRIMARY KEY, workspace TEXT, json TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE settings   (id TEXT PRIMARY KEY, workspace TEXT, json TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX tasks_workspace ON tasks (workspace);
CREATE INDEX prs_workspace ON prs (workspace);
CREATE INDEX plans_workspace ON plans (workspace);
CREATE INDEX repos_workspace ON repos (workspace);

CREATE TABLE commands (
  id         TEXT PRIMARY KEY,
  result     TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE tokens (
  hash       TEXT PRIMARY KEY,
  device     TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE TABLE usage (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  ts      TEXT NOT NULL,
  session TEXT NOT NULL,
  json    TEXT NOT NULL
);
CREATE INDEX usage_ts ON usage (ts);

CREATE TABLE blobs (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,
  path       TEXT NOT NULL,
  bytes      INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
`,
  },
  {
    id: 2,
    name: "env_approvals",
    // A user's approval of one command text (by hash) of a repo's environment manifest: a profile or the setup script.
    sql: `
CREATE TABLE env_approvals (
  workspace   TEXT NOT NULL,
  repo        TEXT NOT NULL,
  kind        TEXT NOT NULL,
  name        TEXT NOT NULL,
  hash        TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  PRIMARY KEY (workspace, repo, kind, name, hash)
) WITHOUT ROWID;
`,
  },
  {
    id: 3,
    name: "terminal",
    // Phone terminal access. Written by the CLI and the TUI on this Mac; the daemon only adds 'pending' rows.
    sql: `
CREATE TABLE terminal_state (id INTEGER PRIMARY KEY CHECK (id = 1), enabled INTEGER NOT NULL);
CREATE TABLE terminal_nodes (
  node         TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'revoked')),
  requested_at TEXT NOT NULL,
  decided_at   TEXT
) WITHOUT ROWID;
`,
  },
  {
    id: 4,
    name: "inbox",
    // Threads, messages, attachments and agent runs. The legacy tables above stay unused.
    sql: `
CREATE TABLE threads (
  id             TEXT PRIMARY KEY,
  workspace      TEXT NOT NULL,
  agent          TEXT NOT NULL,
  title          TEXT NOT NULL,
  session        TEXT,
  status         TEXT NOT NULL CHECK (status IN ('queued','working','replied','question','failed','stopped')),
  done_at        TEXT,
  forwarded_from TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE INDEX threads_ws ON threads (workspace, updated_at);
CREATE TABLE messages (
  id          TEXT PRIMARY KEY,
  thread      TEXT NOT NULL REFERENCES threads(id),
  seq         INTEGER NOT NULL,
  sender      TEXT NOT NULL CHECK (sender IN ('owner','agent','system')),
  kind        TEXT NOT NULL CHECK (kind IN ('ask','reply','question','note')),
  body        TEXT NOT NULL,
  pr_url      TEXT,
  worked_ms   INTEGER,
  run         TEXT,
  synthesized INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  read_at     TEXT,
  UNIQUE (thread, seq)
);
CREATE TABLE attachments (
  id      TEXT PRIMARY KEY,
  message TEXT NOT NULL REFERENCES messages(id),
  sha256  TEXT NOT NULL,
  name    TEXT NOT NULL,
  mime    TEXT NOT NULL,
  bytes   INTEGER NOT NULL,
  width   INTEGER,
  height  INTEGER
);
CREATE TABLE runs (
  id             TEXT PRIMARY KEY,
  thread         TEXT NOT NULL REFERENCES threads(id),
  agent          TEXT NOT NULL,
  vendor_session TEXT,
  state          TEXT NOT NULL CHECK (state IN ('queued','running','ended')),
  outcome        TEXT CHECK (outcome IN ('replied','asked','synthesized','failed','stopped','resume_failed','limit_hit','interrupted')),
  pid            INTEGER,
  exit_code      INTEGER,
  token_hash     TEXT,
  denials        TEXT,
  log_path       TEXT,
  started_at     TEXT,
  ended_at       TEXT
);
CREATE INDEX runs_thread ON runs (thread, started_at);
`,
  },
  {
    id: 5,
    name: "full_thread_titles",
    // Titles were cut at 80 characters with an ellipsis. Restore the first line of the first message
    // where it fits in the new 200-character limit and starts with the old cut title.
    sql: `
UPDATE threads SET title = (
  SELECT trim(CASE WHEN instr(m.body, char(10)) > 0 THEN substr(m.body, 1, instr(m.body, char(10)) - 1) ELSE m.body END)
  FROM messages m WHERE m.thread = threads.id ORDER BY m.seq LIMIT 1
)
WHERE title LIKE '%…'
  AND length(title) <= 80
  AND (
    SELECT length(trim(CASE WHEN instr(m.body, char(10)) > 0 THEN substr(m.body, 1, instr(m.body, char(10)) - 1) ELSE m.body END))
    FROM messages m WHERE m.thread = threads.id ORDER BY m.seq LIMIT 1
  ) BETWEEN length(title) AND 200
  AND instr(
    (SELECT trim(CASE WHEN instr(m.body, char(10)) > 0 THEN substr(m.body, 1, instr(m.body, char(10)) - 1) ELSE m.body END)
     FROM messages m WHERE m.thread = threads.id ORDER BY m.seq LIMIT 1),
    substr(title, 1, length(title) - 1)
  ) = 1;
`,
  },
  {
    id: 6,
    name: "threads_updated_index",
    sql: `
CREATE INDEX threads_updated ON threads (updated_at, id);
`,
  },
  {
    id: 7,
    name: "thread_handoff",
    // JSON { machine, thread }; NULL for threads that were not part of a handover.
    sql: `
ALTER TABLE threads ADD COLUMN handoff_from TEXT;
ALTER TABLE threads ADD COLUMN handoff_to TEXT;
`,
  },
  {
    id: 8,
    name: "strip_handover_title_backticks",
    // Older handover threads kept Markdown backticks in their title.
    sql: `
UPDATE threads
SET title = replace(title, char(96), '')
WHERE substr(title, 1, 17) = 'Handed over from ' AND instr(title, char(96)) > 0;
`,
  },
  {
    id: 9,
    name: "messages_agent",
    // Remember which agent wrote each agent message; backfill old rows from threads.agent.
    sql: `
ALTER TABLE messages ADD COLUMN agent TEXT;
UPDATE messages
SET agent = (SELECT t.agent FROM threads t WHERE t.id = messages.thread)
WHERE sender = 'agent' AND agent IS NULL;
`,
  },
  {
    id: 10,
    name: "pr_reviews",
    sql: `
CREATE TABLE pr_reviews (id TEXT PRIMARY KEY, workspace TEXT, json TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX pr_reviews_workspace ON pr_reviews (workspace);
`,
  },
  {
    id: 11,
    name: "factory_runs",
    sql: `
CREATE TABLE factory_runs (id TEXT PRIMARY KEY, workspace TEXT, json TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX factory_runs_workspace ON factory_runs (workspace);
`,
  },
];
