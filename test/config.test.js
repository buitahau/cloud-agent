// Covers: fail-fast config (prerequisite for T1, T6, T10), env only (repos live in the DB). Pure unit tests — no processes.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, ConfigError, expandHome, redactConfig, withoutRepoImportVars } from '../src/config.js';
import { deriveKeyId } from '../src/secrets.js';

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-'));
after(() => fs.rmSync(cwd, { recursive: true, force: true }));

const B1 = crypto.randomBytes(32).toString('base64');
const B2 = crypto.randomBytes(32).toString('base64');
const BASE = { API_KEY: 'k', MASTER_KEY: B1 };

function problemsOf(env) {
  try {
    loadConfig(env, { cwd });
  } catch (err) {
    assert.ok(err instanceof ConfigError);
    return err.problems;
  }
  assert.fail('expected ConfigError');
}

test('minimal valid env (API_KEY + MASTER_KEY) -> defaults applied', () => {
  const c = loadConfig(BASE, { cwd });
  assert.equal(c.apiKey, 'k');
  assert.equal(c.claudeBin, 'claude');
  assert.equal(c.claudePermissionMode, 'bypassPermissions');
  assert.equal(c.claudeMaxTurns, 300);
  assert.equal(c.jobTimeoutMs, 21_600_000);
  assert.equal(c.jobIdleTimeoutMs, 1_800_000);
  assert.equal(c.gitTimeoutMs, 300_000);
  assert.equal(c.logsTailLines, 50);
  assert.equal(c.port, 8080);
  assert.equal(c.claudeAuthProbe, true);
  assert.equal(c.maxConcurrentJobs, 3);
  assert.equal(c.jobsFile, null);
  assert.equal(c.jobRetentionMax, 1000);
  assert.equal(c.adminUser, 'admin');
  assert.equal(c.adminPassword, null);
  assert.equal(c.dbFile, path.join(cwd, 'data', 'cloud-agent.db'));
  assert.equal(c.workspaceRoot, path.join(cwd, 'workspaces'));
  assert.ok(!('reposFile' in c) && !('reposFileExplicit' in c));
  assert.equal(c.allowLocalRepos, false);
  assert.equal(c.trustProxy, false);
  assert.equal(c.sshKeysDir, '/run/ssh-keys');
  assert.equal(c.keyRing.currentKeyId, deriveKeyId(Buffer.from(B1, 'base64')));
  assert.equal(c.keyRing.keyIds.length, 1);
  assert.ok(!('repos' in c));
  assert.ok(Object.isFrozen(c));
});

test('missing API_KEY and MASTER_KEY -> one ConfigError listing both problems', () => {
  const problems = problemsOf({});
  assert.equal(problems.length, 2);
  assert.ok(problems.some((p) => /API_KEY is required/.test(p)));
  assert.ok(problems.some((p) => /MASTER_KEY is required/.test(p)));
});

test('empty / whitespace values count as unset', () => {
  const c = loadConfig({ ...BASE, PORT: '', CLAUDE_BIN: ' ', MAX_CONCURRENT_JOBS: '  ' }, { cwd });
  assert.equal(c.port, 8080);
  assert.equal(c.claudeBin, 'claude');
  assert.equal(c.maxConcurrentJobs, 3);
});

test('MASTER_KEY: format, must differ from API_KEY, PREVIOUS without current, key ring of two', () => {
  const short = crypto.randomBytes(31).toString('base64');
  assert.ok(problemsOf({ ...BASE, MASTER_KEY: short }).some((p) => /MASTER_KEY must be base64/.test(p)));
  assert.ok(problemsOf({ API_KEY: B1, MASTER_KEY: B1 }).some((p) => /MASTER_KEY must differ from API_KEY/.test(p)));
  const p = problemsOf({ API_KEY: 'k', MASTER_KEY_PREVIOUS: B2 });
  assert.ok(p.some((x) => /MASTER_KEY is required/.test(x)));
  assert.ok(p.some((x) => /MASTER_KEY_PREVIOUS is set but MASTER_KEY is not/.test(x)));
  const c = loadConfig({ ...BASE, MASTER_KEY_PREVIOUS: B2 }, { cwd });
  assert.equal(c.keyRing.keyIds.length, 2);
  assert.equal(c.keyRing.keyIds[1], deriveKeyId(Buffer.from(B2, 'base64')));
});

