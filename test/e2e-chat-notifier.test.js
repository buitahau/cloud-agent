// Browser E2E for proactive chat notifications (orchestrator-chat task 006): E2E-1 (AC1), E2E-2 (AC3), plus gap tests for
// AC2 (timeout with an advisory request) and AC5 (exactly one message per event).
// Opt-in: E2E=1 node --test test/e2e-chat-notifier.test.js
//
// How it runs: starts service instances (child processes, temp DB/JOBS/WORKSPACE folders, never the project .env or DB)
// with EXISTING_SOURCE_ROOTS pointing at temp git folders, so the projects are in-place and need no network. The chat page
// is opened in headless Chrome over the DevTools protocol BEFORE the job starts, so the notifications must arrive live
// (the chat page polls). Needs the dashboard build (npm run build) and a real claude login (subscription usage).
//
// Knobs (env):
//   CHROME_BIN=/usr/bin/google-chrome        browser binary
//   E2E_NEEDS_INPUT_PROMPT=...               prompt that makes the agent end with NEEDS_INPUT / OPTIONS lines (default: red | blue)
//   E2E_RESUME_EXPECT=blue                   regex the resume job's result must match after the option-2 click (E2E-2)
//   E2E_TIMEOUT_PROMPT=...                   prompt that edits the tree then sleeps past the timeout (E2E-3 gap test)
//   E2E_TIMEOUT_SECONDS=20                   JOB_TIMEOUT_SECONDS of the timeout instance (E2E-3 gap test)
//   E2E_JOB_WAIT_SECONDS=300                 max wait for each job to finish
//   E2E_ARTIFACTS=<dir>                      where failure screenshots are written (default: a temp dir, kept)
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the chat notifications in headless Chrome with the real claude CLI';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
// The default also tells the agent that, after the answer, it must not ask anything else: otherwise the resume asks a
// follow-up question (a new request), which is correct notifier behaviour but not the "resolved" path E2E-2 checks (AC3).
const ASKED_PROMPT = process.env.E2E_NEEDS_INPUT_PROMPT
  || 'Do not change any file. End your final message with exactly these two lines:\nNEEDS_INPUT: Which colour should I use?\nOPTIONS: red | blue\nWhen I answer, reply in one sentence with the colour I chose and do not ask anything else.';
const TIMEOUT_PROMPT = process.env.E2E_TIMEOUT_PROMPT
  || 'Create the file e2e-timeout.txt with the text x, then run the shell command "sleep 600".';
const TIMEOUT_SECONDS = Number(process.env.E2E_TIMEOUT_SECONDS || 20);
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 300) * 1000;
const RESUME_EXPECT = new RegExp(process.env.E2E_RESUME_EXPECT || 'blue', 'i');
const API_KEY = 'e2e-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
const TEST_TIMEOUT = 420000;
const FINISHED = ['succeeded', 'failed', 'timeout'];

let tmp = '';
let artifacts = '';
let roots = '';
const services = [];
let chrome = null;
let cdp = null;
let page = null;
let base = '';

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

/** Admin request as the dashboard sends it: Basic auth, JSON, X-Admin-Request on writes. */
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

function git(cwd, ...args) {
  execFileSync('git', ['-C', cwd, '-c', 'user.email=e2e@example.invalid', '-c', 'user.name=e2e', ...args], { stdio: 'ignore' });
}

