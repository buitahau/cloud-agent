// src/db/migrations.js
// Schema migrations, tracked in PRAGMA user_version. APPEND-ONLY: never edit or reorder a shipped entry;
// add a new string instead. Entry i (0-based) moves the schema from version i to i+1.

import { tx } from '../db.js';

/** Ordered migration SQL. Entry i moves user_version i -> i + 1. */
export const MIGRATIONS = Object.freeze([
  // 1: repos, encrypted per-repo secrets, audit log, meta (docs/SQLITE_REPOS_PLAN.md §3)
  `
CREATE TABLE repos (
  id             TEXT PRIMARY KEY,   -- immutable: URL segment, workspace dir name, part of the AAD
  url            TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('https','ssh','local')),
  default_branch TEXT NOT NULL DEFAULT 'main',
  ssh_key_path   TEXT,               -- ssh only
  enabled        INTEGER NOT NULL DEFAULT 1,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

CREATE TABLE repo_secrets (           -- one row per (repo, secret); 'token' now, 'ssh_key' possible later
  repo_id    TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  name       TEXT NOT NULL CHECK (name IN ('token')),
  alg        TEXT NOT NULL DEFAULT 'A256GCM',
  key_id     TEXT NOT NULL,
  iv         BLOB NOT NULL,
  ciphertext BLOB NOT NULL,
  tag        BLOB NOT NULL,
  hint       TEXT NOT NULL,           -- last 4 chars, display only
  updated_at TEXT NOT NULL,
  PRIMARY KEY (repo_id, name)
);
CREATE INDEX repo_secrets_key_id ON repo_secrets(key_id);   -- rotation sweep

CREATE TABLE audit_log (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  at      TEXT NOT NULL,
  actor   TEXT NOT NULL,
  ip      TEXT,
  action  TEXT NOT NULL,
  repo_id TEXT,
  details TEXT NOT NULL DEFAULT '{}'  -- JSON, never secrets
);
CREATE INDEX audit_log_repo ON audit_log(repo_id, id);

CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);  -- e.g. imported_from_repos_json_at
`,
  // 2: in-place projects (docs/adr/0001-in-place-projects-without-table-rebuild.md). Plain ALTER, no table rebuild:
  // DROP TABLE repos would cascade-delete repo_secrets (foreign_keys=ON, pragma not changeable inside a tx).
  `
ALTER TABLE repos ADD COLUMN source_path TEXT;
CREATE UNIQUE INDEX repos_source_path ON repos(source_path) WHERE source_path IS NOT NULL;
`,
  // 3: durable input requests (docs/features/agent-resume-needs-input.md). No FK to repos: requests are history.
  `
CREATE TABLE input_requests (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,   -- shown as "#12"
  repo_id       TEXT NOT NULL,
  job_id        TEXT NOT NULL,
  session_id    TEXT NOT NULL,
  cwd           TEXT NOT NULL,                       -- realpath used; resume must match
  prompt        TEXT NOT NULL,                       -- original prompt, clipped to 4 kB
  reason        TEXT NOT NULL CHECK (reason IN ('asked','max_turns','timeout','failed')),
  question      TEXT NOT NULL,
  options       TEXT NOT NULL DEFAULT '[]',
  state         TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','answered','abandoned','superseded')),
  answered_by   TEXT,
  answer_job_id TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE UNIQUE INDEX input_requests_open ON input_requests(repo_id) WHERE state = 'open';
`,
  // 4: project metadata (docs/features/project-status-digest.md). Plain ALTER, no table rebuild (see ADR-0001).
  `
ALTER TABLE repos ADD COLUMN project_type TEXT NOT NULL DEFAULT 'dev' CHECK (project_type IN ('dev','deploy'));
ALTER TABLE repos ADD COLUMN description TEXT;
ALTER TABLE repos ADD COLUMN status_file TEXT;
`,
  // 5: orchestrator chat messages (docs/features/orchestrator-chat.md). conversation_id: 'web' now, 'zalo:<group>' later.
  `
CREATE TABLE chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  at TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user','assistant','system')),
  author TEXT,
  text TEXT NOT NULL,
  meta TEXT NOT NULL DEFAULT '{}',
  action_state TEXT CHECK (action_state IN ('pending','confirmed','cancelled','expired','failed'))
);
CREATE INDEX chat_messages_conv ON chat_messages(conversation_id, id);
`,
  // 6: custom workspace folder of a clone project (docs/adr/0004-custom-workspace-paths.md). NULL = <WORKSPACE_ROOT>/<id>.
  // Plain ALTER, no table rebuild (see ADR-0001).
  `
ALTER TABLE repos ADD COLUMN workspace_path TEXT;
CREATE UNIQUE INDEX repos_workspace_path ON repos(workspace_path) WHERE workspace_path IS NOT NULL;
`,
  // 7: request detail and reminders (docs/features/interactive-long-running-jobs.md). detail: 'interrupted' marks a job a
  // service restart stopped (task 007); resume_after, reminded_at and reminder_count are used by later tasks. Plain ALTER,
  // no CHECK rebuild (ADR-0001): `reason` keeps its values.
  `
ALTER TABLE input_requests ADD COLUMN detail TEXT;
ALTER TABLE input_requests ADD COLUMN resume_after TEXT;
ALTER TABLE input_requests ADD COLUMN reminded_at TEXT;
ALTER TABLE input_requests ADD COLUMN reminder_count INTEGER NOT NULL DEFAULT 0;
`,
// 8 (interactive-long-running-jobs 004): per-project run limits; NULL = use the global setting
`
ALTER TABLE repos ADD COLUMN job_timeout_seconds INTEGER;
ALTER TABLE repos ADD COLUMN idle_timeout_seconds INTEGER;
ALTER TABLE repos ADD COLUMN max_turns INTEGER;
`,
]);

/** Schema version this code expects (= number of migrations). */
export const SCHEMA_VERSION = MIGRATIONS.length;

/** Thrown when the database cannot be brought to SCHEMA_VERSION (e.g. it is newer than the code). */
export class MigrationError extends Error {
  /**
   * @param {string} message
   * @param {{ dbVersion?: number, codeVersion?: number }} [extra]
   */
  constructor(message, extra) {
    super(message);
    this.name = 'MigrationError';
    Object.assign(this, extra);
  }
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {number} PRAGMA user_version
 */
export function getSchemaVersion(db) {
  return db.prepare('PRAGMA user_version').get().user_version;
}

/**
 * Bring the schema up to migrations.length. Each step runs in its own tx() that re-reads user_version, execs
 * the SQL, then sets user_version = i + 1. A failing step rolls back only that step and throws; earlier steps
 * stay applied.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {ReadonlyArray<string>} [migrations]
 * @returns {{ from: number, to: number }}
 * @throws {MigrationError} if the database is newer than the code
 * @throws {Error} the SQLite error of a failing step
 */
export function migrate(db, migrations = MIGRATIONS) {
  const target = migrations.length;
  const from = getSchemaVersion(db);
  if (from > target) {
    throw new MigrationError(
      `database schema version ${from} is newer than this code supports (${target}); refusing to start (was an older image deployed?)`,
      { dbVersion: from, codeVersion: target },
    );
  }
  for (;;) {
    const done = tx(db, () => {
      const v = getSchemaVersion(db);
      if (v >= target) return true;
      db.exec(migrations[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      return false;
    });
    if (done) break;
  }
  return { from, to: getSchemaVersion(db) };
}
