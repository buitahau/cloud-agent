// Browser E2E for `/run` and the confirmable action cards in the orchestrator chat (orchestrator-chat task 005, E2E-1..4
// plus gaps). Opt-in: E2E=1 node --test test/e2e-chat-run-and-actions.test.js
//
// How it runs: starts one service instance (child process, temp DB/JOBS/WORKSPACE folders, never the project .env or DB)
// with EXISTING_SOURCE_ROOTS pointing at temp git folders, so the projects are in-place and need no network. Each test
// makes its own projects through the admin API, sends commands from /admin/chat in headless Chrome over the DevTools
// protocol, and uses the real claude CLI (subscription usage) for the jobs it starts. Needs the dashboard build
// (npm run build) and a real claude login.
//
// Knobs (env):
//   CHROME_BIN=/usr/bin/google-chrome        browser binary
//   E2E_NEEDS_INPUT_PROMPT=...               prompt that makes the agent end with NEEDS_INPUT / OPTIONS lines (default: red | blue)
//   E2E_RUN_PROMPT=...                       prompt of the /run jobs (default: a harmless one-word reply, no file changes)
//   E2E_JOB_WAIT_SECONDS=300                 max wait for each asking job to finish
//   E2E_ARTIFACTS=<dir>                      where failure screenshots are written (default: a temp dir, kept)
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the chat /run and action card flows in headless Chrome with the real claude CLI';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const ASKED_PROMPT = process.env.E2E_NEEDS_INPUT_PROMPT
  || 'Do not change any file. End your final message with exactly these two lines:\nNEEDS_INPUT: Which colour should I use?\nOPTIONS: red | blue';
const RUN_PROMPT = process.env.E2E_RUN_PROMPT || 'Do not change any file. Reply with the single word OK.';
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 300) * 1000;
const API_KEY = 'e2e-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
const TEST_TIMEOUT = 420000;
const SHORT_TIMEOUT = 180000;

let tmp = '';
let artifacts = '';
let roots = '';
const services = [];
let chrome = null;
let cdp = null;
let page = null;
let base = '';
let log = '';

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

/** Creates an in-place project of the given type through the admin API (the same call the dashboard makes). */
async function createInPlace(origin, id, projectType = 'dev') {
  const created = await api(origin, 'POST', '/admin/api/repos', { id, sourcePath: makeProject(id), projectType });
  assert.ok(created.status === 200 || created.status === 201, `create ${id} failed: ${created.status} ${JSON.stringify(created.body)}`);
}

/** Job list of one project (admin API). */
async function jobsOf(origin, repoId) {
  return (await api(origin, 'GET', `/admin/api/jobs?repo=${encodeURIComponent(repoId)}`)).body.jobs ?? [];
}

/**
 * Submits the asking prompt as a caller would (x-api-key) and waits until the job finished with an input request.
 * Returns the request (id, options, ...) that the job opened.
 */
async function askProject(origin, repoId) {
  const run = await fetch(`${origin}/${repoId}/run-agent`, {
    method: 'POST',
    headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: ASKED_PROMPT }),
  });
  assert.ok(run.ok, `run-agent on ${repoId} failed: ${run.status}`);
  const { id } = await run.json();
  const job = await until(async () => {
    const j = (await api(origin, 'GET', `/admin/api/jobs/${id}`)).body;
    return ['succeeded', 'failed', 'timeout'].includes(j?.status) && j.input_request ? j : null;
  }, { timeout: JOB_WAIT_MS, what: `job ${id} on ${repoId} to finish with an input request` });
  return job.input_request;
}

/** Starts the service instance (temp folders, never the project .env or DB) and waits until the admin API answers. */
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
    PORT: '0',
  };
  const proc = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  services.push(proc);
  proc.stdout.setEncoding('utf8').on('data', (c) => { log += c; });
  proc.stderr.setEncoding('utf8').on('data', (c) => { log += c; });
  const m = await until(() => /Listening on :(\d+)/.exec(log), { timeout: 30000, what: 'service to listen' }).catch((err) => {
    throw new Error(`${err.message}\n${log}`);
  });
  const origin = `http://127.0.0.1:${m[1]}`;
  await until(async () => (await api(origin, 'GET', '/admin/api/summary')).status === 200, { timeout: 30000, what: 'admin API to answer' });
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

