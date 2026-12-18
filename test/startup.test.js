// Covers: T1 at process level — `node src/index.js` with CLAUDE_BIN pointing at test-support/fake-claude.js.
// Spawn with cwd = a fresh tmp dir (so the project's .env is NOT loaded by dotenv) and an explicit env.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FAKE_CLAUDE, createGitFixture } from '../test-support/gitFixture.js';
import { runCli } from '../src/cli.js';
import { openDb, closeDb } from '../src/db.js';
import { createRequestStore } from '../src/requestStore.js';

const INDEX = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'index.js');
const MK = crypto.randomBytes(32).toString('base64');

function cleanEnv(extra) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(REPO_|REPOS_FILE|WORKSPACE_DIR|GIT_|CLAUDE|ANTHROPIC_|API_KEY|PORT|JOB_|LOGS_TAIL|FAKE_CLAUDE|MAX_CONCURRENT|ADMIN_|MASTER_KEY|DB_FILE|WORKSPACE_ROOT|SSH_KEYS_DIR|ALLOW_LOCAL_REPOS|TRUST_PROXY)/.test(k)) delete env[k];
  }
  return { ...env, ...extra };
}

/**
 * Spawn src/index.js from a temp cwd. Resolves helpers to wait for output / exit.
 * repos: undefined -> two local repos; null -> nothing. Repos are imported with `node src/cli.js import` (runCli) before
 * the first start only (while cwd has no database). importEnv: extra env for that import only (token vars).
 */
function startService(extraEnv, { cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-')), repos, importEnv = {} } = {}) {
  if (repos !== null && !fs.existsSync(path.join(cwd, 'data', 'cloud-agent.db'))) {
    const doc = { repos: repos ?? [{ id: 'one', url: path.join(cwd, 'one.git') }, { id: 'two', url: path.join(cwd, 'two.git') }] };
    fs.writeFileSync(path.join(cwd, 'repos.json'), JSON.stringify(doc));
    const err = [];
    const code = runCli(['import', 'repos.json'], { env: { API_KEY: 'k', MASTER_KEY: MK, ALLOW_LOCAL_REPOS: 'true', ...importEnv }, cwd, out: () => {}, err: (m) => err.push(m) });
    assert.equal(code, 0, err.join('\n'));
  }
  const child = spawn(process.execPath, [INDEX], {
    cwd,
    env: cleanEnv({
      API_KEY: 'k',
      MASTER_KEY: MK,
      ALLOW_LOCAL_REPOS: 'true',
      PORT: '0',
      CLAUDE_BIN: FAKE_CLAUDE,
      ...extraEnv,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (c) => { stdout += c; });
  child.stderr.setEncoding('utf8').on('data', (c) => { stderr += c; });
  const exited = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })));
  const waitFor = async (re, ms = 10_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const m = re.exec(stdout);
      if (m) return m;
      if (child.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`timed out waiting for ${re}; stdout=${stdout} stderr=${stderr}`);
  };
  const withTimeout = (ms) => Promise.race([
    exited,
    new Promise((_, rej) => setTimeout(() => { child.kill('SIGKILL'); rej(new Error(`no exit within ${ms}ms; stderr=${stderr}`)); }, ms)),
  ]);
  const cleanup = () => fs.rmSync(cwd, { recursive: true, force: true });
  return { cwd, child, out: () => stdout, err: () => stderr, waitFor, withTimeout, cleanup };
}

test('T1 valid: logs "Claude auth OK" and "Listening on :<port>" (PORT=0); kill with SIGTERM -> exit 0', async () => {
  const s = startService({});
  try {
    await s.waitFor(/Claude auth OK \(claude\.ai, 0\.0\.0-fake \(Claude Code\), probe passed\)/);
    const m = await s.waitFor(/Listening on :(\d+)/);
    const port = Number(m[1]);
    assert.ok(port > 0);
    assert.ok(!s.out().includes('sk-ant-oat01-fake'), 'token leaked into logs');
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(health.status, 200);
    s.child.kill('SIGTERM');
    const { code } = await s.withTimeout(10_000);
    assert.equal(code, 0);
    assert.match(s.out(), /Shutting down/);
  } finally { s.child.kill('SIGKILL'); s.cleanup(); }
});

