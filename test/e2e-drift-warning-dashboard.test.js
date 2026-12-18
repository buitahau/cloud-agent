// Browser E2E for the git drift warning before a resume (interactive-long-running-jobs 026, E2E-20 plus gap tests).
// Opt-in: E2E=1 node --test test/e2e-drift-warning-dashboard.test.js
//
// How it runs: one service instance (child process, temp DB/JOBS/WORKSPACE folders, never the project .env or DB) on
// E2E_DRIFT_PORT (default 3921) with ALLOW_LOCAL_REPOS=true and CLAUDE_BIN=test-support/fake-claude.js. The clone sources are
// local bare repos from test-support/gitFixture.js. A "push" is a commit to the bare origin while the asked job waits.
// The dashboard (/admin/) is driven in headless Chrome over the DevTools protocol. Needs the dashboard build (npm run build).
//
// Knobs (env):
//   CHROME_BIN=/usr/bin/google-chrome        browser binary
//   E2E_DRIFT_PORT=3921                      port of the service instance
//   E2E_JOB_WAIT_SECONDS=90                  max wait for a fake-claude run to reach its state
//   E2E_ARTIFACTS=<dir>                      where failure screenshots are written (default: a temp dir, kept)
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGitFixture } from '../test-support/gitFixture.js';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the browser flows';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const FAKE_CLAUDE = path.join(ROOT, 'test-support', 'fake-claude.js');
const PORT = Number(process.env.E2E_DRIFT_PORT || 3921);
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 90) * 1000;
const ASKED_PROMPT = '[[fake:needs_input]]';
const API_KEY = 'e2e-drift-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-drift-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
const PANEL = '[data-testid="attention-panel"]';
const OPTIONS_GROUP = '[role="group"][aria-label="Answer options"]';
const MODAL = '.ant-modal';

let tmp = '';
let artifacts = '';
let base = '';
let chrome = null;
let cdp = null;
let page = null;
const services = [];
const fixtures = [];

// ---- generic helpers ----------------------------------------------------------------------------------------------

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

const q = (v) => JSON.stringify(v);

async function api(origin, method, apiPath, body) {
  const res = await fetch(origin + apiPath, {
    method,
    headers: { Authorization: BASIC, 'X-Admin-Request': '1', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: json ?? text };
}

/** git in a folder, stdout trimmed. */
function gitOut(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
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
    PORT: String(PORT),
    ALLOW_LOCAL_REPOS: 'true', // clone sources are local bare repos
    CLAUDE_BIN: FAKE_CLAUDE,
  };
  const proc = spawn(process.execPath, ['src/index.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });
  const origin = `http://127.0.0.1:${PORT}`;
  services.push({ proc });
  await until(async () => (await fetch(`${origin}/admin/api/summary`, { headers: { Authorization: BASIC } })).ok,
    { timeout: 30000, what: `service to answer on ${origin}` }).catch((err) => {
    throw new Error(`${err.message}\n${log}`);
  });
  return origin;
}

/** Creates a clone project from a local bare origin through the admin API (the same call the dashboard makes). */
async function createClone(origin, id, fx) {
  const res = await api(origin, 'POST', '/admin/api/repos', { id, url: fx.originUrl, defaultBranch: 'main' });
  assert.equal(res.status, 201, JSON.stringify(res.body));
}

/** Waits until a job has finished (succeeded, failed or timeout) and returns its admin view. */
async function finishedJob(origin, jobId, what) {
  return until(async () => {
    const j = (await api(origin, 'GET', `/admin/api/jobs/${jobId}`)).body;
    return ['succeeded', 'failed', 'timeout'].includes(j?.status) ? j : null;
  }, { timeout: JOB_WAIT_MS, what });
}

/**
 * Submits a prompt as a caller would (x-api-key) and waits until the job finished with an open input request.
 * Returns the admin view of the job.
 */
async function askJob(origin, repoId) {
  const run = await fetch(`${origin}/${repoId}/run-agent`, {
    method: 'POST',
    headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: ASKED_PROMPT }),
  });
  assert.ok(run.ok, `run-agent on ${repoId} failed: ${run.status}`);
  const { id } = await run.json();
  await until(async () => {
    const j = (await api(origin, 'GET', `/admin/api/jobs/${id}`)).body;
    return ['succeeded', 'failed', 'timeout'].includes(j?.status) && j.input_request ? j : null;
  }, { timeout: JOB_WAIT_MS, what: `job ${id} on ${repoId} to ask` });
  return (await api(origin, 'GET', `/admin/api/jobs/${id}`)).body;
}

/** A clone project whose asked job is waiting: the clone sits on origin main at the time of the ask. */
async function setupAsked(id) {
  const fx = createGitFixture();
  fixtures.push(fx);
  await createClone(base, id, fx);
  const job = await askJob(base, id);
  const ws = path.join(tmp, 'instance', 'ws', id);
  const baseline = fx.head('main');
  assert.equal(job.input_request.state, 'open', JSON.stringify(job.input_request));
  assert.ok(fs.existsSync(ws), `clone workspace ${ws} must exist after the asked run`);
  assert.equal(gitOut(ws, 'rev-parse', 'HEAD'), baseline, 'the clone must start on origin main');
  return { fx, job, jobId: job.id, ws, baseline };
}

/** Answers the request through the public API (option 1 based), as a caller does. */
async function answerApi(origin, repoId, requestId, option) {
  const res = await fetch(`${origin}/${repoId}/requests/${requestId}/answer`, {
    method: 'POST',
    headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ option }),
  });
  assert.ok(res.status === 200 || res.status === 202, `answer failed: ${res.status}`);
}

