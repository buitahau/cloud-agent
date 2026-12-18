// Covers: repoRegistry builds one GitSync per stored repo, reads tokens lazily from the store (never holds
// them), and passes the secret env names through; the admin mutations (create/update/setEnabled/setToken/
// remove) with their rules, atomicity, audit rows and log lines, and the status() auth fields.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { createRepoRegistry, RepoMutationError } from '../src/repoRegistry.js';
import { createJobStore, STATUS } from '../src/jobStore.js';
import { openDb, closeDb } from '../src/db.js';
import { migrate } from '../src/db/migrations.js';
import { createKeyRing } from '../src/secrets.js';
import { createRepoStore, checkStoredRepos } from '../src/repoStore.js';
import { createGitSync } from '../src/gitSync.js';
import { runProcess } from '../src/lib/processRunner.js';
import { createGitFixture } from '../test-support/gitFixture.js';
import { createRequestStore } from '../src/requestStore.js';

const ROOT = '/tmp/cloud-agent-registry-test';
const REC = { id: 'a', url: 'https://h/o/r.git', kind: 'https', defaultBranch: 'main', sshKeyPath: null, enabled: true, createdAt: 'x', updatedAt: 'x' };

function stubFactory() {
  const seen = [];
  const factory = (o) => { seen.push(o); return { sync: async () => ({ commit: 'abc' }) }; };
  return { seen, factory };
}

test('createRepoRegistry: one GitSync per record, lazy getToken, secretEnvNames forwarded (default [])', () => {
  const tokens = { a: 't' };
  const store = { list: () => [REC], getToken: (id) => tokens[id] };
  const a = stubFactory();
  const reg = createRepoRegistry({ repoStore: store, workspaceRoot: ROOT, gitTimeoutMs: 1000, secretEnvNames: ['MY_PAT'], gitSyncFactory: a.factory });
  assert.equal(a.seen.length, 1);
  assert.deepEqual(a.seen[0].secretEnvNames, ['MY_PAT']);
  assert.equal(a.seen[0].token, undefined);
  assert.equal(a.seen[0].workspaceDir, path.join(ROOT, 'a'));
  assert.equal(a.seen[0].timeoutMs, 1000);
  assert.equal(a.seen[0].getToken(), 't');
  tokens.a = 't2';
  assert.equal(a.seen[0].getToken(), 't2');

  assert.equal(reg.get('a').workspaceDir, path.join(ROOT, 'a'));
  assert.equal(reg.get('a').config.workspaceDir, path.join(ROOT, 'a'));
  assert.deepEqual(reg.ids(), ['a']);
  assert.equal(reg.has('a'), true);
  const item = reg.list()[0];
  assert.equal('token' in item, false);
  assert.equal('tokenEnv' in item, false);
  assert.equal(item.kind, 'https');
  assert.equal(item.enabled, true);
  assert.ok(!JSON.stringify(reg.list()).includes('t2'));

  const b = stubFactory();
  createRepoRegistry({ repoStore: store, workspaceRoot: ROOT, gitTimeoutMs: 1000, gitSyncFactory: b.factory });
  assert.deepEqual(b.seen[0].secretEnvNames, []);
});

test('createRepoRegistry with a real store: a token set after construction is picked up', () => {
  const db = openDb(':memory:');
  after(() => closeDb(db));
  migrate(db);
  const store = createRepoStore({ db, keyRing: createKeyRing(crypto.randomBytes(32)) });
  store.insertRepo({ id: 'a', url: 'https://h/o/r.git', kind: 'https', defaultBranch: 'main', sshKeyPath: null });
  const s = stubFactory();
  createRepoRegistry({ repoStore: store, workspaceRoot: ROOT, gitTimeoutMs: 1000, gitSyncFactory: s.factory });
  assert.equal(s.seen[0].getToken(), null);
  store.setToken('a', 'tok-2-abcdef');
  assert.equal(s.seen[0].getToken(), 'tok-2-abcdef');
});

// ---- mutations ----

const CTX = { actor: 'ops', ip: '10.0.0.1' };
const TOK = 'ghp_registry_abcdef';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const keyFile = path.join(tmp, 'id_x');
fs.writeFileSync(keyFile, 'key');
const NO_WORKER = { stats: () => ({ running: [] }), queueLength: () => 0 };

function fixture({ allowLocal = true } = {}) {
  const db = openDb(':memory:');
  after(() => closeDb(db));
  migrate(db);
  const store = createRepoStore({ db, keyRing: createKeyRing(crypto.randomBytes(32)) });
  const jobs = createJobStore();
  const workspaceRoot = fs.mkdtempSync(path.join(tmp, 'ws-'));
  const s = stubFactory();
  const lines = { info: [], error: [] };
  const log = { info: (m) => lines.info.push(m), error: (m) => lines.error.push(m) };
  const reg = createRepoRegistry({
    repoStore: store, jobs, workspaceRoot, gitTimeoutMs: 1000, gitSyncFactory: s.factory, allowLocal, sshKeysDir: tmp, log,
  });
  const audits = () => db.prepare('SELECT * FROM audit_log ORDER BY id').all().map((r) => ({ ...r, details: JSON.parse(r.details) }));
  const secretCount = () => db.prepare('SELECT COUNT(*) AS n FROM repo_secrets').get().n;
  return { db, store, jobs, workspaceRoot, seen: s.seen, lines, reg, audits, secretCount };
}

/** @returns {RepoMutationError} */
function mutErr(fn, status, re) {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof RepoMutationError, `expected RepoMutationError, got ${e}`);
    assert.equal(e.status, status, e.message);
    if (re) assert.match(e.message, re);
    return e;
  }
  assert.fail('expected a RepoMutationError');
}

const WEB = { id: 'web', url: 'https://github.com/o/r.git' };

test('create: https needs a token; token stored encrypted, audited and logged without its value', () => {
  const f = fixture();
  mutErr(() => f.reg.create(WEB, CTX), 400, /need a token/);
  assert.equal(f.reg.has('web'), false);
  const n = f.seen.length;
  const cfg = f.reg.create({ ...WEB, token: TOK }, CTX);
  assert.equal(cfg.id, 'web');
  assert.equal(cfg.kind, 'https');
  assert.equal(f.reg.has('web'), true);
  assert.equal(f.seen.length, n + 1);
  assert.equal(f.seen.at(-1).getToken(), TOK);
  const [a] = f.audits();
  assert.equal(a.action, 'repo.create');
  assert.equal(a.actor, 'ops');
  assert.equal(a.ip, '10.0.0.1');
  assert.equal(a.repo_id, 'web');
  assert.equal(a.details.token, 'set …cdef');
  assert.ok(!JSON.stringify(f.db.prepare('SELECT * FROM audit_log').all()).includes(TOK));
  assert.ok(!f.lines.info.join('\n').includes(TOK));
  assert.ok(f.lines.info.some((l) => /^\[audit\] ops \(10\.0\.0\.1\) repo\.create web /.test(l)), f.lines.info.join('\n'));
});

test('create errors: duplicate, bad id, local disabled, token on local, unknown field, key outside SSH_KEYS_DIR', () => {
  const f = fixture();
  f.reg.create({ id: 'loc', url: '/x/a.git' }, CTX);
  mutErr(() => f.reg.create({ id: 'loc', url: '/x/a.git' }, CTX), 409, /already exists/);
  const e = mutErr(() => f.reg.create({ id: 'Bad!', url: '/x/a.git' }, CTX), 400);
  assert.ok(Array.isArray(e.problems));
  mutErr(() => fixture({ allowLocal: false }).reg.create({ id: 'l2', url: '/x/a.git' }, CTX), 400, /ALLOW_LOCAL_REPOS/);
  mutErr(() => f.reg.create({ id: 'l3', url: '/x/a.git', token: TOK }, CTX), 400, /only applies to https/);
  mutErr(() => f.reg.create({ id: 'l4', url: '/x/a.git', enabled: true }, CTX), 400, /unknown field: enabled/);
  mutErr(() => f.reg.create({ id: 's1', url: 'git@github.com:o/r.git', sshKeyPath: '/etc/passwd' }, CTX), 400, /SSH_KEYS_DIR/);
  mutErr(() => f.reg.create([], CTX), 400, /JSON object/);
  assert.equal(f.audits().length, 1);
});

test('create is atomic: an audit failure rolls back the repo and its token', () => {
  const f = fixture();
  f.store.insertAudit = () => { throw new Error('boom'); };
  assert.throws(() => f.reg.create({ id: 'x', url: 'https://github.com/o/x.git', token: TOK }, CTX), /boom/);
  assert.equal(f.store.get('x'), null);
  assert.equal(f.reg.has('x'), false);
  assert.equal(f.secretCount(), 0);
});

test('update defaultBranch: entry swapped, old snapshot untouched, audited diff; identical patch is a no-op', () => {
  const f = fixture();
  f.reg.create({ ...WEB, token: TOK }, CTX);
  const old = f.reg.get('web');
  const cfg = f.reg.update('web', { defaultBranch: 'dev' }, CTX);
  assert.equal(old.config.defaultBranch, 'main');
  assert.notEqual(f.reg.get('web'), old);
  assert.equal(cfg.defaultBranch, 'dev');
  assert.equal(f.reg.get('web').config.defaultBranch, 'dev');
  assert.deepEqual(f.audits().at(-1).details, { defaultBranch: { from: 'main', to: 'dev' } });
  assert.equal(f.store.getToken('web'), TOK);
  const n = f.audits().length;
  f.reg.update('web', { defaultBranch: 'dev' }, CTX);
  assert.equal(f.audits().length, n);
  mutErr(() => f.reg.update('web', {}, CTX), 400, /nothing to update/);
  mutErr(() => f.reg.update('web', { id: 'x' }, CTX), 400, /unknown field/);
  mutErr(() => f.reg.update('nope', { defaultBranch: 'x' }, CTX), 404);
});