test('T1 invalid token (FAKE_CLAUDE_AUTH=invalid) -> exits 1 within 10s, stderr has "Claude auth check failed"', async () => {
  const s = startService({ FAKE_CLAUDE_AUTH: 'invalid' });
  try {
    const { code } = await s.withTimeout(10_000);
    assert.equal(code, 1);
    assert.match(s.err(), /Claude auth check failed at probe: .*401/);
    assert.ok(!s.out().includes('Listening'));
  } finally { s.cleanup(); }
});

test('T1 logged out (FAKE_CLAUDE_AUTH=logged_out) -> exits 1', async () => {
  const s = startService({ FAKE_CLAUDE_AUTH: 'logged_out' });
  try {
    const { code } = await s.withTimeout(10_000);
    assert.equal(code, 1);
    assert.match(s.err(), /Claude auth check failed at status/);
  } finally { s.cleanup(); }
});

test('claude --help misses required flags -> auth OK, then exits 1 naming them, never listens', async () => {
  const s = startService({ FAKE_CLAUDE_HELP_FLAGS: '--print,--verbose', CLAUDE_AUTH_PROBE: 'false' });
  try {
    assert.equal((await s.withTimeout(10_000)).code, 1);
    assert.match(s.out(), /Claude auth OK/);
    assert.match(s.err(), /Claude flag check failed at flags: .*--session-id.*--restricted/);
    assert.ok(!s.out().includes('Listening'));
  } finally { s.cleanup(); }
});

test('claude --help cannot run -> exits 1 with the check message', async () => {
  const s = startService({ FAKE_CLAUDE_HELP: 'fail', CLAUDE_AUTH_PROBE: 'false' });
  try {
    assert.equal((await s.withTimeout(10_000)).code, 1);
    assert.match(s.err(), /Claude flag check failed at help: cannot run .* --help: fake help failure/);
    assert.ok(!s.out().includes('Listening'));
  } finally { s.cleanup(); }
});

test('empty database -> starts with 0 repos; a repos.json in the cwd is not read', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-'));
  fs.writeFileSync(path.join(cwd, 'repos.json'), JSON.stringify({ repos: [{ id: 'one', url: path.join(cwd, 'one.git') }] }));
  const s = startService({}, { cwd, repos: null });
  try {
    await s.waitFor(/Repos: \(none\)/);
    const port = Number((await s.waitFor(/Listening on :(\d+)/))[1]);
    const r = await fetch(`http://127.0.0.1:${port}/repos`, { headers: { 'x-api-key': 'k' } });
    assert.deepEqual(await r.json(), []);
    assert.match(s.err(), /no repos configured .*node src\/cli\.js import/);
    assert.doesNotMatch(s.out(), /Imported/);
    s.child.kill('SIGTERM');
    assert.equal((await s.withTimeout(10_000)).code, 0);
  } finally { s.child.kill('SIGKILL'); s.cleanup(); }
});

test('missing MASTER_KEY -> exits 1 before claude is ever run', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-'));
  const rec = path.join(cwd, 'rec.jsonl');
  const s = startService({ MASTER_KEY: '', FAKE_CLAUDE_RECORD: rec }, { cwd });
  try {
    const { code } = await s.withTimeout(10_000);
    assert.equal(code, 1);
    assert.match(s.err(), /MASTER_KEY is required/);
    assert.equal(fs.existsSync(rec), false);
  } finally { s.cleanup(); }
});

