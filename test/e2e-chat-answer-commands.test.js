// Browser E2E for answering and abandoning input requests from the chat (orchestrator-chat task 004, E2E-1..3 plus gaps).
// Opt-in: E2E=1 node --test test/e2e-chat-answer-commands.test.js
//
// How it runs: starts one service instance (child process, temp DB/JOBS/WORKSPACE folders, never the project .env or DB)
// with EXISTING_SOURCE_ROOTS pointing at temp git folders, so the projects are in-place and need no network. Each test
// makes its own project, asks it a question through POST /<repo>/run-agent (x-api-key) with the real claude CLI
// (subscription usage), and then drives /admin/chat in headless Chrome over the DevTools protocol.
// The request card is opened with the `/stuck` command, because the proactive notifier (orchestrator-chat 006) is not
// built yet. Needs the dashboard build (npm run build) and a real claude login.
//
// Knobs (env):
//   CHROME_BIN=/usr/bin/google-chrome        browser binary
//   E2E_NEEDS_INPUT_PROMPT=...               prompt that makes the agent end with NEEDS_INPUT / OPTIONS lines (default: red | blue)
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

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the chat answer flows in headless Chrome with the real claude CLI';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const ASKED_PROMPT = process.env.E2E_NEEDS_INPUT_PROMPT
  || 'Do not change any file. End your final message with exactly these two lines:\nNEEDS_INPUT: Which colour should I use?\nOPTIONS: red | blue';
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 300) * 1000;
const API_KEY = 'e2e-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
const TEST_TIMEOUT = 420000;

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

/** Creates an in-place dev project through the admin API (the same call the dashboard makes). */
async function createInPlace(origin, id) {
  const created = await api(origin, 'POST', '/admin/api/repos', { id, sourcePath: makeProject(id) });
  assert.ok(created.status === 200 || created.status === 201, `create ${id} failed: ${created.status} ${JSON.stringify(created.body)}`);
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

// ---- suite --------------------------------------------------------------------------------------------------------

describe('chat answer and abandon commands in headless Chrome (orchestrator-chat 004)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-chat-answer-'));
    roots = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-chat-answer-roots-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-chat-answer-artifacts-'));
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

  test('E2E-1 / AC1, AC4: clicking option 2 on a request card answers it and the chat shows the resume job link',
    { timeout: TEST_TIMEOUT }, withShot('E2E-1', async () => {
      await createInPlace(base, 'chat-answer-click');
      const req = await askProject(base, 'chat-answer-click');
      assert.ok(Array.isArray(req.options) && req.options.length === 2, `the request has two options, got ${JSON.stringify(req.options)}`);

      const p = await openChat(base);
      await openCard(p, req.id);
      assert.equal(await p.eval(`document.querySelector('[data-testid="request-card-${req.id}"]').textContent.includes('chat-answer-click')`), true,
        'the card shows the project');
      assert.equal(await p.eval(`document.querySelector('[data-testid="request-card-${req.id}"]').textContent.includes('#${req.id}')`), true,
        'the card shows the #code');
      await until(() => p.eval(`document.querySelector('[data-testid="request-option-${req.id}-2"]') !== null`), { what: 'option 2 button' });
      await clickTestId(p, `request-option-${req.id}-2`);

      const reply = await until(async () => (await messagesOf(p, 'assistant')).find((t) => t.includes(`#${req.id} answered`)),
        { timeout: 30000, what: `#${req.id} answered reply` });
      assert.match(reply, new RegExp(`#${req.id} answered; resume job \\S+ queued`), 'the success reply names the resume job');
      const link = await until(() => p.eval(`(() => { const a = document.querySelector('[data-testid="chat-job-link"]'); return a ? a.getAttribute('href') : null; })()`),
        { what: 'job link in the reply' });
      assert.match(link, /\/jobs\/[^/]+$/, 'the reply links to the resume job page');
      const user = await messagesOf(p, 'user');
      assert.ok(user.some((t) => t.includes(`#${req.id} 2`)), 'the button posted the equivalent command #N 2');
      assert.ok(user.some((t) => t.includes('admin')), 'the command is authored by the admin');
      await until(() => p.eval(`document.querySelector('[data-testid="request-state-${req.id}"]')?.textContent === 'answered'`),
        { timeout: 20000, what: 'the card to show answered' });
    }));

  test('E2E-2 / AC3: #N for an answered request says it was already answered; errors for bad option, unknown code and text answers',
    { timeout: TEST_TIMEOUT }, withShot('E2E-2', async () => {
      await createInPlace(base, 'chat-answer-repeat');
      const req = await askProject(base, 'chat-answer-repeat');
      const p = await openChat(base);
      await openCard(p, req.id);

      // Gaps within AC3: an option out of range and an unknown code are replied in chat, nothing is answered.
      await sendChat(p, `#${req.id} 9`);
      const range = await until(async () => (await messagesOf(p, 'assistant')).find((t) => t.includes(`#${req.id}: option must be an integer between 1 and 2`)),
        { what: 'out-of-range option error' });
      assert.ok(range, 'option 9 is refused with the range error');
      await sendChat(p, '#999999 hello');
      await until(async () => (await messagesOf(p, 'assistant')).some((t) => t.includes('request #999999 not found')), { what: 'unknown code error' });

      // Answer the request outside the chat (the admin API the job page uses), then reply from the chat.
      const answered = await api(base, 'POST', `/admin/api/requests/${req.id}/answer`, { option: 1 });
      assert.equal(answered.status, 202, `answer through the admin API failed: ${answered.status} ${JSON.stringify(answered.body)}`);
      await sendChat(p, `#${req.id} blue`);
      const again = await until(async () => (await messagesOf(p, 'assistant')).find((t) => t.includes(`#${req.id}: already answered or abandoned`)),
        { timeout: 30000, what: 'already answered reply' });
      assert.ok(again, 'the chat says the request was already answered or abandoned');
      assert.equal((await messagesOf(p, 'user')).filter((t) => t.includes(`#${req.id} blue`)).length, 1, 'the typed command is listed once');
    }));

  test('E2E-3 / AC2: /abandon N replies "#N abandoned", the card shows abandoned, and /stuck no longer lists the project',
    { timeout: TEST_TIMEOUT }, withShot('E2E-3', async () => {
      await createInPlace(base, 'chat-answer-abandon');
      const req = await askProject(base, 'chat-answer-abandon');
      const p = await openChat(base);
      await openCard(p, req.id);

      await sendChat(p, `/abandon ${req.id}`);
      await until(async () => (await messagesOf(p, 'assistant')).some((t) => t.includes(`#${req.id} abandoned`)), { timeout: 30000, what: 'abandoned reply' });
      await until(() => p.eval(`document.querySelector('[data-testid="request-state-${req.id}"]')?.textContent === 'abandoned'`),
        { timeout: 20000, what: 'the card to show abandoned' });

      const before = (await messagesOf(p, 'assistant')).length;
      await sendChat(p, '/stuck');
      const stuck = await until(async () => { const a = await messagesOf(p, 'assistant'); return a.length > before ? a.at(-1) : undefined; },
        { what: '/stuck reply' });
      assert.ok(!stuck.includes('chat-answer-abandon'), '/stuck no longer lists the abandoned project');

      // The abandoned request is also in the API with its actor recorded.
      const row = (await api(base, 'GET', '/admin/api/requests?state=all')).body.requests.find((r) => r.id === req.id);
      assert.equal(row?.state, 'abandoned', 'the request is abandoned in the store');
      assert.equal(row?.answered_by, ADMIN_USER, 'the abandon is attributed to the admin');
    }));
});
