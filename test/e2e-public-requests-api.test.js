// API-level E2E for the public input-request routes (interactive-long-running-jobs 020, E2E-1..2 plus AC4/AC5 gaps).
// Opt-in: E2E=1 node --test test/e2e-public-requests-api.test.js
//
// How it runs: starts one service instance (child process, temp DB/JOBS/WORKSPACE folders, never the project .env or DB)
// with PORT=0 and CLAUDE_BIN=test-support/fake-claude.js. The projects are in-place git folders under a temp
// EXISTING_SOURCE_ROOTS, so no network and no claude subscription are needed. The flow is driven over HTTP with the
// x-api-key exactly like a caller would. No browser is involved: the ticket's routes are API-only.
//
// Knobs (env):
//   E2E_REQUESTS_JOB_WAIT_SECONDS=60   max wait for each fake-claude job to finish
//   E2E_ARTIFACTS=<dir>                where the service log is written on failure (default: a temp dir, kept)
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the public requests API flows';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAKE_CLAUDE = path.join(ROOT, 'test-support', 'fake-claude.js');
const JOB_WAIT_MS = Number(process.env.E2E_REQUESTS_JOB_WAIT_SECONDS || 60) * 1000;
const API_KEY = 'e2e-api-key-requests-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-admin-password-requests-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
const NEEDS_INPUT = 'Pick a colour. [[fake:needs_input]]';

let tmp = '';
let artifacts = '';
let roots = '';
const projects = {};
let svc = null;
let base = '';

// ---- helpers ------------------------------------------------------------------------------------------------------

/** Polls fn until it returns a truthy value (auto-wait; no fixed sleep). Throws on timeout. */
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