test('wrong MASTER_KEY fails before the Claude probe; MASTER_KEY_PREVIOUS rotates; token never logged', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-'));
  const rec = path.join(cwd, 'rec.jsonl');
  const TOKEN = 'ghp_startup_secret_1234';
  const K2 = crypto.randomBytes(32).toString('base64');
  const repos = [{ id: 'web', url: 'https://example.invalid/o/r.git', auth: { tokenEnv: 'GIT_TOKEN_WEB' } }];
  const base = { CLAUDE_AUTH_PROBE: 'false' };
  const noSecrets = (s) => {
    for (const v of [TOKEN, MK, K2]) {
      assert.ok(!s.out().includes(v) && !s.err().includes(v), 'secret value in output');
    }
  };
  let s;
  try {
    s = startService(base, { cwd, repos, importEnv: { GIT_TOKEN_WEB: TOKEN } });
    await s.waitFor(/Repos: web/);
    await s.waitFor(/Listening on :\d+/);
    s.child.kill('SIGTERM');
    assert.equal((await s.withTimeout(10_000)).code, 0);
    noSecrets(s);

    s = startService({ ...base, MASTER_KEY: K2, FAKE_CLAUDE_RECORD: rec }, { cwd, repos });
    assert.equal((await s.withTimeout(10_000)).code, 1);
    assert.match(s.err(), /repo "web": token cannot be decrypted with MASTER_KEY\/MASTER_KEY_PREVIOUS/);
    assert.equal(fs.existsSync(rec), false);
    assert.ok(!s.out().includes('Claude auth OK'));
    noSecrets(s);

    s = startService({ ...base, MASTER_KEY: K2, MASTER_KEY_PREVIOUS: MK }, { cwd, repos });
    await s.waitFor(/Re-encrypted 1 secret\(s\) to key [0-9a-f]{16}/);
    await s.waitFor(/Listening on :\d+/);
    s.child.kill('SIGTERM');
    assert.equal((await s.withTimeout(10_000)).code, 0);
    assert.match(s.err(), /MASTER_KEY_PREVIOUS is set but no stored secret uses it/);
    noSecrets(s);

    s = startService({ ...base, MASTER_KEY: K2 }, { cwd, repos });
    await s.waitFor(/Listening on :\d+/);
    s.child.kill('SIGTERM');
    assert.equal((await s.withTimeout(10_000)).code, 0);
    noSecrets(s);
  } finally { s?.child.kill('SIGKILL'); fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('leftover REPOS_FILE / GIT_TOKEN / GIT_TOKEN_* -> exits 1 at config time naming each, before the DB or claude', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-'));
  const rec = path.join(cwd, 'rec.jsonl');
  const s = startService({ REPOS_FILE: './repos.json', GIT_TOKEN: 'ghp_bare_leftover_1', GIT_TOKEN_WEB: 'ghp_web_leftover_1', FAKE_CLAUDE_RECORD: rec }, { cwd, repos: null });
  try {
    assert.equal((await s.withTimeout(10_000)).code, 1);
    assert.match(s.err(), /GIT_TOKEN, GIT_TOKEN_WEB, REPOS_FILE are no longer read/);
    assert.match(s.err(), /repos\.json mount/);
    assert.match(s.err(), /node src\/cli\.js import <file>/);
    assert.equal(fs.existsSync(rec), false);
    assert.equal(fs.existsSync(path.join(cwd, 'data', 'cloud-agent.db')), false);
    for (const v of ['ghp_bare_leftover_1', 'ghp_web_leftover_1']) assert.ok(!s.out().includes(v) && !s.err().includes(v));
  } finally { s.cleanup(); }
  const s2 = startService({ GIT_TOKEN_WEB: 'x' }); // database already holds repos: still fatal
  try {
    assert.equal((await s2.withTimeout(10_000)).code, 1);
    assert.match(s2.err(), /GIT_TOKEN_WEB is no longer read/);
  } finally { s2.cleanup(); }
});

test('local repos need ALLOW_LOCAL_REPOS=true', async () => {
  const s = startService({ ALLOW_LOCAL_REPOS: '' });
  try {
    assert.equal((await s.withTimeout(10_000)).code, 1);
    assert.match(s.err(), /ALLOW_LOCAL_REPOS=true/);
  } finally { s.cleanup(); }
});

test('old REPO_URL setup -> exits 1 pointing at the database', async () => {
  const s = startService({ REPO_URL: '/tmp/x.git' });
  try {
    const { code } = await s.withTimeout(10_000);
    assert.equal(code, 1);
    assert.match(s.err(), /REPO_URL is no longer read: repos and their tokens are stored in the database/);
  } finally { s.cleanup(); }
});

test('logs the configured repos and admin state; /admin is off without ADMIN_PASSWORD', async () => {
  const s = startService({ MAX_CONCURRENT_JOBS: '2' });
  try {
    await s.waitFor(/Repos: one, two \(max 2 concurrent jobs; long-job lane: 1 slot, a chain is long after 21600s\)/);
    await s.waitFor(/Admin dashboard: disabled/);
    const port = Number((await s.waitFor(/Listening on :(\d+)/))[1]);
    assert.equal((await fetch(`http://127.0.0.1:${port}/admin/`)).status, 404);
    const r = await fetch(`http://127.0.0.1:${port}/repos`, { headers: { 'x-api-key': 'k' } });
    assert.deepEqual((await r.json()).map((x) => x.id), ['one', 'two']);
    s.child.kill('SIGTERM');
    assert.equal((await s.withTimeout(10_000)).code, 0);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(s.cwd, 'data', 'cloud-agent.db')).mode & 0o777, 0o600);
    }
  } finally { s.child.kill('SIGKILL'); s.cleanup(); }
});

