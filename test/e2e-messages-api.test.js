// API-level E2E for the messages routes (interactive-long-running-jobs 019, E2E-1..E2E-4 plus AC1/AC2/AC3 gaps).
// Opt-in: E2E=1 node --test test/e2e-messages-api.test.js
//
// How it runs: a service instance (child process, temp DB/JOBS/WORKSPACE folders, never the project .env or DB) with PORT=0
// and CLAUDE_BIN=test-support/fake-claude.js. The projects are in-place git folders under a temp EXISTING_SOURCE_ROOTS, so no
// network and no claude subscription are needed. The flows are driven over HTTP with x-api-key / Basic auth exactly like a caller
// would. No browser is involved: the ticket's routes are API-only.
//
// E2E-3 is the real-CLI variant (task 018 E2E-1, closes task 017's interrupt-plus-resume check): it runs in its own service
// instance WITHOUT CLAUDE_BIN, so the real `claude` on PATH and its login are used (subscription usage). It is gated by E2E=1
// like the rest and asserts the structure (session id equality, codeword regex), never the agent's wording.
//
// Knobs (env):
//   E2E_MESSAGES_JOB_WAIT_SECONDS=60    max wait for each fake-claude job step
//   E2E_MESSAGES_REAL_WAIT_SECONDS=600  max wait for each real-CLI job step (E2E-3)
//   E2E_ARTIFACTS=<dir>                 where the service logs are written (default: a temp dir, kept)
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the messages API flows';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAKE_CLAUDE = path.join(ROOT, 'test-support', 'fake-claude.js');
const JOB_WAIT_MS = Number(process.env.E2E_MESSAGES_JOB_WAIT_SECONDS || 60) * 1000;
const REAL_WAIT_MS = Number(process.env.E2E_MESSAGES_REAL_WAIT_SECONDS || 600) * 1000;
const API_KEY = 'e2e-api-key-messages-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-admin-password-messages-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
/** A job that prints its init line (so the run has started) and then stays silent until it is interrupted or cancelled. */
const LONG = '[[fake:idle=120]]';
const TERMINAL = ['succeeded', 'failed', 'timeout', 'cancelled'];
const MAX_TEXT = 8 * 1024;

let tmp = '';
let artifacts = '';
let roots = '';
/** @type {Array<{ proc: import('node:child_process').ChildProcess, log: () => string }>} */
const instances = [];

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