test('update url: same remote keeps the workspace; a different remote wipes it', () => {
  const f = fixture();
  f.reg.create({ id: 'loc', url: '/x/a.git' }, CTX);
  const ws = path.join(f.workspaceRoot, 'loc');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, 'marker'), 'x');
  f.reg.update('loc', { url: '/x/a' }, CTX);
  assert.ok(fs.existsSync(path.join(ws, 'marker')));
  assert.equal(f.audits().at(-1).details.workspace, undefined);
  assert.deepEqual(f.audits().at(-1).details.url, { from: '/x/a.git', to: '/x/a' });
  f.reg.update('loc', { url: '/x/b.git' }, CTX);
  assert.equal(fs.existsSync(ws), false);
  assert.equal(f.audits().at(-1).details.workspace, 'wiped');
  assert.equal(f.reg.get('loc').config.url, '/x/b.git');
});

test('update url to another host needs a token in the same patch; same host keeps the token', () => {
  const f = fixture();
  f.reg.create({ ...WEB, token: TOK }, CTX);
  const n = f.audits().length;
  mutErr(() => f.reg.update('web', { url: 'https://gitlab.com/o/r.git' }, CTX), 400, /token is required/);
  assert.equal(f.store.get('web').url, WEB.url);
  assert.notEqual(f.store.tokenInfo('web'), null);
  assert.equal(f.audits().length, n);

  f.reg.update('web', { url: 'https://gitlab.com/o/r.git', token: 'ghp_newhost_9999' }, CTX);
  assert.equal(f.store.getToken('web'), 'ghp_newhost_9999');
  const d = f.audits().at(-1).details;
  assert.equal(d.token, 'set …9999');
  assert.deepEqual(d.url, { from: WEB.url, to: 'https://gitlab.com/o/r.git' });

  f.reg.update('web', { url: 'https://gitlab.com/o/r2.git' }, CTX);
  assert.equal(f.store.getToken('web'), 'ghp_newhost_9999');
  assert.equal(f.audits().at(-1).details.token, undefined);
});

test('update https -> ssh: needs sshKeyPath, drops the token, token in that patch rejected', () => {
  const f = fixture();
  f.reg.create({ ...WEB, token: TOK }, CTX);
  mutErr(() => f.reg.update('web', { url: 'git@github.com:o/r.git' }, CTX), 400, /sshKeyPath/);
  mutErr(() => f.reg.update('web', { url: 'git@github.com:o/r.git', sshKeyPath: keyFile, token: TOK }, CTX), 400, /only applies to https/);
  f.reg.update('web', { url: 'git@github.com:o/r.git', sshKeyPath: keyFile }, CTX);
  assert.equal(f.store.tokenInfo('web'), null);
  assert.equal(f.audits().at(-1).details.token, 'dropped');
  assert.deepEqual(f.reg.status('web', f.jobs, NO_WORKER).auth, { kind: 'ssh', token: null, ssh_key_path: keyFile });
  // ssh -> local clears sshKeyPath automatically
  f.reg.update('web', { url: '/x/c.git' }, CTX);
  assert.equal(f.reg.get('web').config.sshKeyPath, null);
  assert.deepEqual(f.audits().at(-1).details.sshKeyPath, { from: keyFile, to: null });
});

test('update url vs jobs: queued job allows it, a pulling job blocks it (409) but not a branch change', () => {
  const f = fixture();
  f.reg.create({ id: 'loc', url: '/x/a.git' }, CTX);
  f.jobs.create({ prompt: 'p', branch: 'main', repoId: 'loc' });
  f.reg.update('loc', { url: '/x/b.git' }, CTX);
  const j2 = f.jobs.create({ prompt: 'p', branch: 'main', repoId: 'loc' });
  f.jobs.transition(j2.id, 'pulling');
  mutErr(() => f.reg.update('loc', { url: '/x/c.git' }, CTX), 409, /running job/);
  f.reg.update('loc', { defaultBranch: 'dev' }, CTX);
  assert.equal(f.reg.get('loc').config.defaultBranch, 'dev');
  assert.equal(f.reg.get('loc').config.url, '/x/b.git');
});

test('update url vs jobs: a queued resume job blocks it (409) until it is terminal; other changes are allowed', () => {
  const f = fixture();
  f.reg.create({ id: 'loc', url: '/x/a.git' }, CTX);
  const job = f.jobs.create({ prompt: 'p', branch: 'main', repoId: 'loc', resumeOf: 'stuck-job', requestId: 1 });
  mutErr(() => f.reg.update('loc', { url: '/x/b.git' }, CTX), 409, /queued resume job/);
  mutErr(() => f.reg.remove('loc', CTX), 409, /queued/);
  f.reg.update('loc', { defaultBranch: 'dev' }, CTX);
  assert.equal(f.reg.get('loc').config.url, '/x/a.git');
  f.jobs.transition(job.id, 'failed', { error: 'x' });
  f.reg.update('loc', { url: '/x/b.git' }, CTX);
  assert.equal(f.reg.get('loc').config.url, '/x/b.git');
});

test('setEnabled: disable/enable audited, repeat is a no-op, non-boolean rejected', () => {
  const f = fixture();
  f.reg.create({ id: 'loc', url: '/x/a.git' }, CTX);
  f.reg.setEnabled('loc', false, CTX);
  assert.equal(f.reg.get('loc').config.enabled, false);
  assert.equal(f.store.get('loc').enabled, false);
  let a = f.audits().at(-1);
  assert.equal(a.action, 'repo.disable');
  assert.deepEqual(a.details, { enabled: { from: true, to: false } });
  const n = f.audits().length;
  f.reg.setEnabled('loc', false, CTX);
  assert.equal(f.audits().length, n);
  f.reg.update('loc', { enabled: true }, CTX);
  a = f.audits().at(-1);
  assert.equal(a.action, 'repo.enable');
  assert.equal(f.reg.get('loc').config.enabled, true);
  mutErr(() => f.reg.update('loc', { enabled: 'no' }, CTX), 400, /enabled/);
  mutErr(() => f.reg.setEnabled('loc', 'no', CTX), 400, /enabled/);
});

test('setToken: unknown 404, local 400, invalid 400 without the value; OK replaces and audits', () => {
  const f = fixture();
  f.reg.create({ ...WEB, token: TOK }, CTX);
  f.reg.create({ id: 'loc', url: '/x/a.git' }, CTX);
  mutErr(() => f.reg.setToken('nope', TOK, CTX), 404);
  mutErr(() => f.reg.setToken('loc', TOK, CTX), 400);
  const e = mutErr(() => f.reg.setToken('web', 'bad token', CTX), 400);
  assert.ok(!e.message.includes('bad token'));
  f.reg.setToken('web', 'ghp_replaced_wxyz', CTX);
  assert.equal(f.store.getToken('web'), 'ghp_replaced_wxyz');
  const a = f.audits().at(-1);
  assert.equal(a.action, 'token.set');
  assert.deepEqual(a.details, { token: 'set …wxyz' });
  assert.ok(!f.lines.info.join('\n').includes('ghp_replaced_wxyz'));
});

test('remove: 409 with a queued job; afterwards removes row, secrets and workspace; history kept; then 404', () => {
  const f = fixture();
  f.reg.create({ ...WEB, token: TOK }, CTX);
  const ws = path.join(f.workspaceRoot, 'web');
  fs.mkdirSync(ws, { recursive: true });
  const j = f.jobs.create({ prompt: 'p', branch: 'main', repoId: 'web' });
  mutErr(() => f.reg.remove('web', CTX), 409, /disable it and wait/);
  assert.equal(f.reg.has('web'), true);
  f.jobs.transition(j.id, 'failed', { error: 'x' });
  f.reg.remove('web', CTX);
  assert.equal(f.reg.has('web'), false);
  assert.equal(f.store.get('web'), null);
  assert.equal(f.secretCount(), 0);
  assert.equal(fs.existsSync(ws), false);
  const a = f.audits().at(-1);
  assert.equal(a.action, 'repo.delete');
  assert.equal(a.repo_id, 'web');
  assert.ok(f.jobs.get(j.id));
  mutErr(() => f.reg.remove('web', CTX), 404);
});

test('status(): enabled and auth fields; never the token', () => {
  const f = fixture();
  f.reg.create({ ...WEB, token: TOK }, CTX);
  const st = f.reg.status('web', f.jobs, NO_WORKER);
  assert.equal(st.enabled, true);
  assert.equal(st.auth.kind, 'https');
  assert.equal(st.auth.ssh_key_path, null);
  assert.equal(st.auth.token.set, true);
  assert.equal(st.auth.token.hint, 'cdef');
  assert.ok(!Number.isNaN(Date.parse(st.auth.token.updated_at)));
  assert.ok(!JSON.stringify(st).includes(TOK));
  assert.deepEqual(f.reg.listAudit({ limit: 1 }).entries.map((e) => e.action), ['repo.create']);
});

