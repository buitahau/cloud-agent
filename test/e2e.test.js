// Covers: T3, T5, T6, T7, T8 against the REAL claude CLI and a REAL target repo, plus the in-place project admin API
// flows (existing-source-folder 003 E2E-1..3) and the in-place run scenarios (existing-source-folder 004 E2E-1..3, AC6). Opt-in: E2E=1 (npm run test:e2e).
// The T-suite runs against a copy (VACUUM INTO, via `node src/cli.js backup`) of the project's DB_FILE, decrypted with MASTER_KEY
// from .env: add the target repo first (dashboard, admin API or node src/cli.js import). Costs subscription usage. T7/T8 assertions are
// heuristic (result text mentions the agent/skill) — confirm manually via logs_tail as well.
// The in-place block needs no .env, no repo and no claude run: it spawns its own service on a temp DB and temp folders.
//
// How it runs: spawns `node src/index.js` with cwd = project root (so dotenv loads the real .env), PORT=0,
// then drives it over HTTP exactly like a caller would.
//
// Optional knobs (env):
//   E2E_REPO=<id>                    repo id in the database (default: the first repo)
//   E2E_BRANCHES=main,dev            branches for T6 (both must exist on origin)
//   E2E_MARKER_CONTENT=<text>        T5: expected content of MARKER.txt on the repo's defaultBranch (push it first). If unset,
//                                    T5 only checks that `commit` equals `git ls-remote` HEAD of that branch.
//   E2E_T7_EXPECT=<regex>            T7: regex the result must match (default /test|pass|fail/i)
//   E2E_T8_PROMPT=<prompt>           T8: prompt that triggers a repo skill / slash command (T8 skipped if unset)
//   E2E_T8_EXPECT=<regex>            T8: regex matched against result + logs_tail
//   E2E_JOB_WAIT_SECONDS=1800        max wait per job
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run against real claude';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 1800) * 1000;
const T = { skip: SKIP, timeout: JOB_WAIT_MS + 60_000 };

/** @type {import('node:child_process').ChildProcess|null} */
let service = null;
let base = '';
let apiKey = '';
let config = null;
/** @type {{ id: string, url: string, defaultBranch: string, sshKeyPath: string|null, token: string|null }|null} */
let repo = null;
let serviceLog = '';
let tmp = '';