test('JOBS_FILE: finished jobs survive a restart (end to end with a real repo + fake claude)', async () => {
  const fx = createGitFixture();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-'));
  const repos = [{ id: 'fx', url: fx.originUrl }];
  const env = { JOBS_FILE: './data/jobs.jsonl', ADMIN_PASSWORD: 'admin-secret-pw', CLAUDE_AUTH_PROBE: 'false' };
  let s = startService(env, { cwd, repos });
  try {
    let port = Number((await s.waitFor(/Listening on :(\d+)/))[1]);
    const res = await fetch(`http://127.0.0.1:${port}/fx/run-agent`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'k' }, body: JSON.stringify({ prompt: 'hi [[fake:success]]', branch: 'main' }),
    });
    assert.equal(res.status, 202);
    const { id } = await res.json();
    let job;
    for (let i = 0; i < 100; i++) {
      job = await (await fetch(`http://127.0.0.1:${port}/fx/run-agent/${id}`, { headers: { 'x-api-key': 'k' } })).json();
      if (['succeeded', 'failed', 'timeout'].includes(job.status)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(job.status, 'succeeded', job.error);
    s.child.kill('SIGTERM');
    assert.equal((await s.withTimeout(10_000)).code, 0);
    assert.ok(fs.existsSync(path.join(cwd, 'workspaces', 'fx', '.git')), 'repo cloned under workspaces/<id>');

    s = startService(env, { cwd, repos });
    await s.waitFor(/Listening/);
    await s.waitFor(/Jobs file: .*jobs\.jsonl \(1 jobs loaded, 0 interrupted\)/);
    port = Number((await s.waitFor(/Listening on :(\d+)/))[1]);
    const again = await (await fetch(`http://127.0.0.1:${port}/fx/run-agent/${id}`, { headers: { 'x-api-key': 'k' } })).json();
    assert.equal(again.status, 'succeeded');
    assert.equal(again.result, job.result);
    const admin = await fetch(`http://127.0.0.1:${port}/admin/api/repos/fx`, {
      headers: { authorization: `Basic ${Buffer.from('admin:admin-secret-pw').toString('base64')}` },
    });
    const repo = await admin.json();
    assert.equal(repo.health, 'ok');
    assert.equal(repo.cloned, true);
    assert.deepEqual(repo.recent_jobs.map((j) => j.id), [id]);
    s.child.kill('SIGTERM');
    assert.equal((await s.withTimeout(10_000)).code, 0);
    assert.doesNotMatch(s.err(), /REPOS_FILE|GIT_TOKEN/);
  } finally { s.child.kill('SIGKILL'); s.cleanup(); fx.cleanup(); }
});

test('CLAUDE_AUTH_PROBE=false -> starts with "probe skipped" even with an invalid login', async () => {
  const s = startService({ FAKE_CLAUDE_AUTH: 'invalid', CLAUDE_AUTH_PROBE: 'false' });
  try {
    await s.waitFor(/Claude auth OK \(claude\.ai, .*probe skipped\)/);
    await s.waitFor(/Listening on :\d+/);
    s.child.kill('SIGINT');
    const { code } = await s.withTimeout(10_000);
    assert.equal(code, 0);
  } finally { s.child.kill('SIGKILL'); s.cleanup(); }
});