// ---- in-place projects (task 003) -------------------------------------------------------------------------------
function ipFixture() {
  const roots = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'roots-')));
  const db = openDb(':memory:');
  after(() => closeDb(db));
  migrate(db);
  const store = createRepoStore({ db, keyRing: createKeyRing(crypto.randomBytes(32)) });
  const workspaceRoot = fs.mkdtempSync(path.join(tmp, 'ws-'));
  const s = stubFactory();
  const lines = [];
  const reg = createRepoRegistry({
    repoStore: store, jobs: createJobStore(), workspaceRoot, gitTimeoutMs: 1000, gitSyncFactory: s.factory,
    allowLocal: false, existingSourceRoots: [roots], log: { info: (m) => lines.push(m), error() {} },
  });
  const dir = (...p) => { const d = path.join(roots, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
  const audits = () => db.prepare('SELECT * FROM audit_log ORDER BY id').all().map((r) => ({ ...r, details: JSON.parse(r.details) }));
  return { db, store, reg, dir, audits, lines, seen: s.seen, roots };
}

test('in-place create: stores realpath as source_path and url, kind local, main; audit has source_path; ALLOW_LOCAL_REPOS=false ok', () => {
  const f = ipFixture();
  const d = f.dir('app');
  const cfg = f.reg.create({ id: 'app', sourcePath: d }, CTX);
  assert.equal(cfg.sourcePath, d);
  assert.equal(cfg.url, d);
  assert.equal(cfg.kind, 'local');
  assert.equal(cfg.defaultBranch, 'main');
  const row = f.db.prepare('SELECT * FROM repos WHERE id = ?').get('app');
  assert.equal(row.source_path, d);
  assert.equal(row.url, d);
  assert.equal(row.kind, 'local');
  const a = f.audits().find((x) => x.action === 'repo.create');
  assert.equal(a.details.source_path, d);
  assert.ok(f.lines.some((l) => l.includes('[audit]') && l.includes('source_path')));
  assert.equal(f.seen.length, 0, 'no GitSync is created from the factory for in-place rows');
});

test('in-place create: validation problems -> 400 with problems; url+sourcePath conflict', () => {
  const f = ipFixture();
  const e = mutErr(() => f.reg.create({ id: 'app', sourcePath: '/nope/x' }, CTX), 400);
  assert.ok(e.problems.length);
  mutErr(() => f.reg.create({ id: 'app', sourcePath: f.dir('app'), url: 'https://h/o/r' }, CTX), 400, /cannot be combined/);
  assert.equal(f.reg.has('app'), false);
});

test('in-place create: overlap with another in-place project (equal, child, parent) -> 409 naming it', () => {
  const f = ipFixture();
  f.reg.create({ id: 'one', sourcePath: f.dir('a', 'b') }, CTX);
  mutErr(() => f.reg.create({ id: 'two', sourcePath: f.dir('a', 'b') }, CTX), 409, /"one"/);
  mutErr(() => f.reg.create({ id: 'two', sourcePath: f.dir('a', 'b', 'c') }, CTX), 409, /"one"/);
  mutErr(() => f.reg.create({ id: 'two', sourcePath: f.dir('a') }, CTX), 409, /"one"/);
  f.reg.create({ id: 'three', sourcePath: f.dir('a', 'sibling') }, CTX); // siblings are fine
  assert.deepEqual(f.reg.ids(), ['one', 'three']);
});

test('in-place status: source_path and in_place for in-place and clone projects', () => {
  const f = ipFixture();
  const d = f.dir('app');
  f.reg.create({ id: 'app', sourcePath: d }, CTX);
  f.store.insertRepo({ id: 'cl', url: 'https://github.com/o/r.git', kind: 'https', defaultBranch: 'main', sshKeyPath: null });
  const reg2 = createRepoRegistry({ repoStore: f.store, workspaceRoot: f.roots, gitTimeoutMs: 1000, existingSourceRoots: [f.roots], log: { info() {}, error() {} } });
  const st = reg2.status('app', createJobStore(), NO_WORKER);
  assert.equal(st.source_path, d);
  assert.equal(st.in_place, true);
  assert.equal(st.cloned, false);
  const cl = reg2.status('cl', createJobStore(), NO_WORKER);
  assert.equal(cl.source_path, null);
  assert.equal(cl.in_place, false);
});

test('in-place entry: workspaceDir is the source path and the sync is a no-write sync (task 004 AC4)', () => {
  const f = ipFixture();
  const d = f.dir('app');
  f.reg.create({ id: 'app', sourcePath: d }, CTX);
  const e = f.reg.get('app');
  assert.equal(e.workspaceDir, d);
  assert.equal(e.config.workspaceDir, d);
  assert.equal(e.gitSync.inPlace, true);
  assert.equal(f.seen.length, 0);
});

test('in-place remove never deletes the source folder', () => {
  const f = ipFixture();
  const d = f.dir('app');
  fs.writeFileSync(path.join(d, 'keep.txt'), 'x');
  f.reg.create({ id: 'app', sourcePath: d }, CTX);
  f.reg.remove('app', CTX);
  assert.equal(fs.readFileSync(path.join(d, 'keep.txt'), 'utf8'), 'x');
});

// ---- cached git info (task 005) ---------------------------------------------------------------------------------
function gitInfoFixture() {
  const f = ipFixture();
  let t = 1_000_000;
  const calls = [];
  const results = [];
  const clock = () => t;
  const readGitInfo = async (dir) => { calls.push(dir); return results.length ? results.shift() : { branch: 'main', head: 'abc1234', dirty: 0 }; };
  const errors = [];
  const reg = createRepoRegistry({
    repoStore: f.store, jobs: createJobStore(), workspaceRoot: path.join(tmp, 'ws-gi'), gitTimeoutMs: 1000,
    gitSyncFactory: stubFactory().factory, allowLocal: false, existingSourceRoots: [f.roots],
    readGitInfo, now: clock, log: { info() {}, error: (m) => errors.push(m) },
  });
  return { ...f, reg, calls, results, errors, advance: (ms) => { t += ms; } };
}
const settleMicro = () => new Promise((r) => setImmediate(r));

test('git info AC1: in-place status has git (null until first read), clone has no git field', async () => {
  const f = gitInfoFixture();
  f.reg.create({ id: 'app', sourcePath: f.dir('app') }, CTX);
  f.store.insertRepo({ id: 'clone', url: 'https://h/o/r.git', kind: 'https', defaultBranch: 'main', sshKeyPath: null });
  const reg = createRepoRegistry({
    repoStore: f.store, jobs: createJobStore(), workspaceRoot: path.join(tmp, 'ws-gi'), gitTimeoutMs: 1000,
    gitSyncFactory: stubFactory().factory, existingSourceRoots: [f.roots], readGitInfo: async () => ({ branch: 'main', head: 'abc1234', dirty: 2 }),
  });
  const first = reg.status('app', createJobStore(), NO_WORKER);
  assert.equal(first.git, null);
  assert.equal(first.git_pending, true);
  await settleMicro();
  const second = reg.status('app', createJobStore(), NO_WORKER);
  assert.deepEqual(second.git, { branch: 'main', head: 'abc1234', dirty: 2 });
  assert.equal(second.git_pending, undefined);
  assert.equal('git' in reg.status('clone', createJobStore(), NO_WORKER), false);
});

test('git info AC1: git failure or non-repo yields git: null (logged once per refresh)', async () => {
  const f = gitInfoFixture();
  f.reg.create({ id: 'app', sourcePath: f.dir('app') }, CTX);
  f.results.push(null);
  const js = createJobStore();
  f.reg.status('app', js, NO_WORKER);
  await settleMicro();
  for (let i = 0; i < 5; i++) assert.equal(f.reg.status('app', js, NO_WORKER).git, null);
  assert.equal(f.calls.length, 1);
  assert.equal(f.errors.length, 1);
});

test('git info AC2/AC4: TTL 30 s, one git read per project per window, gitInfo shares the cache', async () => {
  const f = gitInfoFixture();
  f.reg.create({ id: 'app', sourcePath: f.dir('app') }, CTX);
  const js = createJobStore();
  f.reg.status('app', js, NO_WORKER);
  f.reg.status('app', js, NO_WORKER); // in flight: still one read
  await settleMicro();
  f.advance(10_000);
  f.reg.status('app', js, NO_WORKER);
  assert.deepEqual(f.reg.gitInfo('app'), { branch: 'main', head: 'abc1234', dirty: 0 });
  await settleMicro();
  assert.equal(f.calls.length, 1);
  f.results.push({ branch: 'dev', head: 'def5678', dirty: 3 });
  f.advance(21_000); // 31 s after the read
  assert.deepEqual(f.reg.gitInfo('app'), { branch: 'main', head: 'abc1234', dirty: 0 }, 'stale value served while refreshing');
  await settleMicro();
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.reg.gitInfo('app'), { branch: 'dev', head: 'def5678', dirty: 3 });
  assert.equal(f.calls.length, 2);
  assert.equal(f.reg.gitInfo('nope'), null);
});

test('git info AC4: gitInfo is null for a clone and never reads git', async () => {
  const f = gitInfoFixture();
  f.store.insertRepo({ id: 'clone', url: 'https://h/o/r.git', kind: 'https', defaultBranch: 'main', sshKeyPath: null });
  const reg = createRepoRegistry({ repoStore: f.store, workspaceRoot: ROOT, gitTimeoutMs: 1000, gitSyncFactory: stubFactory().factory, readGitInfo: async () => { throw new Error('no'); } });
  assert.equal(reg.gitInfo('clone'), null);
});

