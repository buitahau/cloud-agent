// Covers: src/repoStore.js — repo rows, encrypted tokens (AAD binding, rotation), meta/audit, and the startup
// helpers verifyAndRotateSecrets / checkStoredRepos / findEnvVarsHoldingTokens. In-memory SQLite.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, closeDb } from '../src/db.js';
import { migrate } from '../src/db/migrations.js';
import { createKeyRing, deriveKeyId, SecretDecryptError } from '../src/secrets.js';
import { loadConfig } from '../src/config.js';
import { createRepoStore, verifyAndRotateSecrets, checkStoredRepos, findEnvVarsHoldingTokens, SecretCheckError } from '../src/repoStore.js';

const K1 = crypto.randomBytes(32);
const K2 = crypto.randomBytes(32);
const kid = (k) => deriveKeyId(k);
const TOK = 'ghp_store_secret_1234567890';

const dbs = [];
after(() => dbs.forEach((db) => closeDb(db)));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const sshKey = path.join(tmp, 'id_test');
fs.writeFileSync(sshKey, 'key');

function fresh(ring = createKeyRing(K1), now) {
  const db = openDb(':memory:');
  dbs.push(db);
  migrate(db);
  return { db, store: createRepoStore({ db, keyRing: ring, now }) };
}
const https = (id, url = `https://github.com/o/${id}.git`) => ({ id, url, kind: 'https', defaultBranch: 'main', sshKeyPath: null });
const logger = () => {
  const info = [];
  const warn = [];
  return { info, warn, log: { info: (m) => info.push(m), warn: (m) => warn.push(m) } };
};

test('insertRepo / get / list round trip: camelCase, enabled, ISO timestamps, insertion order; duplicate id throws', () => {
  const { store } = fresh();
  store.tx(() => {
    store.insertRepo(https('zz'));
    store.insertRepo({ id: 'aa', url: 'git@h:o/r', kind: 'ssh', defaultBranch: 'dev', sshKeyPath: sshKey });
  });
  assert.equal(store.count(), 2);
  assert.deepEqual(store.list().map((r) => r.id), ['zz', 'aa']);
  const a = store.get('aa');
  assert.equal(a.kind, 'ssh');
  assert.equal(a.defaultBranch, 'dev');
  assert.equal(a.sshKeyPath, sshKey);
  assert.equal(a.enabled, true);
  assert.ok(!Number.isNaN(Date.parse(a.createdAt)));
  assert.equal(a.createdAt, a.updatedAt);
  assert.equal(store.get('zz').sshKeyPath, null);
  assert.equal(store.get('nope'), null);
  assert.throws(() => store.insertRepo(https('zz')));
});

test('setToken / getToken / tokenInfo; replace gets a new iv; ssh/local/unknown/invalid rejected without the value', () => {
  const { db, store } = fresh();
  store.insertRepo(https('web'));
  store.insertRepo({ id: 'api', url: 'git@h:o/r', kind: 'ssh', defaultBranch: 'main', sshKeyPath: sshKey });
  store.insertRepo({ id: 'loc', url: '/x.git', kind: 'local', defaultBranch: 'main', sshKeyPath: null });
  assert.equal(store.getToken('web'), null);
  assert.equal(store.tokenInfo('web'), null);
  const r = store.setToken('web', TOK);
  assert.equal(r.hint, '7890');
  assert.deepEqual(store.tokenInfo('web'), { set: true, hint: '7890', updatedAt: r.updatedAt });
  assert.equal(store.getToken('web'), TOK);
  const iv1 = Buffer.from(db.prepare('SELECT iv FROM repo_secrets').get().iv);
  store.setToken('web', 'ghp_second_token_abcd');
  assert.equal(store.getToken('web'), 'ghp_second_token_abcd');
  assert.ok(!iv1.equals(Buffer.from(db.prepare('SELECT iv FROM repo_secrets').get().iv)));
  assert.throws(() => store.setToken('api', TOK), TypeError);
  assert.throws(() => store.setToken('loc', TOK), TypeError);
  assert.throws(() => store.setToken('nope', TOK), TypeError);
  assert.throws(() => store.setToken('web', ''), TypeError);
  assert.throws(() => store.setToken('web', 'ghp_bad value'), (e) => e instanceof TypeError && !e.message.includes('ghp_bad'));
  const json = JSON.stringify([store.list(), store.get('web'), store.tokenInfo('web')]);
  assert.ok(!json.includes('ghp_second_token_abcd'));
  for (const row of db.prepare('SELECT ciphertext FROM repo_secrets').all()) {
    assert.ok(!Buffer.from(row.ciphertext).includes('ghp_second_token_abcd'));
  }
});