test('WORKSPACE_ROOT may not be the service dir or a parent of it; relative resolved against cwd', () => {
  for (const root of ['.', '..', '/']) {
    const problems = problemsOf({ ...BASE, WORKSPACE_ROOT: root });
    assert.ok(problems.some((p) => /WORKSPACE_ROOT must not be the service directory/.test(p)), root);
  }
  assert.equal(loadConfig({ ...BASE, WORKSPACE_ROOT: './ws' }, { cwd }).workspaceRoot, path.join(cwd, 'ws'));
});

test('DB_FILE resolved against cwd and may not live inside WORKSPACE_ROOT', () => {
  assert.ok(problemsOf({ ...BASE, DB_FILE: './workspaces/x.db' }).some((p) => /DB_FILE must not be inside WORKSPACE_ROOT/.test(p)));
  assert.equal(loadConfig({ ...BASE, DB_FILE: './d/x.db' }, { cwd }).dbFile, path.join(cwd, 'd', 'x.db'));
});

test('ALLOW_LOCAL_REPOS, SSH_KEYS_DIR, TRUST_PROXY', () => {
  assert.equal(loadConfig({ ...BASE, ALLOW_LOCAL_REPOS: 'yes' }, { cwd }).allowLocalRepos, true);
  assert.match(problemsOf({ ...BASE, ALLOW_LOCAL_REPOS: 'maybe' })[0], /ALLOW_LOCAL_REPOS/);
  assert.equal(loadConfig({ ...BASE, TRUST_PROXY: 'yes' }, { cwd }).trustProxy, true);
  assert.throws(() => loadConfig({ ...BASE, TRUST_PROXY: 'maybe' }, { cwd }), (e) => e instanceof ConfigError && /TRUST_PROXY/.test(e.message));
  assert.equal(loadConfig({ ...BASE, SSH_KEYS_DIR: '~/keys' }, { cwd }).sshKeysDir, path.join(os.homedir(), 'keys'));
});

test('retired env vars (single-repo and repos.json era) -> one problem naming each, sorted; values never shown', () => {
  const problems = problemsOf({ ...BASE, REPO_URL: '/x.git', GIT_SSH_KEY_PATH: '/k', REPOS_FILE: './repos.json',
    GIT_TOKEN: 'ghp_old_secret', GIT_TOKEN_WEB: 'ghp_web_secret', MY_PAT: 'x' });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^GIT_SSH_KEY_PATH, GIT_TOKEN, GIT_TOKEN_WEB, REPOS_FILE, REPO_URL are no longer read: repos and their tokens are stored in the database \(DB_FILE\)/);
  assert.match(problems[0], /repos\.json mount from docker-compose\.yml/);
  assert.match(problems[0], /node src\/cli\.js import <file>/);
  assert.doesNotMatch(problems[0], /MY_PAT|ghp_/);
  const one = problemsOf({ ...BASE, GIT_TOKEN_A: 'x' })[0];
  assert.match(one, /^GIT_TOKEN_A is no longer read: .*Remove it from \.env/);
  assert.doesNotMatch(one, /mount/);
  assert.equal(loadConfig({ ...BASE, REPOS_FILE: '', GIT_TOKEN_X: '  ' }, { cwd }).apiKey, 'k'); // blank = unset
});

test('withoutRepoImportVars drops REPOS_FILE / GIT_TOKEN / GIT_TOKEN_* only', () => {
  const env = withoutRepoImportVars({ ...BASE, REPOS_FILE: 'r', GIT_TOKEN: 'a', GIT_TOKEN_B: 'b', REPO_URL: '/x', KEEP: '1' });
  assert.deepEqual(Object.keys(env).sort(), ['API_KEY', 'KEEP', 'MASTER_KEY', 'REPO_URL']);
});