test('claude never sees API_KEY, ADMIN_PASSWORD, MASTER_KEY or an env var holding a repo token (warned)', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-'));
  const rec = path.join(cwd, 'rec.jsonl');
  const repos = [{ id: 'web', url: 'https://example.invalid/o/r.git', auth: { tokenEnv: 'MY_REPO_PAT' } }];
  const s = startService({
    ADMIN_PASSWORD: 'admin-secret-pw', MASTER_KEY_PREVIOUS: crypto.randomBytes(32).toString('base64'), MY_REPO_PAT: 'pat-secret-1234',
    FAKE_CLAUDE_RECORD: rec,
  }, { cwd, repos, importEnv: { MY_REPO_PAT: 'pat-secret-1234' } });
  try {
    await s.waitFor(/Claude auth OK/);
    await s.waitFor(/Listening on :\d+/);   // signal handlers are installed by then
    const entries = fs.readFileSync(rec, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(entries.length >= 2, `expected auth status + probe records, got ${entries.length}`);
    for (const e of entries) {
      for (const k of ['API_KEY', 'ADMIN_PASSWORD', 'MASTER_KEY', 'MASTER_KEY_PREVIOUS', 'MY_REPO_PAT']) {
        assert.ok(!e.envKeys.includes(k), `${k} reached claude (${e.argv.join(' ')})`);
      }
    }
    assert.ok(!s.out().includes('pat-secret'), 'repo token leaked into logs');
    assert.match(s.err(), /WARNING: MY_REPO_PAT holds the token of repo "web"/);
    assert.ok(!s.err().includes('pat-secret-1234'));
    s.child.kill('SIGTERM');
    assert.equal((await s.withTimeout(10_000)).code, 0);
  } finally { s.child.kill('SIGKILL'); s.cleanup(); }
});

test('admin API: a repo created over HTTP is persisted and loaded on the next start', async () => {
  const env = { ADMIN_PASSWORD: 'admin-pw-123456' };
  const s1 = startService(env, { repos: null });
  try {
    const port = Number((await s1.waitFor(/Listening on :(\d+)/))[1]);
    const res = await fetch(`http://127.0.0.1:${port}/admin/api/repos`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from('admin:admin-pw-123456').toString('base64')}`,
        'content-type': 'application/json',
        'x-admin-request': '1',
      },
      body: JSON.stringify({ id: 'loc', url: path.join(s1.cwd, 'loc.git') }),
    });
    assert.equal(res.status, 201, await res.clone().text());
    await s1.waitFor(/\[audit\] admin \(.+\) repo\.create loc /);
    s1.child.kill('SIGTERM');
    assert.equal((await s1.withTimeout(10_000)).code, 0);
  } catch (err) {
    s1.child.kill('SIGKILL');
    s1.cleanup();
    throw err;
  }
  const s2 = startService(env, { cwd: s1.cwd, repos: null });
  try {
    await s2.waitFor(/Repos: loc/);
    const port = Number((await s2.waitFor(/Listening on :(\d+)/))[1]);
    const r = await fetch(`http://127.0.0.1:${port}/repos`, { headers: { 'x-api-key': 'k' } });
    assert.deepEqual(await r.json(), [{ id: 'loc', default_branch: 'main' }]);
    s2.child.kill('SIGTERM');
    assert.equal((await s2.withTimeout(10_000)).code, 0);
  } finally { s2.child.kill('SIGKILL'); s2.cleanup(); }
});