test('git info AC3: refreshGitInfo replaces the entry without waiting for the TTL', async () => {
  const f = gitInfoFixture();
  f.reg.create({ id: 'app', sourcePath: f.dir('app') }, CTX);
  await f.reg.refreshGitInfo('app');
  assert.equal(f.reg.gitInfo('app').dirty, 0);
  f.results.push({ branch: 'main', head: 'abc1234', dirty: 5 });
  f.advance(1_000);
  await f.reg.refreshGitInfo('app');
  assert.equal(f.reg.status('app', createJobStore(), NO_WORKER).git.dirty, 5);
  assert.equal(f.calls.length, 2);
});

test('git info AC5: remove drops the cache; editing without a path change keeps it; a late read is discarded', async () => {
  const f = gitInfoFixture();
  f.reg.create({ id: 'app', sourcePath: f.dir('app') }, CTX);
  await f.reg.refreshGitInfo('app');
  f.reg.update('app', { enabled: false }, CTX); // swap() rebuilds the entry, same folder: no flicker
  assert.equal(f.reg.gitInfo('app').dirty, 0);
  f.reg.remove('app', CTX);
  assert.equal(f.reg.gitInfo('app'), null);
  f.reg.create({ id: 'app', sourcePath: f.dir('app2') }, CTX);
  assert.equal(f.reg.gitInfo('app'), null, 'a re-created project does not inherit the old entry');
});

test('git info AC3: a forced refresh during a running read chains a fresh read and the newer result wins', async () => {
  const f = gitInfoFixture();
  const gates = [];
  const out = [{ branch: 'main', head: 'a', dirty: 1 }, { branch: 'main', head: 'a', dirty: 7 }];
  const reg = createRepoRegistry({
    repoStore: f.store, jobs: createJobStore(), workspaceRoot: path.join(tmp, 'ws-gi'), gitTimeoutMs: 1000,
    gitSyncFactory: stubFactory().factory, existingSourceRoots: [f.roots],
    readGitInfo: (dir, o) => new Promise((res) => { gates.push({ res, o }); }),
  });
  reg.create({ id: 'app', sourcePath: f.dir('app') }, CTX);
  reg.status('app', createJobStore(), NO_WORKER); // read 1 starts (before the job's final edits)
  const forced = reg.refreshGitInfo('app', true);
  await settleMicro();
  assert.equal(gates.length, 1);
  gates[0].res(out[0]); // old read lands: must not be cached
  await settleMicro();
  assert.equal(gates.length, 2, 'fresh read started after the running one');
  assert.equal(reg.gitInfo('app'), null);
  gates[1].res(out[1]);
  await forced;
  assert.equal(reg.gitInfo('app').dirty, 7);
  assert.ok(gates[0].o.timeoutMs <= 10_000);
});

test('git info: a throwing reader is logged once per refresh', async () => {
  const f = gitInfoFixture();
  const errors = [];
  const reg = createRepoRegistry({
    repoStore: f.store, jobs: createJobStore(), workspaceRoot: path.join(tmp, 'ws-gi'), gitTimeoutMs: 1000,
    gitSyncFactory: stubFactory().factory, existingSourceRoots: [f.roots],
    readGitInfo: async () => { throw new Error('boom'); }, log: { info() {}, error: (m) => errors.push(m) },
  });
  reg.create({ id: 'app', sourcePath: f.dir('app') }, CTX);
  await reg.refreshGitInfo('app');
  assert.equal(errors.length, 1);
});

// ---- lifecycle guards (task 006) --------------------------------------------------------------------------------
test('006 AC1: wipe refuses outside dirs, a symlink pointing out and WORKSPACE_ROOT itself; deletes a real clone dir', () => {
  const f = ipFixture();
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'ws-w-')));
  const lines = { error: [] };
  const mk = (url) => {
    const reg = createRepoRegistry({
      repoStore: f.store, jobs: createJobStore(), workspaceRoot: ws, gitTimeoutMs: 1000, gitSyncFactory: stubFactory().factory,
      allowLocal: true, log: { info() {}, error: (m) => lines.error.push(m) },
    });
    return reg;
  };
  const outside = fs.mkdtempSync(path.join(tmp, 'outside-'));
  fs.writeFileSync(path.join(outside, 'f.txt'), 'x');
  // Symlinked workspace dir pointing out: url change on a clone project wipes workspaceDir.
  const reg = mk();
  reg.create({ id: 'sidelink', url: 'https://github.com/o/a.git', token: 'tok' }, CTX);
  fs.symlinkSync(outside, path.join(ws, 'sidelink'));
  reg.update('sidelink', { url: 'https://github.com/o/b.git' }, CTX);
  assert.ok(fs.existsSync(path.join(outside, 'f.txt')), 'symlink target untouched');
  assert.ok(lines.error.some((m) => /refused to delete/.test(m)));
  // A real clone dir is deleted.
  reg.create({ id: 'real', url: 'https://github.com/o/a.git', token: 'tok' }, CTX);
  fs.mkdirSync(path.join(ws, 'real', 'sub'), { recursive: true });
  reg.remove('real', CTX);
  assert.ok(!fs.existsSync(path.join(ws, 'real')));
  // WORKSPACE_ROOT itself: a clone project whose id dir resolves to the root via symlink.
  fs.writeFileSync(path.join(ws, 'marker'), 'x');
  fs.symlinkSync(ws, path.join(ws, 'self'));
  reg.create({ id: 'self', url: 'https://github.com/o/a.git', token: 'tok' }, CTX);
  reg.remove('self', CTX);
  assert.ok(fs.existsSync(path.join(ws, 'marker')), 'workspace root untouched');
  // Missing dir is a no-op.
  reg.create({ id: 'gone', url: 'https://github.com/o/a.git', token: 'tok' }, CTX);
  const n = lines.error.length;
  reg.remove('gone', CTX);
  assert.equal(lines.error.length, n);
  assert.equal(reg.has('gone'), false);
  // A symlink inside the root pointing at a sibling dir: only the link is removed, the sibling survives.
  fs.mkdirSync(path.join(ws, 'sib'));
  fs.writeFileSync(path.join(ws, 'sib', 'f.txt'), 'x');
  fs.symlinkSync(path.join(ws, 'sib'), path.join(ws, 'sibcheck'));
  reg.create({ id: 'sibcheck', url: 'https://github.com/o/a.git', token: 'tok' }, CTX);
  reg.remove('sibcheck', CTX);
  assert.ok(!fs.existsSync(path.join(ws, 'sibcheck')), 'link removed');
  assert.ok(fs.existsSync(path.join(ws, 'sib', 'f.txt')), 'sibling target survives');
});

test('006 AC2: remove of an in-place project keeps folder, drops row, audits workspace kept (external)', () => {
  const f = ipFixture();
  const d = f.dir('app');
  fs.writeFileSync(path.join(d, 'keep.txt'), 'x');
  f.reg.create({ id: 'app', sourcePath: d }, CTX);
  f.reg.remove('app', CTX);
  assert.ok(fs.existsSync(path.join(d, 'keep.txt')));
  assert.equal(f.reg.has('app'), false);
  assert.ok(!f.store.get('app'));
  const last = f.audits().at(-1);
  assert.equal(last.action, 'repo.delete');
  assert.equal(last.details.workspace, 'kept (external)');
});

test('006 AC3: mode cannot be switched either way (400)', () => {
  const f = ipFixture();
  f.reg.create({ id: 'app', sourcePath: f.dir('app') }, CTX);
  f.reg.create({ id: 'web', url: 'https://github.com/o/r.git', token: 'tok' }, CTX);
  const re = /mode cannot be changed; delete and recreate the project/;
  mutErr(() => f.reg.update('web', { sourcePath: f.dir('x') }, CTX), 400, re);
  mutErr(() => f.reg.update('app', { url: 'https://github.com/o/r.git' }, CTX), 400, re);
  mutErr(() => f.reg.update('app', { sshKeyPath: keyFile }, CTX), 400, re);
  mutErr(() => f.reg.update('app', { sourcePath: null }, CTX), 400, re);
  assert.equal(f.reg.get('app').config.sourcePath, f.dir('app'));
});

test('006 AC4: path change ok and audited; 409 with a queued job; overlap rejected; validation re-run', () => {
  const roots = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'roots-')));
  const jobs = createJobStore();
  const db = openDb(':memory:');
  after(() => closeDb(db));
  migrate(db);
  const store = createRepoStore({ db, keyRing: createKeyRing(crypto.randomBytes(32)) });
  const reg = createRepoRegistry({
    repoStore: store, jobs, workspaceRoot: fs.mkdtempSync(path.join(tmp, 'ws-')), gitTimeoutMs: 1000, gitSyncFactory: stubFactory().factory,
    allowLocal: false, existingSourceRoots: [roots], log: { info() {}, error() {} },
  });
  const dir = (n) => { const d = path.join(roots, n); fs.mkdirSync(d, { recursive: true }); return d; };
  const a = dir('a'); const b = dir('b'); const c = dir('c');
  reg.create({ id: 'one', sourcePath: a }, CTX);
  reg.create({ id: 'two', sourcePath: b }, CTX);
  mutErr(() => reg.update('one', { sourcePath: b }, CTX), 409, /"two"/);
  mutErr(() => reg.update('one', { sourcePath: '/nope/x' }, CTX), 400);
  const j = jobs.create({ prompt: 'p', branch: 'main', repoId: 'one' });
  mutErr(() => reg.update('one', { sourcePath: c }, CTX), 409, /queued/);
  jobs.transition(j.id, 'pulling');
  jobs.transition(j.id, 'running');
  mutErr(() => reg.update('one', { sourcePath: c }, CTX), 409, /running/);
  jobs.transition(j.id, 'failed', { error: 'x' });
  const cfg = reg.update('one', { sourcePath: c }, CTX);
  assert.equal(cfg.sourcePath, c);
  assert.equal(reg.get('one').workspaceDir, c);
  assert.equal(reg.get('one').config.url, c);
  const row = db.prepare('SELECT details FROM audit_log ORDER BY id DESC LIMIT 1').get();
  assert.deepEqual(JSON.parse(row.details).sourcePath, { from: a, to: c });
  assert.ok(fs.existsSync(a), 'old folder untouched');
});