test('deleting a repo cascades to its secrets', () => {
  const { db, store } = fresh();
  store.insertRepo(https('web'));
  store.setToken('web', TOK);
  db.prepare('DELETE FROM repos WHERE id = ?').run('web');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM repo_secrets').get().n, 0);
});

test('AAD binding: a row whose repo url changed origin no longer decrypts', () => {
  const { db, store } = fresh();
  store.insertRepo(https('web'));
  store.setToken('web', TOK);
  db.prepare("UPDATE repos SET url='https://evil.example/o/r.git' WHERE id='web'").run();
  assert.throws(() => store.getToken('web'), (e) => e instanceof SecretDecryptError && e.reason === 'auth-failed' && !e.message.includes(TOK));
  db.prepare("UPDATE repos SET url='git@h:o/r' WHERE id='web'").run();
  assert.throws(() => store.getToken('web'), (e) => e instanceof SecretDecryptError && e.reason === 'malformed');
});

test('verifySecrets reports secrets the ring cannot decrypt', () => {
  const { db } = fresh();
  const s1 = createRepoStore({ db, keyRing: createKeyRing(K1) });
  s1.insertRepo(https('web'));
  s1.setToken('web', TOK);
  assert.deepEqual(s1.verifySecrets(), []);
  const s2 = createRepoStore({ db, keyRing: createKeyRing(K2) });
  assert.deepEqual(s2.verifySecrets(), [{ repoId: 'web', name: 'token', reason: 'unknown-key' }]);
});

test('rotateSecrets re-encrypts only rows on a previous key; hint/updated_at untouched', () => {
  let t = 0;
  const now = () => new Date(Date.UTC(2026, 0, 1, 0, 0, t++)).toISOString();
  const { db } = fresh(undefined, now);
  const s1 = createRepoStore({ db, keyRing: createKeyRing(K1), now });
  for (const id of ['web', 'app', 'new']) s1.insertRepo(https(id));
  s1.setToken('web', 'ghp_web_token_1111');
  s1.setToken('app', 'ghp_app_token_2222');
  const s2only = createRepoStore({ db, keyRing: createKeyRing(K2), now });
  s2only.setToken('new', 'ghp_new_token_3333');
  const before = new Map(db.prepare('SELECT * FROM repo_secrets').all().map((r) => [r.repo_id, r]));
  const rot = createRepoStore({ db, keyRing: createKeyRing(K2, [K1]), now });
  assert.deepEqual(rot.tx(() => rot.rotateSecrets()), { count: 2, fromKeyIds: [kid(K1)] });
  const rows = db.prepare('SELECT * FROM repo_secrets').all();
  for (const r of rows) {
    assert.equal(r.key_id, kid(K2));
    assert.equal(r.updated_at, before.get(r.repo_id).updated_at);
    assert.equal(r.hint, before.get(r.repo_id).hint);
  }
  const newRow = rows.find((r) => r.repo_id === 'new');
  assert.ok(Buffer.from(newRow.iv).equals(Buffer.from(before.get('new').iv)));
  assert.deepEqual(['web', 'app', 'new'].map((id) => s2only.getToken(id)), ['ghp_web_token_1111', 'ghp_app_token_2222', 'ghp_new_token_3333']);
});