test('MAX_CONCURRENT_JOBS, JOBS_FILE, JOB_RETENTION_MAX, ADMIN_* parsed and checked', () => {
  const c = loadConfig({ ...BASE, MAX_CONCURRENT_JOBS: '3', JOBS_FILE: './data/jobs.jsonl', JOB_RETENTION_MAX: '10', ADMIN_USER: 'ops', ADMIN_PASSWORD: 'long-enough-pw' }, { cwd });
  assert.equal(c.maxConcurrentJobs, 3);
  assert.equal(c.jobsFile, path.join(cwd, 'data', 'jobs.jsonl'));
  assert.equal(c.jobRetentionMax, 10);
  assert.equal(c.adminUser, 'ops');
  assert.equal(c.adminPassword, 'long-enough-pw');
  assert.match(problemsOf({ ...BASE, MAX_CONCURRENT_JOBS: '0' })[0], /MAX_CONCURRENT_JOBS/);
  assert.match(problemsOf({ ...BASE, ADMIN_PASSWORD: 'short' })[0], /at least 8/);
  assert.match(problemsOf({ ...BASE, API_KEY: 'same-secret-123', ADMIN_PASSWORD: 'same-secret-123' })[0], /must differ from API_KEY/);
  assert.match(problemsOf({ ...BASE, ADMIN_USER: 'a:b' })[0], /ADMIN_USER/);
});

test('ConfigError message never contains secret values', () => {
  const env = { API_KEY: 'secret-api-key-123', ADMIN_PASSWORD: 'secret-api-key-123', MASTER_KEY: 'not-a-valid-key-secret', MASTER_KEY_PREVIOUS: 'prev-secret-xyz', PORT: 'nope', CLAUDE_MAX_TURNS: 'x' };
  try {
    loadConfig(env, { cwd });
    assert.fail('expected ConfigError');
  } catch (err) {
    assert.ok(err instanceof ConfigError);
    for (const secret of [env.API_KEY, env.MASTER_KEY, env.MASTER_KEY_PREVIOUS]) assert.ok(!err.message.includes(secret), secret);
  }
});

test('redactConfig masks the API key, admin password and master keys (key ids only)', () => {
  const c = loadConfig({ ...BASE, ADMIN_PASSWORD: 'admin-pw-123', MASTER_KEY_PREVIOUS: B2 }, { cwd });
  const r = redactConfig(c);
  assert.equal(r.apiKey, '***');
  assert.equal(r.adminPassword, '***');
  assert.match(String(r.masterKey), /^\*\*\* \(key id [0-9a-f]{16}\)$/);
  assert.equal(r.masterKeyPrevious.length, 1);
  assert.match(r.masterKeyPrevious[0], /^\*\*\* \(key id [0-9a-f]{16}\)$/);
  assert.ok(!('keyRing' in r));
  const json = JSON.stringify(r);
  for (const s of [B1, B2, 'admin-pw-123']) assert.ok(!json.includes(s));
  assert.equal(c.adminPassword, 'admin-pw-123'); // original untouched
});

test('JOB_TIMEOUT_SECONDS=10 -> jobTimeoutMs 10000 (T10 setup); "abc", "0", "1.5" rejected', () => {
  assert.equal(loadConfig({ ...BASE, JOB_TIMEOUT_SECONDS: '10' }, { cwd }).jobTimeoutMs, 10_000);
  for (const v of ['abc', '0', '1.5', '-3']) {
    const problems = problemsOf({ ...BASE, JOB_TIMEOUT_SECONDS: v });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /JOB_TIMEOUT_SECONDS/);
  }
  assert.equal(loadConfig({ ...BASE, PORT: '0' }, { cwd }).port, 0);
  assert.match(problemsOf({ ...BASE, PORT: '70000' })[0], /PORT/);
});

test('CLAUDE_PERMISSION_MODE outside PERMISSION_MODES rejected', () => {
  assert.equal(loadConfig({ ...BASE, CLAUDE_PERMISSION_MODE: 'plan' }, { cwd }).claudePermissionMode, 'plan');
  assert.match(problemsOf({ ...BASE, CLAUDE_PERMISSION_MODE: 'yolo' })[0], /CLAUDE_PERMISSION_MODE/);
});

test('CLAUDE_AUTH_PROBE parses true/false/1/0/yes/no; other values rejected', () => {
  const cases = { true: true, TRUE: true, '1': true, yes: true, Yes: true, false: false, '0': false, no: false, NO: false };
  for (const [v, expected] of Object.entries(cases)) {
    assert.equal(loadConfig({ ...BASE, CLAUDE_AUTH_PROBE: v }, { cwd }).claudeAuthProbe, expected, v);
  }
  assert.match(problemsOf({ ...BASE, CLAUDE_AUTH_PROBE: 'maybe' })[0], /CLAUDE_AUTH_PROBE/);
});

test('expandHome: "~", "~/a", "/abs", "rel" ', () => {
  assert.equal(expandHome('~', '/home/u'), '/home/u');
  assert.equal(expandHome('~/a/b', '/home/u'), '/home/u/a/b');
  assert.equal(expandHome('/abs', '/home/u'), '/abs');
  assert.equal(expandHome('rel', '/home/u'), 'rel');
  assert.equal(expandHome('~other', '/home/u'), '~other');
});