async function startJobFlow() {
  if (SKIP) return;
  const dotenv = await import('dotenv');
  const parsed = dotenv.config({ path: path.join(ROOT, '.env') }).parsed ?? {};
  const env = { ...parsed, ...process.env };
  const { loadConfig } = await import('../src/config.js');
  const { runCli } = await import('../src/cli.js');
  const { openDb, closeDb } = await import('../src/db.js');
  const { createRepoStore } = await import('../src/repoStore.js');
  config = loadConfig(env, { cwd: ROOT }); // fails like the service would (e.g. a leftover GIT_TOKEN_* in .env)
  apiKey = config.apiKey;
  if (!fs.existsSync(config.dbFile)) throw new Error(`no database at ${config.dbFile}: add the target repo first (admin dashboard/API or node src/cli.js import repos.json)`);
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-'));
  const dbCopy = path.join(tmp, 'cloud-agent.db');
  const errs = [];
  if (runCli(['backup', dbCopy], { env: { DB_FILE: config.dbFile }, cwd: ROOT, out: () => {}, err: (m) => errs.push(m) }) !== 0) throw new Error(errs.join('\n'));
  const db = openDb(dbCopy);
  try {
    const store = createRepoStore({ db, keyRing: config.keyRing });
    const rec = process.env.E2E_REPO ? store.get(process.env.E2E_REPO) : store.list()[0] ?? null;
    if (!rec) throw new Error(process.env.E2E_REPO ? `E2E_REPO "${process.env.E2E_REPO}" is not in ${config.dbFile}` : `no repos in ${config.dbFile}`);
    repo = { id: rec.id, url: rec.url, defaultBranch: rec.defaultBranch, sshKeyPath: rec.sshKeyPath, token: store.getToken(rec.id) };
  } finally { closeDb(db); }
  const serviceEnv = { ...process.env, PORT: '0', DB_FILE: dbCopy }; // MASTER_KEY etc. come from .env (dotenv, cwd ROOT)

  service = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], {
    cwd: ROOT,
    env: serviceEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  service.stdout.setEncoding('utf8').on('data', (c) => { serviceLog += c; });
  service.stderr.setEncoding('utf8').on('data', (c) => { serviceLog += c; });
  const end = Date.now() + 180_000;
  while (Date.now() < end) {
    const m = /Listening on :(\d+)/.exec(serviceLog);
    if (m) { base = `http://127.0.0.1:${m[1]}`; return; }
    if (service.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`service did not start:\n${serviceLog}`);
}

async function stopJobFlow() {
  if (service && service.exitCode === null) {
    service.kill('SIGTERM');
    await new Promise((r) => { service.on('close', r); setTimeout(r, 15_000); });
  }
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
}

async function submit(body) {
  const res = await fetch(`${base}/${repo.id}/run-agent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 202);
  const json = await res.json();
  assert.equal(json.status, 'queued');
  return json.id;
}

/** Poll every 2s until terminal; returns { job, seen } where seen = distinct statuses in order. */
async function waitJob(id) {
  const seen = [];
  const end = Date.now() + JOB_WAIT_MS;
  while (Date.now() < end) {
    const res = await fetch(`${base}/${repo.id}/run-agent/${id}`, { headers: { 'x-api-key': apiKey } });
    assert.equal(res.status, 200);
    const job = await res.json();
    if (seen[seen.length - 1] !== job.status) seen.push(job.status);
    if (['succeeded', 'failed', 'timeout'].includes(job.status)) return { job, seen };
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`job ${id} did not finish within ${JOB_WAIT_MS}ms`);
}

const explain = (job) => `status=${job.status} error=${job.error}\nlogs_tail:\n${job.logs_tail}`;

async function remoteHead(branch) {
  const { buildGitEnv } = await import('../src/gitSync.js');
  const { runProcess } = await import('../src/lib/processRunner.js');
  const r = await runProcess({
    cmd: 'git',
    args: ['ls-remote', '--', repo.url, `refs/heads/${branch}`],
    env: buildGitEnv({ baseEnv: process.env, repoUrl: repo.url, sshKeyPath: repo.sshKeyPath, token: repo.token }),
    timeoutMs: 60_000,
  });
  assert.equal(r.code, 0, r.stderr);
  return r.stdout.split(/\s+/)[0];
}

describe('job flow against the real claude CLI (T3-T8)', { skip: SKIP }, () => {
  before(startJobFlow);
  after(stopJobFlow);

  test('T3: "say hello" job reaches succeeded with non-empty result', T, async () => {
    const id = await submit({ prompt: 'say hello' });
    const { job, seen } = await waitJob(id);
    assert.equal(job.status, 'succeeded', explain(job));
    assert.ok(job.result && job.result.trim().length > 0);
    assert.ok(job.commit);
    assert.equal(seen[seen.length - 1], 'succeeded');
    // Polling every 2s may miss short phases, but order must be preserved.
    const order = ['queued', 'pulling', 'running', 'succeeded'];
    const idx = seen.map((s) => order.indexOf(s));
    assert.deepEqual(idx, [...idx].sort((a, b) => a - b), `status order ${seen.join(' -> ')}`);
  });

  test('T5: push MARKER.txt to the repo\'s default branch (manual precondition), prompt asks for its content -> result contains it', T, async () => {
    const head = await remoteHead(repo.defaultBranch);
    const id = await submit({ prompt: 'What is the content of MARKER.txt? Reply with the content only.' });
    const { job } = await waitJob(id);
    assert.equal(job.status, 'succeeded', explain(job));
    assert.ok(head.startsWith(job.commit), `commit ${job.commit} != origin ${head}`);
    if (process.env.E2E_MARKER_CONTENT) assert.ok(job.result.includes(process.env.E2E_MARKER_CONTENT.trim()), job.result);
  });

  test('T6: branch:"main" and branch:"dev" jobs report matching branch and commit', T, async () => {
    const branches = (process.env.E2E_BRANCHES || 'main,dev').split(',').map((b) => b.trim()).filter(Boolean);
    for (const branch of branches) {
      const head = await remoteHead(branch);
      const id = await submit({ prompt: 'Reply with exactly: OK', branch });
      const { job } = await waitJob(id);
      assert.equal(job.status, 'succeeded', explain(job));
      assert.equal(job.branch, branch);
      assert.ok(head.startsWith(job.commit), `${branch}: commit ${job.commit} != origin ${head}`);
    }
  });

  test('T7: "Please use test agent to test e2e test suite of feature A" -> succeeded, result summarizes pass/fail', T, async () => {
    const id = await submit({ prompt: 'Please use test agent to test e2e test suite of feature A' });
    const { job } = await waitJob(id);
    assert.equal(job.status, 'succeeded', explain(job));
    const expect = new RegExp(process.env.E2E_T7_EXPECT || 'test|pass|fail', 'i');
    assert.match(job.result, expect);
    console.log(`[T7] result:\n${job.result}\n[T7] logs_tail:\n${job.logs_tail}`);
  });

  test('T8: prompt triggering a repo skill/slash command -> visible in result/logs_tail',
    { ...T, skip: SKIP || (process.env.E2E_T8_PROMPT ? false : 'set E2E_T8_PROMPT (and E2E_T8_EXPECT) to run T8') },
    async () => {
      const id = await submit({ prompt: process.env.E2E_T8_PROMPT });
      const { job } = await waitJob(id);
      assert.equal(job.status, 'succeeded', explain(job));
      if (process.env.E2E_T8_EXPECT) {
        assert.match(`${job.result}\n${job.logs_tail}`, new RegExp(process.env.E2E_T8_EXPECT, 'i'));
      }
      console.log(`[T8] result:\n${job.result}`);
    });
});

// ---- in-place projects (existing-source-folder, task 003) -------------------------------------------------------
// Own service on a temp DB, temp WORKSPACE_ROOT and a temp EXISTING_SOURCE_ROOTS folder. No claude run, no .env.

const IP_ADMIN_USER = 'e2e-admin';

/** @param {Record<string, string|undefined>} env @returns {Record<string, string|undefined>} process env minus settings this suite sets itself */
function inheritedEnv(env) {
  const own = /^(API_KEY|MASTER_KEY|MASTER_KEY_PREVIOUS|ADMIN_USER|ADMIN_PASSWORD|DB_FILE|WORKSPACE_ROOT|EXISTING_SOURCE_ROOTS|ALLOW_LOCAL_REPOS|PORT|REPOS_FILE|GIT_TOKEN.*|REPO_URL|REPO_BRANCH|WORKSPACE_DIR|GIT_SSH_KEY_PATH)$/;
  return Object.fromEntries(Object.entries(env).filter(([k]) => !own.test(k)));
}

describe('in-place projects through the admin API (no claude run)', { skip: SKIP, timeout: 300_000 }, () => {
  /** @type {{ child: import('node:child_process').ChildProcess, base: string, log: string, dir: string, roots: string, outside: string, workspaces: string, apiKey: string, adminPassword: string }|null} */
  let ip = null;

  const admin = (method, p, body) => fetch(`${ip.base}${p}`, {
    method,
    headers: {
      authorization: `Basic ${Buffer.from(`${IP_ADMIN_USER}:${ip.adminPassword}`).toString('base64')}`,
      'content-type': 'application/json',
      'x-admin-request': '1',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  /** Creates a folder under the roots and registers it as an in-place project; asserts 201. */
  async function createInPlace(id, rel = id) {
    const dir = path.join(ip.roots, rel);
    fs.mkdirSync(dir, { recursive: true });
    const res = await admin('POST', '/admin/api/repos', { id, sourcePath: dir });
    const text = await res.text();
    assert.equal(res.status, 201, text);
    return { dir, real: fs.realpathSync(dir), body: JSON.parse(text) };
  }

  before(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-inplace-'));
    const roots = path.join(dir, 'projects');
    const outside = path.join(dir, 'outside');
    const workspaces = path.join(dir, 'workspaces');
    fs.mkdirSync(roots);
    fs.mkdirSync(outside);
    const apiKey = crypto.randomBytes(24).toString('base64url');
    const adminPassword = crypto.randomBytes(24).toString('base64url');
    const env = {
      ...inheritedEnv(process.env),
      PORT: '0',
      DB_FILE: path.join(dir, 'db', 'cloud-agent.db'),
      WORKSPACE_ROOT: workspaces,
      EXISTING_SOURCE_ROOTS: fs.realpathSync(roots),
      ALLOW_LOCAL_REPOS: 'false', // AC1: the in-place create must work with local repos disabled
      API_KEY: apiKey,
      MASTER_KEY: crypto.randomBytes(32).toString('base64'),
      ADMIN_USER: IP_ADMIN_USER,
      ADMIN_PASSWORD: adminPassword,
    };
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    ip = { child, base: '', log: '', dir, roots: fs.realpathSync(roots), outside, workspaces, apiKey, adminPassword };
    child.stdout.setEncoding('utf8').on('data', (c) => { ip.log += c; });
    child.stderr.setEncoding('utf8').on('data', (c) => { ip.log += c; });
    const end = Date.now() + 180_000;
    while (Date.now() < end) {
      const m = /Listening on :(\d+)/.exec(ip.log);
      if (m) { ip.base = `http://127.0.0.1:${m[1]}`; return; }
      if (child.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`service did not start:\n${ip.log}`);
  });

  after(async () => {
    if (!ip) return;
    if (ip.child.exitCode === null) {
      ip.child.kill('SIGTERM');
      await new Promise((r) => { ip.child.on('close', r); setTimeout(r, 15_000); });
    }
    fs.rmSync(ip.dir, { recursive: true, force: true });
  });

  test('E2E-1 / AC1, AC5: admin creates an in-place project inside the root; it lists with in_place and source_path', async () => {
    const { real, body } = await createInPlace('alpha');
    assert.equal(body.source_path, real);
    assert.equal(body.url_display, real, 'url stores the realpath');
    assert.equal(body.in_place, true);
    assert.equal(body.default_branch, 'main');

    const list = await (await admin('GET', '/admin/api/repos')).json();
    const row = list.find((r) => r.id === 'alpha');
    assert.ok(row, 'alpha is listed');
    assert.equal(row.in_place, true);
    assert.equal(row.source_path, real);

    const one = await admin('GET', '/admin/api/repos/alpha');
    assert.equal(one.status, 200);
    const detail = await one.json();
    assert.equal(detail.in_place, true);
    assert.equal(detail.source_path, real);

    const audit = await (await admin('GET', '/admin/api/audit?repo=alpha')).json();
    const create = audit.entries.find((e) => e.action === 'repo.create');
    assert.ok(create, 'repo.create audit row');
    assert.equal(create.details.source_path, real);
  });

  test('E2E-2 / AC2, AC3: paths outside the roots and a symlink escaping the root are rejected with a 400 naming the rule', async () => {
    // A plain folder outside the roots.
    let res = await admin('POST', '/admin/api/repos', { id: 'outside-one', sourcePath: ip.outside });
    let text = await res.text();
    assert.equal(res.status, 400, text);
    let body = JSON.parse(text);
    assert.ok(body.problems.some((p) => /outside EXISTING_SOURCE_ROOTS/.test(p)), text);

    // A symlink inside the root whose realpath leaves it.
    const link = path.join(ip.roots, 'escape-link');
    fs.symlinkSync(ip.outside, link);
    res = await admin('POST', '/admin/api/repos', { id: 'escape-link', sourcePath: link });
    text = await res.text();
    assert.equal(res.status, 400, text);
    body = JSON.parse(text);
    assert.ok(body.problems.some((p) => /outside EXISTING_SOURCE_ROOTS/.test(p) && p.includes(fs.realpathSync(ip.outside))), text);

    // Neither was registered.
    assert.equal((await admin('GET', '/admin/api/repos/outside-one')).status, 404);
    assert.equal((await admin('GET', '/admin/api/repos/escape-link')).status, 404);
  });

  test('E2E-3 / AC4: a second project on a subfolder of an in-place project gets a 409 naming the first', async () => {
    await createInPlace('parent');
    fs.mkdirSync(path.join(ip.roots, 'parent', 'sub'));
    const res = await admin('POST', '/admin/api/repos', { id: 'child', sourcePath: path.join(ip.roots, 'parent', 'sub') });
    const text = await res.text();
    assert.equal(res.status, 409, text);
    assert.match(JSON.parse(text).error, /overlaps project "parent"/);
    assert.equal((await admin('GET', '/admin/api/repos/child')).status, 404);
  });

  test('gap (003 stub replaced by 004): a job on an in-place project runs in place and clones nothing into WORKSPACE_ROOT', async () => {
    // Task 003 made in-place jobs fail with a stub error; task 004 replaced the stub with the read-only sync, so the
    // job now runs claude in the folder (real claude, see the 004 block below for the detailed scenarios).
    await createInPlace('stub');
    const res = await fetch(`${ip.base}/stub/run-agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': ip.apiKey },
      body: JSON.stringify({ prompt: 'say hello' }),
    });
    assert.equal(res.status, 202);
    const { id } = await res.json();
    const end = Date.now() + 120_000;
    let job = null;
    while (Date.now() < end) {
      job = await (await fetch(`${ip.base}/stub/run-agent/${id}`, { headers: { 'x-api-key': ip.apiKey } })).json();
      if (['succeeded', 'failed', 'timeout'].includes(job.status)) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.equal(job.status, 'succeeded', explain(job));
    assert.equal(fs.existsSync(path.join(ip.workspaces, 'stub')), false, 'nothing cloned into WORKSPACE_ROOT');
  });

  test('006 E2E-1 / AC2: deleting an in-place project removes it from the list but keeps its folder and files; audit says kept (external)', async () => {
    const { dir } = await createInPlace('delete-me');
    fs.writeFileSync(path.join(dir, 'keep.txt'), 'do not delete\n');

    const res = await admin('DELETE', '/admin/api/repos/delete-me');
    assert.equal(res.status, 204, await res.text());

    assert.equal((await admin('GET', '/admin/api/repos/delete-me')).status, 404, 'row is gone');
    const list = await (await admin('GET', '/admin/api/repos')).json();
    assert.equal(list.some((r) => r.id === 'delete-me'), false, 'project is no longer listed');

    assert.ok(fs.existsSync(dir), 'folder still exists');
    assert.equal(fs.readFileSync(path.join(dir, 'keep.txt'), 'utf8'), 'do not delete\n', 'file still exists with its content');

    const audit = await (await admin('GET', '/admin/api/audit?repo=delete-me')).json();
    const del = audit.entries.find((e) => e.action === 'repo.delete');
    assert.ok(del, 'repo.delete audit row');
    assert.equal(del.details.workspace, 'kept (external)', JSON.stringify(del.details));
  });

  test('006 E2E-2 / AC3, AC5: an in-place project rejects a switch to clone mode (url, sshKeyPath, sourcePath null) and a token, each with a 400', async () => {
    const { real } = await createInPlace('mode-lock');
    const expectedMode = 'mode cannot be changed; delete and recreate the project';

    for (const body of [{ url: 'https://example.invalid/acme/app.git' }, { sshKeyPath: '/keys/id_ed25519' }, { sourcePath: null }]) {
      const res = await admin('PATCH', '/admin/api/repos/mode-lock', body);
      const text = await res.text();
      assert.equal(res.status, 400, `${JSON.stringify(body)} -> ${text}`);
      assert.equal(JSON.parse(text).error, expectedMode, JSON.stringify(body));
    }

    const tokenRes = await admin('PUT', '/admin/api/repos/mode-lock/token', { token: 'ghp_e2e_should_not_be_stored' });
    const tokenText = await tokenRes.text();
    assert.equal(tokenRes.status, 400, tokenText);
    assert.equal(JSON.parse(tokenText).error, 'in-place projects have no token');

    // The rejected requests changed nothing: still in-place, same realpath, no token.
    const detail = await (await admin('GET', '/admin/api/repos/mode-lock')).json();
    assert.equal(detail.in_place, true);
    assert.equal(detail.source_path, real);
  });
});

// ---- in-place runs through the real claude CLI (existing-source-folder 004) ----------------------------------------
// Own service on a temp DB, temp JOBS_FILE and temp WORKSPACE_ROOT, EXISTING_SOURCE_ROOTS = $E2E_SOURCE_ROOT (or a temp
// dir). Two fixture folders are created inside that root: a git checkout and a plain folder. Runs claude (subscription).
// Named "004 E2E-n" to keep them apart from the 003 "E2E-n" scenarios above.

/** Spawns a service instance on the given env and waits for it to listen. */
async function spawnIsolatedService(env) {
  const svc = { child: spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] }), base: '', log: '' };
  svc.child.stdout.setEncoding('utf8').on('data', (c) => { svc.log += c; });
  svc.child.stderr.setEncoding('utf8').on('data', (c) => { svc.log += c; });
  const end = Date.now() + 180_000;
  while (Date.now() < end) {
    const m = /Listening on :(\d+)/.exec(svc.log);
    if (m) { svc.base = `http://127.0.0.1:${m[1]}`; return svc; }
    if (svc.child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  if (svc.child.exitCode === null) svc.child.kill('SIGTERM');
  throw new Error(`service did not start:\n${svc.log}`);
}

async function stopIsolatedService(svc) {
  if (!svc || svc.child.exitCode !== null) return;
  svc.child.kill('SIGTERM');
  await new Promise((r) => { svc.child.on('close', r); setTimeout(r, 15_000); });
}

describe('in-place runs through the real claude CLI (existing-source-folder 004)', { skip: SKIP, timeout: JOB_WAIT_MS + 600_000 }, () => {
  const GIT_ID = 'e2e-004-git';
  const PLAIN_ID = 'e2e-004-plain';
  /** @type {{ svc: any, dir: string, roots: string, gitDir: string, plainDir: string, apiKey: string }|null} */
  let fx = null;

  const adminCall = (method, p, body) => fetch(`${fx.svc.base}${p}`, {
    method,
    headers: {
      authorization: `Basic ${Buffer.from(`${IP_ADMIN_USER}:${fx.adminPassword}`).toString('base64')}`,
      'content-type': 'application/json',
      'x-admin-request': '1',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const submit4 = (repoId, body) => fetch(`${fx.svc.base}/${repoId}/run-agent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': fx.apiKey },
    body: JSON.stringify(body),
  });

  /** Poll GET /<repo>/run-agent/<id> until terminal (2s interval, JOB_WAIT_MS cap). */
  async function waitInPlace(repoId, id) {
    const end = Date.now() + JOB_WAIT_MS;
    while (Date.now() < end) {
      const res = await fetch(`${fx.svc.base}/${repoId}/run-agent/${id}`, { headers: { 'x-api-key': fx.apiKey } });
      assert.equal(res.status, 200);
      const job = await res.json();
      if (['succeeded', 'failed', 'timeout'].includes(job.status)) return job;
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error(`job ${id} did not finish within ${JOB_WAIT_MS}ms`);
  }

  const gitHead = (cwd) => execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();

  before(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-004-'));
    const rootBase = process.env.E2E_SOURCE_ROOT || path.join(dir, 'projects');
    fs.mkdirSync(rootBase, { recursive: true });
    const roots = fs.realpathSync(rootBase);
    const suffix = crypto.randomBytes(4).toString('hex');
    const gitDir = path.join(roots, `e2e-004-git-${suffix}`);
    const plainDir = path.join(roots, `e2e-004-plain-${suffix}`);
    fs.mkdirSync(gitDir);
    fs.mkdirSync(plainDir);
    // Non-bare working folder on main with one commit (a developer's own checkout).
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'e2e', GIT_AUTHOR_EMAIL: 'e2e@example.invalid', GIT_COMMITTER_NAME: 'e2e', GIT_COMMITTER_EMAIL: 'e2e@example.invalid' };
    execFileSync('git', ['init', '--initial-branch=main'], { cwd: gitDir, env: gitEnv, stdio: 'ignore' });
    fs.writeFileSync(path.join(gitDir, 'README.md'), 'in-place fixture\n');
    execFileSync('git', ['add', '-A'], { cwd: gitDir, env: gitEnv, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: gitDir, env: gitEnv, stdio: 'ignore' });
    fs.writeFileSync(path.join(plainDir, 'notes.txt'), 'plain folder\n');

    const apiKey = crypto.randomBytes(24).toString('base64url');
    const adminPassword = crypto.randomBytes(24).toString('base64url');
    const svc = await spawnIsolatedService({
      ...inheritedEnv(process.env),
      PORT: '0',
      DB_FILE: path.join(dir, 'db', 'cloud-agent.db'),
      JOBS_FILE: path.join(dir, 'jobs', 'jobs.jsonl'),
      WORKSPACE_ROOT: path.join(dir, 'workspaces'),
      EXISTING_SOURCE_ROOTS: roots,
      ALLOW_LOCAL_REPOS: 'false',
      API_KEY: apiKey,
      MASTER_KEY: crypto.randomBytes(32).toString('base64'),
      ADMIN_USER: IP_ADMIN_USER,
      ADMIN_PASSWORD: adminPassword,
    });
    fx = { svc, dir, roots, gitDir, plainDir, apiKey, adminPassword };
    for (const [id, sourcePath] of [[GIT_ID, gitDir], [PLAIN_ID, plainDir]]) {
      const res = await adminCall('POST', '/admin/api/repos', { id, sourcePath });
      const text = await res.text();
      assert.equal(res.status, 201, text);
    }
  });

  after(async () => {
    if (!fx) return;
    await stopIsolatedService(fx.svc);
    fs.rmSync(fx.dir, { recursive: true, force: true });
    if (process.env.E2E_SOURCE_ROOT) {
      fs.rmSync(fx.gitDir, { recursive: true, force: true });
      fs.rmSync(fx.plainDir, { recursive: true, force: true });
    }
  });

  test('004 E2E-1 / AC1, AC3, AC4, AC5: a prompt that writes a file on an in-place git folder succeeds with commit = folder HEAD, the file is in the real folder and dirty_after >= 1', T, async () => {
    const head = gitHead(fx.gitDir);
    const res = await submit4(GIT_ID, { prompt: 'Create a file named e2e-004.txt in the current directory containing exactly the text hello-004. Do not commit it.' });
    assert.equal(res.status, 202);
    const { id } = await res.json();
    const job = await waitInPlace(GIT_ID, id);
    assert.equal(job.status, 'succeeded', explain(job));
    assert.ok(job.commit && head.startsWith(job.commit), `commit ${job.commit} is not the folder HEAD ${head}`);
    assert.equal(fs.readFileSync(path.join(fx.gitDir, 'e2e-004.txt'), 'utf8').trim(), 'hello-004');
    assert.equal(job.workspace?.in_place, true, JSON.stringify(job.workspace));
    assert.equal(job.workspace.dirty_before, 0, JSON.stringify(job.workspace));
    assert.ok(job.workspace.dirty_after >= 1, JSON.stringify(job.workspace));
    assert.equal(fs.existsSync(path.join(fx.dir, 'workspaces', GIT_ID)), false, 'nothing cloned into WORKSPACE_ROOT');
  });

  test('004 E2E-2 / AC6: a run with branch "dev" on an in-place project gets 400 and queues no job', async () => {
    const jobsBefore = await (await fetch(`${fx.svc.base}/${GIT_ID}/run-agent`, { headers: { 'x-api-key': fx.apiKey } })).json();
    const res = await submit4(GIT_ID, { prompt: 'Reply with exactly: OK', branch: 'dev' });
    const text = await res.text();
    assert.equal(res.status, 400, text);
    assert.deepEqual(JSON.parse(text), { error: 'branch is not supported for in-place projects' });
    const after = await (await fetch(`${fx.svc.base}/${GIT_ID}/run-agent`, { headers: { 'x-api-key': fx.apiKey } })).json();
    assert.equal(after.jobs.length, jobsBefore.jobs.length, 'no job was created');
  });

  test('004 E2E-3 / AC3: a prompt on a plain (non-git) in-place folder succeeds with commit null', T, async () => {
    const res = await submit4(PLAIN_ID, { prompt: 'Create a file named e2e-004.txt in the current directory containing exactly the text plain-004. Do not commit anything.' });
    assert.equal(res.status, 202);
    const { id } = await res.json();
    const job = await waitInPlace(PLAIN_ID, id);
    assert.equal(job.status, 'succeeded', explain(job));
    assert.equal(job.commit, null, explain(job));
    assert.equal(fs.readFileSync(path.join(fx.plainDir, 'e2e-004.txt'), 'utf8').trim(), 'plain-004');
    assert.equal(job.workspace?.in_place, true, JSON.stringify(job.workspace));
  });

  test('006 E2E-6 / AC5: a job on a legacy in-place project created through the API succeeds and the folder HEAD and branch are unchanged', T, async () => {
    const branchOf = (cwd) => execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
    const head = gitHead(fx.gitDir);
    const branch = branchOf(fx.gitDir);
    const res = await submit4(GIT_ID, { prompt: 'Reply with exactly: OK. Do not change, create or commit any file.' });
    assert.equal(res.status, 202);
    const { id } = await res.json();
    const job = await waitInPlace(GIT_ID, id);
    assert.equal(job.status, 'succeeded', explain(job));
    assert.equal(job.workspace?.in_place, true, JSON.stringify(job.workspace));
    assert.equal(gitHead(fx.gitDir), head, 'the folder HEAD must not move');
    assert.equal(branchOf(fx.gitDir), branch, 'the folder branch must not change');
    assert.equal(fs.existsSync(path.join(fx.dir, 'workspaces', GIT_ID)), false, 'nothing cloned into WORKSPACE_ROOT');
  });
});

// ---- agent-resume-needs-input 003: per-run args and pre-assigned session id (real claude CLI) ----------------------
// Own service on a temp DB, temp JOBS_FILE, temp WORKSPACE_ROOT and an in-place git fixture under a temp
// EXISTING_SOURCE_ROOTS. No .env. Runs claude (subscription, small prompt). Named "003 E2E-n" / "gap" like the blocks above.

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Finds <sessionId>.jsonl under ~/.claude/projects (claude's session transcript store). */
function findTranscript(sessionId) {
  const root = path.join(process.env.HOME || os.homedir(), '.claude', 'projects');
  if (!fs.existsSync(root)) return null;
  const want = `${sessionId}.jsonl`;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) stack.push(p);
      else if (ent.name === want) return p;
    }
  }
  return null;
}

describe('agent-resume-needs-input 003: per-run args and pre-assigned session id (real claude CLI)', { skip: SKIP, timeout: JOB_WAIT_MS + 600_000 }, () => {
  const R3_ID = 'e2e-003-git';
  /** @type {{ svc: any, dir: string, gitDir: string, apiKey: string }|null} */
  let r3 = null;

  const submit3 = async (prompt) => {
    const res = await fetch(`${r3.svc.base}/${R3_ID}/run-agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': r3.apiKey },
      body: JSON.stringify({ prompt }),
    });
    const text = await res.text();
    assert.equal(res.status, 202, text);
    return JSON.parse(text);
  };
  const getJob3 = async (id) => {
    const res = await fetch(`${r3.svc.base}/${R3_ID}/run-agent/${id}`, { headers: { 'x-api-key': r3.apiKey } });
    assert.equal(res.status, 200);
    return res.json();
  };
  const waitJob3 = async (id) => {
    const end = Date.now() + JOB_WAIT_MS;
    while (Date.now() < end) {
      const job = await getJob3(id);
      if (['succeeded', 'failed', 'timeout'].includes(job.status)) return job;
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error(`job ${id} did not finish within ${JOB_WAIT_MS}ms`);
  };

  before(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-003-'));
    const projects = path.join(dir, 'projects');
    fs.mkdirSync(projects);
    const gitDir = path.join(fs.realpathSync(projects), 'e2e-003-git');
    fs.mkdirSync(gitDir);
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'e2e', GIT_AUTHOR_EMAIL: 'e2e@example.invalid', GIT_COMMITTER_NAME: 'e2e', GIT_COMMITTER_EMAIL: 'e2e@example.invalid' };
    execFileSync('git', ['init', '--initial-branch=main'], { cwd: gitDir, env: gitEnv, stdio: 'ignore' });
    fs.writeFileSync(path.join(gitDir, 'README.md'), 'e2e 003 fixture\n');
    execFileSync('git', ['add', '-A'], { cwd: gitDir, env: gitEnv, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: gitDir, env: gitEnv, stdio: 'ignore' });
    const apiKey = crypto.randomBytes(24).toString('base64url');
    const adminPassword = crypto.randomBytes(24).toString('base64url');
    const svc = await spawnIsolatedService({
      ...inheritedEnv(process.env),
      PORT: '0',
      DB_FILE: path.join(dir, 'db', 'cloud-agent.db'),
      JOBS_FILE: path.join(dir, 'jobs', 'jobs.jsonl'),
      WORKSPACE_ROOT: path.join(dir, 'workspaces'),
      EXISTING_SOURCE_ROOTS: fs.realpathSync(projects),
      ALLOW_LOCAL_REPOS: 'false',
      API_KEY: apiKey,
      MASTER_KEY: crypto.randomBytes(32).toString('base64'),
      ADMIN_USER: IP_ADMIN_USER,
      ADMIN_PASSWORD: adminPassword,
    });
    r3 = { svc, dir, gitDir, apiKey };
    const res = await fetch(`${svc.base}/admin/api/repos`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${IP_ADMIN_USER}:${adminPassword}`).toString('base64')}`,
        'content-type': 'application/json',
        'x-admin-request': '1',
      },
      body: JSON.stringify({ id: R3_ID, sourcePath: gitDir }),
    });
    const text = await res.text();
    assert.equal(res.status, 201, text);
  });

  after(async () => {
    if (!r3) return;
    await stopIsolatedService(r3.svc);
    fs.rmSync(r3.dir, { recursive: true, force: true });
  });

  test('003 E2E-1 / AC2, AC3: a new run has a session_id visible before claude starts; claude reports the same id at the end and no mismatch is logged', T, async () => {
    const { id, status } = await submit3('Create a file named e2e-003.txt in the current directory containing exactly the text hello-003. Do not commit it.');
    assert.equal(status, 'queued');
    // Read the job right after submit: session_id is already set, and claude has not reported anything yet.
    const early = await getJob3(id);
    assert.ok(['queued', 'pulling', 'running'].includes(early.status), `expected queued/pulling/running, got ${early.status}`);
    assert.match(early.session_id ?? '', UUID_V4_RE, `session_id not a UUID before the run: ${JSON.stringify(early.session_id)}`);
    assert.equal(early.claude, null, 'no claude meta before the claude step finishes');

    const job = await waitJob3(id);
    assert.equal(job.status, 'succeeded', explain(job));
    assert.equal(job.session_id, early.session_id, 'session_id changed during the run');
    assert.equal(job.claude?.session_id, early.session_id, `claude reported ${job.claude?.session_id}, job has ${early.session_id}`);
    assert.equal(fs.readFileSync(path.join(r3.gitDir, 'e2e-003.txt'), 'utf8').trim(), 'hello-003');
    assert.ok(!/session id mismatch/.test(r3.svc.log), `mismatch logged:\n${r3.svc.log}`);
  });

  test('gap (AC4): the public job of a new run carries actor "api", resume_of null and request_id null', T, async () => {
    const { id } = await submit3('Reply with exactly: OK');
    const job = await waitJob3(id);
    assert.equal(job.status, 'succeeded', explain(job));
    assert.equal(job.actor, 'api');
    assert.equal(job.resume_of, null);
    assert.equal(job.request_id, null);
    assert.match(job.session_id ?? '', UUID_V4_RE);
  });

  test('gap (AC2/AC3): claude stored the transcript under the pre-assigned session id (--session-id was honored)', T, async () => {
    const { id } = await submit3('Reply with exactly: OK');
    const job = await waitJob3(id);
    assert.equal(job.status, 'succeeded', explain(job));
    assert.ok(findTranscript(job.session_id), `no ${job.session_id}.jsonl under ~/.claude/projects`);
  });
});

// ---- stuck detector: attention on finished jobs (agent-resume-needs-input 004) -----------------------------------------
// Own service on a temp DB, temp JOBS_FILE and WORKSPACE_ROOT. Two fixtures inside a temp EXISTING_SOURCE_ROOTS:
// an in-place git folder (E2E-1, real claude run) and a bare clone fixture (E2E-2, clone mode). The clone fixture
// needs ALLOW_LOCAL_REPOS=true on this isolated service only; the service still validates it (local path must lie in
// EXISTING_SOURCE_ROOTS). In-place projects reject `branch`, so E2E-2 cannot use them.

describe('agent-resume-needs-input 004: attention on finished jobs (real claude CLI)', { skip: SKIP, timeout: JOB_WAIT_MS + 600_000 }, () => {
  const IP_ID = 'e2e-004-ask';
  const CLONE_ID = 'e2e-004-clone';
  /** @type {{ svc: any, dir: string, gitDir: string, jobsFile: string, apiKey: string, adminPassword: string }|null} */
  let s4 = null;

  const submit4 = async (repoId, body) => {
    const res = await fetch(`${s4.svc.base}/${repoId}/run-agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': s4.apiKey },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    assert.equal(res.status, 202, text);
    return JSON.parse(text);
  };
  const getJob4 = async (repoId, id) => {
    const res = await fetch(`${s4.svc.base}/${repoId}/run-agent/${id}`, { headers: { 'x-api-key': s4.apiKey } });
    assert.equal(res.status, 200);
    return res.json();
  };
  /** Polls until terminal (2s interval, JOB_WAIT_MS cap); returns { job, seen } with the distinct statuses in order. */
  const waitJob4 = async (repoId, id) => {
    const seen = [];
    const end = Date.now() + JOB_WAIT_MS;
    while (Date.now() < end) {
      const job = await getJob4(repoId, id);
      if (seen[seen.length - 1] !== job.status) seen.push(job.status);
      if (['succeeded', 'failed', 'timeout'].includes(job.status)) return { job, seen };
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error(`job ${id} did not finish within ${JOB_WAIT_MS}ms`);
  };

  before(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-004-ask-'));
    fs.mkdirSync(path.join(dir, 'projects'));
    const projects = fs.realpathSync(path.join(dir, 'projects'));
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'e2e', GIT_AUTHOR_EMAIL: 'e2e@example.invalid', GIT_COMMITTER_NAME: 'e2e', GIT_COMMITTER_EMAIL: 'e2e@example.invalid' };
    const commitAll = (cwd, msg) => {
      execFileSync('git', ['add', '-A'], { cwd, env: gitEnv, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', msg], { cwd, env: gitEnv, stdio: 'ignore' });
    };
    // In-place git folder on main (a developer's own checkout).
    const gitDir = path.join(projects, 'e2e-004-ask-git');
    fs.mkdirSync(gitDir);
    execFileSync('git', ['init', '--initial-branch=main'], { cwd: gitDir, env: gitEnv, stdio: 'ignore' });
    fs.writeFileSync(path.join(gitDir, 'README.md'), 'e2e 004 attention fixture\n');
    commitAll(gitDir, 'init');
    // Clone-mode fixture: a bare repo on main inside the roots (the service clones it into WORKSPACE_ROOT).
    const seed = path.join(dir, 'seed');
    fs.mkdirSync(seed);
    execFileSync('git', ['init', '--initial-branch=main'], { cwd: seed, env: gitEnv, stdio: 'ignore' });
    fs.writeFileSync(path.join(seed, 'README.md'), 'e2e 004 clone fixture\n');
    commitAll(seed, 'init');
    const bare = path.join(projects, 'e2e-004-ask-clone.git');
    execFileSync('git', ['clone', '--bare', '--quiet', seed, bare], { env: gitEnv, stdio: 'ignore' });

    const apiKey = crypto.randomBytes(24).toString('base64url');
    const adminPassword = crypto.randomBytes(24).toString('base64url');
    const jobsFile = path.join(dir, 'jobs', 'jobs.jsonl');
    const svc = await spawnIsolatedService({
      ...inheritedEnv(process.env),
      PORT: '0',
      DB_FILE: path.join(dir, 'db', 'cloud-agent.db'),
      JOBS_FILE: jobsFile,
      WORKSPACE_ROOT: path.join(dir, 'workspaces'),
      EXISTING_SOURCE_ROOTS: projects,
      ALLOW_LOCAL_REPOS: 'true',
      API_KEY: apiKey,
      MASTER_KEY: crypto.randomBytes(32).toString('base64'),
      ADMIN_USER: IP_ADMIN_USER,
      ADMIN_PASSWORD: adminPassword,
    });
    s4 = { svc, dir, gitDir, jobsFile, apiKey, adminPassword };
    const admin = (body) => fetch(`${svc.base}/admin/api/repos`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${IP_ADMIN_USER}:${adminPassword}`).toString('base64')}`,
        'content-type': 'application/json',
        'x-admin-request': '1',
      },
      body: JSON.stringify(body),
    });
    const r1 = await admin({ id: IP_ID, sourcePath: gitDir });
    assert.equal(r1.status, 201, await r1.text());
    const r2 = await admin({ id: CLONE_ID, url: bare });
    assert.equal(r2.status, 201, await r2.text());
  });

  after(async () => {
    if (!s4) return;
    await stopIsolatedService(s4.svc);
    fs.rmSync(s4.dir, { recursive: true, force: true });
  });

  test('004 E2E-1 / AC1, AC4, AC5: a run whose agent ends with NEEDS_INPUT and OPTIONS succeeds with attention {reason: asked}, also persisted to JSONL', T, async () => {
    const prompt = process.env.E2E_NEEDS_INPUT_PROMPT
      || 'Do not change any file. End your final message with exactly these two lines:\nNEEDS_INPUT: Which colour should I use?\nOPTIONS: red | blue\nAsk only once: when you later receive an answer, do not ask again and do not use these two lines; just reply with the chosen colour.';
    const { id } = await submit4(IP_ID, { prompt });
    const { job } = await waitJob4(IP_ID, id);
    assert.equal(job.status, 'succeeded', explain(job));
    assert.ok(job.attention, `attention missing on a succeeded run: ${JSON.stringify(job)}`);
    assert.equal(job.attention.reason, 'asked', JSON.stringify(job.attention));
    assert.ok(typeof job.attention.question === 'string' && job.attention.question.length > 0, JSON.stringify(job.attention));
    assert.ok(Array.isArray(job.attention.options) && job.attention.options.length >= 1 && job.attention.options.length <= 6, JSON.stringify(job.attention));
    if (!process.env.E2E_NEEDS_INPUT_PROMPT) {
      assert.equal(job.attention.question, 'Which colour should I use?');
      assert.deepEqual(job.attention.options, ['red', 'blue']);
    }
    // AC5: the attention is persisted with the terminal status (JSONL history, same job id).
    const records = fs.readFileSync(s4.jobsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const persisted = records.filter((r) => r.id === id).at(-1);
    assert.ok(persisted, `job ${id} not in ${s4.jobsFile}`);
    assert.deepEqual(persisted.attention, job.attention, 'JSONL attention differs from the job JSON');
  });

  test('004 E2E-2 / AC1: a run with a branch that does not exist fails in pulling and ends with attention null (no claude run)', T, async () => {
    const { id } = await submit4(CLONE_ID, { prompt: 'Reply with exactly: OK', branch: 'e2e-no-such-branch' });
    const { job, seen } = await waitJob4(CLONE_ID, id);
    assert.equal(job.status, 'failed', explain(job));
    assert.equal(job.attention, null, `attention should be null: ${JSON.stringify(job.attention)}`);
    assert.ok(!seen.includes('running'), `claude should not have started: ${seen.join(' -> ')}`);
    assert.equal(job.claude, null, 'no claude meta when the sync failed');
  });

  test('feature E2E-8 / AC5, AC10: after a run fails at git sync (missing branch) no input request is opened, and the next normal run on the project is accepted (202) and succeeds', T, async () => {
    const { id: badId } = await submit4(CLONE_ID, { prompt: 'Reply with exactly: OK', branch: 'e2e-no-such-branch' });
    const { job: bad } = await waitJob4(CLONE_ID, badId);
    assert.equal(bad.status, 'failed', explain(bad));
    assert.equal(bad.attention, null, 'a sync failure must not carry attention');

    const res = await fetch(`${s4.svc.base}/admin/api/requests?${new URLSearchParams({ state: 'all', repoId: CLONE_ID })}`, {
      headers: { authorization: `Basic ${Buffer.from(`${IP_ADMIN_USER}:${s4.adminPassword}`).toString('base64')}` },
    });
    assert.equal(res.status, 200, await res.clone().text());
    const requests = (await res.json()).requests;
    assert.ok(!requests.some((r) => r.job_id === badId), `the failed sync opened an input request: ${JSON.stringify(requests)}`);

    const { id } = await submit4(CLONE_ID, { prompt: 'Reply with exactly: OK' });
    const { job } = await waitJob4(CLONE_ID, id);
    assert.equal(job.status, 'succeeded', explain(job));
  });
});

// ---- input requests (agent-resume-needs-input 005) ----------------------------------------------------------------------
// Own service on a temp DB with JOBS_FILE unset (AC5: requests survive without job history). One plain folder per
// scenario inside a temp EXISTING_SOURCE_ROOTS, so each scenario owns its open request. Runs claude (subscription).

const DEFAULT_NEEDS_INPUT = 'Do not change any file. End your final message with exactly these two lines:\nNEEDS_INPUT: Which colour should I use?\nOPTIONS: red | blue\nAsk only once: when you later receive an answer, do not ask again and do not use these two lines; just reply with the chosen colour.';

describe('agent-resume-needs-input 005: durable input requests (real claude CLI)', { skip: SKIP, timeout: JOB_WAIT_MS + 900_000 }, () => {
  const A_ID = 'e2e-005-a';
  const B_ID = 'e2e-005-b';
  const C_ID = 'e2e-005-c';
  /** @type {{ svc: any, startLog: string, dir: string, projects: string, env: object, apiKey: string, adminPassword: string }|null} */
  let s5 = null;

  const admin = (method, p, body, { csrf = true } = {}) => fetch(`${s5.svc.base}${p}`, {
    method,
    headers: {
      authorization: `Basic ${Buffer.from(`${IP_ADMIN_USER}:${s5.adminPassword}`).toString('base64')}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(csrf ? { 'x-admin-request': '1' } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const listRequests = async (query) => {
    const res = await admin('GET', `/admin/api/requests?${new URLSearchParams(query)}`);
    const text = await res.text();
    assert.equal(res.status, 200, text);
    return JSON.parse(text).requests;
  };

  /** Creates a plain folder under the roots and registers it as an in-place project; asserts 201. */
  async function createProject(id) {
    const dir = path.join(s5.projects, id);
    fs.mkdirSync(dir);
    const res = await admin('POST', '/admin/api/repos', { id, sourcePath: dir });
    const text = await res.text();
    assert.equal(res.status, 201, text);
  }

  const submit5 = async (repoId, body) => {
    const res = await fetch(`${s5.svc.base}/${repoId}/run-agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': s5.apiKey },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    assert.equal(res.status, 202, text);
    return JSON.parse(text);
  };

  /** Polls GET /<repo>/run-agent/<id> until terminal (2s interval, JOB_WAIT_MS cap). */
  const waitJob5 = async (repoId, id) => {
    const end = Date.now() + JOB_WAIT_MS;
    while (Date.now() < end) {
      const res = await fetch(`${s5.svc.base}/${repoId}/run-agent/${id}`, { headers: { 'x-api-key': s5.apiKey } });
      assert.equal(res.status, 200);
      const job = await res.json();
      if (['succeeded', 'failed', 'timeout'].includes(job.status)) return job;
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error(`job ${id} did not finish within ${JOB_WAIT_MS}ms`);
  };

  /** Runs a needs-input prompt on the project and returns its job and the open request the job opened. */
  async function askFor(repoId) {
    const prompt = process.env.E2E_NEEDS_INPUT_PROMPT || DEFAULT_NEEDS_INPUT;
    const { id } = await submit5(repoId, { prompt });
    const job = await waitJob5(repoId, id);
    assert.equal(job.status, 'succeeded', explain(job));
    assert.equal(job.attention?.reason, 'asked', JSON.stringify(job.attention));
    const open = await listRequests({ state: 'open', repoId });
    const req = open.find((r) => r.job_id === id);
    assert.ok(req, `no open request for job ${id}: ${JSON.stringify(open)}`);
    return { id, job, req };
  }

  before(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-005-'));
    fs.mkdirSync(path.join(dir, 'projects'));
    const projects = fs.realpathSync(path.join(dir, 'projects'));
    const apiKey = crypto.randomBytes(24).toString('base64url');
    const adminPassword = crypto.randomBytes(24).toString('base64url');
    const env = {
      ...inheritedEnv(process.env),
      PORT: '0',
      DB_FILE: path.join(dir, 'db', 'cloud-agent.db'),
      WORKSPACE_ROOT: path.join(dir, 'workspaces'),
      EXISTING_SOURCE_ROOTS: projects,
      ALLOW_LOCAL_REPOS: 'false',
      API_KEY: apiKey,
      MASTER_KEY: crypto.randomBytes(32).toString('base64'),
      ADMIN_USER: IP_ADMIN_USER,
      ADMIN_PASSWORD: adminPassword,
    };
    env.JOBS_FILE = ''; /* blank, not deleted: index.js loads .env, which may set it */ // no job history: AC5 and AC6 are about this setup
    s5 = { svc: null, startLog: '', dir, projects, env, apiKey, adminPassword };
    s5.svc = await spawnIsolatedService(env);
    s5.startLog = s5.svc.log;
  });

  after(async () => {
    if (!s5) return;
    await stopIsolatedService(s5.svc);
    fs.rmSync(s5.dir, { recursive: true, force: true });
  });

  test('gap (AC6): with JOBS_FILE unset the service logs one warning that job history is lost while input requests survive', T, async () => {
    const warnings = s5.startLog.split('\n').filter((l) => /JOBS_FILE is not set/.test(l));
    assert.equal(warnings.length, 1, s5.startLog);
    assert.match(warnings[0], /input requests still survive/);
  });

  test('gap (AC3): a bad state filter gets a 400 and an unknown request id gets a 404 on abandon', T, async () => {
    const bad = await admin('GET', '/admin/api/requests?state=bogus');
    assert.equal(bad.status, 400);
    const missing = await admin('POST', '/admin/api/requests/999999/abandon', {});
    assert.equal(missing.status, 404);
  });

  test('gap (AC4): an abandon POST without X-Admin-Request is refused with 403 (CSRF guard)', T, async () => {
    const res = await admin('POST', '/admin/api/requests/999999/abandon', {}, { csrf: false });
    assert.equal(res.status, 403);
  });

  test('E2E-1 / AC2, AC3: after a job asks for input, the open list shows its code, question, options and job, and the job carries request_id', T, async () => {
    await createProject(A_ID);
    const { id, job, req } = await askFor(A_ID);
    assert.equal(job.request_id, req.id, 'job.request_id does not match the request');
    assert.equal(req.code, `#${req.id}`);
    assert.equal(req.repo_id, A_ID);
    assert.equal(req.job_id, id);
    assert.equal(req.session_id, job.session_id);
    assert.equal(req.cwd, path.join(s5.projects, A_ID), 'cwd should be the realpath of the project folder');
    assert.equal(req.state, 'open');
    assert.equal(req.reason, 'asked');
    assert.equal(req.blocking, true);
    assert.ok(typeof req.question === 'string' && req.question.length > 0, JSON.stringify(req));
    assert.ok(Array.isArray(req.options) && req.options.length >= 1, JSON.stringify(req));
    if (!process.env.E2E_NEEDS_INPUT_PROMPT) {
      assert.equal(req.question, 'Which colour should I use?');
      assert.deepEqual(req.options, ['red', 'blue']);
    }
    const onlyA = await listRequests({ state: 'open', repoId: A_ID });
    assert.ok(onlyA.length >= 1 && onlyA.every((r) => r.repo_id === A_ID), JSON.stringify(onlyA));
  });

  test('E2E-2 / AC4: the admin abandons an open request; it shows as abandoned, is audited, and a second abandon returns 409', T, async () => {
    await createProject(B_ID);
    const { req } = await askFor(B_ID);
    const first = await admin('POST', `/admin/api/requests/${req.id}/abandon`, {});
    const firstText = await first.text();
    assert.equal(first.status, 200, firstText);
    const body = JSON.parse(firstText);
    assert.equal(body.state, 'abandoned');
    assert.equal(body.answered_by, IP_ADMIN_USER);

    const open = await listRequests({ state: 'open', repoId: B_ID });
    assert.ok(!open.some((r) => r.id === req.id), 'abandoned request still in the open list');
    const all = await listRequests({ state: 'all', repoId: B_ID });
    assert.equal(all.find((r) => r.id === req.id)?.state, 'abandoned');

    const again = await admin('POST', `/admin/api/requests/${req.id}/abandon`, {});
    assert.equal(again.status, 409, await again.clone().text());
    assert.match((await again.json()).error, /not open/);

    const auditRes = await admin('GET', `/admin/api/audit?repo=${B_ID}`);
    const audit = await auditRes.json();
    assert.equal(auditRes.status, 200);
    assert.ok(
      audit.entries.some((e) => e.action === 'request.abandon' && e.details?.request === req.id && e.actor === IP_ADMIN_USER),
      `no request.abandon audit entry: ${JSON.stringify(audit.entries)}`,
    );
  });

  test('E2E-3 / AC5: an open request is still listed with the same code and question after the service restarts (JOBS_FILE unset), and the admin can still answer it: the resume job finishes on the same session', T, async () => {
    await createProject(C_ID);
    const { id, job, req } = await askFor(C_ID);
    const old = s5.svc;
    await stopIsolatedService(old);
    s5.svc = await spawnIsolatedService(s5.env);

    const listed = await listRequests({ state: 'open', repoId: C_ID });
    const after = listed.find((r) => r.id === req.id);
    assert.ok(after, `request ${req.code} missing after restart: ${JSON.stringify(listed)}`);
    assert.equal(after.code, req.code);
    assert.equal(after.job_id, id);
    assert.equal(after.question, req.question);
    assert.deepEqual(after.options, req.options);
    assert.equal(after.state, 'open');

    // Answered after the restart: the answer queues a resume job that runs the same session and finishes.
    const answer = await admin('POST', `/admin/api/requests/${req.id}/answer`, { text: 'Use blue.' });
    const answerText = await answer.text();
    assert.equal(answer.status, 202, answerText);
    const { job_id: resumeId } = JSON.parse(answerText);
    const resume = await waitJob5(C_ID, resumeId);
    assert.equal(resume.status, 'succeeded', explain(resume));
    assert.equal(resume.resume_of, id, 'resume_of must point at the asking job');
    assert.equal(resume.session_id, job.session_id, 'the resume job must inherit the session id');
    if (resume.claude) assert.equal(resume.claude.session_id, job.session_id, 'claude resumed another session');
    assert.match(resume.result ?? '', RESUME_EXPECT, explain(resume));
  });
});

// ---- admin run and the open-request guard (agent-resume-needs-input 006) ------------------------------------------------
// Own service on a temp DB (JOBS_FILE unset), one plain folder per scenario inside a temp EXISTING_SOURCE_ROOTS, so each
// scenario owns its open request. Runs claude (subscription). Titles are prefixed "006 E2E-n" to keep them apart from 003-005.

const RUN_OK_PROMPT = 'Reply with exactly: OK';

describe('agent-resume-needs-input 006: admin run and open-request guard (real claude CLI)', { skip: SKIP, timeout: JOB_WAIT_MS + 900_000 }, () => {
  /** @type {{ svc: any, dir: string, projects: string, env: object, apiKey: string, adminPassword: string }|null} */
  let s6 = null;

  const admin6 = (method, p, body, { csrf = true } = {}) => fetch(`${s6.svc.base}${p}`, {
    method,
    headers: {
      authorization: `Basic ${Buffer.from(`${IP_ADMIN_USER}:${s6.adminPassword}`).toString('base64')}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(csrf ? { 'x-admin-request': '1' } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const api6 = (repoId, method, p, body) => fetch(`${s6.svc.base}/${repoId}/run-agent${p}`, {
    method,
    headers: { 'x-api-key': s6.apiKey, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const listRequests6 = async (query) => {
    const res = await admin6('GET', `/admin/api/requests?${new URLSearchParams(query)}`);
    const text = await res.text();
    assert.equal(res.status, 200, text);
    return JSON.parse(text).requests;
  };

  /** Creates a plain folder under the roots and registers it as an in-place project; asserts 201. Returns the folder. */
  async function createProject6(id) {
    const dir = path.join(s6.projects, id);
    fs.mkdirSync(dir);
    const res = await admin6('POST', '/admin/api/repos', { id, sourcePath: dir });
    const text = await res.text();
    assert.equal(res.status, 201, text);
    return dir;
  }

  /** Waits for a job through the admin job endpoint (2s interval, JOB_WAIT_MS cap). */
  const waitJob6 = async (id) => {
    const end = Date.now() + JOB_WAIT_MS;
    while (Date.now() < end) {
      const res = await admin6('GET', `/admin/api/jobs/${id}`);
      assert.equal(res.status, 200);
      const job = await res.json();
      if (['succeeded', 'failed', 'timeout'].includes(job.status)) return job;
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error(`job ${id} did not finish within ${JOB_WAIT_MS}ms`);
  };

  const auditFor = async (repoId) => {
    const res = await admin6('GET', `/admin/api/audit?repo=${repoId}`);
    assert.equal(res.status, 200);
    return (await res.json()).entries;
  };

  /** Runs the needs-input prompt through the public API on the project; asserts the job asked and returns its open request. */
  async function askForApi(repoId) {
    const prompt = process.env.E2E_NEEDS_INPUT_PROMPT || DEFAULT_NEEDS_INPUT;
    const res = await api6(repoId, 'POST', '', { prompt });
    const text = await res.text();
    assert.equal(res.status, 202, text);
    const { id } = JSON.parse(text);
    const job = await waitJob6(id);
    assert.equal(job.status, 'succeeded', explain(job));
    assert.equal(job.attention?.reason, 'asked', JSON.stringify(job.attention));
    const open = await listRequests6({ state: 'open', repoId });
    const req = open.find((r) => r.job_id === id);
    assert.ok(req, `no open request for job ${id}: ${JSON.stringify(open)}`);
    return { id, req };
  }

  before(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-006-'));
    fs.mkdirSync(path.join(dir, 'projects'));
    const projects = fs.realpathSync(path.join(dir, 'projects'));
    const apiKey = crypto.randomBytes(24).toString('base64url');
    const adminPassword = crypto.randomBytes(24).toString('base64url');
    const env = {
      ...inheritedEnv(process.env),
      PORT: '0',
      DB_FILE: path.join(dir, 'db', 'cloud-agent.db'),
      WORKSPACE_ROOT: path.join(dir, 'workspaces'),
      EXISTING_SOURCE_ROOTS: projects,
      ALLOW_LOCAL_REPOS: 'false',
      API_KEY: apiKey,
      MASTER_KEY: crypto.randomBytes(32).toString('base64'),
      ADMIN_USER: IP_ADMIN_USER,
      ADMIN_PASSWORD: adminPassword,
    };
    env.JOBS_FILE = ''; /* blank, not deleted: index.js loads .env, which may set it */
    s6 = { svc: null, dir, projects, env, apiKey, adminPassword };
    s6.svc = await spawnIsolatedService(env);
  });

  after(async () => {
    if (!s6) return;
    await stopIsolatedService(s6.svc);
    fs.rmSync(s6.dir, { recursive: true, force: true });
  });

  test('gap (AC1): the admin run endpoint refuses a POST without X-Admin-Request (403), an empty prompt (400) and an unknown project (404)', T, async () => {
    const id = 'e2e-006-gap1';
    await createProject6(id);
    const csrf = await admin6('POST', `/admin/api/repos/${id}/run`, { prompt: RUN_OK_PROMPT }, { csrf: false });
    assert.equal(csrf.status, 403);
    const empty = await admin6('POST', `/admin/api/repos/${id}/run`, { prompt: '' });
    assert.equal(empty.status, 400);
    const unknown = await admin6('POST', '/admin/api/repos/e2e-006-nope/run', { prompt: RUN_OK_PROMPT });
    assert.equal(unknown.status, 404);
    assert.equal((await unknown.json()).error, 'repo not found');
  });

  test('006 E2E-1 / AC1, AC4: POST /admin/api/repos/:id/run returns 202 {job_id}; the job lists the admin as actor and the job.create audit row holds no prompt text', T, async () => {
    const id = 'e2e-006-e1';
    await createProject6(id);
    const res = await admin6('POST', `/admin/api/repos/${id}/run`, { prompt: RUN_OK_PROMPT });
    const text = await res.text();
    assert.equal(res.status, 202, text);
    const { job_id: jobId } = JSON.parse(text);
    assert.ok(typeof jobId === 'string' && jobId.length > 0, text);

    const job = await waitJob6(jobId);
    assert.equal(job.repo_id, id);
    assert.equal(job.actor, IP_ADMIN_USER, JSON.stringify(job));
    assert.equal(job.status, 'succeeded', explain(job));

    const audit = await auditFor(id);
    const row = audit.find((e) => e.action === 'job.create' && e.details?.job === jobId);
    assert.ok(row, `no job.create audit row for ${jobId}: ${JSON.stringify(audit)}`);
    assert.equal(row.actor, IP_ADMIN_USER);
    assert.equal(row.repo_id, id);
    assert.ok(!JSON.stringify(row).includes(RUN_OK_PROMPT), 'prompt text leaked into the audit row');
  });

  test('006 E2E-2 / AC2: while the project has an open request, the public API and the admin run both answer 409 with the request number and create no job', T, async () => {
    const id = 'e2e-006-e2';
    await createProject6(id);
    const { req } = await askForApi(id);

    const before = await api6(id, 'GET', '');
    const jobsBefore = (await before.json()).jobs.length;

    const apiRes = await api6(id, 'POST', '', { prompt: RUN_OK_PROMPT });
    const apiText = await apiRes.text();
    assert.equal(apiRes.status, 409, apiText);
    const apiBody = JSON.parse(apiText);
    assert.equal(apiBody.error, `project waits for an answer to #${req.id}`);
    assert.equal(apiBody.request, req.id);

    const adminRes = await admin6('POST', `/admin/api/repos/${id}/run`, { prompt: RUN_OK_PROMPT });
    const adminText = await adminRes.text();
    assert.equal(adminRes.status, 409, adminText);
    assert.equal(JSON.parse(adminText).request, req.id);

    const after = await api6(id, 'GET', '');
    assert.equal((await after.json()).jobs.length, jobsBefore, 'a refused run created a job');
    const stillOpen = await listRequests6({ state: 'open', repoId: id });
    assert.ok(stillOpen.some((r) => r.id === req.id), 'the refusal must not change the request');
  });

  test('006 E2E-3 / AC3: a forced admin run while request #N is open is accepted, #N shows as abandoned, and the audit rows record forced: true', T, async () => {
    const id = 'e2e-006-e3';
    await createProject6(id);
    const { req } = await askForApi(id);

    const res = await admin6('POST', `/admin/api/repos/${id}/run`, { prompt: RUN_OK_PROMPT, force: true });
    const text = await res.text();
    assert.equal(res.status, 202, text);
    const { job_id: jobId } = JSON.parse(text);

    const all = await listRequests6({ state: 'all', repoId: id });
    assert.equal(all.find((r) => r.id === req.id)?.state, 'abandoned');
    const open = await listRequests6({ state: 'open', repoId: id });
    assert.ok(!open.some((r) => r.id === req.id), 'abandoned request still in the open list');

    const audit = await auditFor(id);
    assert.ok(
      audit.some((e) => e.action === 'request.abandon' && e.details?.request === req.id && e.details?.forced === true && e.actor === IP_ADMIN_USER),
      `no forced request.abandon audit row: ${JSON.stringify(audit)}`,
    );
    assert.ok(audit.some((e) => e.action === 'job.create' && e.details?.job === jobId), 'no job.create audit row for the forced run');

    const job = await waitJob6(jobId);
    assert.equal(job.status, 'succeeded', explain(job));
  });

  test('006 E2E-4 / AC5: job B queued right behind job A on the same project is failed with "project waits for an answer" after A asks; the folder is unchanged and B never ran claude', T, async () => {
    const id = 'e2e-006-e4';
    const dir = await createProject6(id);
    const sentinel = path.join(dir, 'sentinel.txt');
    fs.writeFileSync(sentinel, 'keep me\n');

    const prompt = process.env.E2E_NEEDS_INPUT_PROMPT || DEFAULT_NEEDS_INPUT;
    const resA = await api6(id, 'POST', '', { prompt });
    assert.equal(resA.status, 202, await resA.clone().text());
    const { id: jobA } = await resA.json();
    const resB = await api6(id, 'POST', '', { prompt: RUN_OK_PROMPT });
    assert.equal(resB.status, 202, await resB.clone().text());
    const { id: jobB } = await resB.json();

    const a = await waitJob6(jobA);
    assert.equal(a.status, 'succeeded', explain(a));
    assert.equal(a.attention?.reason, 'asked', JSON.stringify(a.attention));
    const open = (await listRequests6({ state: 'open', repoId: id })).find((r) => r.job_id === jobA);
    assert.ok(open, `no open request for job A ${jobA}`);

    const b = await waitJob6(jobB);
    assert.equal(b.status, 'failed', explain(b));
    assert.equal(b.error, `project waits for an answer to #${open.id}`, explain(b));
    assert.equal(b.commit, null, 'a refused job must not reach a commit');
    assert.equal(b.claude, null, 'a refused job must not run claude');

    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep me\n', 'the folder changed while the refused job was queued');
    const all = await listRequests6({ state: 'all', repoId: id });
    assert.equal(all.length, 1, `refused job B must not open a request: ${JSON.stringify(all)}`);
    assert.equal(all[0].job_id, jobA);
  });

  test('feature E2E-2 / AC10, AC11: a public run is refused (409) while the request is open, and accepted (202) and succeeds once the admin abandons the request', T, async () => {
    const id = 'e2e-006-f2';
    await createProject6(id);
    const { req } = await askForApi(id);

    const blocked = await api6(id, 'POST', '', { prompt: RUN_OK_PROMPT });
    const blockedText = await blocked.text();
    assert.equal(blocked.status, 409, blockedText);
    assert.equal(JSON.parse(blockedText).request, req.id);

    const ab = await admin6('POST', `/admin/api/requests/${req.id}/abandon`, {});
    const abText = await ab.text();
    assert.equal(ab.status, 200, abText);
    assert.equal(JSON.parse(abText).state, 'abandoned');

    const res = await api6(id, 'POST', '', { prompt: RUN_OK_PROMPT });
    const text = await res.text();
    assert.equal(res.status, 202, text);
    const { id: jobId } = JSON.parse(text);
    const job = await waitJob6(jobId);
    assert.equal(job.status, 'succeeded', explain(job));
  });
});

// ---- answer a request and resume the session (agent-resume-needs-input 007) ----------------------------------------------
// Own service on a temp DB (JOBS_FILE unset), one folder per scenario inside a temp EXISTING_SOURCE_ROOTS, so each
// scenario owns its open request. Runs claude (subscription). Titles are prefixed "007 E2E-n" (or "gap (ACn)").
// E2E-4 starts a second service instance on a copy of the DB whose project points at another folder: an in-place
// project's workspace is its source folder (WORKSPACE_ROOT is not used for it), so the cwd check is what refuses there.

const RESUME_EXPECT = new RegExp(process.env.E2E_RESUME_EXPECT || 'blue', 'i');
const explain7 = (job) => `status=${job.status} error=${job.error}\nlog:\n${JSON.stringify((job.log ?? []).slice(-30))}`;

describe('agent-resume-needs-input 007: answer a request and resume the session (real claude CLI)', { skip: SKIP, timeout: JOB_WAIT_MS + 1_800_000 }, () => {
  /** @type {{ svc: any, dir: string, projects: string, env: object, apiKey: string, adminPassword: string, copy: any }|null} */
  let s7 = null;

  const adminAt = (base, method, p, body, { csrf = true } = {}) => fetch(`${base}${p}`, {
    method,
    headers: {
      authorization: `Basic ${Buffer.from(`${IP_ADMIN_USER}:${s7.adminPassword}`).toString('base64')}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(csrf ? { 'x-admin-request': '1' } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const admin7 = (method, p, body, opts) => adminAt(s7.svc.base, method, p, body, opts);

  const answer7 = (reqId, body, base = s7.svc.base) => adminAt(base, 'POST', `/admin/api/requests/${reqId}/answer`, body);

  const listRequests7 = async (query, base = s7.svc.base) => {
    const res = await adminAt(base, 'GET', `/admin/api/requests?${new URLSearchParams(query)}`);
    const text = await res.text();
    assert.equal(res.status, 200, text);
    return JSON.parse(text).requests;
  };

  const listJobs7 = async (repoId, base = s7.svc.base) => {
    const res = await fetch(`${base}/${repoId}/run-agent`, { headers: { 'x-api-key': s7.apiKey } });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    return JSON.parse(text).jobs;
  };

  const submit7 = (repoId, body) => fetch(`${s7.svc.base}/${repoId}/run-agent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': s7.apiKey },
    body: JSON.stringify(body),
  });

  /** Waits for a job through the admin job endpoint (2s interval, JOB_WAIT_MS cap). */
  const waitJob7 = async (id) => {
    const end = Date.now() + JOB_WAIT_MS;
    while (Date.now() < end) {
      const res = await admin7('GET', `/admin/api/jobs/${id}`);
      assert.equal(res.status, 200);
      const job = await res.json();
      if (['succeeded', 'failed', 'timeout'].includes(job.status)) return job;
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error(`job ${id} did not finish within ${JOB_WAIT_MS}ms`);
  };

  /** Creates a folder under the roots (a git checkout with one commit when git is set) and registers it as an in-place project. */
  async function createProject7(id, { git = false } = {}) {
    const dir = path.join(s7.projects, id);
    fs.mkdirSync(dir);
    if (git) {
      const env = { ...process.env, GIT_AUTHOR_NAME: 'e2e', GIT_AUTHOR_EMAIL: 'e2e@example.invalid', GIT_COMMITTER_NAME: 'e2e', GIT_COMMITTER_EMAIL: 'e2e@example.invalid' };
      execFileSync('git', ['init', '--initial-branch=main'], { cwd: dir, env, stdio: 'ignore' });
      fs.writeFileSync(path.join(dir, 'README.md'), 'resume fixture\n');
      execFileSync('git', ['add', '-A'], { cwd: dir, env, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, env, stdio: 'ignore' });
    }
    const res = await admin7('POST', '/admin/api/repos', { id, sourcePath: dir });
    const text = await res.text();
    assert.equal(res.status, 201, text);
    return dir;
  }

  const gitHead = (cwd) => execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();

  /** Runs the needs-input prompt through the public API; asserts the job asked and returns the job and its open request. */
  async function askFor7(repoId) {
    const prompt = process.env.E2E_NEEDS_INPUT_PROMPT || DEFAULT_NEEDS_INPUT;
    const res = await submit7(repoId, { prompt });
    const text = await res.text();
    assert.equal(res.status, 202, text);
    const { id } = JSON.parse(text);
    const job = await waitJob7(id);
    assert.equal(job.status, 'succeeded', explain7(job));
    assert.equal(job.attention?.reason, 'asked', JSON.stringify(job.attention));
    const open = await listRequests7({ state: 'open', repoId });
    const req = open.find((r) => r.job_id === id);
    assert.ok(req, `no open request for job ${id}: ${JSON.stringify(open)}`);
    return { id, job, req };
  }

  /** Waits for the resume job and checks its link to the asking job (same session, request, resume_of). */
  async function finishResume(jobId, ask, req) {
    const resume = await waitJob7(jobId);
    assert.equal(resume.status, 'succeeded', explain7(resume));
    assert.equal(resume.resume_of, ask.id, 'resume_of must point at the asking job');
    assert.equal(resume.request_id, req.id, 'request_id must point at the answered request');
    assert.equal(resume.session_id, ask.session_id, 'the resume job must inherit the session id');
    if (resume.claude) assert.equal(resume.claude.session_id, ask.session_id, 'claude resumed another session');
    return resume;
  }

  before(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-007-'));
    fs.mkdirSync(path.join(dir, 'projects'));
    const projects = fs.realpathSync(path.join(dir, 'projects'));
    const apiKey = crypto.randomBytes(24).toString('base64url');
    const adminPassword = crypto.randomBytes(24).toString('base64url');
    const env = {
      ...inheritedEnv(process.env),
      PORT: '0',
      DB_FILE: path.join(dir, 'db', 'cloud-agent.db'),
      WORKSPACE_ROOT: path.join(dir, 'workspaces'),
      EXISTING_SOURCE_ROOTS: projects,
      ALLOW_LOCAL_REPOS: 'false',
      API_KEY: apiKey,
      MASTER_KEY: crypto.randomBytes(32).toString('base64'),
      ADMIN_USER: IP_ADMIN_USER,
      ADMIN_PASSWORD: adminPassword,
    };
    env.JOBS_FILE = ''; /* blank, not deleted: index.js loads .env, which may set it */
    s7 = { svc: null, dir, projects, env, apiKey, adminPassword, copy: null };
    s7.svc = await spawnIsolatedService(env);
  });

  after(async () => {
    if (!s7) return;
    await stopIsolatedService(s7.copy);
    await stopIsolatedService(s7.svc);
    fs.rmSync(s7.dir, { recursive: true, force: true });
  });

  test('gap (AC1, AC2): a bad option, an empty text, both or neither field get 400; a missing X-Admin-Request gets 403; an unknown request 404; the request stays open', T, async () => {
    const id = 'e2e-007-gap1';
    await createProject7(id);
    const { req } = await askFor7(id);
    for (const body of [{ option: 3 }, { option: 0 }, { option: 1.5 }, { text: '   ' }, { text: 'a', option: 1 }, {}]) {
      const res = await answer7(req.id, body);
      assert.equal(res.status, 400, `${JSON.stringify(body)} -> ${await res.clone().text()}`);
    }
    const csrf = await admin7('POST', `/admin/api/requests/${req.id}/answer`, { option: 2 }, { csrf: false });
    assert.equal(csrf.status, 403);
    const missing = await answer7(999999, { option: 2 });
    assert.equal(missing.status, 404);

    const open = await listRequests7({ state: 'open', repoId: id });
    assert.ok(open.some((r) => r.id === req.id), 'a refused answer must leave the request open');
    assert.equal((await listJobs7(id)).filter((j) => j.resume_of).length, 0, 'a refused answer must not create a resume job');
  });

  test('gap (AC1): a free-text answer is accepted and becomes the resume prompt', T, async () => {
    const id = 'e2e-007-text';
    await createProject7(id);
    const { job: ask, req } = await askFor7(id);
    const text = 'Use blue.';
    const res = await answer7(req.id, { text });
    const body = await res.text();
    assert.equal(res.status, 202, body);
    const { job_id: jobId } = JSON.parse(body);
    const resume = await finishResume(jobId, ask, req);
    assert.equal(resume.prompt, text, 'the free-text answer must be the resume prompt as-is');
  });

  test('007 E2E-1 / AC1, AC2, AC4, AC5: answering {option: 2} queues a resume job on the asking session, skips git sync, leaves HEAD unchanged and marks the request answered with my name', T, async () => {
    const id = 'e2e-007-e1';
    const dir = await createProject7(id, { git: true });
    const headBefore = gitHead(dir);
    const { job: ask, req } = await askFor7(id);

    const res = await answer7(req.id, { option: 2 });
    const text = await res.text();
    assert.equal(res.status, 202, text);
    const { job_id: jobId } = JSON.parse(text);

    const resume = await finishResume(jobId, ask, req);
    assert.equal(resume.prompt, req.options[1], 'option 2 must map to the second option');
    assert.match(resume.result ?? '', RESUME_EXPECT, explain7(resume));
    assert.ok(JSON.stringify(resume.log ?? []).includes('resume: workspace left as-is'), 'the resume job must skip git sync');
    assert.equal(gitHead(dir), headBefore, 'the resume job changed the workspace HEAD');

    const answered = (await listRequests7({ state: 'all', repoId: id })).find((r) => r.id === req.id);
    assert.equal(answered?.state, 'answered');
    assert.equal(answered?.answered_by, IP_ADMIN_USER);
    assert.equal(answered?.answer_job_id, jobId);

    const audit = await (await admin7('GET', `/admin/api/audit?repo=${id}`)).json();
    assert.ok(
      audit.entries.some((e) => e.action === 'job.resume' && e.actor === IP_ADMIN_USER && e.details?.request === req.id && e.details?.job === jobId),
      `no job.resume audit row: ${JSON.stringify(audit.entries)}`,
    );
  });

  test('007 E2E-2 / AC2: a second answer to the same request gets 409 "already answered or abandoned" and queues no second resume job', T, async () => {
    const id = 'e2e-007-e2';
    await createProject7(id);
    const { id: askId, job: ask, req } = await askFor7(id);
    const first = await answer7(req.id, { option: 2 });
    const firstText = await first.text();
    assert.equal(first.status, 202, firstText);
    const { job_id: jobId } = JSON.parse(firstText);

    const second = await answer7(req.id, { option: 1 });
    const secondText = await second.text();
    assert.equal(second.status, 409, secondText);
    assert.equal(JSON.parse(secondText).error, 'already answered or abandoned');

    await finishResume(jobId, ask, req);
    const resumes = (await listJobs7(id)).filter((j) => j.resume_of === askId);
    assert.equal(resumes.length, 1, `expected exactly one resume job, got ${JSON.stringify(resumes)}`);
  });

  test('007 E2E-3 / AC3: answering a request of a disabled project gets 409 {fallback: "fresh-run"}, the request stays open and no job is created', T, async () => {
    const id = 'e2e-007-e3';
    await createProject7(id);
    const { req } = await askFor7(id);
    const jobsBefore = (await listJobs7(id)).length;

    const off = await admin7('PATCH', `/admin/api/repos/${id}`, { enabled: false });
    assert.equal(off.status, 200, await off.clone().text());

    const res = await answer7(req.id, { option: 2 });
    const text = await res.text();
    assert.equal(res.status, 409, text);
    const body = JSON.parse(text);
    assert.equal(body.error, 'project is disabled');
    assert.equal(body.fallback, 'fresh-run');

    const open = await listRequests7({ state: 'open', repoId: id });
    assert.ok(open.some((r) => r.id === req.id), 'the request must stay open');
    assert.equal((await listJobs7(id)).length, jobsBefore, 'a refused answer created a job');
  });

  test('007 E2E-4 / AC3: on a second instance (copy of the DB, project pointing at another folder) the answer gets 409 {fallback: "fresh-run"}, the request stays open and no job is created', T, async () => {
    const id = 'e2e-007-e4';
    await createProject7(id);
    const { req } = await askFor7(id);

    const moved = path.join(s7.projects, `${id}-moved`);
    fs.mkdirSync(moved);
    const copyDir = path.join(s7.dir, 'copy');
    fs.mkdirSync(copyDir);
    const copyDb = path.join(copyDir, 'cloud-agent.db');
    const { openDb, closeDb } = await import('../src/db.js');
    const src = openDb(s7.env.DB_FILE);
    try { src.prepare('VACUUM INTO ?').run(copyDb); } finally { closeDb(src); }
    const copy = openDb(copyDb);
    try {
      assert.equal(copy.prepare('UPDATE repos SET source_path = ? WHERE id = ?').run(moved, id).changes, 1);
    } finally { closeDb(copy); }

    const env2 = { ...s7.env, DB_FILE: copyDb, WORKSPACE_ROOT: path.join(s7.dir, 'workspaces-2') };
    s7.copy = await spawnIsolatedService(env2);
    const base2 = s7.copy.base;

    const res = await answer7(req.id, { option: 2 }, base2);
    const text = await res.text();
    assert.equal(res.status, 409, text);
    const body = JSON.parse(text);
    assert.equal(body.error, 'project workspace is not the folder this session ran in');
    assert.equal(body.fallback, 'fresh-run');

    const open = await listRequests7({ state: 'open', repoId: id }, base2);
    assert.ok(open.some((r) => r.id === req.id), 'the request must stay open');
    assert.equal((await listJobs7(id, base2)).length, 0, 'a refused answer created a job on the second instance');
  });
});

// ---- fresh run with context (agent-resume-needs-input 008) ----------------------------------------------------------
// Own service on a temp DB (JOBS_FILE unset), one folder per scenario inside a temp EXISTING_SOURCE_ROOTS, so each
// scenario owns its open request. Runs claude (subscription). Titles are prefixed "008 E2E-n" (or "gap (ACn)").
// The asking run is the needs-input prompt; the fresh run is a new, non-resume job that carries the original prompt,
// the question and the answer. The dashboard button is task 010, so these scenarios drive the admin API the way it does.
// E2E-4 starts a second instance on a copy of the DB whose project points at another folder: the fresh run is accepted
// there, because it does not resume the old session.

describe('agent-resume-needs-input 008: fresh run with context (real claude CLI)', { skip: SKIP, timeout: JOB_WAIT_MS + 1_800_000 }, () => {
  /** @type {{ svc: any, dir: string, projects: string, env: object, apiKey: string, adminPassword: string, copy: any }|null} */
  let s8 = null;

  const adminAt8 = (base, method, p, body) => fetch(`${base}${p}`, {
    method,
    headers: {
      authorization: `Basic ${Buffer.from(`${IP_ADMIN_USER}:${s8.adminPassword}`).toString('base64')}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      'x-admin-request': '1',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const admin8 = (method, p, body) => adminAt8(s8.svc.base, method, p, body);

  const freshRun8 = (reqId, body, base = s8.svc.base) => adminAt8(base, 'POST', `/admin/api/requests/${reqId}/fresh-run`, body);

  const listRequests8 = async (query, base = s8.svc.base) => {
    const res = await adminAt8(base, 'GET', `/admin/api/requests?${new URLSearchParams(query)}`);
    const text = await res.text();
    assert.equal(res.status, 200, text);
    return JSON.parse(text).requests;
  };

  const listJobs8 = async (repoId, base = s8.svc.base) => {
    const res = await fetch(`${base}/${repoId}/run-agent`, { headers: { 'x-api-key': s8.apiKey } });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    return JSON.parse(text).jobs;
  };

  const submit8 = (repoId, body) => fetch(`${s8.svc.base}/${repoId}/run-agent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': s8.apiKey },
    body: JSON.stringify(body),
  });

  /** Waits for a job through the admin job endpoint (2s interval, JOB_WAIT_MS cap). */
  const waitJob8 = async (id, base = s8.svc.base) => {
    const end = Date.now() + JOB_WAIT_MS;
    while (Date.now() < end) {
      const res = await adminAt8(base, 'GET', `/admin/api/jobs/${id}`);
      assert.equal(res.status, 200);
      const job = await res.json();
      if (['succeeded', 'failed', 'timeout'].includes(job.status)) return job;
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error(`job ${id} did not finish within ${JOB_WAIT_MS}ms`);
  };

  /** Creates a plain folder under the roots and registers it as an in-place project; asserts 201. */
  async function createProject8(id) {
    const dir = path.join(s8.projects, id);
    fs.mkdirSync(dir);
    const res = await admin8('POST', '/admin/api/repos', { id, sourcePath: dir });
    const text = await res.text();
    assert.equal(res.status, 201, text);
    return dir;
  }

  /** Runs the needs-input prompt through the public API; asserts the job asked and returns the job and its open request. */
  async function askFor8(repoId) {
    const prompt = process.env.E2E_NEEDS_INPUT_PROMPT || DEFAULT_NEEDS_INPUT;
    const res = await submit8(repoId, { prompt });
    const text = await res.text();
    assert.equal(res.status, 202, text);
    const { id } = JSON.parse(text);
    const job = await waitJob8(id);
    assert.equal(job.status, 'succeeded', explain7(job));
    assert.equal(job.attention?.reason, 'asked', JSON.stringify(job.attention));
    const open = await listRequests8({ state: 'open', repoId });
    const req = open.find((r) => r.job_id === id);
    assert.ok(req, `no open request for job ${id}: ${JSON.stringify(open)}`);
    return { id, job, req };
  }

  /** The fresh run must carry the original prompt, then the question, then the answer, in that order. */
  function assertFreshPrompt(prompt, ask, req, answer) {
    const iPrompt = prompt.indexOf(ask.prompt);
    const iQuestion = prompt.indexOf(`The previous run stopped with: ${req.question}`);
    const iAnswer = prompt.indexOf(`Answer: ${answer}`);
    assert.ok(iPrompt === 0, `the original prompt must lead the fresh prompt: ${JSON.stringify(prompt)}`);
    assert.ok(iQuestion > iPrompt, `the question must follow the original prompt: ${JSON.stringify(prompt)}`);
    assert.ok(iAnswer > iQuestion, `the answer must follow the question: ${JSON.stringify(prompt)}`);
  }

  before(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-008-'));
    fs.mkdirSync(path.join(dir, 'projects'));
    const projects = fs.realpathSync(path.join(dir, 'projects'));
    const apiKey = crypto.randomBytes(24).toString('base64url');
    const adminPassword = crypto.randomBytes(24).toString('base64url');
    const env = {
      ...inheritedEnv(process.env),
      PORT: '0',
      DB_FILE: path.join(dir, 'db', 'cloud-agent.db'),
      WORKSPACE_ROOT: path.join(dir, 'workspaces'),
      EXISTING_SOURCE_ROOTS: projects,
      ALLOW_LOCAL_REPOS: 'false',
      API_KEY: apiKey,
      MASTER_KEY: crypto.randomBytes(32).toString('base64'),
      ADMIN_USER: IP_ADMIN_USER,
      ADMIN_PASSWORD: adminPassword,
    };
    env.JOBS_FILE = ''; /* blank, not deleted: index.js loads .env, which may set it */
    s8 = { svc: null, dir, projects, env, apiKey, adminPassword, copy: null };
    s8.svc = await spawnIsolatedService(env);
  });

  after(async () => {
    if (!s8) return;
    await stopIsolatedService(s8.copy);
    await stopIsolatedService(s8.svc);
    fs.rmSync(s8.dir, { recursive: true, force: true });
  });

  test('008 E2E-1 / AC1, AC2, AC3: a fresh run on an open request (option 2) queues a non-resume job with a new session and the composed prompt; the request is answered by me; audit job.create with fresh_run_of', T, async () => {
    const id = 'e2e-008-e1';
    await createProject8(id);
    const { id: askId, job: ask, req } = await askFor8(id);

    const res = await freshRun8(req.id, { option: 2 });
    const text = await res.text();
    assert.equal(res.status, 202, text);
    assert.deepEqual(Object.keys(JSON.parse(text)), ['job_id']);
    const { job_id: jobId } = JSON.parse(text);

    const fresh = await waitJob8(jobId);
    assert.equal(fresh.status, 'succeeded', explain7(fresh));
    assert.equal(fresh.resume_of, null, 'a fresh run must not be a resume');
    assert.notEqual(fresh.resume_of, askId);
    assert.equal(fresh.fresh_run_of, req.id, 'fresh_run_of must point at the answered request');
    assert.notEqual(fresh.session_id, ask.session_id, 'a fresh run must start a new session');
    if (fresh.claude) assert.notEqual(fresh.claude.session_id, ask.session_id, 'claude must not resume the asking session');
    assertFreshPrompt(fresh.prompt, ask, req, req.options[1]);

    const answered = (await listRequests8({ state: 'all', repoId: id })).find((r) => r.id === req.id);
    assert.equal(answered?.state, 'answered');
    assert.equal(answered?.answered_by, IP_ADMIN_USER);
    assert.equal(answered?.answer_job_id, jobId);

    const audit = await (await admin8('GET', `/admin/api/audit?repo=${id}`)).json();
    assert.ok(
      audit.entries.some((e) => e.action === 'job.create' && e.actor === IP_ADMIN_USER && e.details?.fresh_run_of === req.id && e.details?.job === jobId),
      `no job.create audit row with fresh_run_of: ${JSON.stringify(audit.entries)}`,
    );
  });

  test('gap (AC1, AC2, AC3): a free-text answer is composed into the fresh prompt; a second fresh run on the same request gets 409 and creates no second job', T, async () => {
    const id = 'e2e-008-e2';
    await createProject8(id);
    const { job: ask, req } = await askFor8(id);
    const answer = 'Use a teal colour.';

    const first = await freshRun8(req.id, { text: answer });
    const firstText = await first.text();
    assert.equal(first.status, 202, firstText);
    const { job_id: jobId } = JSON.parse(firstText);

    const second = await freshRun8(req.id, { option: 1 });
    const secondText = await second.text();
    assert.equal(second.status, 409, secondText);
    assert.equal(JSON.parse(secondText).error, 'already answered or abandoned');

    const fresh = await waitJob8(jobId);
    assert.equal(fresh.status, 'succeeded', explain7(fresh));
    assertFreshPrompt(fresh.prompt, ask, req, answer);

    const freshJobs = (await listJobs8(id)).filter((j) => j.fresh_run_of === req.id);
    assert.equal(freshJobs.length, 1, `expected exactly one fresh run, got ${JSON.stringify(freshJobs)}`);
  });

  test('008 E2E-3 / AC4: a fresh run is refused while the project is disabled, the request stays open, and it works once the project is re-enabled', T, async () => {
    const id = 'e2e-008-e3';
    await createProject8(id);
    const { req } = await askFor8(id);
    const jobsBefore = (await listJobs8(id)).length;

    const off = await admin8('PATCH', `/admin/api/repos/${id}`, { enabled: false });
    assert.equal(off.status, 200, await off.clone().text());
    const refused = await freshRun8(req.id, { option: 1 });
    assert.equal(refused.status, 409, await refused.clone().text());
    assert.ok((await listRequests8({ state: 'open', repoId: id })).some((r) => r.id === req.id), 'the request must stay open');
    assert.equal((await listJobs8(id)).length, jobsBefore, 'a refused fresh run created a job');

    const on = await admin8('PATCH', `/admin/api/repos/${id}`, { enabled: true });
    assert.equal(on.status, 200, await on.clone().text());
    const res = await freshRun8(req.id, { option: 1 });
    const text = await res.text();
    assert.equal(res.status, 202, text);
    const fresh = await waitJob8(JSON.parse(text).job_id);
    assert.equal(fresh.status, 'succeeded', explain7(fresh));
    assert.equal(fresh.fresh_run_of, req.id);
    const answered = (await listRequests8({ state: 'all', repoId: id })).find((r) => r.id === req.id);
    assert.equal(answered?.state, 'answered');
  });

  test('008 E2E-4 / AC4: on a second instance (copy of the DB, project pointing at another folder, so the cwd changed) the fresh run is accepted and succeeds', T, async () => {
    const id = 'e2e-008-e4';
    await createProject8(id);
    const { job: ask, req } = await askFor8(id);

    const moved = path.join(s8.projects, `${id}-moved`);
    fs.mkdirSync(moved);
    const copyDir = path.join(s8.dir, 'copy');
    fs.mkdirSync(copyDir);
    const copyDb = path.join(copyDir, 'cloud-agent.db');
    const { openDb, closeDb } = await import('../src/db.js');
    const src = openDb(s8.env.DB_FILE);
    try { src.prepare('VACUUM INTO ?').run(copyDb); } finally { closeDb(src); }
    const copy = openDb(copyDb);
    try {
      assert.equal(copy.prepare('UPDATE repos SET source_path = ? WHERE id = ?').run(moved, id).changes, 1);
    } finally { closeDb(copy); }

    const env2 = { ...s8.env, DB_FILE: copyDb, WORKSPACE_ROOT: path.join(s8.dir, 'workspaces-2') };
    s8.copy = await spawnIsolatedService(env2);
    const base2 = s8.copy.base;

    const res = await freshRun8(req.id, { option: 2 }, base2);
    const text = await res.text();
    assert.equal(res.status, 202, text);
    const fresh = await waitJob8(JSON.parse(text).job_id, base2);
    assert.equal(fresh.status, 'succeeded', explain7(fresh));
    assert.equal(fresh.fresh_run_of, req.id);
    assertFreshPrompt(fresh.prompt, ask, req, req.options[1]);
  });
});

describe('agent-resume-needs-input 009: open-request guard on repo edits and deletes (real claude CLI)', { skip: SKIP, timeout: JOB_WAIT_MS + 900_000 }, () => {
  /** @type {{ svc: any, dir: string, projects: string, env: object, apiKey: string, adminPassword: string }|null} */
  let s9 = null;

  const admin9 = (method, p, body) => fetch(`${s9.svc.base}${p}`, {
    method,
    headers: {
      authorization: `Basic ${Buffer.from(`${IP_ADMIN_USER}:${s9.adminPassword}`).toString('base64')}`,
      ...(method === 'GET' ? {} : { 'content-type': 'application/json' }),
      'x-admin-request': '1',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const api9 = (repoId, method, p, body) => fetch(`${s9.svc.base}/${repoId}/run-agent${p}`, {
    method,
    headers: { 'x-api-key': s9.apiKey, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const listOpen9 = async (repoId) => {
    const res = await admin9('GET', `/admin/api/requests?${new URLSearchParams({ state: 'open', repoId })}`);
    const text = await res.text();
    assert.equal(res.status, 200, text);
    return JSON.parse(text).requests;
  };

  /** Creates a plain folder under the roots and registers it as an in-place project; asserts 201. Returns the folder. */
  async function createProject9(id) {
    const dir = path.join(s9.projects, id);
    fs.mkdirSync(dir);
    const res = await admin9('POST', '/admin/api/repos', { id, sourcePath: dir });
    const text = await res.text();
    assert.equal(res.status, 201, text);
    return dir;
  }

  /** Creates a sibling folder under the roots (a valid target for a path change). Returns the folder. */
  function siblingFolder9(id) {
    const dir = path.join(s9.projects, id);
    fs.mkdirSync(dir);
    return dir;
  }

  /** Runs the needs-input prompt through the public API, asserts the job asked, and returns its open request. */
  async function askFor9(repoId) {
    const prompt = process.env.E2E_NEEDS_INPUT_PROMPT || DEFAULT_NEEDS_INPUT;
    const res = await api9(repoId, 'POST', '', { prompt });
    const text = await res.text();
    assert.equal(res.status, 202, text);
    const { id } = JSON.parse(text);
    const end = Date.now() + JOB_WAIT_MS;
    let job = null;
    while (Date.now() < end) {
      const r = await admin9('GET', `/admin/api/jobs/${id}`);
      assert.equal(r.status, 200);
      job = await r.json();
      if (['succeeded', 'failed', 'timeout'].includes(job.status)) break;
      await new Promise((r2) => setTimeout(r2, 2000));
    }
    assert.equal(job?.status, 'succeeded', explain(job));
    assert.equal(job.attention?.reason, 'asked', JSON.stringify(job.attention));
    const req = (await listOpen9(repoId)).find((r) => r.job_id === id);
    assert.ok(req, `no open request for job ${id}`);
    return req;
  }

  const waitsMsg9 = (reqId) => `project waits for an answer to #${reqId}; abandon it first`;

  before(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-009-'));
    fs.mkdirSync(path.join(dir, 'projects'));
    const projects = fs.realpathSync(path.join(dir, 'projects'));
    const apiKey = crypto.randomBytes(24).toString('base64url');
    const adminPassword = crypto.randomBytes(24).toString('base64url');
    const env = {
      ...inheritedEnv(process.env),
      PORT: '0',
      DB_FILE: path.join(dir, 'db', 'cloud-agent.db'),
      WORKSPACE_ROOT: path.join(dir, 'workspaces'),
      EXISTING_SOURCE_ROOTS: projects,
      ALLOW_LOCAL_REPOS: 'false',
      API_KEY: apiKey,
      MASTER_KEY: crypto.randomBytes(32).toString('base64'),
      ADMIN_USER: IP_ADMIN_USER,
      ADMIN_PASSWORD: adminPassword,
    };
    env.JOBS_FILE = ''; /* blank, not deleted: index.js loads .env, which may set it */
    s9 = { svc: null, dir, projects, env, apiKey, adminPassword };
    s9.svc = await spawnIsolatedService(env);
  });

  after(async () => {
    if (!s9) return;
    await stopIsolatedService(s9.svc);
    fs.rmSync(s9.dir, { recursive: true, force: true });
  });

  test('gap (AC1): while request #N is open, PATCH sourcePath gets 409 "project waits for an answer to #N; abandon it first" and the path is unchanged', T, async () => {
    const id = 'e2e-009-patch';
    const dir = await createProject9(id);
    const moved = siblingFolder9(`${id}-moved`);
    const req = await askFor9(id);

    const res = await admin9('PATCH', `/admin/api/repos/${id}`, { sourcePath: moved });
    const text = await res.text();
    assert.equal(res.status, 409, text);
    assert.equal(JSON.parse(text).error, waitsMsg9(req.id));

    const detail = await (await admin9('GET', `/admin/api/repos/${id}`)).json();
    assert.equal(detail.source_path, dir, 'source_path must not change after the 409');
  });

  test('gap (AC3): while request #N is open, disabling and re-enabling the project is still allowed', T, async () => {
    const id = 'e2e-009-enable';
    await createProject9(id);
    await askFor9(id);

    const off = await admin9('PATCH', `/admin/api/repos/${id}`, { enabled: false });
    const offText = await off.text();
    assert.equal(off.status, 200, offText);
    assert.equal(JSON.parse(offText).enabled, false);

    const on = await admin9('PATCH', `/admin/api/repos/${id}`, { enabled: true });
    const onText = await on.text();
    assert.equal(on.status, 200, onText);
    assert.equal(JSON.parse(onText).enabled, true);
  });

  test('E2E-1 / AC2, AC4: DELETE of a project that waits for an answer gets 409 naming #N; after abandoning it the DELETE succeeds and the folder stays', T, async () => {
    const id = 'e2e-009-e1';
    const dir = await createProject9(id);
    const req = await askFor9(id);

    const blocked = await admin9('DELETE', `/admin/api/repos/${id}`);
    const blockedText = await blocked.text();
    assert.equal(blocked.status, 409, blockedText);
    assert.equal(JSON.parse(blockedText).error, waitsMsg9(req.id));
    const stillThere = await admin9('GET', `/admin/api/repos/${id}`);
    assert.equal(stillThere.status, 200, 'the project must still exist after the 409');

    const ab = await admin9('POST', `/admin/api/requests/${req.id}/abandon`, {});
    const abText = await ab.text();
    assert.equal(ab.status, 200, abText);
    assert.equal(JSON.parse(abText).state, 'abandoned');

    const gone = await admin9('DELETE', `/admin/api/repos/${id}`);
    const goneText = await gone.text();
    assert.equal(gone.status, 204, goneText);
    const after = await admin9('GET', `/admin/api/repos/${id}`);
    assert.equal(after.status, 404);
    assert.ok(fs.existsSync(dir), 'the in-place folder must survive the delete');
  });

  test('AC4: after the request is abandoned, PATCH sourcePath to another folder succeeds', T, async () => {
    const id = 'e2e-009-e4';
    await createProject9(id);
    const moved = siblingFolder9(`${id}-moved`);
    const req = await askFor9(id);

    const ab = await admin9('POST', `/admin/api/requests/${req.id}/abandon`, {});
    assert.equal(ab.status, 200, await ab.text());

    const res = await admin9('PATCH', `/admin/api/repos/${id}`, { sourcePath: moved });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    const detail = await (await admin9('GET', `/admin/api/repos/${id}`)).json();
    assert.equal(detail.source_path, fs.realpathSync(moved));
  });
});

// ---- project-status-digest 002: GET /admin/api/digest against the real claude CLI -----------------------------------
// Instance A (temp DB, temp JOBS_FILE, temp WORKSPACE_ROOT) runs the E2E-1 jobs; instance B runs the E2E-2 timeout job
// with JOB_TIMEOUT_SECONDS=$E2E_TIMEOUT_SECONDS. Both use in-place git fixtures under EXISTING_SOURCE_ROOTS
// (= $E2E_SOURCE_ROOT, or a temp dir). No .env. Runs claude (subscription). Named "digest E2E-n" like the blocks above.

/** Polls fn (1 s apart) until it returns a truthy value; throws after timeoutMs. */
async function digestPoll(fn, what, timeoutMs) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

describe('project-status-digest 002: admin digest against the real claude CLI', { skip: SKIP, timeout: JOB_WAIT_MS + 900_000 }, () => {
  const IDLE_ID = 'e2e-dg-idle';
  const BUSY_ID = 'e2e-dg-busy';
  const TIMEOUT_ID = 'e2e-dg-timeout';
  const BUSY_PROMPT = 'Run the shell command "sleep 25", then reply with exactly: DONE';
  const TIMEOUT_PROMPT = process.env.E2E_TIMEOUT_PROMPT
    || 'Create the file e2e-timeout.txt with the text x, then run the shell command "sleep 600".';
  const TIMEOUT_SECONDS = Number(process.env.E2E_TIMEOUT_SECONDS || 20);
  /** @type {{ dir: string, roots: string, apiKey: string, adminPassword: string, svcA: any, svcB: any, fixtures: string[] }|null} */
  let fx = null;

  const adminCall = (svc, method, p, body) => fetch(`${svc.base}${p}`, {
    method,
    headers: {
      authorization: `Basic ${Buffer.from(`${IP_ADMIN_USER}:${fx.adminPassword}`).toString('base64')}`,
      'content-type': 'application/json',
      'x-admin-request': '1',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const submitTo = (svc, repoId, body) => fetch(`${svc.base}/${repoId}/run-agent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': fx.apiKey },
    body: JSON.stringify(body),
  });
  const jobOf = async (svc, repoId, id) => {
    const res = await fetch(`${svc.base}/${repoId}/run-agent/${id}`, { headers: { 'x-api-key': fx.apiKey } });
    assert.equal(res.status, 200);
    return res.json();
  };
  const waitDone = (svc, repoId, id) => digestPoll(async () => {
    const job = await jobOf(svc, repoId, id);
    return ['succeeded', 'failed', 'timeout'].includes(job.status) ? job : null;
  }, `job ${id} to finish`, JOB_WAIT_MS);
  async function digestOf(svc, query = '') {
    const res = await adminCall(svc, 'GET', `/admin/api/digest${query}`);
    const text = await res.text();
    assert.equal(res.status, 200, text);
    return JSON.parse(text);
  }
  const findProject = (digest, id) => digest.projects.find((p) => p.id === id);

  function makeGitFixture(d) {
    fs.mkdirSync(d, { recursive: true });
    const env = { ...process.env, GIT_AUTHOR_NAME: 'e2e', GIT_AUTHOR_EMAIL: 'e2e@example.invalid', GIT_COMMITTER_NAME: 'e2e', GIT_COMMITTER_EMAIL: 'e2e@example.invalid' };
    execFileSync('git', ['init', '--initial-branch=main'], { cwd: d, env, stdio: 'ignore' });
    fs.writeFileSync(path.join(d, 'README.md'), 'digest fixture\n');
    execFileSync('git', ['add', '-A'], { cwd: d, env, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: d, env, stdio: 'ignore' });
    return d;
  }

  async function startInstance(dir, name, extra = {}) {
    return spawnIsolatedService({
      ...inheritedEnv(process.env),
      PORT: '0',
      DB_FILE: path.join(dir, name, 'db', 'cloud-agent.db'),
      JOBS_FILE: path.join(dir, name, 'jobs.jsonl'),
      WORKSPACE_ROOT: path.join(dir, name, 'workspaces'),
      EXISTING_SOURCE_ROOTS: fx.roots,
      ALLOW_LOCAL_REPOS: 'false',
      API_KEY: fx.apiKey,
      MASTER_KEY: crypto.randomBytes(32).toString('base64'),
      ADMIN_USER: IP_ADMIN_USER,
      ADMIN_PASSWORD: fx.adminPassword,
      ...extra,
    });
  }

  before(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-dg-'));
    const rootBase = process.env.E2E_SOURCE_ROOT || path.join(dir, 'projects');
    fs.mkdirSync(rootBase, { recursive: true });
    const roots = fs.realpathSync(rootBase);
    const suffix = crypto.randomBytes(4).toString('hex');
    fx = {
      dir, roots,
      apiKey: crypto.randomBytes(24).toString('base64url'),
      adminPassword: crypto.randomBytes(24).toString('base64url'),
      svcA: null, svcB: null, fixtures: [],
    };
    const folders = { [IDLE_ID]: `${IDLE_ID}-${suffix}`, [BUSY_ID]: `${BUSY_ID}-${suffix}`, [TIMEOUT_ID]: `${TIMEOUT_ID}-${suffix}` };
    fx.folders = folders;
    for (const f of Object.values(folders)) fx.fixtures.push(makeGitFixture(path.join(roots, f)));
    fx.svcA = await startInstance(dir, 'a');
    fx.svcB = await startInstance(dir, 'b', { JOB_TIMEOUT_SECONDS: String(TIMEOUT_SECONDS) });
    for (const [id, folder] of [[IDLE_ID, folders[IDLE_ID]], [BUSY_ID, folders[BUSY_ID]]]) {
      const res = await adminCall(fx.svcA, 'POST', '/admin/api/repos', { id, sourcePath: path.join(roots, folder) });
      assert.equal(res.status, 201, await res.text());
    }
    const res = await adminCall(fx.svcB, 'POST', '/admin/api/repos', { id: TIMEOUT_ID, sourcePath: path.join(roots, folders[TIMEOUT_ID]) });
    assert.equal(res.status, 201, await res.text());
  });

  after(async () => {
    if (!fx) return;
    await stopIsolatedService(fx.svcA);
    await stopIsolatedService(fx.svcB);
    fs.rmSync(fx.dir, { recursive: true, force: true });
    if (process.env.E2E_SOURCE_ROOT) for (const d of fx.fixtures) fs.rmSync(d, { recursive: true, force: true });
  });

  test('digest E2E-1 / AC1, AC3, AC6: while a job runs the digest shows elapsed and silent seconds; the idle project shows its last job; unknown project -> 404', T, async () => {
    // The idle project gets one finished job first, so its digest entry has a last_job.
    const idleRes = await submitTo(fx.svcA, IDLE_ID, { prompt: 'Reply with exactly: OK' });
    assert.equal(idleRes.status, 202);
    const idleJob = await waitDone(fx.svcA, IDLE_ID, (await idleRes.json()).id);
    assert.equal(idleJob.status, 'succeeded', explain(idleJob));

    const busyRes = await submitTo(fx.svcA, BUSY_ID, { prompt: BUSY_PROMPT });
    assert.equal(busyRes.status, 202);
    const busyId = (await busyRes.json()).id;

    const running = await digestPoll(async () => {
      const d = await digestOf(fx.svcA);
      const p = findProject(d, BUSY_ID);
      return p?.run?.state === 'running' && p.run.job_id === busyId ? d : null;
    }, 'the busy project to show a running job', 120_000);
    const busy = findProject(running, BUSY_ID);
    assert.ok(Number.isInteger(busy.run.elapsed_seconds) && busy.run.elapsed_seconds >= 0, JSON.stringify(busy.run));
    assert.ok(Number.isInteger(busy.run.silent_seconds) && busy.run.silent_seconds >= 0, JSON.stringify(busy.run));
    assert.ok(busy.run.silent_seconds <= busy.run.elapsed_seconds + 2, JSON.stringify(busy.run));
    assert.ok(running.global.running >= 1, JSON.stringify(running.global));

    const idle = findProject(running, IDLE_ID);
    assert.equal(idle.run.state, 'idle', JSON.stringify(idle.run));
    assert.equal(idle.last_job.status, 'succeeded', JSON.stringify(idle.last_job));
    assert.equal(idle.last_job.edited_tree, false);
    assert.ok(idle.last_job.result && idle.last_job.result.trim().length > 0, 'admin view keeps last_job.result');
    assert.equal(idle.started, true);

    const busyJob = await waitDone(fx.svcA, BUSY_ID, busyId);
    assert.equal(busyJob.status, 'succeeded', explain(busyJob));
    const after = await digestOf(fx.svcA);
    const done = findProject(after, BUSY_ID);
    assert.equal(done.run.state, 'idle');
    assert.equal(done.last_job.status, 'succeeded');
    const perProjectSum = after.projects.reduce((sum, p) => sum + p.cost_today_usd, 0);
    assert.ok(after.global.cost_today_usd + 1e-9 >= perProjectSum, `global ${after.global.cost_today_usd} < per-project sum ${perProjectSum}`);
    assert.equal(after.global.jobs_persisted, true, 'JOBS_FILE is set on this instance');

    const { renderDigestText } = await import('../src/digest.js');
    const text = renderDigestText(after);
    assert.ok(text.split('\n').some((l) => l.startsWith(`${IDLE_ID}:`) && l.includes('idle')), text);

    const one = await digestOf(fx.svcA, `?project=${IDLE_ID}`);
    assert.deepEqual(one.projects.map((p) => p.id), [IDLE_ID]);
    const unknown = await adminCall(fx.svcA, 'GET', '/admin/api/digest?project=e2e-dg-nope');
    assert.equal(unknown.status, 404);
    const anon = await fetch(`${fx.svcA.base}/admin/api/digest`);
    assert.equal(anon.status, 401, 'the digest needs admin Basic auth');
  });

  test('digest E2E-2 / AC1, AC4, AC5: after an in-place job timed out having written a file, edited_tree is true, the text line says "edited tree, check it", and the external view has no result or dirty counts', T, async () => {
    const res = await submitTo(fx.svcB, TIMEOUT_ID, { prompt: TIMEOUT_PROMPT });
    assert.equal(res.status, 202);
    const job = await waitDone(fx.svcB, TIMEOUT_ID, (await res.json()).id);
    assert.equal(job.status, 'timeout', explain(job));
    assert.ok(job.workspace?.dirty_after >= 1, JSON.stringify(job.workspace));

    const digest = await digestOf(fx.svcB);
    const p = findProject(digest, TIMEOUT_ID);
    assert.equal(p.last_job.status, 'timeout', JSON.stringify(p.last_job));
    assert.equal(p.last_job.edited_tree, true, JSON.stringify(p.last_job));

    const { renderDigestText, redactExternal } = await import('../src/digest.js');
    const line = renderDigestText(digest).split('\n').find((l) => l.startsWith(`${TIMEOUT_ID}:`));
    assert.ok(line && line.includes('edited tree, check it'), `text digest line: ${line}`);

    const ext = redactExternal(digest);
    const ep = findProject(ext, TIMEOUT_ID);
    assert.equal(ep.last_job.edited_tree, true, 'the external view keeps the edited_tree flag');
    assert.equal(ep.last_job.result, undefined, 'the external view drops last_job.result');
    assert.equal(ep.git?.dirty, undefined, 'the external view drops dirty counts');
    const wire = JSON.stringify(ext);
    assert.ok(!wire.includes(fx.roots), 'the external view has no server paths');
    assert.ok(!/"dirty_after"|"dirty_before"/.test(wire), 'the external view has no workspace counts');
  });
});

// ---- project-status-digest 003: the status file in the single-project admin digest (no claude run) --------------------
// Own service on a temp DB, temp WORKSPACE_ROOT and temp EXISTING_SOURCE_ROOTS folders. No .env, no claude run.
// Named "status file 003 E2E-n / ACn" like the blocks above.

/** A git folder with one commit (in-place projects need git). */
function makeStatusFixture(d) {
  fs.mkdirSync(d, { recursive: true });
  const env = { ...process.env, GIT_AUTHOR_NAME: 'e2e', GIT_AUTHOR_EMAIL: 'e2e@example.invalid', GIT_COMMITTER_NAME: 'e2e', GIT_COMMITTER_EMAIL: 'e2e@example.invalid' };
  execFileSync('git', ['init', '--initial-branch=main'], { cwd: d, env, stdio: 'ignore' });
  fs.writeFileSync(path.join(d, 'README.md'), 'status fixture\n');
  execFileSync('git', ['add', '-A'], { cwd: d, env, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: d, env, stdio: 'ignore' });
  return d;
}

describe('project-status-digest 003: status file in the single-project digest', { skip: SKIP, timeout: 300_000 }, () => {
  const STATUS_ID = 'e2e-sf-status';
  const BIG_ID = 'e2e-sf-big';
  const BAD_IDS = { link: 'e2e-sf-link', dir: 'e2e-sf-dir', missing: 'e2e-sf-missing' };
  const STATUS_TEXT = '# Status\n\n- Checkout: done\n- Search: in progress\n';
  /** @type {{ dir: string, roots: string, adminPassword: string, apiKey: string, svc: any }|null} */
  let fx = null;

  const adminCall = (method, p, body) => fetch(`${fx.svc.base}${p}`, {
    method,
    headers: {
      authorization: `Basic ${Buffer.from(`${IP_ADMIN_USER}:${fx.adminPassword}`).toString('base64')}`,
      'content-type': 'application/json',
      'x-admin-request': '1',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  async function digestOf(query = '') {
    const res = await adminCall('GET', `/admin/api/digest${query}`);
    const text = await res.text();
    assert.equal(res.status, 200, text);
    return JSON.parse(text);
  }
  const findProject = (digest, id) => digest.projects.find((p) => p.id === id);
  const logCount = (id) => fx.svc.log.split('\n').filter((l) => l.includes(`status file of "${id}" not read`)).length;

  before(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-sf-'));
    const rootBase = path.join(dir, 'projects');
    fs.mkdirSync(rootBase, { recursive: true });
    const roots = fs.realpathSync(rootBase);
    const suffix = crypto.randomBytes(4).toString('hex');
    fx = { dir, roots, apiKey: crypto.randomBytes(24).toString('base64url'), adminPassword: crypto.randomBytes(24).toString('base64url'), svc: null };

    // A file outside every project folder, for the symlink-escape case.
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'secret.md'), 'must not be read\n');

    const folder = (id) => path.join(roots, `${id}-${suffix}`);
    makeStatusFixture(folder(STATUS_ID));
    fs.writeFileSync(path.join(folder(STATUS_ID), 'STATUS.md'), STATUS_TEXT);

    makeStatusFixture(folder(BIG_ID));
    // 4095 ASCII bytes, then a 2-byte "é" that straddles the 4096-byte cut, then more text (about 10 kB in all).
    fs.writeFileSync(path.join(folder(BIG_ID), 'STATUS.md'), `${'x'.repeat(4095)}é${'y'.repeat(6000)}`);

    makeStatusFixture(folder(BAD_IDS.link));
    fs.symlinkSync(path.join(outside, 'secret.md'), path.join(folder(BAD_IDS.link), 'LINK.md'));
    makeStatusFixture(folder(BAD_IDS.dir));
    fs.mkdirSync(path.join(folder(BAD_IDS.dir), 'docs'));
    makeStatusFixture(folder(BAD_IDS.missing));

    fx.svc = await spawnIsolatedService({
      ...inheritedEnv(process.env),
      PORT: '0',
      DB_FILE: path.join(dir, 'db', 'cloud-agent.db'),
      JOBS_FILE: path.join(dir, 'jobs', 'jobs.jsonl'),
      WORKSPACE_ROOT: path.join(dir, 'workspaces'),
      EXISTING_SOURCE_ROOTS: roots,
      ALLOW_LOCAL_REPOS: 'false',
      API_KEY: fx.apiKey,
      MASTER_KEY: crypto.randomBytes(32).toString('base64'),
      ADMIN_USER: IP_ADMIN_USER,
      ADMIN_PASSWORD: fx.adminPassword,
    });

    const created = [
      [STATUS_ID, folder(STATUS_ID), 'STATUS.md'],
      [BIG_ID, folder(BIG_ID), 'STATUS.md'],
      [BAD_IDS.link, folder(BAD_IDS.link), 'LINK.md'],
      [BAD_IDS.dir, folder(BAD_IDS.dir), 'docs'],
      [BAD_IDS.missing, folder(BAD_IDS.missing), 'MISSING.md'],
    ];
    for (const [id, sourcePath, statusFile] of created) {
      const res = await adminCall('POST', '/admin/api/repos', { id, sourcePath, statusFile });
      assert.equal(res.status, 201, `create ${id}: ${await res.text()}`);
    }
  });

  after(async () => {
    if (!fx) return;
    await stopIsolatedService(fx.svc);
    fs.rmSync(fx.dir, { recursive: true, force: true });
  });

  test('status file 003 E2E-1 / AC1: the digest for a project whose folder has STATUS.md shows its text, not truncated', T, async () => {
    const digest = await digestOf(`?project=${STATUS_ID}`);
    assert.deepEqual(digest.projects.map((p) => p.id), [STATUS_ID]);
    const p = findProject(digest, STATUS_ID);
    assert.equal(p.status_text, STATUS_TEXT, JSON.stringify(p));
    assert.equal(p.status_truncated, false);
    assert.equal(p.started, true, 'a project with a status file counts as started');
  });

  test('status file 003 AC1 (gap): a 10 kB status file gives its first 4 kB, cut at a character boundary, with status_truncated true', T, async () => {
    const digest = await digestOf(`?project=${BIG_ID}`);
    const p = findProject(digest, BIG_ID);
    assert.equal(p.status_truncated, true, JSON.stringify({ ...p, status_text: undefined }));
    assert.ok(typeof p.status_text === 'string', 'status_text is a string');
    const bytes = Buffer.byteLength(p.status_text, 'utf8');
    assert.ok(bytes <= 4096, `status_text is ${bytes} bytes`);
    assert.ok(bytes >= 4092, `status_text is only ${bytes} bytes, expected about 4 kB`);
    assert.ok(!p.status_text.includes('�'), 'no broken UTF-8 at the cut');
    assert.ok(p.status_text.startsWith('x'.repeat(4095)), 'the head of the file is kept');
  });

  test('status file 003 AC2 (gap): a symlink out of the workspace, a directory and a missing file give status_text null and one log line each', T, async () => {
    for (const id of Object.values(BAD_IDS)) {
      const digest = await digestOf(`?project=${id}`);
      const p = findProject(digest, id);
      assert.equal(p.status_text, null, `${id}: ${JSON.stringify(p)}`);
      assert.equal(p.status_truncated, false, `${id}`);
      // The log is written by the service before the response is sent, but stdout is read asynchronously: poll briefly.
      const n = await digestPoll(async () => (logCount(id) >= 1 ? logCount(id) : null), `a log line for ${id}`, 5000);
      assert.equal(n, 1, `${id}: expected exactly one log line, got ${n}`);
    }
    assert.ok(!fx.svc.log.includes('must not be read'), 'the symlink target was never read into the log');
  });

  test('status file 003 AC3 (gap): the full digest and the external view never include status_text', T, async () => {
    const full = await digestOf('');
    assert.ok(full.projects.length >= 5, `expected all projects, got ${full.projects.length}`);
    assert.ok(!JSON.stringify(full).includes('status_text'), 'the full digest has no status_text');
    assert.ok(!JSON.stringify(full).includes('status_truncated'), 'the full digest has no status_truncated');

    const { redactExternal } = await import('../src/digest.js');
    const single = await digestOf(`?project=${STATUS_ID}`);
    assert.equal(findProject(single, STATUS_ID).status_text, STATUS_TEXT, 'precondition: the admin single-project view has the text');
    const ext = redactExternal(single);
    assert.ok(!JSON.stringify(ext).includes('status_text'), 'the external view has no status_text');
    assert.ok(!JSON.stringify(ext).includes('Checkout: done'), 'the external view has no status-file content');
  });
});

// ---- custom workspace path, create API (custom-workspace-path 001) ------------------------------------------------------
// Own service on a temp DB and temp WORKSPACE_ROOT, EXISTING_SOURCE_ROOTS unset, ALLOW_LOCAL_REPOS=true so a local bare repo
// from createGitFixture() can be the URL. Only the create API is exercised: no clone and no claude run.
// Named "001 E2E-n" to keep them apart from the scenarios above.

describe('custom workspace path through the admin API (custom-workspace-path 001, no claude run)', { skip: SKIP, timeout: 300_000 }, () => {
  /** @type {{ child: import('node:child_process').ChildProcess, base: string, log: string, dir: string, workspaces: string, apiKey: string, adminPassword: string, fixture: any }|null} */
  let cw = null;
  const CW_ADMIN_USER = 'e2e-admin';

  const admin = (method, p, body) => fetch(`${cw.base}${p}`, {
    method,
    headers: {
      authorization: `Basic ${Buffer.from(`${CW_ADMIN_USER}:${cw.adminPassword}`).toString('base64')}`,
      'content-type': 'application/json',
      'x-admin-request': '1',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  before(async () => {
    const { createGitFixture } = await import('../test-support/gitFixture.js');
    const fixture = createGitFixture();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-custom-ws-'));
    const workspaces = path.join(dir, 'workspaces');
    const apiKey = crypto.randomBytes(24).toString('base64url');
    const adminPassword = crypto.randomBytes(24).toString('base64url');
    const env = {
      ...inheritedEnv(process.env),
      PORT: '0',
      DB_FILE: path.join(dir, 'db', 'cloud-agent.db'),
      WORKSPACE_ROOT: workspaces,
      ALLOW_LOCAL_REPOS: 'true',
      API_KEY: apiKey,
      MASTER_KEY: crypto.randomBytes(32).toString('base64'),
      ADMIN_USER: CW_ADMIN_USER,
      ADMIN_PASSWORD: adminPassword,
    };
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    cw = { child, base: '', log: '', dir, workspaces, apiKey, adminPassword, fixture };
    child.stdout.setEncoding('utf8').on('data', (c) => { cw.log += c; });
    child.stderr.setEncoding('utf8').on('data', (c) => { cw.log += c; });
    const end = Date.now() + 180_000;
    while (Date.now() < end) {
      const m = /Listening on :(\d+)/.exec(cw.log);
      if (m) { cw.base = `http://127.0.0.1:${m[1]}`; return; }
      if (child.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`service did not start:\n${cw.log}`);
  });

  after(async () => {
    if (!cw) return;
    if (cw.child.exitCode === null) {
      cw.child.kill('SIGTERM');
      await new Promise((r) => { cw.child.on('close', r); setTimeout(r, 15_000); });
    }
    cw.fixture.cleanup();
    fs.rmSync(cw.dir, { recursive: true, force: true });
  });

  test('001 E2E-1 / AC2: admin creates a clone repo with a not-yet-existing workspacePath; 201, the status and the audit row show the normalized path, not cloned yet', async () => {
    const target = path.join(cw.dir, 'custom', 'app'); // neither "custom" nor "app" exists; the deepest existing ancestor is cw.dir
    const expected = path.join(fs.realpathSync(cw.dir), 'custom', 'app');

    const res = await admin('POST', '/admin/api/repos', { id: 'custom-app', url: cw.fixture.originUrl, defaultBranch: 'main', workspacePath: target });
    const text = await res.text();
    assert.equal(res.status, 201, text);

    const one = await admin('GET', '/admin/api/repos/custom-app');
    assert.equal(one.status, 200);
    const detail = await one.json();
    assert.equal(detail.workspace_path, expected, JSON.stringify(detail));
    assert.equal(detail.workspace_dir, expected);
    assert.equal(detail.in_place, false);
    assert.equal(detail.cloned, false, 'nothing is cloned at create time');

    const audit = await (await admin('GET', '/admin/api/audit?repo=custom-app')).json();
    const create = audit.entries.find((e) => e.action === 'repo.create');
    assert.ok(create, 'repo.create audit row');
    assert.equal(create.details.workspace_path, expected, JSON.stringify(create.details));
  });

  test('001 E2E-2 / AC3, AC5: a relative path, $HOME and a path inside WORKSPACE_ROOT are refused with workspacePath problems, a subfolder of custom-app is refused with 409 naming it; no repo is added', async () => {
    const badPaths = [
      { label: 'relative', id: 'bad-relative', workspacePath: 'relative/app' },
      { label: '$HOME', id: 'bad-home', workspacePath: os.homedir() },
      { label: 'inside WORKSPACE_ROOT', id: 'bad-inside-ws', workspacePath: path.join(cw.workspaces, 'x') },
    ];
    for (const { label, id, workspacePath } of badPaths) {
      const res = await admin('POST', '/admin/api/repos', { id, url: cw.fixture.originUrl, defaultBranch: 'main', workspacePath });
      const text = await res.text();
      assert.equal(res.status, 400, `${label}: ${text}`);
      const body = JSON.parse(text);
      assert.ok(Array.isArray(body.problems) && body.problems.length > 0, `${label}: ${text}`);
      assert.ok(body.problems.every((p) => p.startsWith('workspacePath ')), `${label}: ${text}`);
      assert.equal((await admin('GET', `/admin/api/repos/${id}`)).status, 404, label);
    }

    const sub = path.join(cw.dir, 'custom', 'app', 'sub');
    const res = await admin('POST', '/admin/api/repos', { id: 'custom-sub', url: cw.fixture.originUrl, defaultBranch: 'main', workspacePath: sub });
    const text = await res.text();
    assert.equal(res.status, 409, text);
    assert.match(JSON.parse(text).error, /overlaps project "custom-app"/);
    assert.equal((await admin('GET', '/admin/api/repos/custom-sub')).status, 404, 'no repo added');
  });

  test('gap 001 (AC4): workspacePath together with sourcePath is a 400, and workspacePath null creates the default workspace', async () => {
    const both = await admin('POST', '/admin/api/repos', {
      id: 'both', url: cw.fixture.originUrl, defaultBranch: 'main', workspacePath: path.join(cw.dir, 'both'), sourcePath: path.join(cw.dir, 'both-src'),
    });
    const bothText = await both.text();
    assert.equal(both.status, 400, bothText);
    assert.ok(JSON.parse(bothText).problems.includes('workspacePath cannot be combined with sourcePath'), bothText);

    const res = await admin('POST', '/admin/api/repos', { id: 'default-ws', url: cw.fixture.originUrl, defaultBranch: 'main', workspacePath: null });
    const text = await res.text();
    assert.equal(res.status, 201, text);
    const detail = await (await admin('GET', '/admin/api/repos/default-ws')).json();
    assert.equal(detail.workspace_path, null);
    assert.equal(detail.workspace_dir, path.join(cw.workspaces, 'default-ws'));
    assert.equal(detail.in_place, false);
  });

  test('gap 001 (AC5): a parent of an existing custom path is refused with 409 naming the project', async () => {
    const parent = path.join(cw.dir, 'custom');
    const res = await admin('POST', '/admin/api/repos', { id: 'custom-parent', url: cw.fixture.originUrl, defaultBranch: 'main', workspacePath: parent });
    const text = await res.text();
    assert.equal(res.status, 409, text);
    assert.match(JSON.parse(text).error, /overlaps project "custom-app"/);
  });
});

// ---- custom workspace path, existing folder check on create (custom-workspace-path 002) ----------------------------------
// Own service on a temp DB and temp WORKSPACE_ROOT, ALLOW_LOCAL_REPOS=true so local bare repos are valid URLs. The folders
// are cloned by hand with plain git (no claude run, no network). Named "002 E2E-n" like the 001 block above.

describe('custom workspace path folder check through the admin API (custom-workspace-path 002, no claude run)', { skip: SKIP, timeout: 300_000 }, () => {
  /** @type {{ child: import('node:child_process').ChildProcess, base: string, log: string, dir: string, workspaces: string, adminPassword: string, fixture: any, other: any }|null} */
  let fc = null;
  const FC_ADMIN_USER = 'e2e-admin';

  const admin = (method, p, body) => fetch(`${fc.base}${p}`, {
    method,
    headers: {
      authorization: `Basic ${Buffer.from(`${FC_ADMIN_USER}:${fc.adminPassword}`).toString('base64')}`,
      'content-type': 'application/json',
      'x-admin-request': '1',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  /** Snapshot of a folder: HEAD, status, origin config, and every file (name → content) outside of .git. */
  const snapshot = (dir) => {
    const files = {};
    const walk = (d) => {
      for (const name of fs.readdirSync(d)) {
        if (name === '.git') continue;
        const p = path.join(d, name);
        if (fs.statSync(p).isDirectory()) walk(p);
        else files[path.relative(dir, p)] = fs.readFileSync(p, 'utf8');
      }
    };
    walk(dir);
    return {
      head: git(['rev-parse', 'HEAD'], dir),
      status: git(['status', '--porcelain'], dir),
      gitConfig: fs.readFileSync(path.join(dir, '.git', 'config'), 'utf8'),
      files,
    };
  };

  before(async () => {
    const { createGitFixture } = await import('../test-support/gitFixture.js');
    const fixture = createGitFixture();
    const other = createGitFixture(); // a second, unrelated remote
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-folder-check-'));
    const workspaces = path.join(dir, 'workspaces');
    const adminPassword = crypto.randomBytes(24).toString('base64url');
    const env = {
      ...inheritedEnv(process.env),
      PORT: '0',
      DB_FILE: path.join(dir, 'db', 'cloud-agent.db'),
      WORKSPACE_ROOT: workspaces,
      ALLOW_LOCAL_REPOS: 'true',
      API_KEY: crypto.randomBytes(24).toString('base64url'),
      MASTER_KEY: crypto.randomBytes(32).toString('base64'),
      ADMIN_USER: FC_ADMIN_USER,
      ADMIN_PASSWORD: adminPassword,
    };
    const child = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    fc = { child, base: '', log: '', dir, workspaces, adminPassword, fixture, other };
    child.stdout.setEncoding('utf8').on('data', (c) => { fc.log += c; });
    child.stderr.setEncoding('utf8').on('data', (c) => { fc.log += c; });
    const end = Date.now() + 180_000;
    while (Date.now() < end) {
      const m = /Listening on :(\d+)/.exec(fc.log);
      if (m) { fc.base = `http://127.0.0.1:${m[1]}`; return; }
      if (child.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`service did not start:\n${fc.log}`);
  });

  after(async () => {
    if (!fc) return;
    if (fc.child.exitCode === null) {
      fc.child.kill('SIGTERM');
      await new Promise((r) => { fc.child.on('close', r); setTimeout(r, 15_000); });
    }
    fc.fixture.cleanup();
    fc.other.cleanup();
    fs.rmSync(fc.dir, { recursive: true, force: true });
  });

  test('002 E2E-1 / AC2: a hand-made clone of the repo is adopted; 201 and the folder (HEAD, files, .git/config) is unchanged', async () => {
    const folder = path.join(fc.dir, 'adopt');
    git(['clone', fc.fixture.originUrl, folder], fc.dir);
    const before = snapshot(folder);

    const res = await admin('POST', '/admin/api/repos', { id: 'adopt', url: fc.fixture.originUrl, defaultBranch: 'main', workspacePath: folder });
    const text = await res.text();
    assert.equal(res.status, 201, text);

    const detail = await (await admin('GET', '/admin/api/repos/adopt')).json();
    assert.equal(detail.workspace_path, fs.realpathSync(folder));
    assert.deepEqual(snapshot(folder), before, 'the folder is not modified by the create');
  });

  test('002 E2E-2 / AC3, AC4: a clone of another remote and a folder with only notes.txt are refused with 400 workspacePath problems; no repo is added', async () => {
    const otherClone = path.join(fc.dir, 'other-clone');
    git(['clone', fc.other.originUrl, otherClone], fc.dir);

    const cases = [
      { id: 'wrong-remote', workspacePath: otherClone, expect: (p) => p.startsWith('workspacePath is a clone of ') && p.includes(`not ${fc.fixture.originUrl}`) },
      { id: 'notes-only', workspacePath: path.join(fc.dir, 'notes'), setup: (d) => fs.writeFileSync(path.join(d, 'notes.txt'), 'hello\n'), expect: (p) => p === 'workspacePath is not empty and is not a clone of this repo' },
    ];
    for (const { id, workspacePath, setup, expect } of cases) {
      if (setup) { fs.mkdirSync(workspacePath, { recursive: true }); setup(workspacePath); }
      const res = await admin('POST', '/admin/api/repos', { id, url: fc.fixture.originUrl, defaultBranch: 'main', workspacePath });
      const text = await res.text();
      assert.equal(res.status, 400, `${id}: ${text}`);
      const body = JSON.parse(text);
      assert.ok(Array.isArray(body.problems) && body.problems.length === 1 && expect(body.problems[0]), `${id}: ${text}`);
      assert.equal((await admin('GET', `/admin/api/repos/${id}`)).status, 404, `${id}: no repo added`);
    }
  });

  test('002 E2E-3 / AC3: a file:// clone is refused with the set-url hint; running that command, the same create returns 201', async () => {
    const folder = path.join(fc.dir, 'filecl');
    git(['clone', `file://${fc.fixture.originUrl}`, folder], fc.dir);

    const first = await admin('POST', '/admin/api/repos', { id: 'filecl', url: fc.fixture.originUrl, defaultBranch: 'main', workspacePath: folder });
    const firstText = await first.text();
    assert.equal(first.status, 400, firstText);
    const problem = JSON.parse(firstText).problems[0];
    assert.ok(problem.includes('use that URL as the repo URL (with the matching token or ssh key), or change the folder\'s origin with: git remote set-url origin '), problem);
    assert.ok(problem.includes(fc.fixture.originUrl), problem);
    assert.equal((await admin('GET', '/admin/api/repos/filecl')).status, 404, 'no repo added by the refused create');

    const cmd = /git remote set-url origin (\S+)$/.exec(problem);
    assert.ok(cmd, `the hint names the set-url command: ${problem}`);
    git(['remote', 'set-url', 'origin', cmd[1]], folder);

    const second = await admin('POST', '/admin/api/repos', { id: 'filecl', url: fc.fixture.originUrl, defaultBranch: 'main', workspacePath: folder });
    const secondText = await second.text();
    assert.equal(second.status, 201, secondText);
  });

  test('002 E2E-4 / AC7: an origin with credentials is refused with the stripped URL in the hint; the secret appears in no response, log or audit row; no repo is added', async () => {
    const folder = path.join(fc.dir, 'creds');
    git(['clone', fc.fixture.originUrl, folder], fc.dir);
    git(['remote', 'set-url', 'origin', 'https://x-access-token:secret123@example.invalid/org/repo'], folder);

    const res = await admin('POST', '/admin/api/repos', { id: 'creds', url: fc.fixture.originUrl, defaultBranch: 'main', workspacePath: folder });
    const text = await res.text();
    assert.equal(res.status, 400, text);
    const body = JSON.parse(text);
    assert.deepEqual(body.problems, ['workspacePath origin contains credentials; remove them with: git remote set-url origin https://example.invalid/org/repo'], text);
    assert.ok(!text.includes('secret123') && !text.includes('x-access-token'), text);
    assert.equal((await admin('GET', '/admin/api/repos/creds')).status, 404, 'no repo added');

    const audit = await (await admin('GET', '/admin/api/audit')).text();
    assert.ok(!audit.includes('secret123') && !audit.includes('x-access-token'), 'audit has no credentials');
    assert.ok(!fc.log.includes('secret123'), 'service log has no credentials');
  });

  test('002 gap (AC1): a workspacePath that is an empty folder is accepted without a clone; 201', async () => {
    const folder = path.join(fc.dir, 'empty-folder');
    fs.mkdirSync(folder);
    const res = await admin('POST', '/admin/api/repos', { id: 'empty-folder', url: fc.fixture.originUrl, defaultBranch: 'main', workspacePath: folder });
    const text = await res.text();
    assert.equal(res.status, 201, text);
    assert.deepEqual(fs.readdirSync(folder), [], 'the empty folder stays empty until the first job');
  });

  test('002 gap (AC6): two creates racing on the same new path give one 201 and one 409; no repo is added twice', async () => {
    const folder = path.join(fc.dir, 'race', 'app');
    const make = (id) => admin('POST', '/admin/api/repos', { id, url: fc.fixture.originUrl, defaultBranch: 'main', workspacePath: folder });
    const results = await Promise.all([make('race-a'), make('race-b')]);
    const statuses = results.map((r) => r.status).sort();
    assert.deepEqual(statuses, [201, 409], `statuses: ${statuses}`);
  });
});

// ---- custom workspace path, startup check (custom-workspace-path 007) ---------------------------------------------------
// Each test has its own temp DB and folders. A custom-path repo is added through the admin API while a service runs, the
// service is stopped, the config or the folder is changed, and the service is started again (or its start is expected to
// fail). E2E-1's next job runs the REAL claude CLI (CLAUDE_BIN=claude, the subscription login, one short prompt that writes a
// file); the other tests use test-support/fake-claude.js or start no job. CLAUDE_AUTH_PROBE=false keeps the startup probe out of
// it. Named "007 E2E-n" like the blocks above.

describe('custom workspace path startup check (custom-workspace-path 007)', { skip: SKIP, timeout: JOB_WAIT_MS + 900_000 }, () => {
  const FAKE_CLAUDE = path.join(ROOT, 'test-support', 'fake-claude.js');
  const SU_ADMIN_USER = 'e2e-admin';

  /** One test's world: DB under dir/db (never inside a WORKSPACE_ROOT), default workspaces, a custom folder dir/custom/app. */
  async function setup(name) {
    const { createGitFixture } = await import('../test-support/gitFixture.js');
    const fixture = createGitFixture();
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `e2e-startup-${name}-`)));
    const st = {
      fixture,
      dir,
      db: path.join(dir, 'db', 'cloud-agent.db'),
      workspaces: path.join(dir, 'workspaces'),
      custom: path.join(dir, 'custom', 'app'),
      apiKey: crypto.randomBytes(24).toString('base64url'),
      adminPassword: crypto.randomBytes(24).toString('base64url'),
      masterKey: crypto.randomBytes(32).toString('base64'),
      svc: null,
    };
    st.env = (workspaceRoot) => ({
      ...inheritedEnv(process.env),
      PORT: '0',
      DB_FILE: st.db,
      WORKSPACE_ROOT: workspaceRoot,
      ALLOW_LOCAL_REPOS: 'true',
      API_KEY: st.apiKey,
      MASTER_KEY: st.masterKey,
      ADMIN_USER: SU_ADMIN_USER,
      ADMIN_PASSWORD: st.adminPassword,
      CLAUDE_BIN: st.claudeBin ?? FAKE_CLAUDE,
      CLAUDE_AUTH_PROBE: 'false',
    });
    return st;
  }

  async function teardown(st) {
    if (!st) return;
    await stopIsolatedService(st.svc);
    st.fixture.cleanup();
    fs.rmSync(st.dir, { recursive: true, force: true });
  }

  const adminCall = (st, method, p, body) => fetch(`${st.svc.base}${p}`, {
    method,
    headers: {
      authorization: `Basic ${Buffer.from(`${SU_ADMIN_USER}:${st.adminPassword}`).toString('base64')}`,
      'content-type': 'application/json',
      'x-admin-request': '1',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  /** Starts (or restarts) the service on the given WORKSPACE_ROOT. */
  const start = async (st, workspaceRoot) => { st.svc = await spawnIsolatedService(st.env(workspaceRoot)); return st.svc; };
  const stop = async (st) => { await stopIsolatedService(st.svc); st.svc = null; };

  /** Starts the service with the env and waits for it to exit; returns its exit code and combined log. */
  function startExpectingExit(env) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let log = '';
      child.stdout.setEncoding('utf8').on('data', (c) => { log += c; });
      child.stderr.setEncoding('utf8').on('data', (c) => { log += c; });
      const killer = setTimeout(() => { child.kill('SIGTERM'); reject(new Error(`service still running after 60s:\n${log}`)); }, 60_000);
      child.on('exit', (code) => { clearTimeout(killer); resolve({ code, log }); });
    });
  }

  /** Clones the test repo by hand into the custom folder (what an operator does before adopting it). */
  function cloneCustom(st) {
    fs.mkdirSync(path.dirname(st.custom), { recursive: true });
    execFileSync('git', ['clone', st.fixture.originUrl, st.custom], { stdio: ['ignore', 'pipe', 'pipe'] });
  }

  async function addCustomRepo(st, id, workspacePath) {
    const res = await adminCall(st, 'POST', '/admin/api/repos', { id, url: st.fixture.originUrl, defaultBranch: 'main', workspacePath });
    const text = await res.text();
    assert.equal(res.status, 201, text);
  }

  const customLines = (log) => log.split('\n').filter((l) => /custom folder/.test(l));

  test('007 E2E-1 / AC3: after the custom folder is removed, a restart starts with exactly one bind-mount warning for that repo, and the next job clones into the folder', async () => {
    const st = await setup('missing');
    try {
      st.claudeBin = 'claude'; // the job below runs the real CLI, not the fake
      cloneCustom(st);
      await start(st, st.workspaces);
      await addCustomRepo(st, 'startup-missing', st.custom);
      await stop(st);

      fs.rmSync(st.custom, { recursive: true, force: true });
      await start(st, st.workspaces);
      assert.match(st.svc.log, /Listening on :\d+/);
      const lines = customLines(st.svc.log);
      assert.deepEqual(lines, [`[startup] repo startup-missing: custom folder ${st.custom} does not exist; it will be cloned on the next job (in Docker, check the bind mount)`], st.svc.log);

      const res = await fetch(`${st.svc.base}/startup-missing/run-agent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': st.apiKey },
        body: JSON.stringify({ prompt: 'Create a file named e2e-007.txt in the current directory containing exactly the text startup-007. Do not commit anything.' }),
      });
      const queued = await res.text();
      assert.equal(res.status, 202, queued);
      const id = JSON.parse(queued).id;
      let job;
      const end = Date.now() + JOB_WAIT_MS;
      while (Date.now() < end) {
        job = await (await fetch(`${st.svc.base}/startup-missing/run-agent/${id}`, { headers: { 'x-api-key': st.apiKey } })).json();
        if (['succeeded', 'failed', 'timeout'].includes(job.status)) break;
        await new Promise((r) => setTimeout(r, 2000));
      }
      assert.equal(job.status, 'succeeded', `status=${job.status} error=${job.error}\nlogs_tail:\n${job.logs_tail}`);
      assert.ok(fs.existsSync(path.join(st.custom, '.git')), 'the job cloned into the custom folder');
      assert.ok(fs.existsSync(path.join(st.custom, 'README.md')), 'the clone has the repo files');
      assert.equal(fs.readFileSync(path.join(st.custom, 'e2e-007.txt'), 'utf8').trim(), 'startup-007', 'claude wrote the file in the folder (cwd)');
      assert.ok(st.fixture.head('main').startsWith(job.commit), `commit ${job.commit} is not the head of main`);
      assert.ok(!fs.existsSync(path.join(st.workspaces, 'startup-missing')), 'nothing cloned into the default workspace');
    } finally {
      await teardown(st);
    }
  });

  test('007 E2E-2 / AC1: a restart with WORKSPACE_ROOT changed to a parent of a stored custom path refuses to start; the startup error names the repo and the rule', async () => {
    const st = await setup('inside');
    try {
      cloneCustom(st);
      await start(st, st.workspaces);
      await addCustomRepo(st, 'startup-inside', st.custom);
      await stop(st);

      // dir/custom is the new WORKSPACE_ROOT: it contains the stored custom path and does not contain the DB (dir/db).
      const { code, log } = await startExpectingExit(st.env(path.join(st.dir, 'custom')));
      assert.notEqual(code, 0, log);
      assert.match(log, /Invalid repos in /, log);
      assert.match(log, /repo "startup-inside": workspacePath must not be, contain or be inside WORKSPACE_ROOT/, log);
      assert.ok(!/Listening on :/.test(log), 'the service did not start');
    } finally {
      await teardown(st);
    }
  });

  test('gap 007 (AC3): with the custom folder present, a restart logs no custom-folder line and starts', async () => {
    const st = await setup('present');
    try {
      cloneCustom(st);
      await start(st, st.workspaces);
      await addCustomRepo(st, 'startup-present', st.custom);
      await stop(st);

      await start(st, st.workspaces);
      assert.match(st.svc.log, /Listening on :\d+/);
      assert.deepEqual(customLines(st.svc.log), [], st.svc.log);
    } finally {
      await teardown(st);
    }
  });
});

// ---- custom workspace path, run jobs (custom-workspace-path 003) --------------------------------------------------------
// Each test has its own temp DB, temp WORKSPACE_ROOT, temp folders and its own service, with ALLOW_LOCAL_REPOS=true so the
// repo URL is a local bare repo from createGitFixture(). The service runs the REAL claude CLI (CLAUDE_BIN=claude, the
// machine's subscription login, short prompts that write one file). E2E-1 and E2E-2 write a file in the folder (cwd
// evidence: the file lands in the custom folder). E2E-3..5 also start with one real run; their refused job never starts
// claude, so their "claude was not started" evidence is the status sequence (pulling, failed: no running step).
// Named "003 E2E-n" like the blocks above.

describe('custom workspace path run jobs (custom-workspace-path 003, real claude CLI)', { skip: SKIP, timeout: JOB_WAIT_MS + 900_000 }, () => {
  const RJ_ADMIN_USER = 'e2e-admin';
  const writePrompt = (name, text) => `Create a file named ${name} in the current directory containing exactly the text ${text}. Do not commit anything.`;

  /** One test's world: DB under dir/db, default workspaces, a custom folder dir/custom/app. */
  async function setup(name) {
    const { createGitFixture } = await import('../test-support/gitFixture.js');
    const fixture = createGitFixture();
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `e2e-run-custom-${name}-`)));
    const st = {
      fixture,
      dir,
      db: path.join(dir, 'db', 'cloud-agent.db'),
      workspaces: path.join(dir, 'workspaces'),
      custom: path.join(dir, 'custom', 'app'),
      apiKey: crypto.randomBytes(24).toString('base64url'),
      adminPassword: crypto.randomBytes(24).toString('base64url'),
      masterKey: crypto.randomBytes(32).toString('base64'),
      svc: null,
    };
    st.env = () => ({
      ...inheritedEnv(process.env),
      PORT: '0',
      DB_FILE: st.db,
      WORKSPACE_ROOT: st.workspaces,
      ALLOW_LOCAL_REPOS: 'true',
      API_KEY: st.apiKey,
      MASTER_KEY: st.masterKey,
      ADMIN_USER: RJ_ADMIN_USER,
      ADMIN_PASSWORD: st.adminPassword,
      CLAUDE_BIN: 'claude',
    });
    return st;
  }

  async function teardown(st) {
    if (!st) return;
    await stopIsolatedService(st.svc);
    st.fixture.cleanup();
    fs.rmSync(st.dir, { recursive: true, force: true });
  }

  const startWith = async (st) => { st.svc = await spawnIsolatedService(st.env()); return st.svc; };

  /** Clones the test repo by hand into the custom folder (what an operator does before adopting it). */
  function cloneCustom(st) {
    fs.mkdirSync(path.dirname(st.custom), { recursive: true });
    execFileSync('git', ['clone', st.fixture.originUrl, st.custom], { stdio: ['ignore', 'pipe', 'pipe'] });
  }

  const gitIn = (dir, args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  async function addRepo(st, id, workspacePath) {
    const res = await fetch(`${st.svc.base}/admin/api/repos`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${RJ_ADMIN_USER}:${st.adminPassword}`).toString('base64')}`,
        'content-type': 'application/json',
        'x-admin-request': '1',
      },
      body: JSON.stringify({ id, url: st.fixture.originUrl, defaultBranch: 'main', workspacePath }),
    });
    const text = await res.text();
    assert.equal(res.status, 201, text);
  }

  async function submitJob(st, repoId, body) {
    const res = await fetch(`${st.svc.base}/${repoId}/run-agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': st.apiKey },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    assert.equal(res.status, 202, text);
    return JSON.parse(text).id;
  }

  /** Polls the job (2s interval, JOB_WAIT_MS cap) until it is terminal. */
  async function finish(st, repoId, jobId) {
    const end = Date.now() + JOB_WAIT_MS;
    for (;;) {
      const job = await (await fetch(`${st.svc.base}/${repoId}/run-agent/${jobId}`, { headers: { 'x-api-key': st.apiKey } })).json();
      if (['succeeded', 'failed', 'timeout'].includes(job.status)) return job;
      if (Date.now() > end) throw new Error(`job ${jobId} did not finish, status=${job.status}`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  /** The SSE frames of a job's events (replayed from the buffer); the stream is cut after 3s if it stays open. */
  async function eventsOf(st, repoId, jobId) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 3000);
    let text = '';
    try {
      const res = await fetch(`${st.svc.base}/${repoId}/run-agent/${jobId}/events`, { headers: { 'x-api-key': st.apiKey }, signal: ac.signal });
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += dec.decode(value, { stream: true });
      }
    } catch { /* cut by the timer: keep what arrived */ } finally { clearTimeout(timer); }
    return text;
  }

  /** Status values of the `status` events, in order. */
  const statusSeq = (sse) => sse.split('\n\n')
    .map((f) => ({ type: /^event: (.*)$/m.exec(f)?.[1], data: /^data: (.*)$/m.exec(f)?.[1] }))
    .filter((e) => e.type === 'status' && e.data)
    .map((e) => JSON.parse(e.data).status);

  test('003 E2E-1 / AC1: a real claude run on a custom-path repo whose folder does not exist clones into it and writes the file in the folder; commit is origin/main, and WORKSPACE_ROOT/<id> is not created', T, async () => {
    const st = await setup('missing');
    try {
      fs.mkdirSync(path.dirname(st.custom), { recursive: true }); // the parent exists, the folder does not
      await startWith(st);
      await addRepo(st, 'run-missing', st.custom);
      const id = await submitJob(st, 'run-missing', { prompt: writePrompt('e2e-003.txt', 'custom-003') });
      const job = await finish(st, 'run-missing', id);
      assert.equal(job.status, 'succeeded', explain(job));
      assert.ok(fs.existsSync(path.join(st.custom, '.git')), 'the folder holds the clone');
      assert.equal(fs.readFileSync(path.join(st.custom, 'README.md'), 'utf8'), 'main\n', 'the clone has the repo files');
      assert.equal(fs.readFileSync(path.join(st.custom, 'e2e-003.txt'), 'utf8').trim(), 'custom-003', 'claude wrote the file in the folder (cwd)');
      assert.ok(st.fixture.head('main').startsWith(job.commit), `commit ${job.commit} is not the head of main ${st.fixture.head('main')}`);
      assert.ok(!fs.existsSync(path.join(st.workspaces, 'run-missing')), 'WORKSPACE_ROOT/<id> was not created');
    } finally {
      await teardown(st);
    }
  });

  test('003 E2E-2 / AC2: a real claude run with branch "dev" on a hand-made clone runs on dev without cloning; commit is the dev head, the file is in the folder, and the clone\'s .git/config marker is still there', T, async () => {
    const st = await setup('reuse');
    try {
      cloneCustom(st);
      gitIn(st.custom, ['config', 'e2e.marker', 'keep-me']);
      await startWith(st);
      await addRepo(st, 'run-reuse', st.custom);
      const id = await submitJob(st, 'run-reuse', { prompt: writePrompt('e2e-003.txt', 'dev-003'), branch: 'dev' });
      const job = await finish(st, 'run-reuse', id);
      assert.equal(job.status, 'succeeded', explain(job));
      assert.ok(st.fixture.head('dev').startsWith(job.commit), `commit ${job.commit} is not the head of dev ${st.fixture.head('dev')}`);
      assert.equal(fs.readFileSync(path.join(st.custom, 'README.md'), 'utf8'), 'dev\n', 'the folder was checked out on dev');
      assert.equal(fs.readFileSync(path.join(st.custom, 'e2e-003.txt'), 'utf8').trim(), 'dev-003', 'claude wrote the file in the folder (cwd)');
      assert.equal(gitIn(st.custom, ['config', '--get', 'e2e.marker']), 'keep-me', 'the clone was reused, not re-cloned');
      assert.ok(!/\[git\] \$ git clone/.test(job.logs_tail), `no clone runs:\n${job.logs_tail}`);
    } finally {
      await teardown(st);
    }
  });

  test('003 E2E-3 / AC3: after the custom folder is replaced with a symlink, a new job fails in pulling with "git validate failed", claude does not start (no running step) and the symlink target is unchanged', T, async () => {
    const st = await setup('symlink');
    try {
      cloneCustom(st);
      await startWith(st);
      await addRepo(st, 'run-symlink', st.custom);
      const first = await finish(st, 'run-symlink', await submitJob(st, 'run-symlink', { prompt: writePrompt('e2e-003.txt', 'first-003') }));
      assert.equal(first.status, 'succeeded', explain(first));

      const elsewhere = path.join(st.dir, 'elsewhere');
      fs.mkdirSync(elsewhere);
      fs.writeFileSync(path.join(elsewhere, 'keep.txt'), 'keep\n');
      fs.rmSync(st.custom, { recursive: true, force: true });
      fs.symlinkSync(elsewhere, st.custom, 'dir');

      const id = await submitJob(st, 'run-symlink', { prompt: 'Reply with exactly: OK' });
      const job = await finish(st, 'run-symlink', id);
      assert.equal(job.status, 'failed', explain(job));
      assert.match(job.error, /^git validate failed: /, explain(job));
      assert.match(job.error, /symlink|different path/, explain(job));
      assert.equal(job.commit, null, 'no commit was pulled');
      const sse = await eventsOf(st, 'run-symlink', id);
      assert.deepEqual(statusSeq(sse), ['pulling', 'failed'], sse);
      assert.deepEqual(fs.readdirSync(elsewhere), ['keep.txt'], 'the symlink target is unchanged');
    } finally {
      await teardown(st);
    }
  });

  test('003 E2E-4 / AC4: after the folder origin is re-pointed to another repo, a job fails in pulling with the "use that URL" message and the folder files and HEAD are unchanged', T, async () => {
    const st = await setup('other-origin');
    try {
      cloneCustom(st);
      await startWith(st);
      await addRepo(st, 'run-other-origin', st.custom);
      const first = await finish(st, 'run-other-origin', await submitJob(st, 'run-other-origin', { prompt: writePrompt('e2e-003.txt', 'first-003') }));
      assert.equal(first.status, 'succeeded', explain(first));

      const other = path.join(st.dir, 'other.git');
      execFileSync('git', ['init', '--bare', other], { stdio: ['ignore', 'pipe', 'pipe'] });
      gitIn(st.custom, ['remote', 'set-url', 'origin', other]);
      const headBefore = gitIn(st.custom, ['rev-parse', 'HEAD']);
      const readmeBefore = fs.readFileSync(path.join(st.custom, 'README.md'), 'utf8');

      const id = await submitJob(st, 'run-other-origin', { prompt: 'Reply with exactly: OK' });
      const job = await finish(st, 'run-other-origin', id);
      assert.equal(job.status, 'failed', explain(job));
      assert.match(job.error, /^git validate failed: workspace is a clone of .+, not .+; use that URL as the repo URL, or change the folder's origin with: git remote set-url origin /, explain(job));
      assert.ok(job.error.includes(`change the folder's origin with: git remote set-url origin ${st.fixture.originUrl}`), explain(job));
      assert.ok(!/delete/i.test(job.error), explain(job));
      assert.ok(!/\[git\] \$ git (fetch|checkout|reset|clean)\b/.test(job.logs_tail), `a destructive git command ran:\n${job.logs_tail}`);
      const sse = await eventsOf(st, 'run-other-origin', id);
      assert.deepEqual(statusSeq(sse), ['pulling', 'failed'], sse);
      assert.equal(gitIn(st.custom, ['rev-parse', 'HEAD']), headBefore, 'HEAD is unchanged');
      assert.equal(fs.readFileSync(path.join(st.custom, 'README.md'), 'utf8'), readmeBefore, 'files are unchanged');
    } finally {
      await teardown(st);
    }
  });

  test('003 E2E-5 / AC4: after the folder origin holds credentials, a job fails in pulling with the "origin contains credentials" message, secret123 appears nowhere in the job, its events or the service log, and no fetch runs', T, async () => {
    const st = await setup('credentials');
    try {
      cloneCustom(st);
      await startWith(st);
      await addRepo(st, 'run-credentials', st.custom);
      const first = await finish(st, 'run-credentials', await submitJob(st, 'run-credentials', { prompt: writePrompt('e2e-003.txt', 'first-003') }));
      assert.equal(first.status, 'succeeded', explain(first));
      gitIn(st.custom, ['remote', 'set-url', 'origin', 'https://x-access-token:secret123@example.invalid/org/repo']);

      const id = await submitJob(st, 'run-credentials', { prompt: 'Reply with exactly: OK' });
      const job = await finish(st, 'run-credentials', id);
      assert.equal(job.status, 'failed', explain(job));
      assert.match(job.error, /^git validate failed: workspace origin contains credentials; remove them with: git remote set-url origin https:\/\/example\.invalid\/org\/repo/, explain(job));
      assert.ok(!/delete/i.test(job.error), explain(job));
      const sse = await eventsOf(st, 'run-credentials', id);
      assert.deepEqual(statusSeq(sse), ['pulling', 'failed'], sse);
      for (const [where, text] of [['job record', JSON.stringify(job)], ['events', sse], ['service log', st.svc.log]]) {
        assert.ok(!text.includes('secret123'), `secret appears in ${where}`);
      }
      assert.ok(!/\[git\] \$ git (fetch|checkout|reset|clean)\b/.test(job.logs_tail), `a git command ran after the origin check:\n${job.logs_tail}`);
    } finally {
      await teardown(st);
    }
  });

  /** Admin JSON call with Basic auth; a write sends X-Admin-Request like the dashboard does. */
  const adminJson = async (st, method, p, body) => {
    const res = await fetch(`${st.svc.base}${p}`, {
      method,
      headers: {
        authorization: `Basic ${Buffer.from(`${RJ_ADMIN_USER}:${st.adminPassword}`).toString('base64')}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(method === 'GET' ? {} : { 'x-admin-request': '1' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, text: await res.text() };
  };

  test('E2E-11 / AC8: a real claude run on a custom-path clone asks a question; after its origin gains credentials, answering it queues a resume job that fails in pulling with the "origin contains credentials" message, claude is not resumed (no running step), and secret123 appears in no job record, event, response or service log', T, async () => {
    const st = await setup('resume-credentials');
    try {
      cloneCustom(st);
      await startWith(st);
      await addRepo(st, 'run-resume-credentials', st.custom);
      const askId = await submitJob(st, 'run-resume-credentials', { prompt: process.env.E2E_NEEDS_INPUT_PROMPT || DEFAULT_NEEDS_INPUT });
      const ask = await finish(st, 'run-resume-credentials', askId);
      assert.equal(ask.status, 'succeeded', explain(ask));
      assert.equal(ask.attention?.reason, 'asked', JSON.stringify(ask.attention));
      const open = await adminJson(st, 'GET', '/admin/api/requests?state=open&repoId=run-resume-credentials');
      assert.equal(open.status, 200, open.text);
      const req = JSON.parse(open.text).requests.find((r) => r.job_id === askId);
      assert.ok(req, `no open request for job ${askId}: ${open.text}`);

      gitIn(st.custom, ['remote', 'set-url', 'origin', 'https://x-access-token:secret123@example.invalid/org/repo']);

      const answer = await adminJson(st, 'POST', `/admin/api/requests/${req.id}/answer`, { option: 2 });
      assert.equal(answer.status, 202, answer.text);
      const resumeId = JSON.parse(answer.text).job_id;
      const resume = await finish(st, 'run-resume-credentials', resumeId);
      assert.equal(resume.status, 'failed', explain(resume));
      assert.equal(resume.resume_of, askId, 'the failed job must be the resume of the asking job');
      assert.match(resume.error, /^git validate failed: workspace origin contains credentials; remove them with: git remote set-url origin https:\/\/example\.invalid\/org\/repo/, explain(resume));
      assert.ok(!/delete/i.test(resume.error), explain(resume));
      assert.equal(resume.commit, null, 'no commit was pulled');
      const sse = await eventsOf(st, 'run-resume-credentials', resumeId);
      assert.deepEqual(statusSeq(sse), ['pulling', 'failed'], `claude must not start (no running step):\n${sse}`);
      assert.ok(!/\[git\] \$ git (fetch|checkout|reset|clean)\b/.test(resume.logs_tail), `a git command ran after the origin check:\n${resume.logs_tail}`);

      const jobs = await fetch(`${st.svc.base}/run-resume-credentials/run-agent`, { headers: { 'x-api-key': st.apiKey } });
      const listed = await jobs.text();
      assert.equal(jobs.status, 200, listed);
      const requests = await adminJson(st, 'GET', '/admin/api/requests?repoId=run-resume-credentials');
      const evidence = [
        ['resume job record', JSON.stringify(resume)],
        ['job list', listed],
        ['events', sse],
        ['answer response', answer.text],
        ['request list', requests.text],
        ['service log', st.svc.log],
      ];
      for (const [where, text] of evidence) {
        assert.ok(!text.includes('secret123'), `secret appears in ${where}`);
      }
    } finally {
      await teardown(st);
    }
  });
});

// ---- custom workspace path, lifecycle (custom-workspace-path 004) ------------------------------------------------------
// Own service on a temp DB and temp WORKSPACE_ROOT, ALLOW_LOCAL_REPOS=true so local bare repos are valid URLs. Custom folders
// are cloned by hand with plain git and adopted through the create API. Only E2E-3 runs a job, with test-support/fake-claude.js
// as CLAUDE_BIN: its evidence is where the clone lands, not the claude output. No real claude run. Named "004 E2E-n" like the
// blocks above; "gap 004 (ACn)" marks extra cases for ACs the ticket's E2E scenarios do not cover.

describe('custom workspace path lifecycle through the admin API (custom-workspace-path 004, no real claude run)', { skip: SKIP, timeout: 300_000 }, () => {
  const LC_ADMIN_USER = 'e2e-admin';
  const FAKE_CLAUDE = path.join(ROOT, 'test-support', 'fake-claude.js');
  /** @type {{ svc: any, dir: string, workspaces: string, apiKey: string, adminPassword: string, fixture: any, other: any }|null} */
  let lc = null;

  const admin = (method, p, body) => fetch(`${lc.svc.base}${p}`, {
    method,
    headers: {
      authorization: `Basic ${Buffer.from(`${LC_ADMIN_USER}:${lc.adminPassword}`).toString('base64')}`,
      'content-type': 'application/json',
      'x-admin-request': '1',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  /** HEAD, status and every file (name → content) outside of .git: what the service must not touch. */
  const snapshot = (dir) => {
    const files = {};
    const walk = (d) => {
      for (const name of fs.readdirSync(d)) {
        if (name === '.git') continue;
        const p = path.join(d, name);
        if (fs.statSync(p).isDirectory()) walk(p);
        else files[path.relative(dir, p)] = fs.readFileSync(p, 'utf8');
      }
    };
    walk(dir);
    return { head: git(['rev-parse', 'HEAD'], dir), status: git(['status', '--porcelain'], dir), files };
  };

  /** Clones `remote` by hand into `folder` and adopts it as a custom-path repo `id`; 201 expected. */
  async function adopt(id, folder, remote = lc.fixture.originUrl) {
    fs.mkdirSync(path.dirname(folder), { recursive: true });
    git(['clone', remote, folder], lc.dir);
    const res = await admin('POST', '/admin/api/repos', { id, url: remote, defaultBranch: 'main', workspacePath: folder });
    const text = await res.text();
    assert.equal(res.status, 201, text);
  }

  before(async () => {
    const { createGitFixture } = await import('../test-support/gitFixture.js');
    const fixture = createGitFixture();
    const other = createGitFixture(); // a second, unrelated remote
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-lifecycle-')));
    const adminPassword = crypto.randomBytes(24).toString('base64url');
    const apiKey = crypto.randomBytes(24).toString('base64url');
    const svc = await spawnIsolatedService({
      ...inheritedEnv(process.env),
      PORT: '0',
      DB_FILE: path.join(dir, 'db', 'cloud-agent.db'),
      WORKSPACE_ROOT: path.join(dir, 'workspaces'),
      ALLOW_LOCAL_REPOS: 'true',
      API_KEY: apiKey,
      MASTER_KEY: crypto.randomBytes(32).toString('base64'),
      ADMIN_USER: LC_ADMIN_USER,
      ADMIN_PASSWORD: adminPassword,
      CLAUDE_BIN: FAKE_CLAUDE,
      CLAUDE_AUTH_PROBE: 'false',
    });
    lc = { svc, dir, workspaces: path.join(dir, 'workspaces'), apiKey, adminPassword, fixture, other };
  });

  after(async () => {
    if (!lc) return;
    await stopIsolatedService(lc.svc);
    lc.fixture.cleanup();
    lc.other.cleanup();
    fs.rmSync(lc.dir, { recursive: true, force: true });
  });

  test('004 E2E-1 / AC1: an idle custom-path repo is deleted; 204, it no longer lists, its folder and files stay on disk, the audit row says kept (custom path)', async () => {
    const folder = path.join(lc.dir, 'custom', 'keep');
    await adopt('keep', folder);
    const before = snapshot(folder);

    const del = await admin('DELETE', '/admin/api/repos/keep');
    assert.equal(del.status, 204, await del.text());
    assert.equal((await admin('GET', '/admin/api/repos/keep')).status, 404);
    const listed = await (await admin('GET', '/admin/api/repos')).json();
    assert.ok(!listed.some((r) => r.id === 'keep'), 'the deleted repo is not listed');

    assert.ok(fs.existsSync(path.join(folder, '.git')), 'the clone is still there');
    assert.deepEqual(snapshot(folder), before, 'the folder and all its files are unchanged');

    const audit = await (await admin('GET', '/admin/api/audit?repo=keep')).json();
    const del2 = audit.entries.find((e) => e.action === 'repo.delete');
    assert.ok(del2, 'repo.delete audit row');
    assert.equal(del2.details.workspace, 'kept (custom path)', JSON.stringify(del2.details));
  });

  test('004 E2E-2 / AC2: a URL change to another remote is refused with 400 naming both fixes and stores nothing; after git remote set-url in the folder the same change is accepted and the folder is unchanged', async () => {
    const folder = path.join(lc.dir, 'custom', 'url');
    await adopt('url-change', folder);
    const before = snapshot(folder);
    const oldUrl = lc.fixture.originUrl;
    const newUrl = lc.other.originUrl;

    const refused = await admin('PATCH', '/admin/api/repos/url-change', { url: newUrl });
    const refusedText = await refused.text();
    assert.equal(refused.status, 400, refusedText);
    const { error, problems = [] } = JSON.parse(refusedText);
    const message = [error, ...problems].join('\n');
    assert.ok(message.includes(`git remote set-url origin ${newUrl}`), message);
    assert.ok(message.includes('workspacePath'), `the message names the new workspacePath fix: ${message}`);
    assert.ok(!/:\/\/[^/\s]*@/.test(message), 'the message contains no credentials');
    assert.ok(!/empty|delete the/i.test(message), message);

    const stillOld = await (await admin('GET', '/admin/api/repos/url-change')).json();
    assert.equal(stillOld.url_display, oldUrl, 'the old URL is still stored');
    assert.deepEqual(snapshot(folder), before, 'the refused change did not touch the folder');

    git(['remote', 'set-url', 'origin', newUrl], folder);
    const accepted = await admin('PATCH', '/admin/api/repos/url-change', { url: newUrl });
    const acceptedText = await accepted.text();
    assert.equal(accepted.status, 200, acceptedText);
    const now = await (await admin('GET', '/admin/api/repos/url-change')).json();
    assert.equal(now.url_display, newUrl, 'GET shows the new URL');
    const after = snapshot(folder);
    assert.equal(after.head, before.head, 'HEAD unchanged');
    assert.deepEqual(after.files, before.files, 'the folder files are unchanged');
  });

  test('004 E2E-3 / AC4: an idle custom-path repo is moved to a new empty folder; the old folder is untouched and the next job clones into the new folder', async () => {
    const oldFolder = path.join(lc.dir, 'custom', 'old');
    await adopt('move', oldFolder);
    const oldBefore = snapshot(oldFolder);
    const newFolder = path.join(lc.dir, 'custom', 'new');
    fs.mkdirSync(newFolder, { recursive: true });

    const res = await admin('PATCH', '/admin/api/repos/move', { workspacePath: newFolder });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    const detail = await (await admin('GET', '/admin/api/repos/move')).json();
    assert.equal(detail.workspace_path, fs.realpathSync(newFolder), JSON.stringify(detail));
    assert.equal(detail.cloned, false, 'nothing is cloned by the patch');

    const submitRes = await fetch(`${lc.svc.base}/move/run-agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': lc.apiKey },
      body: JSON.stringify({ prompt: 'say hello' }),
    });
    const queued = await submitRes.text();
    assert.equal(submitRes.status, 202, queued);
    const id = JSON.parse(queued).id;
    let job;
    const end = Date.now() + 120_000;
    while (Date.now() < end) {
      job = await (await fetch(`${lc.svc.base}/move/run-agent/${id}`, { headers: { 'x-api-key': lc.apiKey } })).json();
      if (['succeeded', 'failed', 'timeout'].includes(job.status)) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    assert.equal(job.status, 'succeeded', `status=${job.status} error=${job.error}\nlogs_tail:\n${job.logs_tail}`);
    assert.ok(fs.existsSync(path.join(newFolder, '.git')), 'the job cloned into the new folder');
    assert.ok(fs.existsSync(path.join(newFolder, 'README.md')), 'the clone has the repo files');
    assert.deepEqual(snapshot(oldFolder), oldBefore, 'the old folder is unchanged');
  });

  test('gap 004 (AC3): a different-remote URL change with a new workspacePath in the same patch is accepted; the old folder is not deleted', async () => {
    const oldFolder = path.join(lc.dir, 'custom', 'combo-old');
    await adopt('combo', oldFolder);
    const oldBefore = snapshot(oldFolder);
    const newFolder = path.join(lc.dir, 'custom', 'combo-new');
    fs.mkdirSync(path.dirname(newFolder), { recursive: true });
    git(['clone', lc.other.originUrl, newFolder], lc.dir);

    const res = await admin('PATCH', '/admin/api/repos/combo', { url: lc.other.originUrl, workspacePath: newFolder });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    const detail = await (await admin('GET', '/admin/api/repos/combo')).json();
    assert.equal(detail.url_display, lc.other.originUrl, JSON.stringify(detail));
    assert.equal(detail.workspace_path, fs.realpathSync(newFolder), JSON.stringify(detail));
    assert.ok(fs.existsSync(path.join(oldFolder, '.git')), 'the old folder still exists');
    assert.deepEqual(snapshot(oldFolder), oldBefore, 'the old folder is unchanged');
  });

  test('gap 004 (AC5): workspacePath null and sourcePath on a custom-path repo are 400 "mode cannot be changed"; re-sending the same workspacePath is accepted and changes nothing', async () => {
    const folder = path.join(lc.dir, 'custom', 'mode');
    await adopt('mode-lock', folder);
    const before = await (await admin('GET', '/admin/api/repos/mode-lock')).json();

    for (const body of [{ workspacePath: null }, { sourcePath: path.join(lc.dir, 'custom', 'src') }]) {
      const res = await admin('PATCH', '/admin/api/repos/mode-lock', body);
      const text = await res.text();
      assert.equal(res.status, 400, `${JSON.stringify(body)} -> ${text}`);
      assert.equal(JSON.parse(text).error, 'mode cannot be changed; delete and recreate the project', text);
    }

    const same = await admin('PATCH', '/admin/api/repos/mode-lock', { workspacePath: folder });
    assert.equal(same.status, 200, await same.text());
    const after = await (await admin('GET', '/admin/api/repos/mode-lock')).json();
    assert.equal(after.workspace_path, before.workspace_path, 'the path is unchanged');
    assert.equal(after.url_display, before.url_display, 'the URL is unchanged');
  });
});

// orchestrator-chat 009: project conversations through the admin chat API. Own service on a temp DB and temp roots
// (three in-place project folders, no claude run for E2E-1/E2E-3 and the gaps). E2E-2 queues a real job on a dev
// project; the test checks the job's actor and does not wait for claude to finish it.
const CHAT_ADMIN_USER = 'e2e-admin';
const PLAIN_TEXT_REPLY = 'plain text is not supported here yet; use /run <prompt> or #N <answer>';

/** Polls fn until it returns a truthy value (every 500 ms, 30 s max). */
async function until(fn, what) {
  const end = Date.now() + 30_000;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

describe('orchestrator-chat 009: project conversations through the admin chat API', { skip: SKIP, timeout: 600_000 }, () => {
  /** @type {{ dir: string, roots: string, adminPassword: string, svc: any }|null} */
  let cs = null;

  const admin = (method, p, body) => fetch(`${cs.svc.base}${p}`, {
    method,
    headers: {
      authorization: `Basic ${Buffer.from(`${CHAT_ADMIN_USER}:${cs.adminPassword}`).toString('base64')}`,
      'content-type': 'application/json',
      'x-admin-request': '1',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const postChat = (conversation, text) => admin('POST', '/admin/api/chat/messages', { conversation, text });

  const messagesAfter = async (conversation, after = 0) => {
    const res = await admin('GET', `/admin/api/chat/messages?conversation=${encodeURIComponent(conversation)}&after=${after}`);
    const text = await res.text();
    assert.equal(res.status, 200, text);
    return JSON.parse(text).messages;
  };

  /** Waits until the conversation has a message after `after` whose text matches re. */
  const replyMatching = (conversation, after, re) => until(async () => {
    const hit = (await messagesAfter(conversation, after)).find((m) => re.test(m.text ?? ''));
    return hit ?? null;
  }, `a reply matching ${re} in ${conversation}`);

  before(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-chat009-'));
    const roots = path.join(dir, 'projects');
    const workspaces = path.join(dir, 'workspaces');
    fs.mkdirSync(roots, { recursive: true });
    fs.mkdirSync(workspaces, { recursive: true });
    const adminPassword = crypto.randomBytes(24).toString('base64url');
    const env = {
      ...inheritedEnv(process.env),
      PORT: '0',
      DB_FILE: path.join(dir, 'db', 'cloud-agent.db'),
      WORKSPACE_ROOT: workspaces,
      EXISTING_SOURCE_ROOTS: fs.realpathSync(roots),
      ALLOW_LOCAL_REPOS: 'false',
      API_KEY: crypto.randomBytes(24).toString('base64url'),
      MASTER_KEY: crypto.randomBytes(32).toString('base64'),
      ADMIN_USER: CHAT_ADMIN_USER,
      ADMIN_PASSWORD: adminPassword,
    };
    cs = { dir, roots: fs.realpathSync(roots), adminPassword, svc: null };
    cs.svc = await spawnIsolatedService(env);
    for (const [id, projectType] of [['e2e-chat-a', 'dev'], ['e2e-chat-b', 'dev'], ['e2e-chat-deploy', 'deploy']]) {
      const folder = path.join(cs.roots, id);
      fs.mkdirSync(folder);
      const res = await admin('POST', '/admin/api/repos', { id, sourcePath: folder, projectType });
      assert.equal(res.status, 201, `create ${id}: ${await res.text()}`);
    }
  });

  after(async () => {
    if (!cs) return;
    await stopIsolatedService(cs.svc);
    fs.rmSync(cs.dir, { recursive: true, force: true });
  });

  test('E2E-1 / AC1, AC2, AC3: /status posted to project:e2e-chat-a replies about that project only; the web conversation does not contain it', async () => {
    const res = await postChat('project:e2e-chat-a', '/status');
    const text = await res.text();
    assert.equal(res.status, 202, text);
    const { id } = JSON.parse(text);
    const reply = await replyMatching('project:e2e-chat-a', id, /e2e-chat-a/);
    assert.ok(!/e2e-chat-b|e2e-chat-deploy/.test(reply.text), `reply mentions another project:\n${reply.text}`);
    const project = await messagesAfter('project:e2e-chat-a', 0);
    assert.ok(project.every((m) => !m.conversation_id || m.conversation_id === 'project:e2e-chat-a'), JSON.stringify(project));
    const web = await messagesAfter('web', 0);
    assert.ok(!web.some((m) => m.id === id || m.text === '/status'), 'the project message leaked into web');
  });

  test('E2E-2 / AC4: /run <prompt> posted to a dev project conversation queues a job for that project with me as actor', async () => {
    const res = await postChat('project:e2e-chat-a', '/run E2E check for project chat: reply with the word ok');
    const text = await res.text();
    assert.equal(res.status, 202, text);
    const { id } = JSON.parse(text);
    await replyMatching('project:e2e-chat-a', id, /job|queued|running/i);
    const jobs = await until(async () => {
      const r = await admin('GET', '/admin/api/jobs?repo=e2e-chat-a');
      const list = (await r.json()).jobs;
      return list.length > 0 ? list : null;
    }, 'a job for e2e-chat-a');
    assert.equal(jobs[0].actor, CHAT_ADMIN_USER, JSON.stringify(jobs[0]));
  });

  test('E2E-3 / AC1: posting to project:does-not-exist gets 404 {"error": "project not found"}', async () => {
    const res = await postChat('project:does-not-exist', '/status');
    const text = await res.text();
    assert.equal(res.status, 404, text);
    assert.equal(JSON.parse(text).error, 'project not found');
  });

  test('gap (AC1): a conversation of zalo:x, project:Bad! or foo gets 400 {"error": "conversation is invalid"}', async () => {
    for (const conversation of ['zalo:x', 'project:Bad!', 'foo']) {
      const res = await postChat(conversation, '/status');
      const text = await res.text();
      assert.equal(res.status, 400, `${conversation} -> ${text}`);
      assert.equal(JSON.parse(text).error, 'conversation is invalid', text);
    }
  });

  test('gap (AC2): GET isolation: project:e2e-chat-b status is not returned for project:e2e-chat-a, and web /status lists both', async () => {
    const rb = await postChat('project:e2e-chat-b', '/status');
    const idB = (await rb.json()).id;
    await replyMatching('project:e2e-chat-b', idB, /e2e-chat-b/);
    const rw = await postChat('web', '/status');
    const idW = (await rw.json()).id;
    const webReply = await replyMatching('web', idW, /e2e-chat-b/);
    assert.match(webReply.text, /e2e-chat-a/, 'web /status should still list every project');
    const a = await messagesAfter('project:e2e-chat-a', 0);
    assert.ok(!a.some((m) => /e2e-chat-b/.test(m.text ?? '')), 'project a returned project b messages');
    const w = await messagesAfter('web', 0);
    assert.ok(!w.some((m) => m.conversation_id && m.conversation_id !== 'web'), 'web returned a project message');
  });

  test('gap (AC3): /status <other> in a project conversation still shows the other project', async () => {
    const res = await postChat('project:e2e-chat-a', '/status e2e-chat-b');
    const { id } = JSON.parse(await res.text());
    const reply = await replyMatching('project:e2e-chat-a', id, /e2e-chat-b/);
    assert.match(reply.text, /e2e-chat-b/);
  });

  test('gap (AC4): /run on a deploy project conversation creates no job and replies (pending card, not a run)', async () => {
    const res = await postChat('project:e2e-chat-deploy', '/run E2E deploy check');
    const { id } = JSON.parse(await res.text());
    assert.equal(res.status, 202);
    await until(async () => (await messagesAfter('project:e2e-chat-deploy', id)).length > 0, 'a reply in the deploy project');
    const jobs = await (await admin('GET', '/admin/api/jobs?repo=e2e-chat-deploy')).json();
    assert.equal(jobs.jobs.length, 0, JSON.stringify(jobs.jobs));
  });

  // Task 009's interim hint (PLAIN_TEXT_REPLY) was replaced by task 012: with no open request, plain text in a
  // project conversation starts a new run on the project with that text (the hint must no longer appear).
  test('gap (AC6, task 012): plain text in a project conversation with no open request starts a new run, not the task-009 hint', async () => {
    const jobsBefore = (await (await admin('GET', '/admin/api/jobs?repo=e2e-chat-b')).json()).jobs.length;
    const res = await postChat('project:e2e-chat-b', 'hello, what is going on here');
    const { id } = JSON.parse(await res.text());
    assert.equal(res.status, 202);
    const reply = await replyMatching('project:e2e-chat-b', id, /job|queued|running/i);
    assert.equal(reply.author, 'commands', JSON.stringify(reply));
    assert.ok(reply.meta?.job_id, `the reply names the started job: ${JSON.stringify(reply)}`);
    assert.ok(!reply.text.includes(PLAIN_TEXT_REPLY), `the task-009 hint is still shown:\n${reply.text}`);
    const jobs = await until(async () => {
      const list = (await (await admin('GET', '/admin/api/jobs?repo=e2e-chat-b')).json()).jobs;
      return list.length > jobsBefore ? list : null;
    }, 'a new job for e2e-chat-b');
    assert.equal(jobs.length, jobsBefore + 1, 'exactly one new job for the plain text');
  });
});