/** A client bound to one service instance. */
function client(base) {
  async function call(method, apiPath, headers, body) {
    const h = { ...headers };
    if (body !== undefined) h['content-type'] = 'application/json';
    const res = await fetch(base + apiPath, { method, headers: h, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body: json ?? text };
  }
  return {
    base,
    /** Public API as an API client (x-api-key). `key: null` sends no key. */
    pub(method, apiPath, { key = API_KEY, body } = {}) {
      return call(method, apiPath, key === null ? {} : { 'x-api-key': key }, body);
    },
    /** Admin API (Basic auth; X-Admin-Request on writes unless `csrf` is false). */
    admin(method, apiPath, { body, csrf = true, auth = BASIC } = {}) {
      const headers = { Authorization: auth };
      if (csrf) headers['X-Admin-Request'] = '1';
      return call(method, apiPath, headers, body);
    },
  };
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

/** Starts one service instance and returns a client for it. `claudeBin: null` lets the service use the real `claude`. */
async function startService({ name, claudeBin = FAKE_CLAUDE }) {
  const dir = path.join(tmp, name);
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
    ORCHESTRATOR_DAILY_TURNS: '0',
    PORT: '0',
  };
  if (claudeBin) env.CLAUDE_BIN = claudeBin;
  const proc = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  proc.stdout.setEncoding('utf8').on('data', (c) => { log += c; });
  proc.stderr.setEncoding('utf8').on('data', (c) => { log += c; });
  const inst = { proc, log: () => log, name };
  instances.push(inst);
  const m = await until(() => /Listening on :(\d+)/.exec(log), { timeout: 30000, what: `${name} to listen` }).catch((err) => {
    throw new Error(`${err.message}\n${log}`);
  });
  const c = client(`http://127.0.0.1:${m[1]}`);
  await until(async () => (await c.admin('GET', '/admin/api/summary')).status === 200, { timeout: 30000, what: `${name} admin API` });
  return c;
}

async function createInPlace(c, id, sourcePath) {
  const created = await c.admin('POST', '/admin/api/repos', { body: { id, sourcePath } });
  assert.ok(created.status === 200 || created.status === 201, `create ${id} failed: ${created.status} ${JSON.stringify(created.body)}`);
}

function getJob(c, repo, id) {
  return c.pub('GET', `/${repo}/run-agent/${id}`);
}

/** Waits until the job view satisfies pred (auto-wait on the public GET). Returns the view. */
function waitJob(c, repo, id, pred, what, timeout = JOB_WAIT_MS) {
  return until(async () => {
    const r = await getJob(c, repo, id);
    return r.status === 200 && pred(r.body) ? r.body : null;
  }, { timeout, what: `${what} (job ${id} on ${repo})` });
}

/** Submits a prompt with x-api-key; asserts 202 and returns the job id. */
async function submit(c, repo, prompt) {
  const run = await c.pub('POST', `/${repo}/run-agent`, { body: { prompt } });
  assert.equal(run.status, 202, `run-agent on ${repo} failed: ${run.status} ${JSON.stringify(run.body)}`);
  return run.body.id;
}

/** Submits a long (silent until stopped) job and waits until it is running. */
async function startLong(c, repo, label) {
  const id = await submit(c, repo, `${LONG} ${label}`);
  await waitJob(c, repo, id, (j) => j.status === 'running', 'the long job to be running');
  return id;
}

/** Cancels the job if it is still open, then waits until every run of its chain has finished. Keeps tests independent. */
async function settle(c, repo, id) {
  const cur = await getJob(c, repo, id);
  if (cur.status === 200 && !TERMINAL.includes(cur.body.status)) await c.pub('POST', `/${repo}/run-agent/${id}/cancel`);
  await waitJob(c, repo, id, (j) => j.chain.every((r) => TERMINAL.includes(r.status)), 'the chain to finish');
}

/** The audit rows of a repo (newest first), as the admin API returns them. */
async function auditOf(c, repo) {
  const res = await c.admin('GET', `/admin/api/audit?repo=${repo}&limit=200`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.entries;
}

async function dumpLogs() {
  fs.mkdirSync(artifacts, { recursive: true });
  for (const inst of instances) fs.writeFileSync(path.join(artifacts, `messages-api-${inst.name}.log`), inst.log());
}

// ---- suite (fake claude, no subscription) -------------------------------------------------------------------------

describe('messages API (interactive-long-running-jobs 019)', { skip: SKIP }, () => {
  let c = null;

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-messages-api-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-messages-api-artifacts-'));
    roots = path.join(tmp, 'roots');
    fs.mkdirSync(roots);
    makeProject('msg-own');
    makeProject('msg-other');
    c = await startService({ name: 'fake' });
    await createInPlace(c, 'msg-own', path.join(roots, 'msg-own'));
    await createInPlace(c, 'msg-other', path.join(roots, 'msg-other'));
  });

  after(async () => {
    for (const inst of instances) inst.proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    await dumpLogs();
    console.log(`E2E artifacts: ${artifacts}`);
  });

  test('E2E-1 / AC1, AC3, AC4: an API client sends a message to a running job, gets 202, and the resume run carries the message', { timeout: JOB_WAIT_MS + 60_000 }, async () => {
    const TEXT = 'Also note: the build number is 42.';
    const id = await startLong(c, 'msg-own', 'E2E-1');

    const res = await c.pub('POST', `/msg-own/run-agent/${id}/messages`, { body: { text: TEXT } });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    assert.deepEqual(Object.keys(res.body).sort(), ['delivered_via', 'id', 'next_job_id', 'status']);
    assert.equal(res.body.id, id, 'the response names the current job');
    assert.equal(res.body.delivered_via, 'interrupt');
    assert.ok(res.body.next_job_id === null || typeof res.body.next_job_id === 'string', 'next_job_id is an id or null');

    // The chain gets the resume run (the interrupted run ends cancelled, the resume run carries continue_reason = message).
    const chained = await waitJob(c, 'msg-own', id, (j) => j.chain.length >= 2 && j.chain[0].status === 'cancelled', 'the resume run to be chained');
    assert.equal(chained.chain[0].id, id);
    assert.equal(chained.chain[1].continue_reason, 'message');
    if (res.body.next_job_id) assert.equal(res.body.next_job_id, chained.chain[1].id, 'next_job_id is the resume run');

    // The resume run finishes and its result shows it received the message.
    const resumeId = chained.chain[1].id;
    const resume = await waitJob(c, 'msg-own', resumeId, (j) => TERMINAL.includes(j.status), 'the resume run to finish');
    assert.equal(resume.status, 'succeeded', `resume run ended ${resume.status}: ${resume.error ?? ''}`);
    assert.ok(String(resume.result).includes(TEXT), `the resume result should contain the message: ${resume.result}`);

    // AC4: the audit row names the job and its size, never the text.
    const rows = (await auditOf(c, 'msg-own')).filter((r) => r.action === 'job.message' && r.details?.job === id);
    assert.equal(rows.length, 1, 'one job.message audit row for the job');
    assert.equal(rows[0].actor, 'api');
    assert.equal(rows[0].details.bytes, Buffer.byteLength(TEXT));
    assert.ok(!JSON.stringify(rows[0]).includes(TEXT), 'the audit row must not contain the message text');
  });

  test('E2E-2 / AC3: an API client sends a message to a finished job and gets 409 "job is not running"', { timeout: JOB_WAIT_MS + 60_000 }, async () => {
    const id = await submit(c, 'msg-own', 'quick finished job');
    await waitJob(c, 'msg-own', id, (j) => TERMINAL.includes(j.status), 'the quick job to finish');

    const res = await c.pub('POST', `/msg-own/run-agent/${id}/messages`, { body: { text: 'too late' } });
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(res.body.error, 'job is not running');
    const after = await getJob(c, 'msg-own', id);
    assert.equal(after.body.chain.length, 1, 'no resume run is created for a finished job');
  });

  test('E2E-4 / AC1, AC2: a second job of the same project queued during a message starts only after the resume run has finished', { timeout: JOB_WAIT_MS + 60_000 }, async () => {
    const id = await startLong(c, 'msg-own', 'E2E-4 first');
    const queuedId = await submit(c, 'msg-own', 'E2E-4 second');
    const queued = await getJob(c, 'msg-own', queuedId);
    assert.equal(queued.body.status, 'queued', 'the second job waits behind the running one');

    const res = await c.pub('POST', `/msg-own/run-agent/${id}/messages`, { body: { text: 'E2E-4 message first' } });
    assert.equal(res.status, 202, JSON.stringify(res.body));

    const chained = await waitJob(c, 'msg-own', id, (j) => j.chain.length >= 2, 'the resume run to be chained');
    const resumeId = chained.chain[1].id;
    const resume = await waitJob(c, 'msg-own', resumeId, (j) => TERMINAL.includes(j.status), 'the resume run to finish');
    assert.equal(resume.status, 'succeeded');

    const next = await waitJob(c, 'msg-own', queuedId, (j) => TERMINAL.includes(j.status), 'the queued job to finish');
    assert.equal(next.status, 'succeeded');
    assert.ok(Date.parse(next.started_at) >= Date.parse(resume.finished_at),
      `queued job started at ${next.started_at}, before the resume run finished at ${resume.finished_at}`);
    await settle(c, 'msg-own', id);
  });

  test('AC3 (gap): invalid bodies get 400 with { error }; text of exactly 8 kB is accepted and anything over is refused', { timeout: JOB_WAIT_MS + 60_000 }, async () => {
    const id = await startLong(c, 'msg-own', 'AC3 validation');
    const bad = [
      ['no body', undefined],
      ['not JSON', 'not json{'],
      ['missing text', {}],
      ['empty text', { text: '' }],
      ['whitespace text', { text: '   ' }],
      ['non-string text', { text: 42 }],
      ['over 8 kB', { text: 'x'.repeat(MAX_TEXT + 1) }],
    ];
    for (const [label, body] of bad) {
      const res = await c.pub('POST', `/msg-own/run-agent/${id}/messages`, { body });
      assert.equal(res.status, 400, `${label}: ${res.status} ${JSON.stringify(res.body)}`);
      assert.equal(typeof res.body.error, 'string', `${label}: error body expected`);
    }
    const still = await getJob(c, 'msg-own', id);
    assert.equal(still.body.status, 'running', 'refused messages do not touch the running job');
    assert.equal(still.body.chain.length, 1, 'refused messages create no resume run');

    const max = await c.pub('POST', `/msg-own/run-agent/${id}/messages`, { body: { text: 'y'.repeat(MAX_TEXT) } });
    assert.equal(max.status, 202, `exactly 8 kB must be accepted: ${JSON.stringify(max.body)}`);
    await settle(c, 'msg-own', id);
  });

  test('AC3 (gap): an unknown job id, or another repo\'s job, gets 404 { error: "job not found" }', { timeout: JOB_WAIT_MS + 60_000 }, async () => {
    const id = await submit(c, 'msg-own', 'quick for 404 check');
    await waitJob(c, 'msg-own', id, (j) => TERMINAL.includes(j.status), 'the quick job to finish');

    const unknown = await c.pub('POST', '/msg-own/run-agent/job_does_not_exist/messages', { body: { text: 'hello' } });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.error, 'job not found');

    const otherRepo = await c.pub('POST', `/msg-other/run-agent/${id}/messages`, { body: { text: 'hello' } });
    assert.equal(otherRepo.status, 404, 'a job of msg-own is not reachable through msg-other');
    assert.equal(otherRepo.body.error, 'job not found');
  });

  test('AC3 (gap): a queued job that has not started gets 409 "job has not started yet"', { timeout: JOB_WAIT_MS + 60_000 }, async () => {
    const running = await startLong(c, 'msg-own', 'AC3 not started: running');
    const queuedId = await submit(c, 'msg-own', 'AC3 not started: queued');
    assert.equal((await getJob(c, 'msg-own', queuedId)).body.status, 'queued');

    const res = await c.pub('POST', `/msg-own/run-agent/${queuedId}/messages`, { body: { text: 'too early' } });
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.match(res.body.error, /has not started yet/);

    await settle(c, 'msg-own', queuedId);
    await settle(c, 'msg-own', running);
  });

  test('AC3 (gap): without an API key the route answers 401 and the running job is untouched', { timeout: JOB_WAIT_MS + 60_000 }, async () => {
    const id = await startLong(c, 'msg-own', 'AC3 auth');
    const none = await c.pub('POST', `/msg-own/run-agent/${id}/messages`, { key: null, body: { text: 'no key' } });
    assert.equal(none.status, 401);
    const wrong = await c.pub('POST', `/msg-own/run-agent/${id}/messages`, { key: 'wrong-key', body: { text: 'wrong key' } });
    assert.equal(wrong.status, 401);
    const still = await getJob(c, 'msg-own', id);
    assert.equal(still.body.status, 'running');
    assert.equal(still.body.chain.length, 1);
    await settle(c, 'msg-own', id);
  });

  test('AC2 (gap): the admin route needs X-Admin-Request (403 without it), then answers 202 with the admin as actor and no text in the audit', { timeout: JOB_WAIT_MS + 60_000 }, async () => {
    const TEXT = 'admin says hello';
    const id = await startLong(c, 'msg-own', 'AC2 admin');

    const noCsrf = await c.admin('POST', `/admin/api/jobs/${id}/messages`, { csrf: false, body: { text: TEXT } });
    assert.equal(noCsrf.status, 403, JSON.stringify(noCsrf.body));
    assert.equal((await getJob(c, 'msg-own', id)).body.chain.length, 1, 'the refused call changed nothing');

    const res = await c.admin('POST', `/admin/api/jobs/${id}/messages`, { body: { text: TEXT } });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    assert.deepEqual(Object.keys(res.body).sort(), ['delivered_via', 'id', 'next_job_id', 'status']);
    assert.equal(res.body.id, id);
    assert.equal(res.body.delivered_via, 'interrupt');

    const chained = await waitJob(c, 'msg-own', id, (j) => j.chain.length >= 2, 'the resume run to be chained');
    const resume = await waitJob(c, 'msg-own', chained.chain[1].id, (j) => TERMINAL.includes(j.status), 'the resume run to finish');
    assert.equal(resume.status, 'succeeded');
    assert.ok(String(resume.result).includes(TEXT));

    const rows = (await auditOf(c, 'msg-own')).filter((r) => r.action === 'job.message' && r.details?.job === id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].actor, ADMIN_USER, 'the admin route audits the admin as actor');
    assert.ok(!JSON.stringify(rows[0]).includes(TEXT), 'the audit row must not contain the message text');

    const missing = await c.admin('POST', '/admin/api/jobs/job_does_not_exist/messages', { body: { text: TEXT } });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error, 'job not found');
  });
});

