// Live input stream mode (interactive-long-running-jobs 027, LIVE_INPUT_MODE=stream): E2E-1, E2E-2 plus gaps for AC1 and AC4.
// Opt-in: E2E=1 node --test test/e2e-live-input-stream.test.js
//
// How it runs: service instances (child processes, temp DB/JOBS/WORKSPACE folders, never the project .env or DB) with PORT=0.
// The fake-claude suite uses CLAUDE_BIN=test-support/fake-claude.js (no subscription): the fake folds a line that arrives
// mid-turn into the running turn ("[[fake:slow=<sec>]]" keeps the turn open), and "[[fake:linger=<sec>]]" keeps the process
// alive after its result line, with stdin already at EOF, so the message-after-result window is deterministic: the fake writes
// $FAKE_CLAUDE_RESULT_MARK right after the result line and the test waits for that file before it sends the message.
// The real-CLI variant of E2E-1 runs in its own service WITHOUT CLAUDE_BIN (the real `claude` and its login; subscription usage).
// The flows are driven over HTTP with x-api-key / Basic auth exactly like a caller would. No browser is involved.
//
// Knobs (env):
//   E2E_LIVE_INPUT_WAIT_SECONDS=60       max wait for each fake-claude job step
//   E2E_LIVE_INPUT_REAL_WAIT_SECONDS=600 max wait for each real-CLI job step
//   E2E_ARTIFACTS=<dir>                  where the service logs are written (default: a temp dir, kept)
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the live input stream flows';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAKE_CLAUDE = path.join(ROOT, 'test-support', 'fake-claude.js');
const JOB_WAIT_MS = Number(process.env.E2E_LIVE_INPUT_WAIT_SECONDS || 60) * 1000;
const REAL_WAIT_MS = Number(process.env.E2E_LIVE_INPUT_REAL_WAIT_SECONDS || 600) * 1000;
const API_KEY = 'e2e-api-key-live-input-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-admin-password-live-input-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
const TERMINAL = ['succeeded', 'failed', 'timeout', 'cancelled'];