/** A clean git folder under the roots (in-place projects need one). */
function makeProject(name) {
  const dir = path.join(roots, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'README.md'), `${name}\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

/** Creates an in-place dev project through the admin API (the same call the dashboard makes). */
async function createInPlace(origin, id) {
  const created = await api(origin, 'POST', '/admin/api/repos', { id, sourcePath: makeProject(id) });
  assert.ok(created.status === 200 || created.status === 201, `create ${id} failed: ${created.status} ${JSON.stringify(created.body)}`);
}

/** Submits a prompt as a caller would (x-api-key) and returns the job id. Does not wait. */
async function startRun(origin, repoId, prompt) {
  const run = await fetch(`${origin}/${repoId}/run-agent`, {
    method: 'POST',
    headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt }),
  });
  assert.ok(run.ok, `run-agent on ${repoId} failed: ${run.status}`);
  return (await run.json()).id;
}

/** Waits until the job finished and opened an input request (asked, or advisory after a failure/timeout). */
async function waitForRequest(origin, jobId, what) {
  return until(async () => {
    const j = (await api(origin, 'GET', `/admin/api/jobs/${jobId}`)).body;
    return FINISHED.includes(j?.status) && j.input_request ? j.input_request : null;
  }, { timeout: JOB_WAIT_MS, what });
}

/**
 * Starts a service instance (temp folders, never the project .env or DB) with extra env overrides and waits until the
 * admin API answers. Returns its origin.
 */
async function startService(name, extraEnv = {}) {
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
    PORT: '0',
    ...extraEnv,
  };
  const proc = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  services.push(proc);
  let out = '';
  proc.stdout.setEncoding('utf8').on('data', (c) => { out += c; });
  proc.stderr.setEncoding('utf8').on('data', (c) => { out += c; });
  const m = await until(() => /Listening on :(\d+)/.exec(out), { timeout: 30000, what: `${name} service to listen` }).catch((err) => {
    throw new Error(`${err.message}\n${out}`);
  });
  const origin = `http://127.0.0.1:${m[1]}`;
  await until(async () => (await api(origin, 'GET', '/admin/api/summary')).status === 200, { timeout: 30000, what: `${name} admin API to answer` });
  return origin;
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

/** Wraps a test body: on failure, saves a screenshot and adds its path to the error. */
function withShot(name, fn) {
  return async () => {
    try {
      await fn();
    } catch (err) {
      const file = path.join(artifacts, `${name.replace(/[^a-z0-9]+/gi, '-').slice(0, 80)}.png`);
      try {
        if (page) {
          const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
          fs.writeFileSync(file, Buffer.from(data, 'base64'));
          err.message += `\nScreenshot: ${file}`;
        }
      } catch { /* no screenshot */ }
      throw err;
    }
  };
}

/** Opens the chat page in a fresh tab; resolves when the composer and the history are there. */
async function openChat(origin) {
  page = await newPage();
  await page.goto(`${origin}/admin/chat`);
  await until(() => page.eval(`document.querySelector('[data-testid="chat-input"]') !== null`), { what: 'chat composer' });
  await until(() => page.eval(`document.querySelector('[data-testid="chat-loading"]') === null`), { what: 'chat history to load' });
  return page;
}

/** innerText of every message with the given role (user / assistant / system). */
async function messagesOf(p, role) {
  return p.eval(`[...document.querySelectorAll('[data-testid="chat-message-${role}"]')].map((e) => e.innerText)`);
}

/** Clicks a button by its test id (React handles the element's click event). */
async function clickTestId(p, testid) {
  await until(() => p.eval(`document.querySelector('[data-testid="${testid}"]') !== null`), { what: `${testid} to render` });
  await p.eval(`document.querySelector('[data-testid="${testid}"]').click()`);
}

/** Waits for a system message that contains every given fragment (the notifier posts as role system). */
async function waitForSystem(p, fragments, { timeout = 30000, what }) {
  return until(async () => (await messagesOf(p, 'system')).find((t) => fragments.every((f) => t.includes(f))) ?? null,
    { timeout, what: what ?? `system message with ${fragments.join(' + ')}` });
}

// ---- suite --------------------------------------------------------------------------------------------------------

describe('proactive chat notifications in headless Chrome (orchestrator-chat 006)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-chat-notifier-'));
    roots = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-chat-notifier-roots-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-chat-notifier-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
    base = await startService('instance');
    await launchChrome();
  });

  after(() => {
    try { cdp?.ws.close(); } catch { /* ignore */ }
    chrome?.kill();
    for (const proc of services) proc.kill('SIGTERM');
    console.log(`E2E artifacts: ${artifacts}`);
  });

  test('E2E-1 / AC1, AC5: with the chat open, a job that asks for input posts "#N <project> needs your answer" with a request card, exactly once',
    { timeout: TEST_TIMEOUT }, withShot('E2E-1', async () => {
      await createInPlace(base, 'chat-notify-ask');
      const p = await openChat(base);
      const jobId = await startRun(base, 'chat-notify-ask', ASKED_PROMPT);
      const req = await waitForRequest(base, jobId, `job ${jobId} to ask for input`);
      assert.ok(Array.isArray(req.options) && req.options.length === 2, `the request has two options, got ${JSON.stringify(req.options)}`);

      const text = await waitForSystem(p, [`#${req.id} chat-notify-ask needs your answer`, 'Which colour should I use'],
        { timeout: JOB_WAIT_MS, what: `"#${req.id} needs your answer" notification` });
      assert.match(text, /notifier/, 'the notification is authored by the notifier');
      await until(() => p.eval(`document.querySelector('[data-testid="request-card-${req.id}"]') !== null`), { what: `request card #${req.id}` });
      assert.equal(await p.eval(`document.querySelector('[data-testid="request-option-${req.id}-1"]') !== null`), true, 'option 1 button');
      assert.equal(await p.eval(`document.querySelector('[data-testid="request-option-${req.id}-2"]') !== null`), true, 'option 2 button');

      const count = (await messagesOf(p, 'system')).filter((t) => t.includes(`#${req.id} chat-notify-ask needs your answer`)).length;
      assert.equal(count, 1, 'exactly one needs-your-answer notification for this request');
    }));

  test('E2E-2 / AC3, AC5: answering the notified request from its card makes the resume succeed, then "#N resolved (job X)" appears once',
    { timeout: TEST_TIMEOUT }, withShot('E2E-2', async () => {
      await createInPlace(base, 'chat-notify-resolve');
      const p = await openChat(base);
      const jobId = await startRun(base, 'chat-notify-resolve', ASKED_PROMPT);
      const req = await waitForRequest(base, jobId, `job ${jobId} to ask for input`);
      await waitForSystem(p, [`#${req.id} chat-notify-resolve needs your answer`], { timeout: JOB_WAIT_MS, what: 'the needs-your-answer notification' });
      await until(() => p.eval(`document.querySelector('[data-testid="request-option-${req.id}-2"]') !== null`), { what: 'option 2 button' });
      await clickTestId(p, `request-option-${req.id}-2`);

      const reply = await until(async () => (await messagesOf(p, 'assistant')).find((t) => t.includes(`#${req.id} answered; resume job`)),
        { timeout: 30000, what: `#${req.id} answered reply` });
      const resumeId = /resume job (\S+) queued/.exec(reply)?.[1];
      assert.ok(resumeId, `the reply names the resume job: ${reply}`);

      await waitForSystem(p, [`#${req.id} resolved (job ${resumeId})`], { timeout: JOB_WAIT_MS, what: `"#${req.id} resolved" notification` });
      const resume = (await api(base, 'GET', `/admin/api/jobs/${resumeId}`)).body;
      assert.equal(resume.status, 'succeeded', `resume job status=${resume.status} error=${resume.error}`);
      assert.equal(resume.resume_of, jobId, 'the resume job points back at the asking job');
      assert.match(resume.result ?? '', RESUME_EXPECT, `resume result: ${resume.result}`);

      const resolved = (await messagesOf(p, 'system')).filter((t) => t.includes(`#${req.id} resolved`));
      assert.equal(resolved.length, 1, 'exactly one "resolved" notification for this request');
      assert.equal((await messagesOf(p, 'system')).filter((t) => t.includes(`#${req.id} chat-notify-resolve needs your answer`)).length, 1,
        'the needs-your-answer notification is not repeated');
    }));

  test('E2E-3 / AC2 (gap): a job that times out posts "#N <project> timed out: … (resume possible)" with its request card',
    { timeout: TEST_TIMEOUT }, withShot('E2E-3', async () => {
      // A second instance with a short JOB_TIMEOUT_SECONDS; the main instance keeps the default timeout.
      const timeoutBase = await startService('timeout-instance', { JOB_TIMEOUT_SECONDS: String(TIMEOUT_SECONDS) });
      await createInPlace(timeoutBase, 'chat-notify-timeout');
      const p = await openChat(timeoutBase);
      const jobId = await startRun(timeoutBase, 'chat-notify-timeout', TIMEOUT_PROMPT);
      const req = await waitForRequest(timeoutBase, jobId, `job ${jobId} to time out`);
      const job = (await api(timeoutBase, 'GET', `/admin/api/jobs/${jobId}`)).body;
      assert.equal(job.status, 'timeout', `job status=${job.status}`);

      const text = await waitForSystem(p, [`#${req.id} chat-notify-timeout timed out`, '(resume possible)'],
        { timeout: 30000, what: `"#${req.id} timed out" notification` });
      assert.match(text, /\(resume possible\)/);
      await until(() => p.eval(`document.querySelector('[data-testid="request-card-${req.id}"]') !== null`), { what: `request card #${req.id}` });
    }));
});