/** Waits until the asked job names its resume job. */
async function resumeOf(origin, jobId) {
  return until(async () => {
    const j = (await api(origin, 'GET', `/admin/api/jobs/${jobId}`)).body;
    return j.resumed_by ? j.resumed_by : null;
  }, { what: `job ${jobId} to name its resume job` });
}

// ---- Chrome over the DevTools protocol ----------------------------------------------------------------------------

class Cdp {
  #id = 0;
  #pending = new Map();
  constructor(ws) {
    this.ws = ws;
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (!m.id || !this.#pending.has(m.id)) return;
      const p = this.#pending.get(m.id);
      this.#pending.delete(m.id);
      if (m.error) p.reject(new Error(`${m.error.message}`));
      else p.resolve(m.result);
    };
  }
  send(method, params = {}, sessionId) {
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
}

async function launchChrome() {
  const profile = path.join(tmp, 'chrome-profile');
  chrome = spawn(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  const portFile = path.join(profile, 'DevToolsActivePort');
  const [port, wsPath] = await until(() => (fs.existsSync(portFile) ? fs.readFileSync(portFile, 'utf8').trim().split('\n') : null),
    { timeout: 30000, what: 'Chrome DevTools port' });
  const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('could not open the Chrome DevTools websocket'));
  });
  cdp = new Cdp(ws);
}

async function newPage() {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => cdp.send(method, params, sessionId);
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Network.setExtraHTTPHeaders', { headers: { Authorization: BASIC, 'X-Admin-Request': '1' } });
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  return {
    send,
    goto: (url) => send('Page.navigate', { url }),
    async eval(expr) {
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    },
  };
}

async function bodyText(p) {
  return p.eval('document.body.innerText');
}

/** Text of the first element matching the selector, or null. */
async function textOf(p, selector) {
  return p.eval(`(() => { const e = document.querySelector(${q(selector)}); return e ? e.textContent.trim() : null; })()`);
}

async function exists(p, selector) {
  return p.eval(`document.querySelector(${q(selector)}) !== null`);
}

/** Clicks the button with this exact text inside the scope (a selector). Waits until it exists and is enabled. */
async function clickIn(p, scope, name) {
  await until(() => p.eval(`(() => {
    const root = document.querySelector(${q(scope)});
    const b = root && [...root.querySelectorAll('button')].find((x) => x.textContent.trim() === ${q(name)});
    if (!b || b.disabled) return false;
    b.click();
    return true;
  })()`), { what: `button "${name}" in ${scope}` });
}

/** Wraps a test body: on failure, saves a screenshot and adds its path to the error. */
function withShot(name, fn) {
  return async () => {
    try {
      await fn();
    } catch (err) {
      const file = path.join(artifacts, `${name.replace(/[^a-z0-9]+/gi, '-').slice(0, 80)}.png`);
      try {
        const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(file, Buffer.from(data, 'base64'));
        err.message += `\nScreenshot: ${file}`;
      } catch { /* no screenshot */ }
      throw err;
    }
  };
}

// ---- suite --------------------------------------------------------------------------------------------------------

