// API-level E2E for cancelling jobs (interactive-long-running-jobs 005, E2E-1..3, plus coverage gaps G1..G3).
// Opt-in: E2E=1 node --test test/e2e-cancel-jobs.test.js
//
// How it runs: a service with fake claude (CLAUDE_BIN=test-support/fake-claude.js, prompt directive [[fake:...]]) on
// E2E_CANCEL_PORT (default 3923). No browser and no real claude login: the run is driven with x-api-key and the admin API.
// The service runs as a child process with temp DB, JOBS and WORKSPACE folders (never the project .env or DB).
//
// Knobs (env):
//   E2E_CANCEL_PORT=3923                     service port
//   E2E_JOB_WAIT_SECONDS=300                 max wait for a job to reach a status
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the cancel API flows';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAKE_CLAUDE = path.join(ROOT, 'test-support', 'fake-claude.js');
const PORT = Number(process.env.E2E_CANCEL_PORT || 3923);
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 300) * 1000;
const API_KEY = 'e2e-cancel-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-cancel-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;

let tmp = '';
let roots = '';
let origin = '';
let proc = null;
let log = '';
/** Job ids started by a test, cancelled in `after` if still open so no sleeper outlives the suite. */
const opened = [];

// ---- helpers ----------------------------------------------------------------------------------------------------

/** Polls fn until it returns a truthy value (auto-wait; no fixed sleep). Returns that value or throws on timeout. */
async function until(fn, { timeout = 15000, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  let lastErr = null;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
      lastErr = null;
    } catch (err) {
      lastErr = err;
    }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}${lastErr ? `: ${lastErr.message}` : ''}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

function git(cwd, ...args) {
  execFileSync('git', ['-C', cwd, '-c', 'user.email=e2e@example.invalid', '-c', 'user.name=e2e', ...args], { stdio: 'ignore' });
}