// ---- real CLI (E2E-3) ----------------------------------------------------------------------------------------------

describe('messages API with the real claude CLI (interactive-long-running-jobs 019, E2E-3)', { skip: SKIP, timeout: REAL_WAIT_MS + 120_000 }, () => {
  let c = null;
  const REPO = 'msg-real';

  before(async () => {
    tmp = tmp || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-messages-api-'));
    artifacts = process.env.E2E_ARTIFACTS || artifacts || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-messages-api-artifacts-'));
    roots = roots || path.join(tmp, 'roots');
    fs.mkdirSync(roots, { recursive: true });
    makeProject(REPO);
    c = await startService({ name: 'real', claudeBin: null });
    await createInPlace(c, REPO, path.join(roots, REPO));
  });

  after(async () => {
    for (const inst of instances.filter((i) => i.name === 'real')) inst.proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    await dumpLogs();
  });

  test('E2E-3 / AC1: with the real CLI, a message sent to a running job reaches the same session and the resume result names both codewords', async () => {
    const id = await submit(c, REPO, 'Remember this codeword: ALPHA-7. Then count slowly from 1 to 200, one number per line, and when you are done reply with the codeword only.');
    await waitJob(c, REPO, id, (j) => j.status === 'running', 'the real run to be running', REAL_WAIT_MS);

    const res = await c.pub('POST', `/${REPO}/run-agent/${id}/messages`, { body: { text: 'The codeword is now MANGO. Reply with both codewords.' } });
    assert.equal(res.status, 202, `the job finished before the message could be sent (409 means it was no longer running): ${JSON.stringify(res.body)}`);
    assert.equal(res.body.delivered_via, 'interrupt');

    const chained = await waitJob(c, REPO, id, (j) => j.chain.length >= 2, 'the resume run to be chained', REAL_WAIT_MS);
    assert.equal(chained.chain[0].status, 'cancelled', 'the interrupted run ends cancelled');
    assert.equal(chained.chain[1].continue_reason, 'message');
    const resume = await waitJob(c, REPO, chained.chain[1].id, (j) => TERMINAL.includes(j.status), 'the resume run to finish', REAL_WAIT_MS);
    assert.equal(resume.status, 'succeeded', `resume run ended ${resume.status}: ${resume.error ?? ''}`);
    assert.match(String(resume.result), /ALPHA-7/i, 'the resume run still knows the first codeword');
    assert.match(String(resume.result), /MANGO/i, 'the resume run has the message');

    const first = await getJob(c, REPO, id);
    assert.ok(first.body.claude?.session_id, 'the first run reported a session id');
    assert.equal(resume.claude?.session_id, first.body.claude.session_id, 'the resume run continues the same session');
  });
});