test('006 AC5: setToken on an in-place project -> 400', () => {
  const f = ipFixture();
  f.reg.create({ id: 'app', sourcePath: f.dir('app') }, CTX);
  mutErr(() => f.reg.setToken('app', 'tok', CTX), 400, /in-place projects have no token/);
  mutErr(() => f.reg.update('app', { token: 'tok' }, CTX), 400, /in-place projects have no token/);
});

// ---- open-request guard (agent-resume-needs-input task 009) -----------------------------------------------------
function requestFixture() {
  const roots = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'roots-')));
  const db = openDb(':memory:');
  after(() => closeDb(db));
  migrate(db);
  const store = createRepoStore({ db, keyRing: createKeyRing(crypto.randomBytes(32)) });
  const requests = createRequestStore({ db, insertAudit: store.insertAudit });
  const workspaceRoot = fs.mkdtempSync(path.join(tmp, 'ws-'));
  const reg = createRepoRegistry({
    repoStore: store, jobs: createJobStore(), hasOpenRequest: (id) => requests.openAny(id)?.id ?? null, workspaceRoot,
    gitTimeoutMs: 1000, gitSyncFactory: stubFactory().factory, existingSourceRoots: [roots], log: { info() {}, error() {} },
  });
  const dir = (n) => { const d = path.join(roots, n); fs.mkdirSync(d, { recursive: true }); return d; };
  const ask = (repoId, reason = 'asked') => requests.tx(() => requests.insert({ repoId, jobId: 'job_1', sessionId: 's', cwd: '/x', prompt: 'p', reason }));
  reg.create({ ...WEB, token: TOK }, CTX);
  reg.create({ id: 'app', sourcePath: dir('app') }, CTX);
  fs.mkdirSync(path.join(workspaceRoot, 'web'));
  const auditCount = () => db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n;
  return { reg, requests, dir, ask, workspaceRoot, auditCount };
}
const waits = (n) => new RegExp(`^project waits for an answer to #${n}; abandon it first$`);
const OTHER_URL = 'https://github.com/o/other.git';

for (const reason of ['asked', 'max_turns', 'timeout', 'failed']) {
  test(`009 AC1/AC2: open ${reason} request -> URL change, path change and delete are 409 and change nothing`, () => {
    const f = requestFixture();
    const web = f.ask('web', reason);
    const app = f.ask('app', reason);
    const before = f.reg.list();
    const audits = f.auditCount();
    mutErr(() => f.reg.update('web', { url: OTHER_URL }, CTX), 409, waits(web));
    mutErr(() => f.reg.update('web', { url: OTHER_URL, enabled: false }, CTX), 409, waits(web));
    mutErr(() => f.reg.update('app', { sourcePath: f.dir('moved') }, CTX), 409, waits(app));
    mutErr(() => f.reg.remove('web', CTX), 409, waits(web));
    mutErr(() => f.reg.remove('app', CTX), 409, waits(app));
    assert.deepEqual(f.reg.list(), before);
    assert.equal(f.auditCount(), audits);
    assert.ok(fs.existsSync(path.join(f.workspaceRoot, 'web')), 'clone not wiped');
  });
}

test('009 AC3: enable/disable, default branch, token and an unchanged URL/path are allowed with an open request', () => {
  const f = requestFixture();
  f.ask('web');
  f.ask('app');
  for (const id of ['web', 'app']) {
    assert.equal(f.reg.update(id, { enabled: false }, CTX).enabled, false);
    assert.equal(f.reg.setEnabled(id, true, CTX).enabled, true);
    assert.equal(f.reg.update(id, { defaultBranch: 'dev' }, CTX).defaultBranch, 'dev');
  }
  f.reg.update('web', { url: WEB.url, token: 'ghp_new' }, CTX);
  f.reg.setToken('web', 'ghp_newer', CTX);
  f.reg.update('app', { sourcePath: f.dir('app'), defaultBranch: 'main' }, CTX);
  assert.ok(fs.existsSync(path.join(f.workspaceRoot, 'web')));
});

for (const [how, close] of [
  ['abandoned', (requests, id) => requests.abandon(id, 'ops')],
  ['answered', (requests, id) => requests.markAnswered(id, { actor: 'ops' })],
]) {
  test(`009 AC4: once the request is ${how}, the same PATCH and DELETE succeed`, () => {
    const f = requestFixture();
    const web = f.ask('web');
    const app = f.ask('app');
    const moved = f.dir('moved');
    mutErr(() => f.reg.update('web', { url: OTHER_URL }, CTX), 409);
    mutErr(() => f.reg.update('app', { sourcePath: moved }, CTX), 409);
    close(f.requests, web);
    close(f.requests, app);
    assert.equal(f.reg.update('web', { url: OTHER_URL }, CTX).url, OTHER_URL);
    assert.equal(f.reg.update('app', { sourcePath: moved }, CTX).sourcePath, moved);
    f.reg.remove('web', CTX);
    f.reg.remove('app', CTX);
    assert.deepEqual(f.reg.ids(), []);
  });
}

test('project metadata: create/patch round-trip through status(), audited; invalid patch writes nothing (digest 001 AC2, AC3)', () => {
  const f = fixture();
  const meta = () => {
    const s = f.reg.status('loc', f.jobs, NO_WORKER);
    return [s.project_type, s.description, s.status_file];
  };
  f.reg.create({ id: 'loc', url: '/x/a.git' }, CTX);
  assert.deepEqual(meta(), ['dev', null, null]);

  f.reg.update('loc', { projectType: 'deploy', description: ' Prod box ', statusFile: 'STATUS.md' }, CTX);
  assert.deepEqual(meta(), ['deploy', 'Prod box', 'STATUS.md']);
  assert.equal(f.audits().at(-1).action, 'repo.update');
  assert.deepEqual(f.audits().at(-1).details, {
    projectType: { from: 'dev', to: 'deploy' },
    description: { from: null, to: 'Prod box' },
    statusFile: { from: null, to: 'STATUS.md' },
  });

  const n = f.audits().length;
  f.reg.update('loc', { description: 'Prod box' }, CTX);
  const e = mutErr(() => f.reg.update('loc', { statusFile: '../x' }, CTX), 400);
  assert.deepEqual(e.problems, ['statusFile must be a relative path inside the project']);
  assert.equal(f.audits().length, n);
  f.reg.update('loc', { defaultBranch: 'dev' }, CTX); // unrelated patch keeps the metadata
  f.reg.setEnabled('loc', false, CTX);
  assert.deepEqual(meta(), ['deploy', 'Prod box', 'STATUS.md']);

  f.reg.update('loc', { description: '', statusFile: null }, CTX);
  assert.deepEqual(meta(), ['deploy', null, null]);

  f.reg.create({ id: 'two', url: '/x/b.git', projectType: 'deploy', description: 'd', statusFile: 's.md' }, CTX);
  const a = f.audits().at(-1);
  assert.deepEqual([a.details.projectType, a.details.description, a.details.statusFile], ['deploy', 'd', 's.md']);
  assert.equal(f.store.get('two').statusFile, 's.md');
});

test('project metadata on an in-place project: create and patch (digest 001 AC2, AC3)', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'roots-')));
  fs.mkdirSync(path.join(root, 'p'));
  const db = openDb(':memory:');
  after(() => closeDb(db));
  migrate(db);
  const store = createRepoStore({ db, keyRing: createKeyRing(crypto.randomBytes(32)) });
  const reg = createRepoRegistry({
    repoStore: store, workspaceRoot: ROOT, gitTimeoutMs: 1000, existingSourceRoots: [root],
    readGitInfo: async () => null, log: { info() {}, error() {} },
  });
  reg.create({ id: 'p', sourcePath: path.join(root, 'p'), description: 'mine' }, CTX);
  reg.update('p', { projectType: 'deploy' }, CTX);
  const s = reg.status('p', createJobStore(), NO_WORKER);
  assert.deepEqual([s.project_type, s.description, s.status_file], ['deploy', 'mine', null]);
  assert.deepEqual(store.listAudit().entries[0].details, { projectType: { from: 'dev', to: 'deploy' } });
});

// ---- custom workspace path (custom-workspace-path 001) -------------------------------------------------------------