/** A clean git project under the roots (in-place projects need a git folder). */
function makeProject(name) {
  const dir = path.join(roots, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'README.md'), `${name}\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

/** Admin API call (Basic auth + X-Admin-Request on writes, as the dashboard makes it). */
async function admin(method, apiPath, body, headers = {}) {
  const res = await fetch(origin + apiPath, {
    method,
    headers: { Authorization: BASIC, 'X-Admin-Request': '1', 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: json ?? text };
}

/** Caller call with x-api-key. */
async function caller(method, apiPath, body) {
  const res = await fetch(origin + apiPath, {
    method,
    headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: json ?? text };
}

/** Creates an in-place project through the admin API and returns its id. */
async function freshRepo(id) {
  const dir = makeProject(id);
  const created = await admin('POST', '/admin/api/repos', { id, sourcePath: dir });
  assert.ok(created.status === 200 || created.status === 201, `create ${id} failed: ${created.status} ${JSON.stringify(created.body)}`);
  return id;
}

async function submit(repoId, prompt) {
  const run = await caller('POST', `/${repoId}/run-agent`, { prompt });
  assert.equal(run.status, 202, `run-agent on ${repoId} failed: ${run.status} ${JSON.stringify(run.body)}`);
  opened.push({ repoId, id: run.body.id });
  return run.body.id;
}

async function getJob(repoId, id) {
  const r = await caller('GET', `/${repoId}/run-agent/${id}`);
  assert.equal(r.status, 200, `GET job ${id} failed: ${r.status}`);
  return r.body;
}

/** Waits until the job reaches one of the statuses and returns the job. */
function waitStatus(repoId, id, statuses, timeout = 60000) {
  return until(async () => {
    const job = await getJob(repoId, id);
    return statuses.includes(job.status) ? job : null;
  }, { timeout, what: `job ${id} to be ${statuses.join(' or ')}` });
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** Wraps a test body: on failure, adds the service log tail to the error so the cause is visible. */
function withLog(fn) {
  return async () => {
    try {
      await fn();
    } catch (err) {
      err.message += `\n--- service log (tail) ---\n${log.slice(-2000)}`;
      throw err;
    }
  };
}

// ---- suite (fake claude, one service) ----------------------------------------------------------------------------

describe('cancel a job through the API (interactive-long-running-jobs 005)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-cancel-'));
    roots = path.join(tmp, 'roots');
    fs.mkdirSync(roots);
    origin = `http://127.0.0.1:${PORT}`;
    const dir = path.join(tmp, 'instance');
    fs.mkdirSync(dir, { recursive: true });
    const env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      MASTER_KEY: crypto.randomBytes(32).toString('base64'),
      API_KEY,
      ADMIN_USER,
      ADMIN_PASSWORD: ADMIN_PASS,
      DB_FILE: path.join(dir, 'db.sqlite'),
      JOBS_FILE: path.join(dir, 'jobs.jsonl'),
      WORKSPACE_ROOT: path.join(dir, 'ws'),
      PORT: String(PORT),
      EXISTING_SOURCE_ROOTS: roots,
      CLAUDE_BIN: FAKE_CLAUDE,
      FAKE_CLAUDE_PIDFILE: path.join(dir, 'sleeper.pid'),
    };
    proc = spawn(process.execPath, ['src/index.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    proc.stdout.on('data', (d) => { log += d; });
    proc.stderr.on('data', (d) => { log += d; });
    await until(async () => (await fetch(`${origin}/admin/api/summary`, { headers: { Authorization: BASIC } })).ok,
      { timeout: 30000, what: `service on ${origin}` }).catch((err) => {
      throw new Error(`${err.message}\n${log}`);
    });
  });

  after(async () => {
    for (const { repoId, id } of opened) {
      try {
        const job = await getJob(repoId, id);
        if (!['succeeded', 'failed', 'timeout', 'cancelled', 'asked'].includes(job.status)) {
          await caller('POST', `/${repoId}/run-agent/${id}/cancel`);
        }
      } catch { /* best effort */ }
    }
    proc?.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
  });

  test('E2E-1 / AC2, AC4: cancelling a running job answers 202 and the job shows cancelled within seconds, its process group is gone',
    { timeout: JOB_WAIT_MS }, withLog(async () => {
      const repo = await freshRepo('cancel-e1');
      const pidFile = path.join(tmp, 'instance', 'sleeper.pid');
      const id = await submit(repo, 'Long task [[fake:sleep=60]]');
      await waitStatus(repo, id, ['running']);
      // The fake claude writes its pid and its grandchild's pid once the sleep has started.
      const pids = await until(() => (fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8').trim().split(/\s+/).map(Number) : null),
        { timeout: 30000, what: 'the sleeper pid file' });
      const [, sleeperPid] = pids;
      assert.ok(pidAlive(sleeperPid), 'the sleeper process should be alive before the cancel');

      const cancel = await caller('POST', `/${repo}/run-agent/${id}/cancel`);
      assert.equal(cancel.status, 202, `cancel failed: ${cancel.status} ${JSON.stringify(cancel.body)}`);
      assert.deepEqual(Object.keys(cancel.body).sort(), ['id', 'status']);
      assert.equal(cancel.body.id, id);

      const job = await waitStatus(repo, id, ['cancelled'], 15000);
      assert.equal(job.error, 'Cancelled by api');
      assert.notEqual(job.status, 'failed');
      assert.notEqual(job.status, 'timeout');
      await until(() => !pidAlive(sleeperPid), { timeout: 10000, what: 'the sleeper process to be killed' });
    }));

  test('E2E-2 / AC4: cancelling a finished job answers 409 "job already finished" and leaves the job unchanged',
    { timeout: JOB_WAIT_MS }, withLog(async () => {
      const repo = await freshRepo('cancel-e2');
      const id = await submit(repo, 'Quick task [[fake:success]]');
      const before = await waitStatus(repo, id, ['succeeded']);

      const cancel = await caller('POST', `/${repo}/run-agent/${id}/cancel`);
      assert.equal(cancel.status, 409);
      assert.deepEqual(cancel.body, { error: 'job already finished' });

      const after = await getJob(repo, id);
      assert.equal(after.status, 'succeeded');
      assert.equal(after.cancelled_by ?? null, null);
      assert.equal(after.finished_at, before.finished_at, 'a refused cancel must not change the job');
    }));

  test('E2E-3 / AC2: cancelling a queued job behind a running one of the same project makes it cancelled at once and it never starts',
    { timeout: JOB_WAIT_MS }, withLog(async () => {
      const repo = await freshRepo('cancel-e3');
      const running = await submit(repo, 'Blocker [[fake:sleep=60]]');
      await waitStatus(repo, running, ['running']);
      const queued = await submit(repo, 'Queued behind blocker [[fake:success]]');
      assert.equal((await getJob(repo, queued)).status, 'queued');

      const cancel = await caller('POST', `/${repo}/run-agent/${queued}/cancel`);
      assert.equal(cancel.status, 202, `cancel failed: ${cancel.status} ${JSON.stringify(cancel.body)}`);

      const job = await waitStatus(repo, queued, ['cancelled'], 5000);
      assert.equal(job.error, 'Cancelled by api');
      assert.equal(job.started_at, null, 'a cancelled queued job must never have started');

      // Clean up the blocker; the cancelled job must stay cancelled and never start.
      await caller('POST', `/${repo}/run-agent/${running}/cancel`);
      await waitStatus(repo, running, ['cancelled'], 15000);
      await new Promise((r) => setTimeout(r, 1000));
      const still = await getJob(repo, queued);
      assert.equal(still.status, 'cancelled');
      assert.equal(still.started_at, null);
    }));

  test('G1 / AC2: after the running job is cancelled, the next queued job of the same project starts and succeeds (coverage gap)',
    { timeout: JOB_WAIT_MS }, withLog(async () => {
      const repo = await freshRepo('cancel-g1');
      const running = await submit(repo, 'Blocker [[fake:sleep=60]]');
      await waitStatus(repo, running, ['running']);
      const next = await submit(repo, 'Next job [[fake:success]]');

      const cancel = await caller('POST', `/${repo}/run-agent/${running}/cancel`);
      assert.equal(cancel.status, 202);
      await waitStatus(repo, running, ['cancelled'], 15000);
      const done = await waitStatus(repo, next, ['succeeded'], 60000);
      assert.equal(done.status, 'succeeded');
    }));

  test('G2 / AC4: unknown job, a job of another project and a call without X-Admin-Request are refused (coverage gap)',
    { timeout: JOB_WAIT_MS }, withLog(async () => {
      const repoA = await freshRepo('cancel-g2a');
      const repoB = await freshRepo('cancel-g2b');
      const id = await submit(repoA, 'Long task [[fake:sleep=60]]');
      await waitStatus(repoA, id, ['running']);

      const unknown = await caller('POST', `/${repoA}/run-agent/does-not-exist/cancel`);
      assert.equal(unknown.status, 404);
      assert.deepEqual(unknown.body, { error: 'job not found' });

      const otherRepo = await caller('POST', `/${repoB}/run-agent/${id}/cancel`);
      assert.equal(otherRepo.status, 404);
      assert.deepEqual(otherRepo.body, { error: 'job not found' });

      const noHeader = await fetch(`${origin}/admin/api/jobs/${id}/cancel`, { method: 'POST', headers: { Authorization: BASIC } });
      assert.ok(noHeader.status >= 400 && noHeader.status < 500, `expected a 4xx without X-Admin-Request, got ${noHeader.status}`);
      assert.equal((await getJob(repoA, id)).status, 'running', 'refused calls must not cancel the job');

      await caller('POST', `/${repoA}/run-agent/${id}/cancel`);
      await waitStatus(repoA, id, ['cancelled'], 15000);
    }));

  test('G3 / AC5: the admin cancel route cancels a running job and writes one job.cancel audit row (coverage gap)',
    { timeout: JOB_WAIT_MS }, withLog(async () => {
      const repo = await freshRepo('cancel-g3');
      const id = await submit(repo, 'Long task [[fake:sleep=60]]');
      await waitStatus(repo, id, ['running']);

      const cancel = await admin('POST', `/admin/api/jobs/${id}/cancel`);
      assert.equal(cancel.status, 202, `admin cancel failed: ${cancel.status} ${JSON.stringify(cancel.body)}`);
      await waitStatus(repo, id, ['cancelled'], 15000);

      const audit = await admin('GET', `/admin/api/audit?repo=${repo}&limit=50`);
      assert.equal(audit.status, 200);
      const text = JSON.stringify(audit.body);
      assert.ok(text.includes('job.cancel'), 'an audit row with action job.cancel is expected');
      assert.ok(text.includes(id), 'the audit row should name the cancelled job');

      const again = await admin('POST', `/admin/api/jobs/${id}/cancel`);
      assert.equal(again.status, 409);
      assert.deepEqual(again.body, { error: 'job already finished' });
    }));
});