// ---- EXISTING_SOURCE_ROOTS (existing-source-folder task 001) ----
const rootsBase = fs.mkdtempSync(path.join(os.tmpdir(), 'roots-'));
after(() => fs.rmSync(rootsBase, { recursive: true, force: true }));
const mkdir = (name) => { const d = path.join(rootsBase, name); fs.mkdirSync(d, { recursive: true }); return fs.realpathSync(d); };
const withRoots = (v, extra = {}) => ({ ...BASE, HOME: '/nonexistent-home', EXISTING_SOURCE_ROOTS: v, ...extra });

test('EXISTING_SOURCE_ROOTS unset / empty / only commas -> [] (AC1)', () => {
  assert.deepEqual(loadConfig(BASE, { cwd }).existingSourceRoots, []);
  for (const v of ['', '  ', ' , ,']) assert.deepEqual(loadConfig(withRoots(v), { cwd }).existingSourceRoots, []);
});

test('EXISTING_SOURCE_ROOTS entries trimmed, realpath stored, duplicates (symlink, trailing comma) collapsed (AC2)', () => {
  const a = mkdir('a');
  const b = mkdir('b');
  const link = path.join(rootsBase, 'a-link');
  fs.symlinkSync(a, link);
  const c = loadConfig(withRoots(` ${link} , ${a},${b},`), { cwd });
  assert.deepEqual(c.existingSourceRoots, [a, b]);
});

test('EXISTING_SOURCE_ROOTS: relative, missing, and file entries are problems (AC2)', () => {
  const file = path.join(rootsBase, 'f.txt');
  fs.writeFileSync(file, 'x');
  const p = problemsOf(withRoots(`rel/dir,${path.join(rootsBase, 'nope')},${file}`));
  assert.equal(p.length, 3);
  assert.match(p[0], /absolute/);
  assert.match(p[1], /not found/);
  assert.match(p[2], /not a directory/);
});

test('EXISTING_SOURCE_ROOTS deny-list: equal, child and parent of each protected path (AC3)', () => {
  const home = mkdir('p-home/home');
  const ssh = mkdir('p-ssh/ssh');
  const dbDir = mkdir('p-db/dbdir');
  const ws = mkdir('p-ws/ws');
  const env = { HOME: home, SSH_KEYS_DIR: ssh, DB_FILE: path.join(dbDir, 'x.db'), WORKSPACE_ROOT: ws };
  const svc = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const sub = (d) => { const s = path.join(d, 'sub'); fs.mkdirSync(s, { recursive: true }); return s; };
  const cases = [
    [svc, 'service'], [path.join(svc, 'src'), 'service child'], [path.dirname(svc), 'service parent'],
    [home, 'home'], [sub(home), 'home child'], [path.dirname(home), 'home parent'],
    [ssh, 'ssh'], [sub(ssh), 'ssh child'], [path.dirname(ssh), 'ssh parent'],
    [dbDir, 'db'], [sub(dbDir), 'db child'], [path.dirname(dbDir), 'db parent'],
    [ws, 'ws'], [sub(ws), 'ws child'], [path.dirname(ws), 'ws parent'],
  ];
  for (const [root, label] of cases) {
    const p = problemsOf(withRoots(root, env));
    assert.equal(p.length, 1, label);
    assert.match(p[0], /EXISTING_SOURCE_ROOTS/, label);
    const target = label.startsWith('ssh') ? /SSH_KEYS_DIR/ : label.startsWith('db') ? /database directory/
      : label.startsWith('ws') ? /WORKSPACE_ROOT/ : label.startsWith('home') ? /home directory/ : /service directory/;
    assert.match(p[0], target, label);
  }
  // a sibling that touches none of them is fine
  assert.deepEqual(loadConfig(withRoots(mkdir('ok'), env), { cwd }).existingSourceRoots, [path.join(rootsBase, 'ok')].map((x) => fs.realpathSync(x)));
});