/** Calls the admin API (Basic auth; X-Admin-Request on writes), used only for setup and the audit check. */
async function admin(method, apiPath, body) {
  const res = await fetch(base + apiPath, {
    method,
    headers: { Authorization: BASIC, 'X-Admin-Request': '1', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: json ?? text };
}

/** Calls the public API as an API client (x-api-key). */
async function publicApi(method, apiPath, { key = API_KEY, body } = {}) {
  const headers = {};
  if (key !== null) headers['x-api-key'] = key;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(base + apiPath, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: json ?? text };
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

async function startService() {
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
    EXISTING_SOURCE_ROOTS: roots,
    CLAUDE_BIN: FAKE_CLAUDE,
    ORCHESTRATOR_DAILY_TURNS: '0',
    PORT: '0',
  };
  const proc = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  proc.stdout.setEncoding('utf8').on('data', (c) => { log += c; });
  proc.stderr.setEncoding('utf8').on('data', (c) => { log += c; });
  svc = { proc, log: () => log };
  const m = await until(() => /Listening on :(\d+)/.exec(log), { timeout: 30000, what: 'service to listen' }).catch((err) => {
    throw new Error(`${err.message}\n${log}`);
  });
  base = `http://127.0.0.1:${m[1]}`;
  await until(async () => (await admin('GET', '/admin/api/summary')).status === 200, { timeout: 30000, what: 'admin API' });
}

async function createInPlace(id, sourcePath) {
  const created = await admin('POST', '/admin/api/repos', { id, sourcePath });
  assert.ok(created.status === 200 || created.status === 201, `create ${id} failed: ${created.status} ${JSON.stringify(created.body)}`);
}

const TERMINAL = ['succeeded', 'failed', 'timeout', 'cancelled'];

/** Submits a prompt as an API client and waits until the job is terminal. Returns the job view. */
async function runJob(repoId, prompt) {
  const run = await publicApi('POST', `/${repoId}/run-agent`, { body: { prompt } });
  assert.equal(run.status, 202, `run-agent on ${repoId} failed: ${run.status} ${JSON.stringify(run.body)}`);
  const id = run.body.id;
  const job = await until(async () => {
    const r = await publicApi('GET', `/${repoId}/run-agent/${id}`);
    return r.status === 200 && TERMINAL.includes(r.body?.status) ? r.body : null;
  }, { timeout: JOB_WAIT_MS, what: `job ${id} on ${repoId} to finish` });
  return { id, job };
}

/** The open request that a job opened (through the public list route). */
async function openRequestOf(repoId, jobId) {
  return until(async () => {
    const r = await publicApi('GET', `/${repoId}/requests?state=open`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.requests.find((x) => x.job_id === jobId) ?? null;
  }, { timeout: 15000, what: `an open request of job ${jobId}` });
}

async function dumpLogOnFailure() {
  if (!svc) return;
  fs.mkdirSync(artifacts, { recursive: true });
  fs.writeFileSync(path.join(artifacts, 'public-requests-api.log'), svc.log());
}

// ---- suite --------------------------------------------------------------------------------------------------------

describe('public input-request API (interactive-long-running-jobs 020)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-requests-api-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-requests-api-artifacts-'));
    roots = path.join(tmp, 'roots');
    fs.mkdirSync(roots);
    projects.own = makeProject('req-api-own');
    projects.other = makeProject('req-api-other');
    await startService();
    await createInPlace('req-own', projects.own);
    await createInPlace('req-other', projects.other);
  });

  after(async () => {
    if (svc) svc.proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    console.log(`E2E artifacts: ${artifacts}`);
  });

  test('E2E-1 / AC1, AC3: an API client lists open requests, answers one with option 2, gets 202 with the resume job, and the request becomes answered', { timeout: JOB_WAIT_MS + 60_000 }, async (t) => {
    t.after(dumpLogOnFailure);
    const { id: jobId, job } = await runJob('req-own', NEEDS_INPUT);
    assert.equal(job.status, 'succeeded', `asking job ended ${job.status}: ${job.error ?? ''}`);

    // AC1: the list is of this project, with the public field set only.
    const list = await publicApi('GET', '/req-own/requests?state=open');
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.ok(Array.isArray(list.body.requests));
    const req = await openRequestOf('req-own', jobId);
    assert.deepEqual(Object.keys(req).sort(), [
      'code', 'created_at', 'detail', 'id', 'job_id', 'options', 'question', 'reason', 'resume_after', 'state', 'updated_at',
    ].sort());
    assert.equal(req.state, 'open');
    assert.deepEqual(req.options, ['yes', 'no']);
    assert.ok(!('cwd' in req) && !('session_id' in req), 'cwd and session id must not be exposed');

    // AC3: answer with option 2 ("no"), the same route the admin dashboard uses.
    const answer = await publicApi('POST', `/req-own/requests/${req.id}/answer`, { body: { option: 2 } });
    assert.equal(answer.status, 202, JSON.stringify(answer.body));
    assert.ok(answer.body.id && answer.body.id !== jobId, 'answer must return the resume job id');
    assert.ok(answer.body.status, 'answer must return the resume job status');

    const resumed = await until(async () => {
      const r = await publicApi('GET', `/req-own/run-agent/${answer.body.id}`);
      return TERMINAL.includes(r.body?.status) ? r.body : null;
    }, { timeout: JOB_WAIT_MS, what: `resume job ${answer.body.id} to finish` });
    assert.equal(resumed.status, 'succeeded', `resume job ended ${resumed.status}: ${resumed.error ?? ''}`);

    const after = await publicApi('GET', `/req-own/requests/${req.id}`);
    assert.equal(after.status, 200);
    assert.equal(after.body.state, 'answered', 'the request must be answered after the resume job was queued');

    const audit = await admin('GET', '/admin/api/audit?repo=req-own&limit=200');
    assert.equal(audit.status, 200, JSON.stringify(audit.body));
    assert.match(JSON.stringify(audit.body), /job\.resume/, 'the answer must be audited as job.resume');
  });

  test('E2E-2 / AC2: an API client reads a request of another project through its own project URL and gets 404', { timeout: JOB_WAIT_MS + 60_000 }, async (t) => {
    t.after(dumpLogOnFailure);
    const { id: otherJob, job } = await runJob('req-other', NEEDS_INPUT);
    assert.equal(job.status, 'succeeded', `other project's job ended ${job.status}`);
    const foreign = await openRequestOf('req-other', otherJob);

    const viaOwnUrl = await publicApi('GET', `/req-own/requests/${foreign.id}`);
    assert.equal(viaOwnUrl.status, 404);
    assert.deepEqual(viaOwnUrl.body, { error: 'request not found' });

    const unknown = await publicApi('GET', '/req-own/requests/999999');
    assert.equal(unknown.status, 404);
    assert.deepEqual(unknown.body, { error: 'request not found' });

    // The owning project still reads it through its own URL.
    const own = await publicApi('GET', `/req-other/requests/${foreign.id}`);
    assert.equal(own.status, 200);
    assert.equal(own.body.id, foreign.id);
  });

  test('AC5 (gap): a missing or wrong x-api-key gives 401 on the requests routes, and an unknown project gives 404 repo not found', async (t) => {
    t.after(dumpLogOnFailure);
    const none = await publicApi('GET', '/req-own/requests', { key: null });
    assert.equal(none.status, 401);
    const wrong = await publicApi('GET', '/req-own/requests', { key: 'not-the-key' });
    assert.equal(wrong.status, 401);
    const wrongAnswer = await publicApi('POST', '/req-own/requests/1/answer', { key: 'not-the-key', body: { text: 'x' } });
    assert.equal(wrongAnswer.status, 401);
    const unknownRepo = await publicApi('GET', '/no-such-project/requests');
    assert.equal(unknownRepo.status, 404);
    assert.deepEqual(unknownRepo.body, { error: 'repo not found' });
  });

  test('AC2 (gap): a bad state filter gives 400 and the list never exposes another project\'s requests', { timeout: JOB_WAIT_MS + 60_000 }, async (t) => {
    t.after(dumpLogOnFailure);
    const bad = await publicApi('GET', '/req-own/requests?state=bogus');
    assert.equal(bad.status, 400);
    const list = await publicApi('GET', '/req-own/requests');
    assert.equal(list.status, 200);
    const foreignIds = (await publicApi('GET', '/req-other/requests')).body.requests.map((r) => r.id);
    for (const r of list.body.requests) assert.ok(!foreignIds.includes(r.id), `request ${r.id} belongs to another project`);
  });
});