test('wiring: the running service refuses custom workspace paths that overlap its own folders (custom-workspace-path 001)', async () => {
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wiring-ws-')));
  const claudeDir = path.join(outside, 'claude', 'cfg');
  fs.mkdirSync(claudeDir, { recursive: true });
  const s = startService({ ADMIN_PASSWORD: 'admin-pw-123456', CLAUDE_CONFIG_DIR: claudeDir }, { repos: null });
  try {
    const port = (await s.waitFor(/Listening on :(\d+)/))[1];
    const create = (workspacePath) => fetch(`http://127.0.0.1:${port}/admin/api/repos`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from('admin:admin-pw-123456').toString('base64')}`,
        'content-type': 'application/json',
        'x-admin-request': '1',
      },
      body: JSON.stringify({ id: 'loc', url: path.join(s.cwd, 'loc.git'), workspacePath }),
    });
    for (const [p, label] of [[path.join(s.cwd, 'data'), /DB_FILE/], [path.dirname(claudeDir), /CLAUDE_CONFIG_DIR/]]) {
      const res = await create(p);
      assert.equal(res.status, 400, p);
      assert.ok((await res.json()).problems.some((x) => label.test(x)), p);
    }
    assert.equal((await create(path.join(outside, 'app'))).status, 201);
  } finally {
    s.child.kill('SIGKILL');
    s.cleanup();
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('task 005 AC6: JOBS_FILE unset -> exactly one warning that history is lost but input requests survive; none when set', async () => {
  const re = /WARNING: JOBS_FILE is not set: job history and paused job context are lost on restart; input requests still survive/g;
  for (const [jobsFile, count] of [['', 1], ['./jobs.jsonl', 0]]) {
    const s = startService({ JOBS_FILE: jobsFile });
    try {
      await s.waitFor(/Listening on :\d+/);
      s.child.kill('SIGTERM');
      await s.withTimeout(10_000);
      assert.equal(s.err().match(re)?.length ?? 0, count, s.err());
    } finally {
      s.child.kill('SIGKILL');
      s.cleanup();
    }
  }
});

test('task 006: the running service audits job.create (request store wired into the public and admin run routes)', async () => {
  const s = startService({ ADMIN_PASSWORD: 'admin-pw-123456' });
  try {
    const base = `http://127.0.0.1:${(await s.waitFor(/Listening on :(\d+)/))[1]}`;
    const admin = {
      authorization: `Basic ${Buffer.from('admin:admin-pw-123456').toString('base64')}`,
      'content-type': 'application/json',
      'x-admin-request': '1',
    };
    const body = JSON.stringify({ prompt: 'p' });
    const a = await fetch(`${base}/one/run-agent`, { method: 'POST', headers: { 'x-api-key': 'k', 'content-type': 'application/json' }, body });
    assert.equal(a.status, 202);
    const b = await fetch(`${base}/admin/api/repos/two/run`, { method: 'POST', headers: admin, body });
    assert.equal(b.status, 202);
    await s.waitFor(/\[audit\] api \(.+\) job\.create one /);
    await s.waitFor(/\[audit\] admin \(.+\) job\.create two /);
    const { entries } = await (await fetch(`${base}/admin/api/audit`, { headers: admin })).json();
    assert.equal(entries.filter((e) => e.action === 'job.create').length, 2);
  } finally { s.child.kill('SIGKILL'); s.cleanup(); }
});

test('wiring: DELETE of a project with an open request is 409 until it is abandoned (agent-resume task 009 AC2, AC4)', async () => {
  const s = startService({ ADMIN_PASSWORD: 'admin-secret-pw' });
  try {
    const port = (await s.waitFor(/Listening on :(\d+)/))[1];
    const db = openDb(path.join(s.cwd, 'data', 'cloud-agent.db'));
    const requests = createRequestStore({ db });
    const id = requests.tx(() => requests.insert({ repoId: 'one', jobId: 'job_1', sessionId: 's', cwd: '/x', prompt: 'p', reason: 'asked' }));
    const api = (method, p, body) => fetch(`http://127.0.0.1:${port}/admin/api${p}`, {
      method,
      headers: {
        authorization: `Basic ${Buffer.from('admin:admin-secret-pw').toString('base64')}`,
        'content-type': 'application/json',
        'x-admin-request': '1',
      },
      body: JSON.stringify(body),
    });
    const refused = await api('DELETE', '/repos/one', {});
    assert.equal(refused.status, 409);
    assert.deepEqual(await refused.json(), { error: `project waits for an answer to #${id}; abandon it first` });
    const patch = await api('PATCH', '/repos/one', { url: path.join(s.cwd, 'moved.git') });
    assert.equal(patch.status, 409);
    closeDb(db);
    assert.equal((await api('POST', `/requests/${id}/abandon`, {})).status, 200);
    assert.equal((await api('DELETE', '/repos/one', {})).status, 204);
    s.child.kill('SIGTERM');
    await s.withTimeout(10_000);
  } finally {
    s.child.kill('SIGKILL');
    s.cleanup();
  }
});

/** Import three local repos into a fresh cwd, then set stored custom paths directly (import has no workspacePath). */
function withCustomPaths(paths) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'startup-')));
  const ids = ['one', 'two', 'three'];
  fs.writeFileSync(path.join(cwd, 'repos.json'), JSON.stringify({ repos: ids.map((id) => ({ id, url: path.join(cwd, `${id}.git`) })) }));
  const err = [];
  assert.equal(runCli(['import', 'repos.json'], { env: { API_KEY: 'k', MASTER_KEY: MK, ALLOW_LOCAL_REPOS: 'true' }, cwd, out: () => {}, err: (m) => err.push(m) }), 0, err.join('\n'));
  const db = openDb(path.join(cwd, 'data', 'cloud-agent.db'));
  for (const [id, p] of Object.entries(paths(cwd))) db.prepare('UPDATE repos SET workspace_path = ? WHERE id = ?').run(p, id);
  closeDb(db);
  return cwd;
}

