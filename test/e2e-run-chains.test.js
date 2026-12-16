// API-level E2E for run chains (interactive-long-running-jobs 008, E2E-1, plus coverage gaps G1..G2).
// Opt-in: E2E=1 node --test test/e2e-run-chains.test.js
//
// How it runs: a service with fake claude (CLAUDE_BIN=test-support/fake-claude.js, prompt directive [[fake:...]]) on
// E2E_RUN_CHAINS_PORT (default 3924). No browser and no real claude login: the run is driven with x-api-key and the
// admin API (the public requests API is not on this branch yet, so the answer goes through the admin route).
// The service runs as a child process with temp DB, JOBS and WORKSPACE folders (never the project .env or DB).
//
// Knobs (env):
//   E2E_RUN_CHAINS_PORT=3924                 service port
//   E2E_JOB_WAIT_SECONDS=300                 max wait for a job to reach a status
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the run-chain API flows';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAKE_CLAUDE = path.join(ROOT, 'test-support', 'fake-claude.js');
const PORT = Number(process.env.E2E_RUN_CHAINS_PORT || 3924);
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 300) * 1000;
const API_KEY = 'e2e-chains-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-chains-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
const CHAIN_KEYS = ['continue_reason', 'cost_usd', 'finished_at', 'id', 'num_turns', 'run_index', 'started_at', 'status'];

let tmp = '';
let roots = '';
let origin = '';
let proc = null;
let log = '';
/** Job ids started by a test, cancelled in `after` if still open so no process outlives the suite. */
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

async function getAdminJob(id) {
  const r = await admin('GET', `/admin/api/jobs/${id}`);
  assert.equal(r.status, 200, `admin GET job ${id} failed: ${r.status}`);
  return r.body;
}

/** Waits until the job reaches one of the statuses and returns the job. */
function waitStatus(repoId, id, statuses, timeout = 60000) {
  return until(async () => {
    const job = await getJob(repoId, id);
    return statuses.includes(job.status) ? job : null;
  }, { timeout, what: `job ${id} to be ${statuses.join(' or ')}` });
}

/** The input request raised by a job (admin list, any state). */
async function requestOf(repoId, jobId) {
  const r = await admin('GET', `/admin/api/requests?state=all&repoId=${encodeURIComponent(repoId)}`);
  assert.equal(r.status, 200, `list requests failed: ${r.status}`);
  const req = r.body.requests.find((x) => x.job_id === jobId);
  assert.ok(req, `no input request for job ${jobId}`);
  return req;
}

