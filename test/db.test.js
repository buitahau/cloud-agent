// Covers: src/db.js (open, file modes, pragmas, tx) and src/db/migrations.js (0 -> N, idempotent, newer refused,
// per-step rollback, schema constraints).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, closeDb, tx } from '../src/db.js';
import { MIGRATIONS, SCHEMA_VERSION, MigrationError, getSchemaVersion, migrate } from '../src/db/migrations.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'db-'));
const mode = (f) => fs.statSync(f).mode & 0o777;
const win = process.platform === 'win32';
const count = (db, table = 't') => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;

test('openDb creates parent dir 0700, file 0600, -wal 0600 while open', { skip: win }, () => {
  const dir = tmp();
  const file = path.join(dir, 'data', 'x.db');
  const db = openDb(file);
  try {
    db.exec('CREATE TABLE t(x)');
    db.prepare('INSERT INTO t VALUES (?)').run(1);
    assert.equal(mode(path.dirname(file)), 0o700);
    assert.equal(mode(file), 0o600);
    assert.ok(fs.existsSync(`${file}-wal`));
    assert.equal(mode(`${file}-wal`), 0o600);
  } finally {
    closeDb(db);
    closeDb(db);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('openDb sets pragmas', () => {
  const dir = tmp();
  const db = openDb(path.join(dir, 'x.db'));
  try {
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
    assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
    assert.equal(db.prepare('PRAGMA synchronous').get().synchronous, 1);
  } finally {
    closeDb(db);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('openDb tightens an existing 0644 file to 0600', { skip: win }, () => {
  const dir = tmp();
  const file = path.join(dir, 'x.db');
  fs.writeFileSync(file, '');
  fs.chmodSync(file, 0o644);
  const db = openDb(file);
  try {
    assert.equal(mode(file), 0o600);
  } finally {
    closeDb(db);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tx commits and returns the callback value', () => {
  const db = openDb(':memory:');
  try {
    db.exec('CREATE TABLE t(x)');
    const out = tx(db, () => {
      db.prepare('INSERT INTO t VALUES (?)').run(1);
      return 42;
    });
    assert.equal(out, 42);
    assert.equal(count(db), 1);
  } finally { closeDb(db); }
});

test('tx rolls back on throw and rethrows the same error', () => {
  const db = openDb(':memory:');
  try {
    db.exec('CREATE TABLE t(x)');
    const boom = new Error('boom');
    assert.throws(() => tx(db, () => {
      db.prepare('INSERT INTO t VALUES (?)').run(1);
      throw boom;
    }), (err) => err === boom);
    assert.equal(count(db), 0);
    tx(db, () => db.prepare('INSERT INTO t VALUES (?)').run(2));
    assert.equal(count(db), 1);
  } finally { closeDb(db); }
});

test('nested tx throws and the outer tx is rolled back', () => {
  const db = openDb(':memory:');
  try {
    db.exec('CREATE TABLE t(x)');
    assert.throws(() => tx(db, () => {
      db.prepare('INSERT INTO t VALUES (?)').run(1);
      tx(db, () => {});
    }), /cannot be nested/);
    assert.equal(count(db), 0);
  } finally { closeDb(db); }
});

test('async tx callback -> TypeError, rolled back', () => {
  const db = openDb(':memory:');
  try {
    db.exec('CREATE TABLE t(x)');
    assert.throws(() => tx(db, async () => {
      db.prepare('INSERT INTO t VALUES (?)').run(1);
    }), TypeError);
    assert.equal(count(db), 0);
  } finally { closeDb(db); }
});

test('openDb on an unopenable path throws "cannot open database"', () => {
  const dir = tmp();
  try {
    const notADir = path.join(dir, 'file');
    fs.writeFileSync(notADir, '');
    assert.throws(() => openDb(path.join(notADir, 'x.db')), /cannot open database/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('migrate: fresh file -> SCHEMA_VERSION, idempotent, survives reopen', () => {
  assert.equal(SCHEMA_VERSION, MIGRATIONS.length);
  assert.ok(Object.isFrozen(MIGRATIONS));
  assert.ok(SCHEMA_VERSION >= 1);
  const dir = tmp();
  const file = path.join(dir, 'x.db');
  let db = openDb(file);
  try {
    assert.deepEqual(migrate(db), { from: 0, to: SCHEMA_VERSION });
    const names = (type) => db.prepare('SELECT name FROM sqlite_master WHERE type = ?').all(type).map((r) => r.name);
    for (const t of ['repos', 'repo_secrets', 'audit_log', 'meta']) assert.ok(names('table').includes(t), t);
    for (const i of ['repo_secrets_key_id', 'audit_log_repo']) assert.ok(names('index').includes(i), i);
    assert.deepEqual(migrate(db), { from: SCHEMA_VERSION, to: SCHEMA_VERSION });
    closeDb(db);
    db = openDb(file);
    assert.deepEqual(migrate(db), { from: SCHEMA_VERSION, to: SCHEMA_VERSION });
  } finally {
    closeDb(db);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('migrate refuses a database newer than the code', () => {
  const db = openDb(':memory:');
  try {
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    assert.throws(() => migrate(db), (err) => {
      assert.ok(err instanceof MigrationError);
      assert.equal(err.name, 'MigrationError');
      assert.equal(err.dbVersion, SCHEMA_VERSION + 1);
      assert.equal(err.codeVersion, SCHEMA_VERSION);
      assert.match(err.message, /newer than this code/);
      return true;
    });
    assert.equal(getSchemaVersion(db), SCHEMA_VERSION + 1);
  } finally { closeDb(db); }
});

test('a failing migration step rolls back only itself', () => {
  const db = openDb(':memory:');
  try {
    assert.throws(() => migrate(db, ['CREATE TABLE a(x)', 'CREATE TABLE b(x); NOT SQL']));
    assert.equal(getSchemaVersion(db), 1);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
    assert.ok(tables.includes('a'));
    assert.ok(!tables.includes('b'));
    assert.deepEqual(migrate(db, ['CREATE TABLE a(x)', 'CREATE TABLE b(x)']), { from: 1, to: 2 });
  } finally { closeDb(db); }
});

test('schema constraints', () => {
  const db = openDb(':memory:');
  try {
    migrate(db);
    const now = new Date().toISOString();
    const insRepo = db.prepare('INSERT INTO repos (id, url, kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?)');
    assert.throws(() => insRepo.run('bad', 'ftp://x', 'ftp', now, now), /CHECK constraint failed/);
    insRepo.run('web', 'https://github.com/o/web.git', 'https', now, now);
    const repo = db.prepare('SELECT * FROM repos WHERE id = ?').get('web');
    assert.equal(repo.default_branch, 'main');
    assert.equal(repo.enabled, 1);

    const insSecret = db.prepare(
      'INSERT INTO repo_secrets (repo_id, name, key_id, iv, ciphertext, tag, hint, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const iv = Buffer.from([1, 2, 3, 4]);
    assert.throws(() => insSecret.run('missing', 'token', 'k', iv, iv, iv, '', now), /FOREIGN KEY constraint failed/);
    assert.throws(() => insSecret.run('web', 'other', 'k', iv, iv, iv, '', now), /CHECK/);
    insSecret.run('web', 'token', 'k', iv, iv, iv, '', now);
    const row = db.prepare('SELECT * FROM repo_secrets WHERE repo_id = ?').get('web');
    assert.ok(row.iv instanceof Uint8Array);
    assert.ok(Buffer.from(row.iv).equals(iv));
    assert.equal(row.alg, 'A256GCM');

    db.prepare('DELETE FROM repos WHERE id = ?').run('web');
    assert.equal(count(db, 'repo_secrets'), 0);

    const insAudit = db.prepare('INSERT INTO audit_log (at, actor, action) VALUES (?, ?, ?)');
    const a = insAudit.run(now, 'admin', 'repo.create');
    const b = insAudit.run(now, 'admin', 'repo.delete');
    assert.equal(Number(b.lastInsertRowid), Number(a.lastInsertRowid) + 1);
    assert.equal(db.prepare('SELECT details FROM audit_log WHERE id = ?').get(a.lastInsertRowid).details, '{}');

    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('k', 'v');
    assert.throws(() => db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('k', 'w'), /UNIQUE/);
  } finally { closeDb(db); }
});

test('migration 2 adds source_path + partial unique index and keeps every repo_secrets row decryptable', async () => {
  const { createKeyRing, encryptSecret, originOf } = await import('../src/secrets.js');
  const { createRepoStore } = await import('../src/repoStore.js');
  const ring = createKeyRing(Buffer.alloc(32, 7));
  const db = openDb(':memory:');
  try {
    migrate(db, MIGRATIONS.slice(0, 1));
    assert.equal(getSchemaVersion(db), 1);
    assert.ok(!db.prepare('PRAGMA table_info(repos)').all().some((c) => c.name === 'source_path'));
    for (const id of ['one', 'two']) { // raw v1 SQL: the store already expects the v2 column
      const url = `https://github.com/o/${id}.git`;
      db.prepare("INSERT INTO repos (id,url,kind,default_branch,enabled,created_at,updated_at) VALUES (?,?,'https','main',1,'t','t')").run(id, url);
      const e = encryptSecret(ring, `ghp_token_${id}_1234567890`, { repoId: id, name: 'token', origin: originOf(url) });
      db.prepare('INSERT INTO repo_secrets (repo_id,name,alg,key_id,iv,ciphertext,tag,hint,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(id, 'token', e.alg, e.key_id, e.iv, e.ciphertext, e.tag, e.hint, 't');
    }
    assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 2)), { from: 1, to: 2 });
    assert.ok(db.prepare('PRAGMA table_info(repos)').all().some((c) => c.name === 'source_path'));
    const idx = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='repos_source_path'").get();
    assert.match(idx.sql, /UNIQUE/i);
    assert.equal(count(db, 'repos'), 2);
    assert.equal(count(db, 'repo_secrets'), 2);
    migrate(db); // the store expects the current schema
    const store = createRepoStore({ db, keyRing: ring });
    assert.equal(store.getToken('one'), 'ghp_token_one_1234567890');
    assert.equal(store.getToken('two'), 'ghp_token_two_1234567890');
    assert.deepEqual(store.verifySecrets(), []);
    assert.equal(store.get('one').sourcePath, null);
  } finally { closeDb(db); }
});

test('migration 3 (005 AC1) creates input_requests with CHECKs + one-open index and keeps repo_secrets', async () => {
  const { createKeyRing, encryptSecret, originOf } = await import('../src/secrets.js');
  const { createRepoStore } = await import('../src/repoStore.js');
  const ring = createKeyRing(Buffer.alloc(32, 7));
  const db = openDb(':memory:');
  try {
    migrate(db, MIGRATIONS.slice(0, 2));
    const url = 'https://github.com/o/one.git'; // raw SQL: the store expects the current schema
    db.prepare("INSERT INTO repos (id,url,kind,created_at,updated_at) VALUES ('one',?,'https','t','t')").run(url);
    const e = encryptSecret(ring, 'ghp_token_one_1234567890', { repoId: 'one', name: 'token', origin: originOf(url) });
    db.prepare('INSERT INTO repo_secrets (repo_id,name,alg,key_id,iv,ciphertext,tag,hint,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run('one', 'token', e.alg, e.key_id, e.iv, e.ciphertext, e.tag, e.hint, 't');

    assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 3)), { from: 2, to: 3 });
    migrate(db);
    const store = createRepoStore({ db, keyRing: ring });
    assert.equal(store.getToken('one'), 'ghp_token_one_1234567890');
    assert.deepEqual(store.verifySecrets(), []);
    assert.deepEqual(db.prepare('PRAGMA table_info(input_requests)').all().map((c) => c.name), [
      'id', 'repo_id', 'job_id', 'session_id', 'cwd', 'prompt', 'reason', 'question', 'options', 'state',
      'answered_by', 'answer_job_id', 'created_at', 'updated_at', 'detail', 'resume_after', 'reminded_at', 'reminder_count',
    ]);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_list(input_requests)').all(), []);
    const idx = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'input_requests_open'").get();
    assert.match(idx.sql, /UNIQUE INDEX .*\(repo_id\) WHERE state = 'open'/);

    const ins = db.prepare(`INSERT INTO input_requests (repo_id,job_id,session_id,cwd,prompt,reason,question,state,created_at,updated_at)
      VALUES (?,'j','s','/w','p',?,'',?,'t','t')`);
    assert.throws(() => ins.run('one', 'other', 'open'), /CHECK constraint failed/);
    assert.throws(() => ins.run('one', 'asked', 'closed'), /CHECK constraint failed/);
    ins.run('one', 'asked', 'open');
    assert.throws(() => ins.run('one', 'failed', 'open'), /UNIQUE constraint failed/);
    ins.run('one', 'failed', 'abandoned');
    ins.run('two', 'asked', 'open');
    assert.equal(db.prepare('SELECT options FROM input_requests WHERE id = 1').get().options, '[]');
  } finally { closeDb(db); }
});

test('migration 4 (digest 001 AC1) adds project metadata with defaults and keeps every repo_secrets row', async () => {
  const { createKeyRing, encryptSecret, originOf } = await import('../src/secrets.js');
  const { createRepoStore } = await import('../src/repoStore.js');
  const ring = createKeyRing(Buffer.alloc(32, 7));
  const db = openDb(':memory:');
  try {
    migrate(db, MIGRATIONS.slice(0, 3));
    for (const id of ['one', 'two']) {
      const url = `https://github.com/o/${id}.git`;
      db.prepare("INSERT INTO repos (id,url,kind,created_at,updated_at) VALUES (?,?,'https','t','t')").run(id, url);
      const e = encryptSecret(ring, `ghp_token_${id}_1234567890`, { repoId: id, name: 'token', origin: originOf(url) });
      db.prepare('INSERT INTO repo_secrets (repo_id,name,alg,key_id,iv,ciphertext,tag,hint,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(id, 'token', e.alg, e.key_id, e.iv, e.ciphertext, e.tag, e.hint, 't');
    }
    assert.deepEqual(migrate(db), { from: 3, to: SCHEMA_VERSION });
    assert.equal(count(db, 'repo_secrets'), 2);
    const store = createRepoStore({ db, keyRing: ring });
    for (const r of store.list()) {
      assert.deepEqual([r.projectType, r.description, r.statusFile], ['dev', null, null]);
      assert.equal(store.getToken(r.id), `ghp_token_${r.id}_1234567890`);
    }
    assert.deepEqual(store.verifySecrets(), []);
    assert.throws(() => db.prepare("UPDATE repos SET project_type = 'prod'").run(), /CHECK constraint failed/);
  } finally { closeDb(db); }
});

test('migration 5 (chat 001 AC1) creates chat_messages with CHECKs and its index and keeps every repo_secrets row', async () => {
  const { createKeyRing, encryptSecret, originOf } = await import('../src/secrets.js');
  const { createRepoStore } = await import('../src/repoStore.js');
  const ring = createKeyRing(Buffer.alloc(32, 9));
  const db = openDb(':memory:');
  try {
    migrate(db, MIGRATIONS.slice(0, 4));
    for (const id of ['one', 'two']) {
      const url = `https://github.com/o/${id}.git`;
      db.prepare("INSERT INTO repos (id,url,kind,created_at,updated_at) VALUES (?,?,'https','t','t')").run(id, url);
      const e = encryptSecret(ring, `ghp_token_${id}_1234567890`, { repoId: id, name: 'token', origin: originOf(url) });
      db.prepare('INSERT INTO repo_secrets (repo_id,name,alg,key_id,iv,ciphertext,tag,hint,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(id, 'token', e.alg, e.key_id, e.iv, e.ciphertext, e.tag, e.hint, 't');
    }
    assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 5)), { from: 4, to: 5 });
    assert.equal(count(db, 'repo_secrets'), 2);
    const cols = db.prepare('PRAGMA table_info(chat_messages)').all().map((c) => [c.name, c.notnull, c.dflt_value]);
    assert.deepEqual(cols, [
      ['id', 0, null], ['conversation_id', 1, null], ['at', 1, null], ['role', 1, null], ['author', 0, null],
      ['text', 1, null], ['meta', 1, "'{}'"], ['action_state', 0, null],
    ]);
    const idx = db.prepare('PRAGMA index_info(chat_messages_conv)').all().map((c) => c.name);
    assert.deepEqual(idx, ['conversation_id', 'id']);
    const ins = (role, state) => db.prepare("INSERT INTO chat_messages (conversation_id,at,role,text,action_state) VALUES ('web','t',?,'x',?)").run(role, state);
    ins('user', null);
    ins('assistant', 'pending');
    assert.throws(() => ins('bot', null), /CHECK constraint failed/);
    assert.throws(() => ins('user', 'done'), /CHECK constraint failed/);
    assert.equal(db.prepare('SELECT meta FROM chat_messages WHERE id = 1').get().meta, '{}');
    migrate(db); // the store expects the current schema
    const store = createRepoStore({ db, keyRing: ring });
    for (const r of store.list()) assert.equal(store.getToken(r.id), `ghp_token_${r.id}_1234567890`);
  } finally { closeDb(db); }
});

test('migration 6 (custom-workspace-path 001 AC1) adds workspace_path on a copy of a populated v5 DB and keeps every secret', async () => {
  const { createKeyRing, encryptSecret, originOf } = await import('../src/secrets.js');
  const { createRepoStore } = await import('../src/repoStore.js');
  const ring = createKeyRing(Buffer.alloc(32, 11));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mig6-'));
  const original = path.join(dir, 'v5.db');
  const v5 = openDb(original);
  try {
    migrate(v5, MIGRATIONS.slice(0, 5));
    for (const id of ['one', 'two']) {
      const url = `https://github.com/o/${id}.git`;
      v5.prepare("INSERT INTO repos (id,url,kind,created_at,updated_at) VALUES (?,?,'https','t','t')").run(id, url);
      const e = encryptSecret(ring, `ghp_token_${id}_1234567890`, { repoId: id, name: 'token', origin: originOf(url) });
      v5.prepare('INSERT INTO repo_secrets (repo_id,name,alg,key_id,iv,ciphertext,tag,hint,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(id, 'token', e.alg, e.key_id, e.iv, e.ciphertext, e.tag, e.hint, 't');
    }
  } finally { closeDb(v5); }
  const copy = path.join(dir, 'copy.db');
  fs.copyFileSync(original, copy);
  const db = openDb(copy);
  try {
    assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 6)), { from: 5, to: 6 });
    assert.deepEqual(db.prepare('SELECT workspace_path FROM repos').all().map((r) => r.workspace_path), [null, null]);
    const idx = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='repos_workspace_path'").get();
    assert.match(idx.sql, /UNIQUE INDEX .*\(workspace_path\) WHERE workspace_path IS NOT NULL/);
    assert.equal(count(db, 'repo_secrets'), 2);
    migrate(db); // later migrations: the store reads their columns
    const store = createRepoStore({ db, keyRing: ring });
    for (const r of store.list()) {
      assert.equal(r.workspacePath, null);
      assert.equal(store.getToken(r.id), `ghp_token_${r.id}_1234567890`);
    }
    assert.deepEqual(store.verifySecrets(), []);
  } finally {
    closeDb(db);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('migration 7 (interactive-long-running-jobs 007 AC1) adds detail, resume_after, reminded_at, reminder_count; old rows read detail null', async () => {
  const { createRequestStore } = await import('../src/requestStore.js');
  const db = openDb(':memory:');
  try {
    migrate(db, MIGRATIONS.slice(0, 6));
    db.prepare("INSERT INTO repos (id,url,kind,created_at,updated_at) VALUES ('web','https://github.com/o/web.git','https','t','t')").run();
    db.prepare(`INSERT INTO input_requests (repo_id,job_id,session_id,cwd,prompt,reason,question,options,created_at,updated_at)
                VALUES ('web','job_1','s1','/ws','p','asked','Q?','[]','t','t')`).run();
    assert.deepEqual(migrate(db, MIGRATIONS.slice(0, 7)), { from: 6, to: 7 });
    const cols = Object.fromEntries(db.prepare('PRAGMA table_info(input_requests)').all().map((c) => [c.name, c]));
    for (const name of ['detail', 'resume_after', 'reminded_at']) {
      assert.equal(cols[name].type, 'TEXT');
      assert.equal(cols[name].notnull, 0);
    }
    assert.equal(cols.reminder_count.type, 'INTEGER');
    assert.equal(cols.reminder_count.notnull, 1);
    assert.equal(cols.reminder_count.dflt_value, '0');
    const requests = createRequestStore({ db });
    const old = requests.list()[0];
    assert.deepEqual([old.detail, old.resume_after, old.reminded_at, old.reminder_count], [null, null, null, 0]);
    // the CHECK on reason was not rebuilt: it still holds, and `interrupted` is a detail, not a reason
    const id = requests.insert({ repoId: 'web', jobId: 'job_2', sessionId: 's2', cwd: '/ws', prompt: 'p', reason: 'failed', detail: 'interrupted' });
    assert.equal(requests.get(id).detail, 'interrupted');
    assert.throws(() => db.prepare("UPDATE input_requests SET reason = 'interrupted' WHERE id = ?").run(id));
  } finally { closeDb(db); }
});

test('migration 8 (interactive-long-running-jobs 004 AC1) adds nullable run limits; existing rows read null and every token is kept', async () => {
  const { createKeyRing, encryptSecret, originOf } = await import('../src/secrets.js');
  const { createRepoStore } = await import('../src/repoStore.js');
  const ring = createKeyRing(Buffer.alloc(32, 12));
  const db = openDb(':memory:');
  try {
    migrate(db, MIGRATIONS.slice(0, 7));
    for (const id of ['one', 'two']) {
      const url = `https://github.com/o/${id}.git`;
      db.prepare("INSERT INTO repos (id,url,kind,created_at,updated_at) VALUES (?,?,'https','t','t')").run(id, url);
      const e = encryptSecret(ring, `ghp_token_${id}_1234567890`, { repoId: id, name: 'token', origin: originOf(url) });
      db.prepare('INSERT INTO repo_secrets (repo_id,name,alg,key_id,iv,ciphertext,tag,hint,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(id, 'token', e.alg, e.key_id, e.iv, e.ciphertext, e.tag, e.hint, 't');
    }
    const before = db.prepare('SELECT * FROM repo_secrets ORDER BY repo_id').all();
    assert.deepEqual(migrate(db), { from: 7, to: 8 });
    assert.equal(SCHEMA_VERSION, 8);
    const cols = Object.fromEntries(db.prepare('PRAGMA table_info(repos)').all().map((c) => [c.name, c]));
    for (const name of ['job_timeout_seconds', 'idle_timeout_seconds', 'max_turns']) {
      assert.equal(cols[name].type, 'INTEGER');
      assert.equal(cols[name].notnull, 0);
    }
    assert.deepEqual(db.prepare('SELECT job_timeout_seconds a, idle_timeout_seconds b, max_turns c FROM repos').all().map((r) => [r.a, r.b, r.c]), [[null, null, null], [null, null, null]]);
    assert.deepEqual(db.prepare('SELECT * FROM repo_secrets ORDER BY repo_id').all(), before);
    const store = createRepoStore({ db, keyRing: ring });
    assert.equal(store.getToken('one'), 'ghp_token_one_1234567890');
    assert.deepEqual(store.verifySecrets(), []);
    const r = store.list()[0];
    assert.deepEqual([r.jobTimeoutSeconds, r.idleTimeoutSeconds, r.maxTurns], [null, null, null]);
  } finally { closeDb(db); }
});