test('custom workspace paths: starts, with exactly one line per missing folder and none otherwise', async () => {
  // Folders outside the service's cwd, which is itself a protected path.
  const folders = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'custom-')));
  fs.mkdirSync(path.join(folders, 'there'));
  const cwd = withCustomPaths(() => ({ one: path.join(folders, 'gone'), two: path.join(folders, 'there') })); // three: default
  const s = startService({ CLAUDE_AUTH_PROBE: 'false' }, { cwd });
  try {
    await s.waitFor(/Listening on :\d+/);
    s.child.kill('SIGTERM');
    assert.equal((await s.withTimeout(10_000)).code, 0);
    const lines = `${s.out()}\n${s.err()}`.split('\n').filter((l) => l.includes('custom folder'));
    assert.deepEqual(lines, [`[startup] repo one: custom folder ${path.join(folders, 'gone')} does not exist; it will be cloned on the next job (in Docker, check the bind mount)`]);
  } finally { s.child.kill('SIGKILL'); s.cleanup(); fs.rmSync(folders, { recursive: true, force: true }); }
});

test('custom workspace paths: a path inside WORKSPACE_ROOT or overlapping another fails startup with one error', async () => {
  const folders = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'custom-')));
  const cwd = withCustomPaths(() => ({
    one: path.join(folders, 'ws', 'app'), two: path.join(folders, 'p'), three: path.join(folders, 'p', 'sub'),
  }));
  const s = startService({ WORKSPACE_ROOT: path.join(folders, 'ws') }, { cwd });
  try {
    assert.equal((await s.withTimeout(10_000)).code, 1);
    assert.equal(s.err().match(/Invalid repos in /g)?.length, 1);
    assert.match(s.err(), /- repo "one": workspacePath must not be, contain or be inside WORKSPACE_ROOT/);
    assert.match(s.err(), /- repo "three": workspacePath .* overlaps project "two"/);
    assert.ok(!s.out().includes('Listening'));
  } finally { s.child.kill('SIGKILL'); s.cleanup(); fs.rmSync(folders, { recursive: true, force: true }); }
});

// The resume path of a custom-path repo through the running service (HTTP API, fake claude, real git).
test('custom workspace path: answering a request after the folder origin changed fails the resume job in pulling (custom-workspace-path AC8)', async () => {
  const fx = createGitFixture();
  const folders = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'custom-')));
  const folder = path.join(folders, 'app');
  const record = path.join(folders, 'claude.jsonl');
  const s = startService({ ADMIN_PASSWORD: 'admin-pw-123456', CLAUDE_AUTH_PROBE: 'false', FAKE_CLAUDE_RECORD: record }, { repos: null });
  try {
    const base = `http://127.0.0.1:${(await s.waitFor(/Listening on :(\d+)/))[1]}`;
    const headers = {
      authorization: `Basic ${Buffer.from('admin:admin-pw-123456').toString('base64')}`,
      'content-type': 'application/json',
      'x-admin-request': '1',
      'x-api-key': 'k',
    };
    const post = async (url, body, status) => {
      const res = await fetch(`${base}${url}`, { method: 'POST', headers, body: JSON.stringify(body) });
      const text = await res.text();
      assert.equal(res.status, status, text);
      return JSON.parse(text);
    };
    const finished = async (id) => {
      const end = Date.now() + 20_000;
      for (;;) {
        const job = await (await fetch(`${base}/web/run-agent/${id}`, { headers })).json();
        if (['succeeded', 'failed', 'timeout'].includes(job.status)) return job;
        assert.ok(Date.now() < end, `job ${id} is still ${job.status}`);
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    const claudeRuns = () => fs.readFileSync(record, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.argv.includes('-p'));

    await post('/admin/api/repos', { id: 'web', url: fx.originUrl, workspacePath: folder }, 201);
    const asked = await finished((await post('/web/run-agent', { prompt: '[[fake:needs_input]]' }, 202)).id);
    assert.equal(asked.status, 'succeeded', asked.error);
    execFileSync('git', ['-C', folder, 'remote', 'set-url', 'origin', 'https://x:secret@example.invalid/o/r.git']);

    const answer = await post(`/admin/api/requests/${asked.request_id}/answer`, { option: 1 }, 202);
    const resume = await finished(answer.job_id);
    assert.deepEqual([resume.status, resume.resume_of, resume.error], ['failed', asked.id,
      'git validate failed: workspace origin contains credentials; remove them with: git remote set-url origin https://example.invalid/o/r.git']);
    assert.ok(!JSON.stringify(resume).includes('secret'));
    assert.equal(claudeRuns().length, 1, 'claude ran for the asking job only');
  } finally {
    s.child.kill('SIGKILL');
    s.cleanup();
    fx.cleanup();
    fs.rmSync(folders, { recursive: true, force: true });
  }
});