test('EXISTING_SOURCE_ROOTS deny-list protects the working directory (AC3)', () => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-other-'));
  after(() => fs.rmSync(other, { recursive: true, force: true }));
  const mk = (d) => { const x = path.join(other, d); fs.mkdirSync(x, { recursive: true }); return x; };
  const env = { SSH_KEYS_DIR: mk('ssh'), DB_FILE: path.join(mk('db'), 'x.db'), WORKSPACE_ROOT: mk('ws') };
  const sub = path.join(cwd, 'proj');
  fs.mkdirSync(sub, { recursive: true });
  for (const root of [cwd, sub]) {
    const p = problemsOf(withRoots(root, env));
    assert.equal(p.length, 1, root);
    assert.match(p[0], /working directory/, root);
  }
});

test('EXISTING_SOURCE_ROOTS deny-list protects the default SSH_KEYS_DIR when the env var is unset (AC3)', () => {
  const p = problemsOf(withRoots('/run', { SSH_KEYS_DIR: '' }));
  assert.equal(p.length, 1);
  assert.match(p[0], /SSH_KEYS_DIR/);
});

test('EXISTING_SOURCE_ROOTS problems are reported together with other config problems in one error (AC4)', () => {
  const p = problemsOf(withRoots('rel,/definitely/missing', { API_KEY: '' }));
  assert.ok(p.some((x) => /API_KEY is required/.test(x)));
  assert.equal(p.filter((x) => /EXISTING_SOURCE_ROOTS/.test(x)).length, 2);
});

// ---- orchestrator-chat 007 AC1 ----
test('orchestrator vars: defaults, overrides, bounds; invalid values join the single startup error (AC1)', () => {
  const c = loadConfig(BASE, { cwd });
  assert.equal(c.orchestratorModel, 'sonnet');
  assert.equal(c.orchestratorTimeoutMs, 120_000);
  assert.equal(c.orchestratorDailyTurns, 200);
  assert.equal(c.orchestratorDir, path.join(path.dirname(c.dbFile), 'orchestrator'));
  const o = loadConfig({ ...BASE, ORCHESTRATOR_MODEL: 'haiku', ORCHESTRATOR_TIMEOUT_SECONDS: '10', ORCHESTRATOR_DAILY_TURNS: '0' }, { cwd });
  assert.deepEqual([o.orchestratorModel, o.orchestratorTimeoutMs, o.orchestratorDailyTurns], ['haiku', 10_000, 0]);
  assert.equal(loadConfig({ ...BASE, ORCHESTRATOR_TIMEOUT_SECONDS: '600' }, { cwd }).orchestratorTimeoutMs, 600_000);
  for (const bad of ['9', '601', '1.5', 'abc']) assert.match(problemsOf({ ...BASE, ORCHESTRATOR_TIMEOUT_SECONDS: bad }).join('\n'), /ORCHESTRATOR_TIMEOUT_SECONDS/);
  for (const bad of ['-1', 'x']) assert.match(problemsOf({ ...BASE, ORCHESTRATOR_DAILY_TURNS: bad }).join('\n'), /ORCHESTRATOR_DAILY_TURNS/);
  assert.match(problemsOf({ ...BASE, ORCHESTRATOR_MODEL: '--evil' }).join('\n'), /ORCHESTRATOR_MODEL/);
  const all = problemsOf({ API_KEY: 'k', ORCHESTRATOR_TIMEOUT_SECONDS: '1', ORCHESTRATOR_DAILY_TURNS: '-3', ORCHESTRATOR_MODEL: 'a b' });
  assert.ok(all.length >= 4 && all.some((p) => /MASTER_KEY/.test(p)) && all.some((p) => /ORCHESTRATOR_DAILY_TURNS/.test(p)));
});

test('.env.example documents the orchestrator vars (AC1)', () => {
  const env = fs.readFileSync(path.join(import.meta.dirname, '..', '.env.example'), 'utf8');
  for (const k of ['ORCHESTRATOR_MODEL', 'ORCHESTRATOR_TIMEOUT_SECONDS', 'ORCHESTRATOR_DAILY_TURNS']) assert.match(env, new RegExp(`^${k}=`, 'm'));
});

// ---- protected paths for custom workspace paths (custom-workspace-path 001) ----