/** Types into the composer with real key events, then sends with Enter. */
async function sendChat(p, value) {
  // Enter is ignored while the previous send is in flight, and its reply can show before that send returns.
  await until(() => p.eval(`document.querySelector('[data-testid="chat-send"]:not(.ant-btn-loading)') !== null`), { what: 'composer idle' });
  await until(() => p.eval(`(() => { const el = document.querySelector('[data-testid="chat-input"]'); if (!el) return false; el.focus(); return true; })()`),
    { what: 'chat composer focus' });
  await p.send('Input.insertText', { text: value });
  await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
}

/** innerText of every message with the given role (user / assistant / system). */
async function messagesOf(p, role) {
  return p.eval(`[...document.querySelectorAll('[data-testid="chat-message-${role}"]')].map((e) => e.innerText)`);
}

/** Sends `/stuck` and waits until the card of request `id` is on the page. */
async function openCard(p, id) {
  await sendChat(p, '/stuck');
  await until(() => p.eval(`document.querySelector('[data-testid="request-card-${id}"]') !== null`), { what: `request card #${id}` });
}

/** Clicks a button or link by its test id (React handles the element's click event). */
async function clickTestId(p, testid) {
  await until(() => p.eval(`document.querySelector('[data-testid="${testid}"]') !== null`), { what: `${testid} to render` });
  await p.eval(`document.querySelector('[data-testid="${testid}"]').click()`);
}

/**
 * The message id of the action card whose text contains `text` (e.g. "Proposed: run on <project>"), or null.
 * Cards are rendered as data-testid="action-card-<message id>".
 */
function cardIdWith(p, text) {
  return p.eval(`(() => {
    const el = [...document.querySelectorAll('[data-testid^="action-card-"]')].find((e) => e.textContent.includes(${JSON.stringify(text)}));
    return el ? el.getAttribute('data-testid').slice('action-card-'.length) : null;
  })()`);
}

/** Text of an action card's state tag, or null when the card is not on the page. */
function cardState(p, mid) {
  return p.eval(`document.querySelector('[data-testid="action-state-${mid}"]')?.textContent ?? null`);
}

/** Sends `/run <project> <prompt>` from the chat composer. */
async function sendRun(p, project, prompt = RUN_PROMPT) {
  await sendChat(p, `/run ${project} ${prompt}`);
}

/** Last assistant message that contains `text` (undefined when none yet). */
async function assistantWith(p, text) {
  return (await messagesOf(p, 'assistant')).find((t) => t.includes(text));
}

/** The reply of a started run on project `id` ("started job <job> on <id>"); the chat is shared by the tests, so scope by project. */
async function startedReplyFor(p, id) {
  return (await messagesOf(p, 'assistant')).find((t) => t.includes('started job') && t.includes(` on ${id}`));
}

/** href of the job link inside the started-run reply of project `id`, or null. */
function jobLinkFor(p, id) {
  return p.eval(`(() => {
    const m = [...document.querySelectorAll('[data-testid="chat-message-assistant"]')].find((e) => e.innerText.includes('started job') && e.innerText.includes(${JSON.stringify(` on ${id}`)}));
    const a = m?.querySelector('[data-testid="chat-job-link"]');
    return a ? a.getAttribute('href') : null;
  })()`);
}

// ---- suite --------------------------------------------------------------------------------------------------------

