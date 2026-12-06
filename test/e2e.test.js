// Covers: T3, T5, T6, T7, T8 against the REAL claude CLI and a REAL target repo, plus the in-place project admin API
// flows (existing-source-folder E2E-1..3, AC6). Opt-in: E2E=1 (npm run test:e2e).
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
import { spawn } from 'node:child_process';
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

  test('AC6 (gap: not an E2E scenario): a job on an in-place project fails in pulling with the stub error and clones nothing', async () => {
    await createInPlace('stub');
    const res = await fetch(`${ip.base}/stub/run-agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': ip.apiKey },
      body: JSON.stringify({ prompt: 'say hello' }),
    });
    assert.equal(res.status, 202);
    const { id } = await res.json();
    const end = Date.now() + 60_000;
    let job = null;
    while (Date.now() < end) {
      job = await (await fetch(`${ip.base}/stub/run-agent/${id}`, { headers: { 'x-api-key': ip.apiKey } })).json();
      if (['succeeded', 'failed', 'timeout'].includes(job.status)) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.equal(job.status, 'failed', explain(job));
    assert.match(job.error ?? '', /in-place runs are not enabled yet/, explain(job));
    assert.equal(fs.existsSync(path.join(ip.workspaces, 'stub')), false, 'nothing cloned into WORKSPACE_ROOT');
  });
});