test('protectedPaths lists the service folders; the jobs file dir only when JOBS_FILE is set', () => {
  const env = { ...BASE, HOME: '/h/u', DB_FILE: '/var/db/x.db', WORKSPACE_ROOT: '/var/ws', SSH_KEYS_DIR: '/var/keys' };
  const serviceDir = path.resolve(import.meta.dirname, '..');
  const without = loadConfig(env, { cwd });
  assert.deepEqual(without.protectedPaths.map(([, p]) => p), [serviceDir, cwd, '/var/db', '/var/ws', '/var/keys', '/var/db/events']);
  const withJobs = loadConfig({ ...env, JOBS_FILE: '/var/jobs/j.jsonl' }, { cwd });
  assert.deepEqual(withJobs.protectedPaths.find(([l]) => l.includes('JOBS_FILE')), ['the jobs file directory (JOBS_FILE)', '/var/jobs']);
  assert.equal(withJobs.protectedPaths.length, without.protectedPaths.length + 1);
  assert.equal(without.homeDir, '/h/u');
});

test('homeDenied is .claude, .ssh and .config; CLAUDE_CONFIG_DIR joins protectedPaths only when set', () => {
  const env = { ...BASE, HOME: '/h/u' };
  const base = [['$HOME/.claude', '/h/u/.claude'], ['$HOME/.ssh', '/h/u/.ssh'], ['$HOME/.config', '/h/u/.config']];
  const labels = (c) => c.protectedPaths.map(([label]) => label);
  for (const extra of [{}, { CLAUDE_CONFIG_DIR: ' ' }]) {
    const c = loadConfig({ ...env, ...extra }, { cwd });
    assert.deepEqual(c.homeDenied, base);
    assert.ok(!labels(c).includes('CLAUDE_CONFIG_DIR'));
  }
  const set = loadConfig({ ...env, CLAUDE_CONFIG_DIR: '/srv/claude' }, { cwd });
  assert.deepEqual(set.homeDenied, base);
  assert.deepEqual(set.protectedPaths.at(-1), ['CLAUDE_CONFIG_DIR', '/srv/claude']);
});

test('CLAUDE_CONFIG_DIR does not change the EXISTING_SOURCE_ROOTS check', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-roots-'));
  after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...BASE, HOME: '/nonexistent-home', EXISTING_SOURCE_ROOTS: root, CLAUDE_CONFIG_DIR: path.join(root, 'claude') };
  assert.equal(loadConfig(env, { cwd }).existingSourceRoots.length, 1);
});

test('EXISTING_SOURCE_ROOTS may not overlap the jobs file directory', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-roots-'));
  after(() => fs.rmSync(base, { recursive: true, force: true }));
  const jobsDir = path.join(base, 'roots', 'jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  const env = { ...BASE, HOME: '/nonexistent-home', EXISTING_SOURCE_ROOTS: jobsDir, JOBS_FILE: path.join(jobsDir, 'j.jsonl') };
  assert.ok(problemsOf(env).some((p) => /inside the jobs file directory \(JOBS_FILE\)/.test(p)));
});

test('CLAUDE_MAX_TURNS=0 is allowed (no limit); negative and non-integer are problems (AC4)', () => {
  assert.equal(loadConfig({ ...BASE, CLAUDE_MAX_TURNS: '0' }, { cwd }).claudeMaxTurns, 0);
  for (const v of ['-1', '1.5', 'abc']) {
    const problems = problemsOf({ ...BASE, CLAUDE_MAX_TURNS: v });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /CLAUDE_MAX_TURNS/);
  }
});

test('JOB_IDLE_TIMEOUT_SECONDS: 0 = off, N -> ms; negative / non-integer / above the hard cap are problems (AC4)', () => {
  assert.equal(loadConfig({ ...BASE, JOB_IDLE_TIMEOUT_SECONDS: '0' }, { cwd }).jobIdleTimeoutMs, 0);
  assert.equal(loadConfig({ ...BASE, JOB_IDLE_TIMEOUT_SECONDS: '60' }, { cwd }).jobIdleTimeoutMs, 60_000);
  for (const v of ['-1', '1.5', 'abc']) {
    const problems = problemsOf({ ...BASE, JOB_IDLE_TIMEOUT_SECONDS: v });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /JOB_IDLE_TIMEOUT_SECONDS/);
  }
  const over = problemsOf({ ...BASE, JOB_TIMEOUT_SECONDS: '100', JOB_IDLE_TIMEOUT_SECONDS: '101' });
  assert.equal(over.length, 1);
  assert.match(over[0], /JOB_IDLE_TIMEOUT_SECONDS.*JOB_TIMEOUT_SECONDS/);
  // unset idle with a small hard cap: the default is clamped to the cap, not a problem
  assert.equal(loadConfig({ ...BASE, JOB_TIMEOUT_SECONDS: '10' }, { cwd }).jobIdleTimeoutMs, 10_000);
  // problems are listed together with the others
  assert.equal(problemsOf({ ...BASE, JOB_TIMEOUT_SECONDS: '10', JOB_IDLE_TIMEOUT_SECONDS: '20', CLAUDE_MAX_TURNS: '-2' }).length, 2);
});