describe('chat /run and action cards in headless Chrome (orchestrator-chat 005)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-chat-run-'));
    roots = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-chat-run-roots-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-chat-run-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
    base = await startService();
    await launchChrome();
  });

  after(() => {
    try { cdp?.ws.close(); } catch { /* ignore */ }
    chrome?.kill();
    for (const proc of services) proc.kill('SIGTERM');
    console.log(`E2E artifacts: ${artifacts}`);
  });

  test('E2E-1 / AC2, AC3, AC6: /run on a deploy project shows a pending card; Confirm starts the job only after the click',
    { timeout: SHORT_TIMEOUT }, withShot('E2E-1', async () => {
      const id = 'chat-run-confirm';
      await createInPlace(base, id, 'deploy');
      const p = await openChat(base);
      await sendRun(p, id);

      const mid = await until(() => cardIdWith(p, `Proposed: run on ${id}`), { timeout: 30000, what: 'run card' });
      assert.equal(await cardState(p, mid), 'pending', 'the card is pending');
      assert.equal(await p.eval(`document.querySelector('[data-testid="action-deploy-${mid}"]')?.textContent ?? null`), 'deploy',
        'the card carries the deploy badge');
      assert.equal(await p.eval(`document.querySelector('[data-testid="action-text-${mid}"]')?.textContent ?? null`), RUN_PROMPT,
        'the exact text of the run is shown');
      assert.equal((await jobsOf(base, id)).length, 0, 'nothing is queued before Confirm');
      assert.equal(await startedReplyFor(p, id), undefined, 'no job reply before Confirm');

      await clickTestId(p, `action-confirm-${mid}`);
      await until(() => p.eval(`document.querySelector('[data-testid="action-state-${mid}"]')?.textContent === 'confirmed'`),
        { timeout: 30000, what: 'the card to show confirmed' });
      const reply = await until(() => startedReplyFor(p, id), { timeout: 30000, what: 'started job reply' });
      assert.match(reply, new RegExp(`started job \\S+ on ${id}`), 'the reply names the job and the project');
      const link = await until(() => jobLinkFor(p, id), { what: 'job link in the reply' });
      assert.match(link, /\/jobs\/[^/]+$/, 'the reply links to the job page');
      const jobs = await until(async () => { const j = await jobsOf(base, id); return j.length === 1 ? j : null; },
        { timeout: 30000, what: 'exactly one job of the project after Confirm' });
      assert.ok(link.endsWith(`/jobs/${jobs[0].id}`), `the link points to the started job ${jobs[0].id}`);

      // A second Confirm (API, the card is gone from the UI) is refused and starts nothing.
      const again = await api(base, 'POST', `/admin/api/chat/actions/${mid}/confirm`);
      assert.equal(again.status, 409, 'a confirmed action cannot be confirmed again');
      assert.equal(again.body.state, 'confirmed', 'the refusal names the state');
      assert.equal((await jobsOf(base, id)).length, 1, 'the double confirm starts no second job');

      const audit = await api(base, 'GET', `/admin/api/audit?repoId=${id}`);
      const entry = audit.body.entries.find((e) => e.action === 'chat.confirm');
      assert.ok(entry, 'the confirm is audited as chat.confirm');
      assert.equal(entry.details.type, 'run', 'the audit names the action type');
      assert.equal(entry.details.project, id, 'the audit names the project');
      assert.equal(entry.details.message_id, Number(mid), 'the audit names the message id');
      assert.ok(entry.details.proposed_for?.author, 'the audit names who proposed the action');
    }));

  test('E2E-2 / AC4: Cancel on a run card sets it cancelled, and no job starts',
    { timeout: SHORT_TIMEOUT }, withShot('E2E-2', async () => {
      const id = 'chat-run-cancel';
      await createInPlace(base, id, 'deploy');
      const p = await openChat(base);
      await sendRun(p, id);

      const mid = await until(() => cardIdWith(p, `Proposed: run on ${id}`), { timeout: 30000, what: 'run card' });
      await clickTestId(p, `action-cancel-${mid}`);
      await until(() => p.eval(`document.querySelector('[data-testid="action-state-${mid}"]')?.textContent === 'cancelled'`),
        { timeout: 30000, what: 'the card to show cancelled' });
      assert.equal(await p.eval(`document.querySelector('[data-testid="action-confirm-${mid}"]') === null`), true,
        'a cancelled card offers no Confirm');

      const refused = await api(base, 'POST', `/admin/api/chat/actions/${mid}/confirm`);
      assert.equal(refused.status, 409, 'a cancelled action cannot be confirmed');
      assert.equal(refused.body.state, 'cancelled', 'the refusal names the cancelled state');
      assert.equal((await jobsOf(base, id)).length, 0, 'no job starts for a cancelled run');
      assert.equal(await startedReplyFor(p, id), undefined, 'the chat shows no job reply');
    }));

  test('E2E-3 / AC1: /run on a dev project starts the job at once and the chat links to it',
    { timeout: SHORT_TIMEOUT }, withShot('E2E-3', async () => {
      const id = 'chat-run-dev';
      await createInPlace(base, id, 'dev');
      const p = await openChat(base);
      await sendRun(p, id);

      const reply = await until(() => startedReplyFor(p, id), { timeout: 30000, what: 'started job reply' });
      assert.match(reply, new RegExp(`started job \\S+ on ${id}`), 'the reply names the job and the project');
      assert.equal(await cardIdWith(p, `Proposed: run on ${id}`), null, 'a dev project gets no card');
      const link = await until(() => jobLinkFor(p, id), { what: 'job link in the reply' });
      assert.match(link, /\/jobs\/[^/]+$/, 'the reply links to the job page');
      const jobs = await until(async () => { const j = await jobsOf(base, id); return j.length === 1 ? j : null; },
        { timeout: 30000, what: 'the job to be queued' });
      assert.ok(link.endsWith(`/jobs/${jobs[0].id}`), 'the link points to the started job');
    }));

  test('E2E-4 / AC5: `#N 2` on a deploy request makes an answer card; no resume job starts until Confirm',
    { timeout: TEST_TIMEOUT }, withShot('E2E-4', async () => {
      const id = 'chat-run-answer';
      await createInPlace(base, id, 'deploy');
      const req = await askProject(base, id);
      assert.ok(Array.isArray(req.options) && req.options.length === 2, `the request has two options, got ${JSON.stringify(req.options)}`);
      const jobsBefore = (await jobsOf(base, id)).length;

      const p = await openChat(base);
      await openCard(p, req.id);
      await sendChat(p, `#${req.id} 2`);

      const mid = await until(() => cardIdWith(p, `Proposed: answer on ${id}`), { timeout: 30000, what: 'answer card' });
      assert.equal(await cardState(p, mid), 'pending', 'the answer card is pending');
      assert.equal(await p.eval(`document.querySelector('[data-testid="action-text-${mid}"]')?.textContent ?? null`), req.options[1],
        'the card shows the chosen option text');
      assert.equal((await api(base, 'GET', '/admin/api/requests?state=all')).body.requests.find((r) => r.id === req.id)?.state, 'open',
        'the request is still open before Confirm');
      assert.equal((await jobsOf(base, id)).length, jobsBefore, 'no resume job before Confirm');

      await clickTestId(p, `action-confirm-${mid}`);
      await until(() => p.eval(`document.querySelector('[data-testid="action-state-${mid}"]')?.textContent === 'confirmed'`),
        { timeout: 30000, what: 'the answer card to show confirmed' });
      const reply = await until(() => assistantWith(p, `#${req.id} answered`), { timeout: 30000, what: `#${req.id} answered reply` });
      assert.match(reply, new RegExp(`#${req.id} answered; resume job \\S+ queued`), 'the reply names the resume job');
      await until(async () => (await jobsOf(base, id)).length === jobsBefore + 1, { timeout: 30000, what: 'the resume job to be queued' });
      await until(() => p.eval(`document.querySelector('[data-testid="request-state-${req.id}"]')?.textContent === 'answered'`),
        { timeout: 20000, what: 'the request card to show answered' });
    }));

  test('E2E-5 (gap, AC1): /run on a dev project with an open request replies with the request code and a hint',
    { timeout: TEST_TIMEOUT }, withShot('E2E-5', async () => {
      const id = 'chat-run-open-request';
      await createInPlace(base, id, 'dev');
      const req = await askProject(base, id);
      const jobsBefore = (await jobsOf(base, id)).length;

      const p = await openChat(base);
      await sendRun(p, id);
      const reply = await until(() => assistantWith(p, `waits for an answer to #${req.id}`), { timeout: 30000, what: 'open-request reply' });
      assert.match(reply, /answer it \(#\d+ <text>\) or abandon it \(\/abandon \d+\)/, 'the reply hints at answering or abandoning');
      assert.equal((await jobsOf(base, id)).length, jobsBefore, 'no job starts while a request is open');
    }));

  test('E2E-6 (gap, AC3): a run card whose project is disabled before Confirm fails and says why',
    { timeout: SHORT_TIMEOUT }, withShot('E2E-6', async () => {
      const id = 'chat-run-disabled';
      await createInPlace(base, id, 'deploy');
      const p = await openChat(base);
      await sendRun(p, id);
      const mid = await until(() => cardIdWith(p, `Proposed: run on ${id}`), { timeout: 30000, what: 'run card' });

      const disabled = await api(base, 'PATCH', `/admin/api/repos/${id}`, { enabled: false });
      assert.equal(disabled.status, 200, `disable ${id} failed: ${disabled.status} ${JSON.stringify(disabled.body)}`);
      await clickTestId(p, `action-confirm-${mid}`);
      await until(() => p.eval(`document.querySelector('[data-testid="action-state-${mid}"]')?.textContent === 'failed'`),
        { timeout: 30000, what: 'the card to show failed' });
      await until(async () => (await messagesOf(p, 'system')).some((t) => t.includes(`run on ${id} failed: project is disabled`)),
        { timeout: 30000, what: 'the failure message' });
      assert.equal((await jobsOf(base, id)).length, 0, 'no job starts for a disabled project');
    }));

  test('E2E-7 (gap): AC4 expiry after 24 h and AC6 authorize denial are not reachable in this browser run',
    { skip: 'expiry needs a 24 h clock (unit test covers it) and the single admin account is always authorized (unit test covers the 403)' }, () => {});
});