function customFixture() {
  const f = fixture({ allowLocal: false });
  const base = fs.realpathSync(fs.mkdtempSync(path.join(tmp, 'cw-')));
  const roots = path.join(base, 'roots');
  fs.mkdirSync(roots);
  const pathRules = { protectedPaths: [['WORKSPACE_ROOT', f.workspaceRoot]], homeDir: path.join(base, 'home'), homeDenied: [] };
  const make = (existingSourceRoots = [], rules = pathRules) => createRepoRegistry({
    repoStore: f.store, jobs: f.jobs, workspaceRoot: f.workspaceRoot, gitTimeoutMs: 1000, gitSyncFactory: stubFactory().factory,
    existingSourceRoots, log: { info() {}, error() {} }, ...rules,
  });
  const dir = (...p) => { const d = path.join(base, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
  return { ...f, base, roots, make, dir, pathRules };
}
const custom = (id, workspacePath) => ({ id, url: 'https://github.com/o/r.git', token: TOK, workspacePath });

test('custom path create: stored normalized, audited, entry and status use it; roots unset and set (AC2)', () => {
  for (const withRoots of [false, true]) {
    const f = customFixture();
    const reg = f.make(withRoots ? [f.roots] : []);
    const missing = path.join(f.base, 'srv', 'app');
    const cfg = reg.create(custom('web', `${missing}/`), CTX);
    assert.equal(cfg.workspacePath, missing);
    assert.equal(cfg.workspaceDir, missing);
    assert.equal(reg.get('web').workspaceDir, missing);
    assert.equal(f.store.get('web').workspacePath, missing);
    assert.equal(f.store.get('web').sourcePath, null);
    assert.equal(f.audits()[0].action, 'repo.create');
    assert.equal(f.audits()[0].details.workspace_path, missing);
    const s = reg.status('web', f.jobs, NO_WORKER);
    assert.equal(s.workspace_path, missing);
    assert.equal(s.workspace_dir, missing);
    assert.equal(s.in_place, false);
    assert.equal(s.cloned, false);
    assert.equal(fs.existsSync(missing), false, 'create writes nothing to disk');
    const empty = f.dir('srv', 'empty');
    assert.equal(reg.create(custom('two', empty), CTX).workspaceDir, empty);
    // reloaded from the database
    assert.equal(f.make().get('web').workspaceDir, missing);
  }
});

test('custom path absent or null: default workspace, no audit field (AC4)', () => {
  const f = customFixture();
  const reg = f.make();
  for (const [id, workspacePath] of [['a', null], ['b', undefined]]) {
    assert.equal(reg.create(custom(id, workspacePath), CTX).workspaceDir, path.join(f.workspaceRoot, id));
    assert.equal(reg.status(id, f.jobs, NO_WORKER).workspace_path, null);
  }
  assert.ok(f.audits().every((a) => !('workspace_path' in a.details)));
});

test('custom path create: path problems are 400 with problems, sourcePath conflicts, URL rules unchanged (AC3, AC4)', () => {
  const f = customFixture();
  const reg = f.make();
  const e = mutErr(() => reg.create(custom('web', path.join(f.workspaceRoot, 'web')), CTX), 400, /WORKSPACE_ROOT/);
  assert.ok(e.problems.every((p) => p.startsWith('workspacePath ')));
  mutErr(() => reg.create(custom('web', 'rel'), CTX), 400, /^workspacePath must be an absolute path$/);
  mutErr(() => reg.create({ id: 'web', sourcePath: f.dir('s'), workspacePath: f.dir('w') }, CTX), 400, /workspacePath cannot be combined with sourcePath/);
  mutErr(() => reg.create({ id: 'web', url: 'https://github.com/o/r.git', workspacePath: f.dir('w') }, CTX), 400, /need a token/);
  assert.equal(reg.has('web'), false);
  assert.equal(f.audits().length, 0);
});

test('custom path: another patch keeps the stored value', () => {
  const f = customFixture();
  const reg = f.make();
  const p = path.join(f.base, 'keep');
  reg.create(custom('web', p), CTX);
  assert.equal(reg.update('web', { defaultBranch: 'dev' }, CTX).workspacePath, p);
  assert.equal(f.store.get('web').workspacePath, p);
});

test('custom path: a registry built without the full path rules refuses workspacePath', () => {
  const f = customFixture();
  const { protectedPaths, homeDir, homeDenied } = f.pathRules;
  for (const rules of [{}, { protectedPaths }, { protectedPaths, homeDir }, { homeDir, homeDenied }]) {
    const reg = f.make([], rules);
    mutErr(() => reg.create(custom('web', path.join(f.base, 'app')), CTX), 400, /^workspacePath is not supported here$/);
    assert.equal(reg.has('web'), false);
  }
});

test('custom path overlap with custom and in-place projects, both directions -> 409 naming the project (AC5)', () => {
  const f = customFixture();
  const reg = f.make([f.roots]);
  const a = path.join(f.roots, 'x', 'a');
  fs.mkdirSync(a, { recursive: true });
  reg.create(custom('one', a), CTX);
  const re = (p) => new RegExp(`^workspacePath overlaps project "one" \\(${p}\\)$`);
  for (const p of [a, path.join(a, 'sub'), path.dirname(a)]) mutErr(() => reg.create(custom('two', p), CTX), 409, re(a));
  mutErr(() => reg.create({ id: 'two', sourcePath: a }, CTX), 409, /overlaps project "one"/);
  mutErr(() => reg.create({ id: 'two', sourcePath: path.dirname(a) }, CTX), 409, /overlaps project "one"/);
  const ip = path.join(f.roots, 'y', 'ip');
  fs.mkdirSync(ip, { recursive: true });
  reg.create({ id: 'inplace', sourcePath: ip }, CTX);
  for (const p of [ip, path.join(ip, 'sub'), path.dirname(ip)]) {
    mutErr(() => reg.create(custom('two', p), CTX), 409, new RegExp(`^workspacePath overlaps project "inplace" \\(${ip}\\)$`));
  }
  assert.deepEqual(reg.ids(), ['one', 'inplace']);
  reg.create(custom('sibling', path.join(f.roots, 'x', 'ab')), CTX);
});

test('custom path: a unique-index violation from another writer maps to 409, nothing half-written', () => {
  const f = customFixture();
  const reg = f.make();
  const p = path.join(f.base, 'race');
  // stored behind the registry's back, so the in-memory overlap check does not see it
  f.store.insertRepo({ id: 'first', url: 'https://github.com/o/r.git', kind: 'https', defaultBranch: 'main', sshKeyPath: null, workspacePath: p });
  mutErr(() => reg.create(custom('second', p), CTX), 409, /^workspacePath overlaps project "first"/);
  assert.equal(f.store.get('second'), null);
  assert.equal(reg.has('second'), false);
  assert.equal(f.secretCount(), 0);
  assert.equal(f.audits().length, 0);
});

test('custom path: remove keeps the folder (it is outside WORKSPACE_ROOT)', () => {
  const f = customFixture();
  const reg = f.make();
  const p = f.dir('kept');
  fs.writeFileSync(path.join(p, 'file'), 'x');
  reg.create(custom('web', p), CTX);
  reg.remove('web', CTX);
  assert.ok(fs.existsSync(path.join(p, 'file')));
});

test('custom path: a repo created with a not-yet-cloned folder passes the startup check', () => {
  const f = customFixture();
  f.make().create(custom('web', path.join(f.base, 'gone')), CTX);
  const opts = { allowLocal: false, sshKeysDir: null, pathRules: f.pathRules, log: { warn() {} } };
  assert.deepEqual(checkStoredRepos(f.store, opts), { problems: [], warnings: [] });
});

// ---- custom workspace path at job time (custom-workspace-path 003) -------------------------------------------------

/** A registry with the real gitSync, recording every git argv. */
function jobFixture() {
  const f = customFixture();
  const calls = [];
  const errors = [];
  const reg = createRepoRegistry({
    repoStore: f.store, jobs: f.jobs, workspaceRoot: f.workspaceRoot, gitTimeoutMs: 30_000, allowLocal: true,
    gitSyncFactory: (o) => createGitSync({ ...o, run: (s) => { calls.push(s.args); return runProcess(s); } }),
    log: { info() {}, error: (m) => errors.push(m) }, ...f.pathRules,
  });
  return { ...f, reg, calls, errors };
}
const asRoot = process.getuid?.() === 0;

/** The guard refuses both as a resume check and as a sync, and git is never run. @param {ReturnType<typeof jobFixture>} f */
async function guardRefuses(f, re) {
  const { gitSync } = f.reg.get('web');
  await assert.rejects(gitSync.checkWorkspace(), (e) => e.step === 'validate' && re.test(e.message));
  await assert.rejects(gitSync.sync('main'), (e) => e.step === 'validate' && re.test(e.message));
  assert.deepEqual(f.calls, []);
}

for (const level of ['the folder', 'an ancestor']) {
  test(`custom 003 AC3: a symlink swapped in for ${level} fails the guard, no git runs`, async () => {
    const f = jobFixture();
    const dir = f.dir('srv', 'team', 'app');
    f.reg.create(custom('web', dir), CTX);
    execFileSync('git', ['init', '-q', dir]);
    execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', custom('web', dir).url]);
    await f.reg.get('web').gitSync.checkWorkspace(); // healthy: read-only git
    assert.deepEqual(f.calls.map((a) => a[0]), ['rev-parse', 'config']);
    f.calls.length = 0;
    const target = f.dir('elsewhere', 'app');
    fs.writeFileSync(path.join(target, 'precious'), 'x');
    const swapped = level === 'the folder' ? dir : path.dirname(dir);
    fs.rmSync(swapped, { recursive: true });
    fs.symlinkSync(level === 'the folder' ? target : path.dirname(target), swapped);
    await guardRefuses(f, /^git validate failed: workspacePath now resolves to a different path \(symlink changed\)$/);
    assert.deepEqual(fs.readdirSync(target), ['precious']);
  });
}

test('custom 003 AC3: a path that became protected fails the guard, no git runs', async () => {
  const f = jobFixture();
  const dir = f.dir('srv', 'app');
  f.reg.create(custom('web', dir), CTX);
  f.pathRules.protectedPaths.push(['the service directory', path.dirname(dir)]);
  await guardRefuses(f, /^git validate failed: workspacePath must not be, contain or be inside the service directory$/);
});

test('custom 003 AC3: a folder that became non-writable fails the guard, no git runs', { skip: asRoot && 'root can write anywhere' }, async () => {
  const f = jobFixture();
  const dir = f.dir('srv', 'ro');
  f.reg.create(custom('web', dir), CTX);
  fs.chmodSync(dir, 0o500);
  try {
    await guardRefuses(f, /^git validate failed: workspacePath is not writable by the service user: /);
  } finally { fs.chmodSync(dir, 0o700); }
});

test('custom 003 AC3: only custom-path repos get the guard', () => {
  const f = jobFixture();
  f.reg.create({ id: 'plain', url: 'https://github.com/o/r.git', token: TOK }, CTX);
  assert.equal(f.reg.get('plain').gitSync.checkWorkspace, undefined);
});

test('custom 003 AC1/AC2: a sync clones into the custom folder only and status() then shows cloned', async () => {
  const f = jobFixture();
  const fx = createGitFixture();
  try {
    const dir = path.join(f.base, 'srv', 'app');
    f.reg.create({ id: 'web', url: fx.originUrl, workspacePath: dir }, CTX);
    assert.equal(f.reg.status('web', f.jobs, NO_WORKER).cloned, false);
    const { commit } = await f.reg.get('web').gitSync.sync('main');
    assert.ok(fx.head('main').startsWith(commit));
    assert.equal(f.reg.status('web', f.jobs, NO_WORKER).cloned, true);
    assert.equal(fs.existsSync(path.join(f.workspaceRoot, 'web')), false);
  } finally { fx.cleanup(); }
});

// ---- custom workspace path lifecycle (custom-workspace-path 004) ----------------------------------------------------

const NEW_URL = 'https://github.com/o/other.git';
const refusal = (dir, url) => `url points to a different remote and the folder ${dir} is not a clone of it; the folder is not deleted: ` +
  `run git remote set-url origin ${url} in the folder, or set a new workspacePath in the same edit`;

/** A custom-path repo "web" on a folder holding `files`, with fs.rmSync spied on from here on. */
function lifecycleFixture(t, files = { 'file.txt': 'x' }) {
  const f = customFixture();
  const open = { n: null };
  const errors = [];
  const reg = createRepoRegistry({
    repoStore: f.store, jobs: f.jobs, workspaceRoot: f.workspaceRoot, gitTimeoutMs: 1000, gitSyncFactory: stubFactory().factory,
    hasOpenRequest: () => open.n, log: { info() {}, error: (m) => errors.push(m) }, ...f.pathRules,
  });
  const dir = f.dir('srv', 'app');
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  reg.create(custom('web', dir), CTX);
  const rm = t.mock.method(fs, 'rmSync');
  const untouched = () => {
    assert.equal(rm.mock.callCount(), 0, 'fs.rmSync was called');
    assert.deepEqual(errors, [], 'wipe() was called');
    assert.deepEqual(fs.readdirSync(dir).sort(), Object.keys(files).sort());
  };
  return { ...f, reg, dir, open, untouched, lastAudit: () => f.audits().at(-1) };
}

test('004 AC1: delete removes row and token, keeps the folder, audits "kept (custom path)", never calls rmSync', (t) => {
  const f = lifecycleFixture(t);
  f.reg.remove('web', CTX);
  assert.equal(f.reg.has('web'), false);
  assert.equal(f.store.get('web'), null);
  assert.equal(f.secretCount(), 0);
  assert.equal(f.lastAudit().action, 'repo.delete');
  assert.equal(f.lastAudit().details.workspace, 'kept (custom path)');
  f.untouched();
});

test('004 AC1: the 409 rules of delete are unchanged for a custom-path repo', async (t) => {
  const f = lifecycleFixture(t);
  f.open.n = 3;
  mutErr(() => f.reg.remove('web', CTX), 409, waits(3));
  f.open.n = null;
  f.jobs.create({ repoId: 'web', prompt: 'p', branch: 'main' });
  mutErr(() => f.reg.remove('web', CTX), 409, /1 queued and 0 running/);
  assert.equal(f.reg.has('web'), true);
  f.untouched();
});

for (const [what, files] of [['a clone of another remote', { '.git': 'gitdir: elsewhere' }], ['unrelated files only', { 'notes.txt': 'n' }]]) {
  test(`004 AC2: a URL change to another remote with ${what} in the folder -> 400 with both fixes, nothing stored`, (t) => {
    const f = lifecycleFixture(t, files);
    const audits = f.audits().length;
    const e = mutErr(() => f.reg.update('web', { url: NEW_URL }, CTX), 400);
    assert.equal(e.message, refusal(f.dir, NEW_URL));
    assert.deepEqual(e.problems, [e.message]);
    assert.match(e.message, /git remote set-url origin/);
    assert.doesNotMatch(e.message, /empty|delete the/i);
    // a result for another folder does not count
    mutErr(() => f.reg.update('web', { url: NEW_URL }, CTX, { matchingFolder: `${f.dir}-other` }), 400);
    assert.equal(f.store.get('web').url, 'https://github.com/o/r.git');
    assert.equal(f.reg.get('web').config.url, 'https://github.com/o/r.git');
    assert.equal(f.audits().length, audits);
    f.untouched();
  });
}

test('004 AC2: the URL change succeeds when the folder is empty, missing or reported as a clone of the new URL', (t) => {
  const empty = lifecycleFixture(t, {});
  assert.equal(empty.reg.update('web', { url: NEW_URL }, CTX).url, NEW_URL);
  empty.untouched();
  t.mock.restoreAll();

  const gone = lifecycleFixture(t, {});
  fs.rmdirSync(gone.dir);
  assert.equal(gone.reg.update('web', { url: NEW_URL }, CTX).url, NEW_URL);
  assert.equal(fs.existsSync(gone.dir), false);
  t.mock.restoreAll();

  const clone = lifecycleFixture(t);
  assert.equal(clone.reg.update('web', { url: NEW_URL }, CTX, { matchingFolder: clone.dir }).url, NEW_URL);
  assert.ok(!('workspace' in clone.lastAudit().details));
  clone.untouched();
});

test('004 AC2/AC4: checkUpdateFolder inspects the right folder against the new URL and returns the task 002 problems', async () => {
  const f = customFixture();
  const seen = [];
  let result = { state: 'same-remote' };
  const reg = createRepoRegistry({
    repoStore: f.store, jobs: f.jobs, workspaceRoot: f.workspaceRoot, gitTimeoutMs: 1000, gitSyncFactory: stubFactory().factory,
    inspectFolder: async (dir, o) => { seen.push([dir, o.repoUrl]); return result; }, log: { info() {}, error() {} }, ...f.pathRules,
  });
  const dir = f.dir('srv', 'app');
  reg.create(custom('web', dir), CTX);
  reg.create(custom('plain'), CTX);

  assert.deepEqual(await reg.checkUpdateFolder('web', { url: NEW_URL }), { matchingFolder: dir });
  assert.deepEqual(seen, [[dir, NEW_URL]]);

  for (const state of ['missing', 'empty', 'other-remote', 'not-a-clone']) {
    result = { state };
    assert.deepEqual(await reg.checkUpdateFolder('web', { url: NEW_URL }), {}, state);
  }
  for (const [r, re] of [
    [{ state: 'origin-credentials', origin: 'https://github.com/o/other' }, /^workspacePath origin contains credentials/],
    [{ state: 'no-origin' }, /^workspacePath is a git repo without an origin remote$/],
    [{ state: 'git-error', error: 'boom' }, /^workspacePath could not be read by git: boom$/],
  ]) {
    result = r;
    await assert.rejects(reg.checkUpdateFolder('web', { url: NEW_URL }), (e) => e.status === 400 && re.test(e.message) && e.problems.length === 1);
  }

  // a new path is checked against the new URL, with every refusing state
  const next = f.dir('srv', 'next');
  result = { state: 'other-remote', origin: 'https://github.com/o/r' };
  await assert.rejects(reg.checkUpdateFolder('web', { url: NEW_URL, workspacePath: next }), (e) => e.status === 400 && /^workspacePath is a clone of /.test(e.message));
  assert.deepEqual(seen.at(-1), [next, NEW_URL]);
  result = { state: 'same-remote' };
  assert.deepEqual(await reg.checkUpdateFolder('web', { workspacePath: next }), {});
  assert.deepEqual(seen.at(-1), [next, 'https://github.com/o/r.git']);

  // no git for: other repos, unknown ids, patches without url/workspacePath, an unchanged path, a same-remote URL
  const calls = seen.length;
  for (const [id, patch] of [
    ['plain', { url: NEW_URL }], ['nope', { url: NEW_URL }], ['web', { defaultBranch: 'dev' }], ['web', { workspacePath: dir }],
    ['web', { workspacePath: `${dir}/` }], ['web', { url: 'https://github.com/o/r' }],
  ]) assert.deepEqual(await reg.checkUpdateFolder(id, patch), {}, JSON.stringify(patch));
  assert.equal(seen.length, calls);
  // the errors of update() come before any git command
  await assert.rejects(reg.checkUpdateFolder('web', { workspacePath: 'rel' }), (e) => e.status === 400 && /must be an absolute path/.test(e.message));
  assert.equal(seen.length, calls);
});

test('004 AC3: a same-remote URL change and a URL change with a new path succeed, keep the token rules, wipe nothing', (t) => {
  const f = lifecycleFixture(t);
  const same = 'https://github.com/o/r';
  assert.equal(f.reg.update('web', { url: same }, CTX).url, same);
  assert.ok(!('workspace' in f.lastAudit().details));
  assert.ok(!('token' in f.lastAudit().details), 'same host keeps the token');
  // token rules of a URL change: another host needs a token in the same patch
  const next = path.join(f.base, 'srv', 'next');
  mutErr(() => f.reg.update('web', { url: 'https://example.com/o/r.git', workspacePath: next }, CTX), 400, /token is required/);
  const cfg = f.reg.update('web', { url: 'https://example.com/o/r.git', workspacePath: next, token: TOK }, CTX);
  assert.equal(cfg.workspaceDir, next);
  assert.ok(!('workspace' in f.lastAudit().details));
  assert.match(f.lastAudit().details.token, /^set …/);
  f.untouched();
});

test('004 AC4: a path change is stored, audited, rebuilds the entry and leaves the old folder; unchanged is a no-op', (t) => {
  const f = lifecycleFixture(t);
  const audits = f.audits().length;
  const entry = f.reg.get('web');
  for (const same of [f.dir, `${f.dir}/`]) assert.equal(f.reg.update('web', { workspacePath: same }, CTX).workspacePath, f.dir);
  assert.equal(f.reg.get('web'), entry);
  assert.equal(f.audits().length, audits);

  const next = path.join(f.base, 'srv', 'next');
  const cfg = f.reg.update('web', { workspacePath: `${next}/` }, CTX);
  assert.equal(cfg.workspacePath, next);
  assert.equal(f.reg.get('web').workspaceDir, next);
  assert.equal(f.store.get('web').workspacePath, next);
  assert.equal(f.reg.status('web', f.jobs, NO_WORKER).workspace_dir, next);
  assert.equal(f.lastAudit().action, 'repo.update');
  assert.deepEqual(f.lastAudit().details, { workspacePath: { from: f.dir, to: next } });
  f.untouched();
});

test('004 AC4: an unmounted (unwritable) stored folder does not block other edits or moving away', { skip: asRoot && 'root can write anywhere' }, (t) => {
  const f = lifecycleFixture(t, {});
  fs.chmodSync(f.dir, 0o500);
  try {
    assert.equal(f.reg.update('web', { defaultBranch: 'dev', workspacePath: f.dir }, CTX).defaultBranch, 'dev');
    const next = path.join(f.base, 'srv', 'next');
    assert.equal(f.reg.update('web', { workspacePath: next }, CTX).workspacePath, next);
  } finally { fs.chmodSync(f.dir, 0o700); }
});

test('004 AC4: a new path follows the create rules (protected folder, overlap, unique index)', (t) => {
  const f = lifecycleFixture(t);
  mutErr(() => f.reg.update('web', { workspacePath: path.join(f.workspaceRoot, 'x') }, CTX), 400, /^workspacePath .*WORKSPACE_ROOT/);
  mutErr(() => f.reg.update('web', { workspacePath: '' }, CTX), 400, /^workspacePath must not be empty$/);
  const taken = path.join(f.base, 'srv', 'taken');
  f.reg.create(custom('two', taken), CTX);
  mutErr(() => f.reg.update('web', { workspacePath: path.join(taken, 'sub') }, CTX), 409, /^workspacePath overlaps project "two"/);
  const race = path.join(f.base, 'srv', 'race');
  f.store.insertRepo({ id: 'first', url: 'https://github.com/o/r.git', kind: 'https', defaultBranch: 'main', sshKeyPath: null, workspacePath: race });
  const audits = f.audits().length;
  mutErr(() => f.reg.update('web', { workspacePath: race }, CTX), 409, /^workspacePath overlaps project "first"/);
  assert.equal(f.store.get('web').workspacePath, f.dir);
  assert.equal(f.audits().length, audits);
  // its own old folder does not count: a subfolder of it is allowed
  assert.equal(f.reg.update('web', { workspacePath: path.join(f.dir, 'sub') }, CTX).workspacePath, path.join(f.dir, 'sub'));
  f.untouched();
});

for (const status of ['queued', 'running', 'open request']) {
  test(`004 AC5: path change with a ${status} -> 409 with the reason, nothing changes`, (t) => {
    const f = lifecycleFixture(t);
    if (status === 'open request') f.open.n = 7;
    else {
      const job = f.jobs.create({ repoId: 'web', prompt: 'p', branch: 'main' });
      if (status === 'running') f.jobs.transition(job.id, STATUS.PULLING);
    }
    const audits = f.audits().length;
    const re = status === 'open request' ? waits(7)
      : status === 'queued' ? /1 queued and 0 running job\(s\); wait .* changing the path/ : /0 queued and 1 running job\(s\)/;
    mutErr(() => f.reg.update('web', { workspacePath: path.join(f.base, 'srv', 'next') }, CTX), 409, re);
    assert.equal(f.store.get('web').workspacePath, f.dir);
    assert.equal(f.audits().length, audits);
    // an unchanged path is still a no-op
    assert.equal(f.reg.update('web', { workspacePath: f.dir }, CTX).workspacePath, f.dir);
    f.untouched();
  });
}

test('004 AC5: every mode switch is a 400', (t) => {
  const f = lifecycleFixture(t);
  const roots = f.dir.replace(/app$/, 'ip');
  const reg = f.make([path.dirname(f.dir)]);
  fs.mkdirSync(roots);
  reg.create({ id: 'inplace', sourcePath: roots }, CTX);
  reg.create(custom('plain'), CTX);
  const MODE = /^mode cannot be changed; delete and recreate the project$/;
  const other = path.join(f.base, 'srv', 'other');
  for (const [id, patch] of [
    ['plain', { workspacePath: other }],
    ['plain', { workspacePath: other, url: NEW_URL }],
    ['inplace', { workspacePath: other }],
    ['inplace', { workspacePath: null }],
    ['web', { workspacePath: null }],
    ['web', { sourcePath: other }],
  ]) mutErr(() => reg.update(id, patch, CTX), 400, MODE);
  assert.equal(f.store.get('web').workspacePath, f.dir);
  assert.equal(f.store.get('plain').workspacePath, null);
  assert.equal(f.store.get('inplace').workspacePath, null);
});

test('run limits: create/patch round-trip, null clears, invalid -> 400 problems, audited (interactive-long-running-jobs 004 AC2)', () => {
  const f = fixture();
  const lim = () => {
    const s = f.reg.status('loc', f.jobs, NO_WORKER);
    return [s.job_timeout_seconds, s.idle_timeout_seconds, s.max_turns];
  };
  f.reg.create({ id: 'loc', url: '/x/a.git' }, CTX);
  assert.deepEqual(lim(), [null, null, null]);

  f.reg.update('loc', { jobTimeoutSeconds: 7200, idleTimeoutSeconds: 0, maxTurns: 0 }, CTX);
  assert.deepEqual(lim(), [7200, 0, 0]);
  assert.deepEqual(f.audits().at(-1).details, {
    jobTimeoutSeconds: { from: null, to: 7200 }, idleTimeoutSeconds: { from: null, to: 0 }, maxTurns: { from: null, to: 0 },
  });
  assert.deepEqual(f.reg.get('loc').config && [f.reg.get('loc').config.jobTimeoutSeconds, f.reg.get('loc').config.maxTurns], [7200, 0]);

  const n = f.audits().length;
  f.reg.update('loc', { defaultBranch: 'dev' }, CTX); // unrelated patch keeps the limits
  assert.deepEqual(lim(), [7200, 0, 0]);
  const bad = [
    [{ jobTimeoutSeconds: 0 }, 'jobTimeoutSeconds'], [{ jobTimeoutSeconds: 86401 }, 'jobTimeoutSeconds'], [{ idleTimeoutSeconds: -1 }, 'idleTimeoutSeconds'],
    [{ maxTurns: 10001 }, 'maxTurns'], [{ maxTurns: 1.5 }, 'maxTurns'], [{ maxTurns: '5' }, 'maxTurns'],
  ];
  for (const [patch, key] of bad) {
    const e = mutErr(() => f.reg.update('loc', patch, CTX), 400);
    assert.match(e.problems[0], new RegExp(`^${key} must be an integer`), JSON.stringify(patch));
  }
  assert.equal(f.audits().length, n + 1); // only the defaultBranch patch
  assert.deepEqual(lim(), [7200, 0, 0]);

  // idle above the hard cap, both set on the project (merged with the stored value)
  const e = mutErr(() => f.reg.update('loc', { idleTimeoutSeconds: 7201 }, CTX), 400);
  assert.deepEqual(e.problems, ['idleTimeoutSeconds must not exceed jobTimeoutSeconds']);

  f.reg.update('loc', { jobTimeoutSeconds: null, idleTimeoutSeconds: null, maxTurns: null }, CTX);
  assert.deepEqual(lim(), [null, null, null]);

  f.reg.create({ id: 'two', url: '/x/b.git', jobTimeoutSeconds: 60, maxTurns: 5 }, CTX);
  const c = f.audits().at(-1);
  assert.deepEqual([c.details.jobTimeoutSeconds, c.details.maxTurns], [60, 5]);
  assert.equal(f.store.get('two').jobTimeoutSeconds, 60);
  mutErr(() => f.reg.create({ id: 'three', url: '/x/c.git', maxTurns: -1 }, CTX), 400);
});