describe('git drift warning before a resume in headless Chrome (interactive-long-running-jobs 026)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-drift-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-drift-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
    base = await startService();
    await launchChrome();
    page = await newPage();
  });

  after(async () => {
    try { cdp?.ws.close(); } catch { /* ignore */ }
    chrome?.kill();
    for (const s of services) s.proc.kill('SIGTERM');
    for (const fx of fixtures) fx.cleanup();
    await new Promise((r) => setTimeout(r, 300));
    console.log(`E2E artifacts: ${artifacts}`);
  });

  test('E2E-20 / AC1, AC2, AC4: admin answers a needs-input job after origin/main moved; the resume job shows the drift warning in its activity stream, the tree and HEAD stay on the old commit, and the run continues',
    { timeout: JOB_WAIT_MS * 2 + 120000 }, withShot('E2E-20', async () => {
      const id = 'drift-e20';
      const { job, jobId, ws, baseline, fx } = await setupAsked(id);
      const req = job.input_request;
      const pushed = fx.commit('main', 'pushed-while-waiting.txt', 'pushed while the job waited\n', 'Push while the job waits');
      assert.notEqual(pushed, baseline);

      // The admin answers in the dashboard: option 1 ("yes") through the confirmation.
      await page.goto(`${base}/admin/jobs/${jobId}`);
      await until(() => exists(page, PANEL), { what: 'attention panel' });
      await clickIn(page, OPTIONS_GROUP, req.options[0]);
      await until(() => exists(page, '[data-testid="send-confirm"]'), { what: 'send confirmation' });
      await clickIn(page, MODAL, 'Send');

      const resumeId = await resumeOf(base, jobId);
      const resumeJob = await finishedJob(base, resumeId, `resume job ${resumeId} to finish`);
      // AC4 prerequisite: the run continues and is a resume of the asked job.
      assert.equal(resumeJob.status, 'succeeded', `status=${resumeJob.status} error=${resumeJob.error}`);
      assert.equal(resumeJob.resume_of, jobId);
      assert.equal(resumeJob.session_id, job.session_id, 'the resume must keep the session');

      // AC1: the log line, in the job's own words.
      const expectLog = `[git] warning: origin/main moved from ${baseline.slice(0, 7)} to ${pushed.slice(0, 7)} (1 commits) since this task started; continuing on the session's tree`;
      assert.ok(resumeJob.log.includes(expectLog), `log lacks drift line:\n${resumeJob.log.join('\n')}`);

      // AC2: the working tree, index and HEAD are unchanged; only the remote-tracking ref moved.
      assert.equal(gitOut(ws, 'rev-parse', 'HEAD'), baseline, 'HEAD must not move');
      assert.equal(fs.existsSync(path.join(ws, 'pushed-while-waiting.txt')), false, 'the pushed file must not be checked out');
      assert.equal(gitOut(ws, 'status', '--porcelain'), '', 'the index and tree must stay clean');
      assert.equal(gitOut(ws, 'rev-parse', 'origin/main'), pushed, 'the fetch must update origin/main only');

      // AC4: the resume job page renders the warning as a yellow notice in the Activity stream.
      await page.goto(`${base}/admin/jobs/${resumeId}`);
      await until(() => exists(page, '[data-testid="resumed-from"]'), { what: '"Resumed from" link' });
      const warn = await until(() => textOf(page, '[data-testid="event-warning"]'), { what: 'drift warning in the activity stream' });
      assert.match(warn, new RegExp(`origin/main moved from ${baseline.slice(0, 7)} to ${pushed.slice(0, 7)} \\(1 commits\\) since this task started; continuing on the session's tree`), warn);
      assert.equal(await exists(page, '[data-testid="event-warning"] .ant-alert-warning'), true, 'the warning must be a yellow (warning) notice');
    }));

  test('AC1 (gap, not in the E2E scenarios): a resume while origin/main has not moved shows no drift warning',
    { timeout: JOB_WAIT_MS * 2 + 120000 }, withShot('AC1-gap-unchanged', async () => {
      const id = 'drift-gap-same';
      const { job, jobId, ws, baseline } = await setupAsked(id);
      await answerApi(base, id, job.input_request.id, 1);
      const resumeId = await resumeOf(base, jobId);
      const resumeJob = await finishedJob(base, resumeId, `resume job ${resumeId} to finish`);
      assert.equal(resumeJob.status, 'succeeded', `status=${resumeJob.status} error=${resumeJob.error}`);
      assert.equal(resumeJob.log.some((l) => l.includes('moved from')), false, 'no drift line may be logged');
      assert.equal(gitOut(ws, 'rev-parse', 'HEAD'), baseline);

      await page.goto(`${base}/admin/jobs/${resumeId}`);
      await until(() => exists(page, '[data-testid="resumed-from"]'), { what: '"Resumed from" link' });
      await until(() => exists(page, '[data-testid="events-count"]'), { what: 'activity tab' });
      assert.equal(await exists(page, '[data-testid="event-warning"]'), false, 'no warning notice may be shown');
    }));

  test('AC3 (gap, not in the E2E scenarios): when origin cannot be fetched the resume logs "could not check origin/main" and still runs',
    { timeout: JOB_WAIT_MS * 2 + 120000 }, withShot('AC3-gap-fetch-fails', async () => {
      const id = 'drift-gap-fetch';
      const { job, jobId, ws, baseline, fx } = await setupAsked(id);
      const away = `${fx.originUrl}.away`;
      fs.renameSync(fx.originUrl, away);
      try {
        await answerApi(base, id, job.input_request.id, 1);
        const resumeId = await resumeOf(base, jobId);
        const resumeJob = await finishedJob(base, resumeId, `resume job ${resumeId} to finish`);
        assert.equal(resumeJob.status, 'succeeded', `status=${resumeJob.status} error=${resumeJob.error}`);
        assert.ok(resumeJob.log.some((l) => l.includes('[git] warning: could not check origin/main:')),
          `log lacks the fetch warning:\n${resumeJob.log.join('\n')}`);
        assert.equal(resumeJob.log.some((l) => l.includes('moved from')), false, 'no drift line may be logged');
        assert.equal(gitOut(ws, 'rev-parse', 'HEAD'), baseline, 'HEAD must not move');
      } finally {
        fs.renameSync(away, fx.originUrl);
      }
    }));
});