/** Asserts the chain entries have exactly the documented keys and are in run order. */
function assertChainShape(chain) {
  for (const entry of chain) {
    assert.deepEqual(Object.keys(entry).sort(), CHAIN_KEYS, `chain entry shape for ${entry.id}`);
  }
  const indexes = chain.map((e) => e.run_index);
  assert.deepEqual(indexes, [...indexes].sort((a, b) => a - b), 'chain must be in run order');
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

describe('run chains: link the runs of one long job (interactive-long-running-jobs 008)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-chains-'));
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

  test('E2E-1 / AC1, AC3: answering a needs-input job starts run 2 of its chain, and both job APIs list both runs in order',
    { timeout: JOB_WAIT_MS }, withLog(async () => {
      const repo = await freshRepo('chains-e1');

      // Run 1 stops with a question (fake needs_input).
      const root = await submit(repo, 'Plan the work [[fake:needs_input]]');
      // A question leaves the run `succeeded` with an open input request (reason `asked`), not an `asked` status.
      const asked = await waitStatus(repo, root, ['succeeded']);
      assert.equal((await requestOf(repo, root)).reason, 'asked');
      assert.equal(asked.chain_id, root, 'a new run is the root of its own chain');
      assert.equal(asked.run_index, 1);
      assert.equal(asked.continue_reason, null);
      assert.equal(asked.continued_by ?? null, null, 'no next run before the answer');
      assert.equal(asked.chain.length, 1);
      assert.equal(asked.chain[0].id, root);
      assert.equal(asked.chain[0].run_index, 1);

      // The API client answers the open request (admin route on this branch); the resume job is returned.
      const req = await requestOf(repo, root);
      const answered = await admin('POST', `/admin/api/requests/${req.id}/answer`, { text: 'Use plan A' });
      assert.equal(answered.status, 202, `answer failed: ${answered.status} ${JSON.stringify(answered.body)}`);
      const resumeId = answered.body.job_id;
      opened.push({ repoId: repo, id: resumeId });

      const resumed = await waitStatus(repo, resumeId, ['succeeded', 'failed'], JOB_WAIT_MS);
      assert.equal(resumed.status, 'succeeded', `resume run failed: ${resumed.error ?? ''}`);
      assert.equal(resumed.chain_id, root, 'the resume run carries the root chain_id');
      assert.equal(resumed.run_index, 2);
      assert.equal(resumed.continue_reason, 'answer');
      assert.equal(resumed.resume_of, root);
      assert.equal(resumed.chain.length, 2);
      assert.deepEqual(resumed.chain.map((e) => e.id), [root, resumeId]);
      assert.deepEqual(resumed.chain.map((e) => e.run_index), [1, 2]);
      assert.deepEqual(resumed.chain.map((e) => e.continue_reason), [null, 'answer']);
      assert.equal(resumed.chain_truncated, undefined, 'nothing was evicted, so no truncation flag');
      assertChainShape(resumed.chain);

      // The asking job now points at its successor (persisted, so a later read sees it too).
      const rootAfter = await getJob(repo, root);
      assert.equal(rootAfter.continued_by, resumeId);
      assert.equal(rootAfter.chain.length, 2);

      // The admin job API returns the same chain.
      const adminResume = await getAdminJob(resumeId);
      assert.deepEqual(adminResume.chain, resumed.chain, 'admin and public job APIs return the same chain');
    }));

  test('AC2 (coverage gap G1): a fresh run with context starts a new chain and is not part of the old one',
    { timeout: JOB_WAIT_MS }, withLog(async () => {
      const repo = await freshRepo('chains-g1');
      const root = await submit(repo, 'Plan the work [[fake:needs_input]]');
      await waitStatus(repo, root, ['succeeded']);
      const req = await requestOf(repo, root);
      assert.equal(req.reason, 'asked');

      const fresh = await admin('POST', `/admin/api/requests/${req.id}/fresh-run`, { text: 'Start over with plan B' });
      assert.equal(fresh.status, 202, `fresh-run failed: ${fresh.status} ${JSON.stringify(fresh.body)}`);
      const freshId = fresh.body.job_id;
      opened.push({ repoId: repo, id: freshId });

      const job = await waitStatus(repo, freshId, ['succeeded', 'failed'], JOB_WAIT_MS);
      assert.equal(job.status, 'succeeded', `fresh run failed: ${job.error ?? ''}`);
      assert.equal(job.chain_id, freshId, 'a fresh run starts its own chain');
      assert.equal(job.run_index, 1);
      assert.equal(job.continue_reason, null);
      assert.equal(job.fresh_run_of, req.id, 'the fresh run still records the request it answers');
      assert.equal(job.chain.length, 1, 'the fresh run has no earlier runs in its chain');

      const rootAfter = await getJob(repo, root);
      assert.equal(rootAfter.continued_by ?? null, null, 'the asking job is not continued by a fresh run');
      assert.equal(rootAfter.chain.length, 1);
    }));

  test('G2 / AC3 (coverage gap): an unknown job id answers 404 on both chain-carrying GETs, so no chain leaks',
    { timeout: JOB_WAIT_MS }, withLog(async () => {
      const repo = await freshRepo('chains-g2');
      const missing = await caller('GET', `/${repo}/run-agent/does-not-exist`);
      assert.equal(missing.status, 404);
      const adminMissing = await admin('GET', '/admin/api/jobs/does-not-exist');
      assert.equal(adminMissing.status, 404);
    }));
});