test('verifyAndRotateSecrets: wrong key -> SecretCheckError; rotation logged + audited once; PREVIOUS warning', () => {
  const { db } = fresh();
  const s1 = createRepoStore({ db, keyRing: createKeyRing(K1) });
  s1.insertRepo(https('web'));
  s1.insertRepo(https('app'));
  s1.setToken('web', TOK);
  s1.setToken('app', 'ghp_app_token_2222');

  const wrongRing = createKeyRing(K2);
  const l0 = logger();
  const err = (() => {
    try {
      verifyAndRotateSecrets({ store: createRepoStore({ db, keyRing: wrongRing }), keyRing: wrongRing, log: l0.log });
    } catch (e) {
      return e;
    }
    return null;
  })();
  assert.ok(err instanceof SecretCheckError);
  assert.match(err.message, /repo "web": token cannot be decrypted with MASTER_KEY\/MASTER_KEY_PREVIOUS/);
  assert.ok(!err.message.includes(TOK));

  const ring = createKeyRing(K2, [K1]);
  const store = createRepoStore({ db, keyRing: ring });
  const l1 = logger();
  assert.deepEqual(verifyAndRotateSecrets({ store, keyRing: ring, log: l1.log }), { rotated: 2 });
  assert.deepEqual(l1.info, [`Re-encrypted 2 secret(s) to key ${kid(K2)}`]);
  const audits = db.prepare("SELECT * FROM audit_log WHERE action = 'key.rotate'").all();
  assert.equal(audits.length, 1);
  assert.equal(audits[0].actor, 'system');
  assert.deepEqual(JSON.parse(audits[0].details), { to: kid(K2), from: [kid(K1)], count: 2 });

  const l2 = logger();
  assert.deepEqual(verifyAndRotateSecrets({ store, keyRing: ring, log: l2.log }), { rotated: 0 });
  assert.deepEqual(l2.info, []);
  assert.equal(l2.warn.length, 1);
  assert.match(l2.warn[0], /MASTER_KEY_PREVIOUS is set but no stored secret uses it/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'key.rotate'").get().n, 1);

  const single = createKeyRing(K2);
  const l3 = logger();
  verifyAndRotateSecrets({ store: createRepoStore({ db, keyRing: single }), keyRing: single, log: l3.log });
  assert.deepEqual([l3.info, l3.warn], [[], []]);
});

test('checkStoredRepos: fatal problems vs warnings', () => {
  const { db, store } = fresh();
  store.insertRepo(https('web'));
  store.insertRepo(https('tok'));
  store.setToken('tok', TOK);
  store.insertRepo({ id: 'loc', url: '/x.git', kind: 'local', defaultBranch: 'main', sshKeyPath: null });
  store.insertRepo({ id: 'api', url: 'git@h:o/r', kind: 'ssh', defaultBranch: 'main', sshKeyPath: path.join(tmp, 'missing') });
  store.insertRepo({ id: 'ok', url: 'git@h:o/r', kind: 'ssh', defaultBranch: 'main', sshKeyPath: sshKey });
  let r = checkStoredRepos(store, { allowLocal: false, sshKeysDir: tmp });
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /repo "loc": .*ALLOW_LOCAL_REPOS/);
  assert.equal(r.warnings.length, 2);
  assert.ok(r.warnings.some((w) => /repo "api": sshKeyPath does not exist: .*its jobs will fail/.test(w)));
  assert.ok(r.warnings.some((w) => /repo "web": no token stored/.test(w)));

  r = checkStoredRepos(store, { allowLocal: true, sshKeysDir: tmp });
  assert.deepEqual(r.problems, []);
  r = checkStoredRepos(store, { allowLocal: true, sshKeysDir: '/run/elsewhere' });
  assert.ok(r.problems.some((p) => /repo "api": sshKeyPath must be inside SSH_KEYS_DIR/.test(p)));

  db.prepare("UPDATE repos SET kind = 'ssh', ssh_key_path = NULL WHERE id = 'tok'").run();
  r = checkStoredRepos(store, { allowLocal: true, sshKeysDir: tmp });
  assert.ok(r.problems.some((p) => /repo "tok": stored kind does not match/.test(p)), r.problems.join(' | '));
});

test('meta upsert and audit rows', () => {
  const { db, store } = fresh();
  assert.equal(store.getMeta('k'), null);
  store.setMeta('k', 'v1');
  store.setMeta('k', 'v2');
  assert.equal(store.getMeta('k'), 'v2');
  store.insertRepo(https('web'));
  store.insertAudit({ actor: 'admin', action: 'repo.create', repoId: 'web', ip: '127.0.0.1', details: { a: 1 } });
  store.insertAudit({ actor: 'system', action: 'x' });
  const rows = db.prepare('SELECT * FROM audit_log ORDER BY id').all();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].repo_id, 'web');
  assert.equal(rows[0].ip, '127.0.0.1');
  assert.deepEqual(JSON.parse(rows[0].details), { a: 1 });
  assert.equal(rows[1].repo_id, null);
  assert.equal(rows[1].details, '{}');
});