test('startup config line carries the run limits (AC1)', () => {
  const r = redactConfig(loadConfig(BASE, { cwd }));
  assert.deepEqual([r.jobTimeoutMs, r.jobIdleTimeoutMs, r.claudeMaxTurns], [21_600_000, 1_800_000, 300]);
});

// ---- persistent event log (interactive-long-running-jobs task 011) ----

test('EVENTS_DIR defaults to <dir of DB_FILE>/events, EVENTS_MAX_MB to 50 MiB; both are overridable', () => {
  const c = loadConfig({ ...BASE, DB_FILE: '/var/db/x.db', WORKSPACE_ROOT: '/var/ws' }, { cwd });
  assert.equal(c.eventsDir, '/var/db/events');
  assert.equal(c.eventsMaxBytes, 50 * 1024 * 1024);
  assert.ok(c.protectedPaths.some(([, p]) => p === '/var/db/events'));
  const o = loadConfig({ ...BASE, DB_FILE: '/var/db/x.db', WORKSPACE_ROOT: '/var/ws', EVENTS_DIR: '/var/ev', EVENTS_MAX_MB: '1' }, { cwd });
  assert.equal(o.eventsDir, '/var/ev');
  assert.equal(o.eventsMaxBytes, 1024 * 1024);
});

test('EVENTS_DIR set empty disables the event log (null, not a protected path)', () => {
  const c = loadConfig({ ...BASE, DB_FILE: '/var/db/x.db', WORKSPACE_ROOT: '/var/ws', EVENTS_DIR: '' }, { cwd });
  assert.equal(c.eventsDir, null);
  assert.ok(!c.protectedPaths.some(([l]) => l.includes('EVENTS_DIR')));
});

test('EVENTS_DIR inside WORKSPACE_ROOT is a startup problem; EVENTS_MAX_MB is range checked', () => {
  const p = problemsOf({ ...BASE, DB_FILE: '/var/db/x.db', WORKSPACE_ROOT: '/var/ws', EVENTS_DIR: '/var/ws/ev' });
  assert.ok(p.some((m) => m.includes('EVENTS_DIR must not be inside WORKSPACE_ROOT')), p.join('\n'));
  for (const bad of ['0', '1025', 'x']) {
    assert.ok(problemsOf({ ...BASE, EVENTS_MAX_MB: bad }).some((m) => m.includes('EVENTS_MAX_MB')), bad);
  }
});

test('an EXISTING_SOURCE_ROOTS entry containing EVENTS_DIR is refused', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evsrc-'));
  after(() => fs.rmSync(root, { recursive: true, force: true }));
  const p = problemsOf({ ...BASE, DB_FILE: '/var/db/x.db', WORKSPACE_ROOT: '/var/ws', EVENTS_DIR: path.join(root, 'ev'), EXISTING_SOURCE_ROOTS: root });
  assert.ok(p.some((m) => m.includes('EXISTING_SOURCE_ROOTS') && m.includes('EVENTS_DIR')), p.join('\n'));
});

test('AUTO_CONTINUE_ON_MAX_TURNS defaults to 2, accepts 0-20, rejects anything else (task 009)', () => {
  assert.equal(loadConfig({ ...BASE }, { cwd }).autoContinueOnMaxTurns, 2);
  assert.equal(loadConfig({ ...BASE, AUTO_CONTINUE_ON_MAX_TURNS: '0' }, { cwd }).autoContinueOnMaxTurns, 0);
  assert.equal(loadConfig({ ...BASE, AUTO_CONTINUE_ON_MAX_TURNS: '20' }, { cwd }).autoContinueOnMaxTurns, 20);
  for (const v of ['-1', '21', '1.5', 'x']) {
    const problems = problemsOf({ ...BASE, AUTO_CONTINUE_ON_MAX_TURNS: v });
    assert.equal(problems.length, 1, v);
    assert.match(problems[0], /AUTO_CONTINUE_ON_MAX_TURNS/);
  }
});

