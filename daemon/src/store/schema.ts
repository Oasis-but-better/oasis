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
];