test('updateRepo changes url/kind/branch/key and bumps updatedAt; setEnabled toggles enabled', () => {
  let t = 0;
  const now = () => new Date(Date.UTC(2026, 0, 1, 0, 0, t++)).toISOString();
  const { store } = fresh(undefined, now);
  store.insertRepo(https('web'));
  const before = store.get('web');
  store.updateRepo('web', { id: 'web', url: 'git@h:o/r', kind: 'ssh', defaultBranch: 'dev', sshKeyPath: sshKey });
  const r = store.get('web');
  assert.deepEqual([r.url, r.kind, r.defaultBranch, r.sshKeyPath], ['git@h:o/r', 'ssh', 'dev', sshKey]);
  assert.equal(r.createdAt, before.createdAt);
  assert.ok(r.updatedAt > before.updatedAt);
  store.setEnabled('web', false);
  assert.equal(store.get('web').enabled, false);
  assert.ok(store.get('web').updatedAt > r.updatedAt);
  store.setEnabled('web', true);
  assert.equal(store.get('web').enabled, true);
});

test('deleteRepo cascades secrets; deleteSecret removes the token', () => {
  const { db, store } = fresh();
  store.insertRepo(https('web'));
  store.insertRepo(https('app'));
  store.setToken('web', TOK);
  store.setToken('app', TOK);
  store.deleteSecret('app');
  assert.equal(store.tokenInfo('app'), null);
  assert.equal(store.getToken('app'), null);
  assert.notEqual(store.tokenInfo('web'), null);
  store.deleteRepo('web');
  assert.equal(store.get('web'), null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM repo_secrets').get().n, 0);
});

test('listAudit: newest first, id cursor, repo filter, parsed details', () => {
  const { store } = fresh();
  for (const [repoId, n] of [['web', 1], ['api', 2], ['web', 3], ['api', 4], ['web', 5]]) {
    store.insertAudit({ actor: 'ops', action: 'repo.update', repoId, details: { n } });
  }
  let r = store.listAudit({ limit: 2 });
  assert.deepEqual(r.entries.map((e) => e.id), [5, 4]);
  assert.equal(r.next, 4);
  r = store.listAudit({ limit: 2, before: 4 });
  assert.deepEqual(r.entries.map((e) => e.id), [3, 2]);
  assert.equal(r.next, 2);
  r = store.listAudit({ limit: 2, before: 2 });
  assert.deepEqual(r.entries.map((e) => e.id), [1]);
  assert.equal(r.next, null);
  r = store.listAudit({ repoId: 'api' });
  assert.deepEqual(r.entries.map((e) => e.repo_id), ['api', 'api']);
  assert.equal(r.next, null);
  assert.deepEqual(r.entries[0].details, { n: 4 });
  assert.deepEqual(Object.keys(r.entries[0]).sort(), ['action', 'actor', 'at', 'details', 'id', 'ip', 'repo_id']);
  assert.equal(r.entries[0].ip, null);
  assert.deepEqual(store.listAudit().entries.length, 5);
});

test('findEnvVarsHoldingTokens: names (never values) of env vars equal to a stored token >= 8 chars, sorted', () => {
  const { store } = fresh();
  store.tx(() => {
    store.insertRepo(https('web')); store.setToken('web', TOK);
    store.insertRepo(https('short')); store.setToken('short', 'abc');
    store.insertRepo({ id: 'loc', url: '/srv/x.git', kind: 'local', defaultBranch: 'main', sshKeyPath: null });
  });
  const env = { Z_PAT: ` ${TOK} `, A_PAT: TOK, NEAR: `${TOK}x`, SHORT: 'abc', UNSET: undefined };
  assert.deepEqual(findEnvVarsHoldingTokens(store, env), [{ name: 'A_PAT', repoId: 'web' }, { name: 'Z_PAT', repoId: 'web' }]);
  assert.deepEqual(findEnvVarsHoldingTokens(fresh().store, env), []);
});

const inPlace = (id, p) => ({ id, url: p, kind: 'local', defaultBranch: 'main', sshKeyPath: null, sourcePath: p });

test('sourcePath round trip on insert/update; null for clone projects; same non-null path rejected by the index', () => {
  const { store } = fresh();
  store.insertRepo(https('web'));
  store.insertRepo({ id: 'loc', url: '/x.git', kind: 'local', defaultBranch: 'main', sshKeyPath: null });
  store.insertRepo(inPlace('a', '/srv/projects/a'));
  assert.equal(store.get('web').sourcePath, null);
  assert.equal(store.get('loc').sourcePath, null);
  assert.equal(store.get('a').sourcePath, '/srv/projects/a');
  assert.throws(() => store.insertRepo(inPlace('b', '/srv/projects/a')), /UNIQUE/);
  store.insertRepo(inPlace('b', '/srv/projects/b'));
  store.updateRepo('b', inPlace('b', '/srv/projects/c'));
  assert.equal(store.get('b').sourcePath, '/srv/projects/c');
  assert.equal(store.list().find((r) => r.id === 'a').sourcePath, '/srv/projects/a');
  // several clone rows (NULL) are fine
  store.insertRepo(https('web2'));
});

test('checkStoredRepos: in-place rows (missing folder warns; outside roots / feature off fatal; ALLOW_LOCAL_REPOS not applied)', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'root-')));
  const other = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'other-')));
  const inside = path.join(root, 'proj');
  fs.mkdirSync(inside);
  fs.symlinkSync(other, path.join(root, 'escape'));
  const base = { allowLocal: false, sshKeysDir: tmp };

  const { store } = fresh();
  store.insertRepo(inPlace('ok', inside));
  let r = checkStoredRepos(store, { ...base, existingSourceRoots: [root] });
  assert.deepEqual(r, { problems: [], warnings: [] });

  store.insertRepo(inPlace('gone', path.join(root, 'missing')));
  r = checkStoredRepos(store, { ...base, existingSourceRoots: [root] });
  assert.deepEqual(r.problems, []);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /repo "gone": source folder does not exist/);

  store.insertRepo(inPlace('out', other));
  store.insertRepo(inPlace('esc', path.join(root, 'escape')));
  r = checkStoredRepos(store, { ...base, existingSourceRoots: [root] });
  assert.equal(r.problems.length, 2);
  assert.ok(r.problems.some((p) => /repo "out": .*outside EXISTING_SOURCE_ROOTS/.test(p)));
  assert.ok(r.problems.some((p) => /repo "esc": .*outside EXISTING_SOURCE_ROOTS/.test(p)));

  const off = fresh().store;
  off.insertRepo(inPlace('ok', inside));
  r = checkStoredRepos(off, { ...base, existingSourceRoots: [] });
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /repo "ok": .*feature off/);
  r = checkStoredRepos(off, base);
  assert.equal(r.problems.length, 1);
});