test('AUTO_COMMIT_WIP defaults to true and accepts false (task 010)', () => {
  assert.equal(loadConfig({ ...BASE }, { cwd }).autoCommitWip, true);
  assert.equal(loadConfig({ ...BASE, AUTO_COMMIT_WIP: 'false' }, { cwd }).autoCommitWip, false);
});
test('USAGE_LIMIT_RETRY_MINUTES defaults to 60 (1-1440) and USAGE_LIMIT_MAX_AUTO_RESUMES to 5 (0-50) (task 023)', () => {
  const c = loadConfig({ ...BASE }, { cwd });
  assert.deepEqual([c.usageLimitRetryMinutes, c.usageLimitMaxAutoResumes], [60, 5]);
  const d = loadConfig({ ...BASE, USAGE_LIMIT_RETRY_MINUTES: '1440', USAGE_LIMIT_MAX_AUTO_RESUMES: '0' }, { cwd });
  assert.deepEqual([d.usageLimitRetryMinutes, d.usageLimitMaxAutoResumes], [1440, 0]);
  for (const [k, v] of [['USAGE_LIMIT_RETRY_MINUTES', '0'], ['USAGE_LIMIT_RETRY_MINUTES', '1441'], ['USAGE_LIMIT_MAX_AUTO_RESUMES', '51'], ['USAGE_LIMIT_MAX_AUTO_RESUMES', 'x']]) {
    assert.match(problemsOf({ ...BASE, [k]: v })[0], new RegExp(k));
  }
});

test('REQUEST_REMINDER_HOURS defaults to 4 (0-168, 0 = off) and REQUEST_REMINDER_CHECK_SECONDS to 600 (task 024)', () => {
  const c = loadConfig({ ...BASE }, { cwd });
  assert.deepEqual([c.requestReminderHours, c.requestReminderCheckSeconds], [4, 600]);
  assert.equal(loadConfig({ ...BASE, REQUEST_REMINDER_HOURS: '0' }, { cwd }).requestReminderHours, 0);
  for (const [k, v] of [['REQUEST_REMINDER_HOURS', '-1'], ['REQUEST_REMINDER_HOURS', 'x'], ['REQUEST_REMINDER_HOURS', '169'], ['REQUEST_REMINDER_CHECK_SECONDS', '0']]) {
    assert.match(problemsOf({ ...BASE, [k]: v })[0], new RegExp(k));
  }
});

test('task 025 AC1: lane defaults and LONG_JOB_SLOTS validation', () => {
  const c = loadConfig({ ...BASE }, { cwd });
  assert.deepEqual([c.maxConcurrentJobs, c.longJobSlots, c.longJobAfterSeconds], [3, 1, 21600]);
  const d = loadConfig({ ...BASE, MAX_CONCURRENT_JOBS: '4', LONG_JOB_SLOTS: '4', LONG_JOB_AFTER_SECONDS: '60' }, { cwd });
  assert.deepEqual([d.longJobSlots, d.longJobAfterSeconds], [4, 60]);
  assert.match(problemsOf({ ...BASE, LONG_JOB_SLOTS: '0' })[0], /LONG_JOB_SLOTS/);
  assert.match(problemsOf({ ...BASE, LONG_JOB_SLOTS: '4' })[0], /LONG_JOB_SLOTS \(4\).*MAX_CONCURRENT_JOBS \(3\)/);
  assert.match(problemsOf({ ...BASE, MAX_CONCURRENT_JOBS: '1', LONG_JOB_SLOTS: '2' })[0], /LONG_JOB_SLOTS/);
  assert.match(problemsOf({ ...BASE, LONG_JOB_AFTER_SECONDS: '0' })[0], /LONG_JOB_AFTER_SECONDS/);
});

test('task 027 AC4: LIVE_INPUT_MODE accepts interrupt|stream (default interrupt); anything else is a startup problem', () => {
  assert.equal(loadConfig(BASE, { cwd }).liveInputMode, 'interrupt');
  assert.equal(loadConfig({ ...BASE, LIVE_INPUT_MODE: 'stream' }, { cwd }).liveInputMode, 'stream');
  assert.equal(loadConfig({ ...BASE, LIVE_INPUT_MODE: 'interrupt' }, { cwd }).liveInputMode, 'interrupt');
  const problems = problemsOf({ ...BASE, LIVE_INPUT_MODE: 'pipe' });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /LIVE_INPUT_MODE must be one of interrupt, stream \(got "pipe"\)/);
});