test('task 007 (interactive-long-running-jobs) AC3, AC3b, AC6: after a kill, the next start turns interrupted jobs into resumable requests and posts one chat line', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-'));
  const snap = (over) => ({
    repo_id: 'one', status: 'running', prompt: 'long task', branch: 'main', created_at: '2026-01-01T00:00:00.000Z', started_at: null, finished_at: null,
    result: null, error: null, claude: null, session_id: 'sess-a', history: [], ...over,
  });
  const meta = { session_id: 'sess-a', total_cost_usd: null, num_turns: null, duration_ms: null, subtype: null, is_error: null };
  const pending = { actor: 'ops', texts: ['use tabs'] };
  const jobs = [
    snap({ id: 'job_running_init', claude: meta, cwd: '/ws/one' }),
    snap({ id: 'job_new_queued', repo_id: 'two', status: 'queued', created_at: '2026-01-01T00:00:01.000Z' }),
    snap({ id: 'job_done_pending', repo_id: 'two', status: 'cancelled', claude: meta, cwd: '/ws/two', pending_message: pending, created_at: '2026-01-01T00:00:02.000Z' }),
  ];
  fs.mkdirSync(path.join(cwd, 'data'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'data', 'jobs.jsonl'), `${jobs.map((j) => JSON.stringify(j)).join('\n')}\n`);
  const s = startService({ JOBS_FILE: './data/jobs.jsonl', CLAUDE_AUTH_PROBE: 'false' }, { cwd });
  try {
    await s.waitFor(/Jobs file: .*jobs\.jsonl \(3 jobs loaded, 2 interrupted\)/);
    await s.waitFor(/Listening/);
    s.child.kill('SIGTERM');
    assert.equal((await s.withTimeout(10_000)).code, 0);
    const db = openDb(path.join(cwd, 'data', 'cloud-agent.db'));
    try {
      const requests = createRequestStore({ db });
      const one = requests.getByJob('job_running_init');
      assert.deepEqual([one.state, one.detail, one.reason, one.session_id, one.cwd, one.options], ['open', 'interrupted', 'failed', 'sess-a', '/ws/one', ['Continue where you stopped.']]);
      assert.equal(requests.getByJob('job_new_queued'), null);
      const two = requests.getByJob('job_done_pending');
      assert.equal(two.detail, 'interrupted');
      assert.equal(two.options[0], 'Message from ops while you were working:\nuse tabs\n\nTake this into account and continue the task.');
      const chat = db.prepare("SELECT conversation_id, text FROM chat_messages WHERE conversation_id LIKE 'project:%' ORDER BY id").all().map((m) => ({ ...m }));
      assert.deepEqual(chat, [
        { conversation_id: 'project:one', text: `#${one.id} job job_running_init was interrupted by a service restart (resume possible)` },
        { conversation_id: 'project:two', text: `#${two.id} job job_done_pending was interrupted by a service restart (resume possible)` },
      ]);
    } finally { closeDb(db); }
    const file = fs.readFileSync(path.join(cwd, 'data', 'jobs.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const byId = Object.fromEntries(file.map((j) => [j.id, j]));
    assert.deepEqual([byId.job_running_init.status, byId.job_running_init.error], ['failed', 'Service restarted while job was running']);
    assert.equal(byId.job_new_queued.error, 'Service restarted while job was running');
    assert.equal(byId.job_done_pending.pending_message, null); // cleared, and written to JOBS_FILE
  } finally { s.child.kill('SIGKILL'); s.cleanup(); }
});