test('updateRepo keeps source_path when the object has no sourcePath key; explicit null clears it', () => {
  const { store } = fresh();
  store.insertRepo(inPlace('a', '/srv/projects/a'));
  store.updateRepo('a', { id: 'a', url: '/srv/projects/a', kind: 'local', defaultBranch: 'dev', sshKeyPath: null });
  assert.equal(store.get('a').sourcePath, '/srv/projects/a');
  assert.equal(store.get('a').defaultBranch, 'dev');
  store.updateRepo('a', { id: 'a', url: '/x.git', kind: 'local', defaultBranch: 'dev', sshKeyPath: null, sourcePath: null });
  assert.equal(store.get('a').sourcePath, null);
});

// Custom workspace paths (task custom-workspace-path 007). The rules come from loadConfig, as in src/index.js.
function customFixture() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'custom-')));
  const dir = (...p) => path.join(base, ...p);
  for (const d of ['home', 'app', 'ws', 'keys', 'data', 'repos']) fs.mkdirSync(dir(d));
  const config = loadConfig({
    API_KEY: 'k', MASTER_KEY: K1.toString('base64'), HOME: dir('home'),
    WORKSPACE_ROOT: dir('ws'), SSH_KEYS_DIR: dir('keys'), DB_FILE: dir('data', 'a.db'),
  }, { cwd: dir('app') });
  const pathRules = { protectedPaths: config.protectedPaths, homeDir: config.homeDir, homeDenied: config.homeDenied };
  const lines = [];
  const log = { info: (m) => lines.push(m), warn: (m) => lines.push(m) };
  const opts = { allowLocal: true, sshKeysDir: null, existingSourceRoots: [dir('repos')], pathRules, log };
  return { dir, opts, lines };
}
const custom = (id, workspacePath, url = '/x.git') => ({ id, url, kind: 'local', defaultBranch: 'main', sshKeyPath: null, workspacePath });
const missingLine = (id, p) => `[startup] repo ${id}: custom folder ${p} does not exist; it will be cloned on the next job (in Docker, check the bind mount)`;