let tmp = '';
let artifacts = '';
let roots = '';
/** @type {Array<{ proc: import('node:child_process').ChildProcess, log: () => string, name: string }>} */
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
    const res = await fetch(base + apiPath, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body: json ?? text };
  }
  return {
    base,
    /** Public API as an API client (x-api-key). */
    pub(method, apiPath, { body } = {}) {
      return call(method, apiPath, { 'x-api-key': API_KEY }, body);
    },
    /** Admin API (Basic auth, X-Admin-Request on writes). */
    admin(method, apiPath, { body } = {}) {
      return call(method, apiPath, { Authorization: BASIC, 'X-Admin-Request': '1' }, body);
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
async function startService({ name, claudeBin = FAKE_CLAUDE, liveInputMode, extraEnv = {} }) {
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
    ...extraEnv,
  };
  if (claudeBin) env.CLAUDE_BIN = claudeBin;
  if (liveInputMode !== undefined) env.LIVE_INPUT_MODE = liveInputMode;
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

/** The audit rows of a repo (newest first), as the admin API returns them. */
async function auditOf(c, repo) {
  const res = await c.admin('GET', `/admin/api/audit?repo=${repo}&limit=200`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.entries;
}

/** Cancels the job if it is still open, then waits until every run of its chain has finished. Keeps tests independent. */
async function settle(c, repo, id) {
  const cur = await getJob(c, repo, id);
  if (cur.status === 200 && !TERMINAL.includes(cur.body.status)) await c.pub('POST', `/${repo}/run-agent/${id}/cancel`);
  await waitJob(c, repo, id, (j) => j.chain.every((r) => TERMINAL.includes(r.status)), 'the chain to finish');
}

async function dumpLogs() {
  fs.mkdirSync(artifacts, { recursive: true });
  for (const inst of instances) fs.writeFileSync(path.join(artifacts, `live-input-stream-${inst.name}.log`), inst.log());
}

// ---- suite (fake claude, no subscription) -------------------------------------------------------------------------

describe('live input stream mode (interactive-long-running-jobs 027, fake claude)', { skip: SKIP, timeout: JOB_WAIT_MS * 4 }, () => {
  const REPO = 'live-stream';
  const REPO_INTERRUPT = 'live-interrupt';
  let stream = null;
  let interrupt = null;
  let record = '';
  let mark = '';

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-live-input-stream-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-live-input-stream-artifacts-'));
    roots = path.join(tmp, 'roots');
    fs.mkdirSync(roots);
    record = path.join(tmp, 'fake-record.jsonl');
    mark = path.join(tmp, 'result.mark');
    makeProject(REPO);
    makeProject(REPO_INTERRUPT);
    stream = await startService({ name: 'stream', liveInputMode: 'stream', extraEnv: { FAKE_CLAUDE_RECORD: record, FAKE_CLAUDE_RESULT_MARK: mark } });
    await createInPlace(stream, REPO, path.join(roots, REPO));
    interrupt = await startService({ name: 'interrupt', extraEnv: { FAKE_CLAUDE_RECORD: record } });
    await createInPlace(interrupt, REPO_INTERRUPT, path.join(roots, REPO_INTERRUPT));
  });

  after(async () => {
    for (const inst of instances) inst.proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    await dumpLogs();
    console.log(`E2E artifacts: ${artifacts}`);
  });

  test('E2E-1 / AC2: a message sent mid-run is written to the same run (delivered_via stream, job stays running, one run in the chain)', { timeout: JOB_WAIT_MS + 60_000 }, async () => {
    const id = await submit(stream, REPO, '[[fake:slow=8]] FIRST-ALPHA start the work.');
    await waitJob(stream, REPO, id, (j) => j.status === 'running' && j.claude?.session_id, 'the run to start');

    const res = await stream.pub('POST', `/${REPO}/run-agent/${id}/messages`, { body: { text: 'SECOND-MANGO also include this.' } });
    assert.equal(res.status, 202, `the job finished before the message could be sent (409 means it was no longer running): ${JSON.stringify(res.body)}`);
    assert.equal(res.body.delivered_via, 'stream');
    assert.equal(res.body.next_job_id, null, 'no new run is created');
    assert.equal(res.body.status, 'running', 'the job stays running');

    const done = await waitJob(stream, REPO, id, (j) => TERMINAL.includes(j.status), 'the run to finish');
    assert.equal(done.status, 'succeeded', `run ended ${done.status}: ${done.error ?? ''}`);
    assert.equal(done.chain.length, 1, 'the message did not start a second run');
    assert.ok(String(done.result).includes('FIRST-ALPHA'), `the result keeps the prompt: ${done.result}`);
    assert.ok(String(done.result).includes('SECOND-MANGO'), `the same run's result reflects the message: ${done.result}`);

    const rows = (await auditOf(stream, REPO)).filter((r) => r.action === 'job.message' && r.details?.job === id);
    assert.equal(rows.length, 1, 'one job.message audit row for the job');
    assert.equal(rows[0].details.next_job, null);
    assert.ok(!JSON.stringify(rows[0]).includes('SECOND-MANGO'), 'the audit row must not contain the message text');
  });

  test('E2E-2 / AC3: a message sent after the result line (stdin already closed) falls back to a chain run with continue_reason message', { timeout: JOB_WAIT_MS * 2 + 60_000 }, async () => {
    fs.rmSync(mark, { force: true });
    const id = await submit(stream, REPO, '[[fake:linger=8]] LATE-ALPHA finish first.');
    // The fake writes the mark right after its result line; the service then closes stdin (EOF) and waits for the exit.
    await until(() => fs.existsSync(mark), { timeout: JOB_WAIT_MS, what: 'the result line of the run' });

    const res = await stream.pub('POST', `/${REPO}/run-agent/${id}/messages`, { body: { text: 'LATE-OMEGA sent as the run finished.' } });
    assert.equal(res.status, 202, `the message must not be lost: ${res.status} ${JSON.stringify(res.body)}`);
    assert.equal(res.body.delivered_via, 'interrupt', 'stdin was closed, so the interrupt/resume path takes the message');

    const chained = await waitJob(stream, REPO, id, (j) => j.chain.length >= 2, 'the resume run to be chained');
    assert.equal(chained.chain[0].id, id);
    assert.equal(chained.chain[1].continue_reason, 'message');
    if (res.body.next_job_id) assert.equal(res.body.next_job_id, chained.chain[1].id, 'next_job_id is the resume run');

    const resume = await waitJob(stream, REPO, chained.chain[1].id, (j) => TERMINAL.includes(j.status), 'the resume run to finish');
    assert.equal(resume.status, 'succeeded', `resume run ended ${resume.status}: ${resume.error ?? ''}`);
    assert.ok(String(resume.result).includes('LATE-OMEGA'), `the resume run carries the message: ${resume.result}`);
    await settle(stream, REPO, id);
  });

  test('AC1 (gap): with LIVE_INPUT_MODE=stream the run gets --input-format stream-json and the prompt on stdin; the default interrupt mode does not', { timeout: JOB_WAIT_MS + 60_000 }, async () => {
    const id = await submit(stream, REPO, 'SHAPE-CHECK prompt text.');
    await waitJob(stream, REPO, id, (j) => TERMINAL.includes(j.status), 'the run to finish');
    const records = fs.readFileSync(record, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const streamRec = records.filter((r) => String(r.stdin).includes('SHAPE-CHECK')).at(-1);
    assert.ok(streamRec, 'the fake recorded the run');
    const i = streamRec.argv.indexOf('--input-format');
    assert.ok(i >= 0 && streamRec.argv[i + 1] === 'stream-json', `stream mode passes --input-format stream-json: ${streamRec.argv.join(' ')}`);
    assert.equal(streamRec.stdin, 'SHAPE-CHECK prompt text.', 'the first NDJSON user line carries the prompt');

    const idI = await submit(interrupt, REPO_INTERRUPT, 'DEFAULT-CHECK prompt text.');
    await waitJob(interrupt, REPO_INTERRUPT, idI, (j) => TERMINAL.includes(j.status), 'the default run to finish');
    const records2 = fs.readFileSync(record, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const defRec = records2.filter((r) => String(r.stdin).includes('DEFAULT-CHECK')).at(-1);
    assert.ok(defRec, 'the fake recorded the default run');
    assert.ok(!defRec.argv.includes('--input-format'), `interrupt mode keeps the default argv: ${defRec.argv.join(' ')}`);
  });

  test('AC1 (gap): cancelling a stream-mode run ends it at once (stdin is closed on cancel, the 120 s turn is not waited for)', { timeout: JOB_WAIT_MS + 60_000 }, async () => {
    const id = await submit(stream, REPO, '[[fake:slow=120]] CANCEL-ME start.');
    await waitJob(stream, REPO, id, (j) => j.status === 'running' && j.claude?.session_id, 'the run to start');
    const started = Date.now();
    const cancel = await stream.pub('POST', `/${REPO}/run-agent/${id}/cancel`);
    assert.equal(cancel.status, 202, JSON.stringify(cancel.body));
    const done = await waitJob(stream, REPO, id, (j) => TERMINAL.includes(j.status), 'the cancelled run to finish', 60_000);
    assert.equal(done.status, 'cancelled');
    assert.ok(Date.now() - started < 60_000, 'the run ended well before its 120 s turn');
    await settle(stream, REPO, id);
  });

  test('AC4 (gap): LIVE_INPUT_MODE with an unknown value stops the service at startup with a problem line', async () => {
    const dir = path.join(tmp, 'bad-mode');
    fs.mkdirSync(dir, { recursive: true });
    const env = {
      PATH: process.env.PATH, HOME: process.env.HOME, MASTER_KEY: crypto.randomBytes(32).toString('base64'), API_KEY,
      ADMIN_USER, ADMIN_PASSWORD: ADMIN_PASS, DB_FILE: path.join(dir, 'db.sqlite'), JOBS_FILE: path.join(dir, 'jobs.jsonl'),
      WORKSPACE_ROOT: path.join(dir, 'ws'), PORT: '0', LIVE_INPUT_MODE: 'bogus',
    };
    const proc = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    proc.stdout.setEncoding('utf8').on('data', (c) => { out += c; });
    proc.stderr.setEncoding('utf8').on('data', (c) => { out += c; });
    const code = await new Promise((resolve) => {
      const t = setTimeout(() => { proc.kill('SIGKILL'); resolve('timeout'); }, 30000);
      proc.on('exit', (c) => { clearTimeout(t); resolve(c); });
    });
    assert.notEqual(code, 'timeout', 'the service must exit, not start listening');
    assert.notEqual(code, 0, 'exit code is non-zero');
    assert.match(out, /LIVE_INPUT_MODE/, `the problem names LIVE_INPUT_MODE: ${out}`);
    assert.ok(!/Listening on/.test(out), 'it must not start listening');
  });
});

// ---- real CLI (E2E-1) ---------------------------------------------------------------------------------------------

describe('live input stream mode with the real claude CLI (interactive-long-running-jobs 027, E2E-1)', { skip: SKIP, timeout: REAL_WAIT_MS + 120_000 }, () => {
  const REPO = 'live-real';
  let c = null;

  before(async () => {
    tmp = tmp || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-live-input-stream-'));
    artifacts = process.env.E2E_ARTIFACTS || artifacts || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-live-input-stream-artifacts-'));
    roots = roots || path.join(tmp, 'roots');
    fs.mkdirSync(roots, { recursive: true });
    makeProject(REPO);
    c = await startService({ name: 'real', claudeBin: null, liveInputMode: 'stream' });
    await createInPlace(c, REPO, path.join(roots, REPO));
  });

  after(async () => {
    for (const inst of instances.filter((i) => i.name === 'real')) inst.proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    await dumpLogs();
  });

  test('E2E-1 (real CLI) / AC2: with the real CLI a message sent mid-run is delivered as stream input to the same run and the result names both codewords', async () => {
    const id = await submit(c, REPO, 'Remember this codeword: ALPHA-7. Then count slowly from 1 to 200, one number per line, and when you are done reply with the codeword only.');
    await waitJob(c, REPO, id, (j) => j.status === 'running' && j.claude?.session_id, 'the real run to be running', REAL_WAIT_MS);

    const res = await c.pub('POST', `/${REPO}/run-agent/${id}/messages`, { body: { text: 'The codeword is now MANGO. Reply with both codewords.' } });
    assert.equal(res.status, 202, `the job finished before the message could be sent (409 means it was no longer running): ${JSON.stringify(res.body)}`);
    assert.equal(res.body.delivered_via, 'stream');
    assert.equal(res.body.next_job_id, null);

    const done = await waitJob(c, REPO, id, (j) => TERMINAL.includes(j.status), 'the real run to finish', REAL_WAIT_MS);
    assert.equal(done.status, 'succeeded', `run ended ${done.status}: ${done.error ?? ''}`);
    assert.equal(done.chain.length, 1, 'one run in the chain');
    assert.match(String(done.result), /ALPHA-7/i, 'the run still knows the first codeword');
    assert.match(String(done.result), /MANGO/i, 'the run received the message');
  });
});