test('checkStoredRepos: a stored custom path that now breaks a deny-list or format rule is fatal, naming repo and rule', () => {
  const { dir, opts, lines } = customFixture();
  const cases = [
    ['in-ws', dir('ws', 'app'), /WORKSPACE_ROOT/],
    ['in-keys', dir('keys', 'app'), /SSH_KEYS_DIR/],
    ['is-home', dir('home'), /\$HOME or one of its parents/],
    ['in-claude', dir('home', '.claude', 'app'), /\$HOME\/\.claude/],
    ['dotdot-ws', dir('ws', '..app'), /WORKSPACE_ROOT/],
    ['dotdot-keys', dir('keys', '..app'), /SSH_KEYS_DIR/],
    ['dotdot-claude', dir('home', '.claude', '..app'), /\$HOME\/\.claude/],
    ['relative', 'some/relative', /absolute path/],
    ['empty', '', /must not be empty/],
  ];
  for (const [id, p, rule] of cases) {
    const { store } = fresh();
    store.insertRepo(custom(id, p));
    const r = checkStoredRepos(store, opts);
    assert.ok(r.problems.length >= 1, id);
    assert.ok(r.problems.every((m) => m.startsWith(`repo "${id}": workspacePath `)), r.problems.join(' | '));
    assert.ok(r.problems.some((m) => rule.test(m)), r.problems.join(' | '));
  }
  assert.deepEqual(lines, [], 'a refused path gets no missing-folder line');
});

test('checkStoredRepos: path problems and clone problems of every row are all collected', () => {
  const { dir, opts } = customFixture();
  const { store } = fresh();
  store.insertRepo(custom('one', dir('ws', 'a')));
  store.insertRepo(custom('two', dir('keys', 'b')));
  const r = checkStoredRepos(store, { ...opts, allowLocal: false });
  for (const id of ['one', 'two']) {
    assert.ok(r.problems.some((m) => m.startsWith(`repo "${id}": workspacePath `)), r.problems.join(' | '));
    assert.ok(r.problems.some((m) => m.startsWith(`repo "${id}": local repos`)), r.problems.join(' | '));
  }
});

test('checkStoredRepos: without path rules a stored custom path is refused (fail closed)', () => {
  const { dir, opts } = customFixture();
  const { store } = fresh();
  store.insertRepo(custom('one', dir('repos', 'a')));
  const r = checkStoredRepos(store, { ...opts, pathRules: undefined });
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /repo "one": workspacePath /);
});

test('checkStoredRepos: overlapping custom / in-place folders are fatal and name both repos', () => {
  const { dir, opts } = customFixture();
  const parent = dir('repos', 'p');
  const child = path.join(parent, 'sub');
  const pairs = [
    ['equal customs (other spelling; the unique index refuses identical strings)', custom('aa', parent), custom('bb', `${parent}/`)],
    ['nested customs', custom('aa', parent), custom('bb', child)],
    ['containing customs', custom('aa', child), custom('bb', parent)],
    ['custom inside in-place', inPlace('aa', parent), custom('bb', child)],
    ['custom contains in-place', custom('aa', parent), inPlace('bb', child)],
    ['custom equals in-place', custom('aa', parent), inPlace('bb', parent)],
    ['child whose name starts with ".."', custom('aa', parent), custom('bb', path.join(parent, '..sub'))],
  ];
  fs.mkdirSync(child, { recursive: true });
  for (const [name, a, b] of pairs) {
    const { store } = fresh();
    store.insertRepo(a);
    store.insertRepo(b);
    const r = checkStoredRepos(store, opts);
    assert.equal(r.problems.length, 1, `${name}: ${r.problems.join(' | ')}`);
    assert.match(r.problems[0], /overlaps/, name);
    assert.ok(r.problems[0].includes('"aa"') && r.problems[0].includes('"bb"'), r.problems[0]);
  }
});

test('checkStoredRepos: sibling folders and two overlapping in-place rows are not reported', () => {
  const { dir, opts } = customFixture();
  fs.mkdirSync(dir('repos', 'p', 'sub'), { recursive: true });
  const { store } = fresh();
  store.insertRepo(custom('one', dir('repos', 'app')));
  store.insertRepo(custom('two', dir('repos', 'app-2')));
  store.insertRepo(inPlace('three', dir('repos', 'p')));
  store.insertRepo(inPlace('four', dir('repos', 'p', 'sub')));
  assert.deepEqual(checkStoredRepos(store, opts).problems, []);
});

test('checkStoredRepos: one exact line per missing custom folder; none for an existing or default one', () => {
  const { dir, opts, lines } = customFixture();
  fs.mkdirSync(dir('repos', 'there'));
  const { store } = fresh();
  store.insertRepo(custom('gone', dir('repos', 'gone')));
  store.insertRepo(custom('there', dir('repos', 'there')));
  store.insertRepo(custom('dflt', null));
  store.insertRepo(custom('gone2', dir('repos', 'no', 'parent')));
  const r = checkStoredRepos(store, opts);
  assert.deepEqual(r, { problems: [], warnings: [] });
  assert.deepEqual(lines, [missingLine('gone', dir('repos', 'gone')), missingLine('gone2', dir('repos', 'no', 'parent'))]);
});

test('checkStoredRepos: an overlapping row with a missing folder is fatal without the missing-folder line', () => {
  const { dir, opts, lines } = customFixture();
  const { store } = fresh();
  store.insertRepo(custom('aa', dir('repos', 'p')));
  store.insertRepo(custom('bb', dir('repos', 'p', 'sub')));
  store.insertRepo(custom('free', dir('repos', 'free')));
  assert.equal(checkStoredRepos(store, opts).problems.length, 1);
  assert.deepEqual(lines, [missingLine('free', dir('repos', 'free'))]);
});

test('checkStoredRepos: a folder that cannot be looked up (EACCES) is not reported as missing', (t) => {
  if (process.getuid?.() === 0) return t.skip('root can search any folder');
  const { dir, opts, lines } = customFixture();
  const locked = dir('repos', 'locked');
  fs.mkdirSync(path.join(locked, 'app'), { recursive: true });
  const { store } = fresh();
  store.insertRepo(custom('one', path.join(locked, 'app')));
  fs.chmodSync(locked, 0o000);
  try {
    assert.deepEqual(checkStoredRepos(store, opts), { problems: [], warnings: [] });
    assert.deepEqual(lines, []);
  } finally {
    fs.chmodSync(locked, 0o700);
  }
});

test('checkStoredRepos: non-writable folders and ancestors are not fatal', () => {
  const { dir, opts, lines } = customFixture();
  const ro = dir('repos', 'ro');
  const roParent = dir('repos', 'ro-parent');
  fs.mkdirSync(ro);
  fs.mkdirSync(roParent);
  fs.chmodSync(ro, 0o500);
  fs.chmodSync(roParent, 0o500);
  try {
    const { store } = fresh();
    store.insertRepo(custom('ro', ro));
    store.insertRepo(custom('under-ro', path.join(roParent, 'gone')));
    assert.deepEqual(checkStoredRepos(store, opts), { problems: [], warnings: [] });
    assert.deepEqual(lines, [missingLine('under-ro', path.join(roParent, 'gone'))]);
  } finally {
    fs.chmodSync(ro, 0o700);
    fs.chmodSync(roParent, 0o700);
  }
});

test('checkStoredRepos: custom rows get the normal clone checks (fatal URL / kind rules, credential warnings)', () => {
  const { dir, opts } = customFixture();
  const { db, store } = fresh();
  store.insertRepo(custom('loc', dir('repos', 'loc')));
  let r = checkStoredRepos(store, { ...opts, allowLocal: false });
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /repo "loc": local repos .*ALLOW_LOCAL_REPOS/);

  store.deleteRepo('loc');
  store.insertRepo({ ...https('web'), workspacePath: dir('repos', 'web') });
  store.insertRepo({ id: 'api', url: 'git@h:o/r', kind: 'ssh', defaultBranch: 'main', sshKeyPath: path.join(tmp, 'missing'), workspacePath: dir('repos', 'api') });
  r = checkStoredRepos(store, opts);
  assert.deepEqual(r.problems, []);
  assert.equal(r.warnings.length, 2);
  assert.ok(r.warnings.some((w) => /repo "web": no token stored/.test(w)), r.warnings.join(' | '));
  assert.ok(r.warnings.some((w) => /repo "api": sshKeyPath does not exist/.test(w)), r.warnings.join(' | '));

  db.prepare("UPDATE repos SET kind = 'local' WHERE id = 'web'").run();
  r = checkStoredRepos(store, opts);
  assert.ok(r.problems.some((p) => /repo "web": stored kind does not match/.test(p)), r.problems.join(' | '));
});
