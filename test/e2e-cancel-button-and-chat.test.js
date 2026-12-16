// Browser E2E for cancelling a job from the job page and with `/cancel` in the chat (interactive-long-running-jobs 006,
// E2E-1..3 plus coverage gaps). Opt-in: E2E=1 node --test test/e2e-cancel-button-and-chat.test.js
//
// How it runs: starts one service instance (child process, temp DB/JOBS/WORKSPACE folders, never the project .env or DB)
// with CLAUDE_BIN=test-support/fake-claude.js: no claude login, no subscription usage. A prompt with [[fake:sleep=60]] keeps
// a job running until it is cancelled, and [[fake:success]] finishes at once. Projects are in-place git folders under a
// temp EXISTING_SOURCE_ROOTS, so no network is needed. The dashboard (/admin/) is driven in headless Chrome over the
// DevTools protocol, with no browser test dependency. Needs the dashboard build (npm run build).
//
// Knobs (env):
//   CHROME_BIN=/usr/bin/google-chrome        browser binary
//   E2E_CANCEL_UI_PORT=3925                  port of the service instance
//   E2E_JOB_WAIT_SECONDS=60                  max wait for a job to reach a status
//   E2E_ARTIFACTS=<dir>                      where failure screenshots are written (default: a temp dir, kept)
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the cancel button and /cancel flows in headless Chrome';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const FAKE_CLAUDE = path.join(ROOT, 'test-support', 'fake-claude.js');
const PORT = Number(process.env.E2E_CANCEL_UI_PORT || 3925);
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 60) * 1000;
const API_KEY = 'e2e-cancel-ui-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-cancel-ui-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;

let tmp = '';
let artifacts = '';
let roots = '';
let base = '';
let chrome = null;
let cdp = null;
let page = null;
const services = [];
/** Job ids started by a test, cancelled in `after` if still open so no sleeper outlives the suite. */
const opened = [];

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

/** Checks that fn stays true for `ms` (a bounded observation window, e.g. "the job keeps running until Confirm"). */
async function staysTrue(fn, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!(await fn())) throw new Error(`${what}: the condition stopped holding`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

const q = (v) => JSON.stringify(v);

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
async function api(method, apiPath, body) {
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
    EXISTING_SOURCE_ROOTS: roots,
    CLAUDE_BIN: FAKE_CLAUDE,
  };
  const proc = spawn(process.execPath, ['src/index.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });
  const origin = `http://127.0.0.1:${PORT}`;
  services.push({ proc, log: () => log });
  await until(async () => (await fetch(`${origin}/admin/api/summary`, { headers: { Authorization: BASIC } })).ok,
    { timeout: 30000, what: `service to answer on ${origin}` }).catch((err) => {
    throw new Error(`${err.message}\n${log}`);
  });
  return origin;
}

/** Creates an in-place project through the admin API (the same call the dashboard makes). */
async function createInPlace(id, projectType, dirName = id) {
  const created = await api('POST', '/admin/api/repos', { id, sourcePath: makeProject(dirName), projectType });
  assert.ok(created.status === 200 || created.status === 201, `create ${id} failed: ${created.status} ${JSON.stringify(created.body)}`);
  return id;
}

/** Submits a prompt as a caller would (x-api-key). Returns the job id. */
async function submit(repoId, prompt) {
  const res = await fetch(`${base}/${repoId}/run-agent`, {
    method: 'POST',
    headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt }),
  });
  assert.equal(res.status, 202, `run-agent on ${repoId} failed: ${res.status}`);
  const { id } = await res.json();
  opened.push(id);
  return id;
}

async function getJob(jobId) {
  const r = await api('GET', `/admin/api/jobs/${jobId}`);
  assert.equal(r.status, 200, `GET job ${jobId} failed: ${r.status}`);
  return r.body;
}

/** Waits until the job reaches one of the statuses and returns the job (admin view). */
function waitStatus(jobId, statuses, timeout = JOB_WAIT_MS) {
  return until(async () => {
    const job = await getJob(jobId);
    return statuses.includes(job.status) ? job : null;
  }, { timeout, what: `job ${jobId} to be ${statuses.join(' or ')}` });
}

// ---- Chrome over the DevTools protocol ----------------------------------------------------------------------------

class Cdp {
  #id = 0;
  #pending = new Map();
  #listeners = [];
  constructor(ws) {
    this.ws = ws;
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.method) {
        for (const l of this.#listeners) {
          if (l.method === m.method && l.sessionId === m.sessionId) l.fn(m.params);
        }
        return;
      }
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
  on(method, sessionId, fn) {
    this.#listeners.push({ method, sessionId, fn });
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

/** Opens a fresh tab with the admin credentials on every request. */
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
    on: (method, fn) => cdp.on(method, sessionId, fn),
    goto: (url) => send('Page.navigate', { url }),
    async eval(expr) {
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    },
  };
}

/** Clicks the element with this test id (React handles the click event). Waits until it renders. */
async function clickTestId(p, testid) {
  await until(() => p.eval(`document.querySelector('[data-testid="${testid}"]') !== null`), { what: `${testid} to render` });
  await p.eval(`document.querySelector('[data-testid="${testid}"]').click()`);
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

/** Types into the composer with real key events, then sends with Enter. */
async function sendChat(p, value) {
  await until(() => p.eval(`document.querySelector('[data-testid="chat-send"]:not(.ant-btn-loading)') !== null`), { what: 'composer idle' });
  await until(() => p.eval(`(() => { const el = document.querySelector('[data-testid="chat-input"]'); if (!el) return false; el.focus(); return true; })()`),
    { what: 'chat composer focus' });
  await p.send('Input.insertText', { text: value });
  await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
}

/** innerText of every chat message (any role) on the page. */
function chatTexts(p) {
  return p.eval(`[...document.querySelectorAll('[data-testid^="chat-message-"]')].map((e) => e.innerText)`);
}

/** Waits until a chat message contains the text, then returns it. */
async function waitChatText(p, text, timeout = 30000) {
  return until(async () => (await chatTexts(p)).find((t) => t.includes(text)), { timeout, what: `chat message with "${text}"` });
}

/** href of the job link inside the chat message that contains `text`, or null. */
function jobLinkIn(p, text) {
  return p.eval(`(() => {
    const m = [...document.querySelectorAll('[data-testid^="chat-message-"]')].find((e) => e.innerText.includes(${q(text)}));
    const a = m?.querySelector('[data-testid="chat-job-link"]');
    return a ? a.getAttribute('href') : null;
  })()`);
}

/** The message id of the action card whose text contains `text`, or null. Cards are data-testid="action-card-<id>". */
function cardIdWith(p, text) {
  return p.eval(`(() => {
    const el = [...document.querySelectorAll('[data-testid^="action-card-"]')].find((e) => e.textContent.includes(${q(text)}));
    return el ? el.getAttribute('data-testid').slice('action-card-'.length) : null;
  })()`);
}

function cardState(p, mid) {
  return p.eval(`document.querySelector('[data-testid="action-state-${mid}"]')?.textContent ?? null`);
}

/** Opens the job page and waits for its header. */
async function openJob(jobId) {
  page = await newPage();
  await page.goto(`${base}/admin/jobs/${jobId}`);
  await until(() => page.eval(`document.querySelector('[data-testid="job-status"]') !== null`), { what: `job page of ${jobId}` });
  return page;
}

/** Opens the project chat drawer of a repo page (the repo page with ?chat=1) and waits for its composer. */
async function openRepoChat(repoId) {
  page = await newPage();
  await page.goto(`${base}/admin/repos/${repoId}?chat=1`);
  await until(() => page.eval(`document.querySelector('[data-testid="project-chat"] [data-testid="chat-input"]') !== null`),
    { what: `project chat drawer of ${repoId}` });
  await until(() => page.eval(`document.querySelector('[data-testid="chat-loading"]') === null`), { what: 'chat history to load' });
  return page;
}

/** Opens the global chat (/admin/chat) and waits for its composer. */
async function openChat() {
  page = await newPage();
  await page.goto(`${base}/admin/chat`);
  await until(() => page.eval(`document.querySelector('[data-testid="chat-input"]') !== null`), { what: 'chat composer' });
  await until(() => page.eval(`document.querySelector('[data-testid="chat-loading"]') === null`), { what: 'chat history to load' });
  return page;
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

const STATUS_TEXT = `(() => document.querySelector('[data-testid="job-status"]')?.textContent ?? '')()`;

// ---- suite --------------------------------------------------------------------------------------------------------

describe('cancel from the job page and /cancel in chat in headless Chrome (interactive-long-running-jobs 006)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-cancel-ui-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-cancel-ui-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
    roots = path.join(tmp, 'roots');
    fs.mkdirSync(roots);
    base = await startService();
    await launchChrome();
  });

  after(async () => {
    for (const jobId of opened) {
      try {
        const job = await getJob(jobId);
        if (!['succeeded', 'failed', 'timeout', 'cancelled'].includes(job.status)) await api('POST', `/admin/api/jobs/${jobId}/cancel`);
      } catch { /* best effort */ }
    }
    try { cdp?.ws.close(); } catch { /* ignore */ }
    chrome?.kill();
    for (const s of services) s.proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    console.log(`E2E artifacts: ${artifacts}`);
  });

  test('E2E-1 / AC1: admin cancels a running job from the job page; it shows cancelled without a reload, the button goes, and the next queued job starts',
    { timeout: JOB_WAIT_MS * 2 + 60000 }, withShot('E2E-1', async () => {
      const repo = await createInPlace('cancel-ui-e1', 'dev', 'proj-e1');
      const running = await submit(repo, 'Long task [[fake:sleep=60]]');
      await waitStatus(running, ['running']);
      const next = await submit(repo, 'Next task [[fake:success]]');
      assert.equal((await getJob(next)).status, 'queued', 'the second job waits behind the running one');

      const p = await openJob(running);
      await until(() => p.eval(`document.querySelector('[data-testid="cancel-job"]') !== null`), { what: 'Cancel button' });
      await p.eval('window.__e2eSameDocument = true');
      await clickTestId(p, 'cancel-job');
      await until(() => p.eval(`[...document.querySelectorAll('.ant-popover')].some((e) => e.innerText.includes('Stop this job?'))`),
        { what: 'confirm popover "Stop this job?"' });
      await clickIn(p, '.ant-popover', 'Stop job');

      await until(() => p.eval(`${STATUS_TEXT}.includes('cancelled')`), { timeout: 30000, what: 'status tag to read cancelled' });
      await until(() => p.eval(`document.querySelector('[data-testid="cancel-job"]') === null`), { what: 'Cancel button to disappear' });
      assert.equal(await p.eval('window.__e2eSameDocument === true'), true, 'the job page must update without a reload');
      assert.equal((await getJob(running)).status, 'cancelled', 'the API reports the job cancelled');

      const done = await waitStatus(next, ['succeeded'], JOB_WAIT_MS);
      assert.equal(done.status, 'succeeded', 'the next queued job of the project starts after the cancel');
    }));

  test('E2E-1 gap / AC1: a 409 from the cancel route shows "job already finished" on the job page',
    { timeout: JOB_WAIT_MS * 2 + 60000 }, withShot('E2E-1-409', async () => {
      const repo = await createInPlace('cancel-ui-e1b', 'dev', 'proj-e1b');
      const jobId = await submit(repo, 'Long task [[fake:sleep=60]]');
      await waitStatus(jobId, ['running']);

      const p = await openJob(jobId);
      // The page still shows the job as running; the cancel route answers 409 (the job finished under the page). The
      // answer is stubbed through the DevTools Fetch domain, the only way to reach that state reliably in a browser test.
      await p.send('Fetch.enable', { patterns: [{ urlPattern: `*/jobs/${jobId}/cancel`, requestStage: 'Request' }] });
      p.on('Fetch.requestPaused', ({ requestId }) => {
        p.send('Fetch.fulfillRequest', {
          requestId,
          responseCode: 409,
          responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
          body: Buffer.from(JSON.stringify({ error: 'job already finished' })).toString('base64'),
        });
      });
      await until(() => p.eval(`document.querySelector('[data-testid="cancel-job"]') !== null`), { what: 'Cancel button' });
      await clickTestId(p, 'cancel-job');
      await until(() => p.eval(`[...document.querySelectorAll('.ant-popover')].some((e) => e.innerText.includes('Stop this job?'))`),
        { what: 'confirm popover' });
      await clickIn(p, '.ant-popover', 'Stop job');

      await until(() => p.eval(`document.querySelector('[data-testid="cancel-error"]')?.innerText.includes('job already finished') ?? false`),
        { what: 'the "job already finished" message' });
      await p.send('Fetch.disable');
      await api('POST', `/admin/api/jobs/${jobId}/cancel`);
      await waitStatus(jobId, ['cancelled'], 15000);
    }));

  test('E2E-2 / AC2: /cancel in a project chat cancels the running job; the chat replies with a job link and the job page shows cancelled',
    { timeout: JOB_WAIT_MS * 2 + 60000 }, withShot('E2E-2', async () => {
      const repo = await createInPlace('cancel-ui-e2', 'dev', 'proj-e2');
      const jobId = await submit(repo, 'Long task [[fake:sleep=60]]');
      await waitStatus(jobId, ['running']);

      const p = await openRepoChat(repo);
      await sendChat(p, '/cancel');
      await waitChatText(p, `cancelled job ${jobId}`);
      const href = await until(() => jobLinkIn(p, `cancelled job ${jobId}`), { what: 'job link in the reply' });
      assert.ok(href.endsWith(`/jobs/${jobId}`), `the reply links to the job, got ${href}`);
      await waitStatus(jobId, ['cancelled'], 30000);

      const jp = await openJob(jobId);
      await until(() => jp.eval(`${STATUS_TEXT}.includes('cancelled')`), { what: 'job page status cancelled' });
    }));

  test('E2E-2 gap / AC2: /cancel with nothing running or queued replies "nothing to cancel on <project>"',
    { timeout: JOB_WAIT_MS }, withShot('E2E-2-nothing', async () => {
      const repo = await createInPlace('cancel-ui-e2b', 'dev', 'proj-e2b');
      const p = await openRepoChat(repo);
      await sendChat(p, '/cancel');
      await waitChatText(p, `nothing to cancel on ${repo}`);
    }));

  test('E2E-3 / AC4: /cancel in a deploy project shows a pending card; the job keeps running until Confirm, which cancels it',
    { timeout: JOB_WAIT_MS * 2 + 60000 }, withShot('E2E-3', async () => {
      const repo = await createInPlace('cancel-ui-e3', 'deploy', 'proj-e3');
      const jobId = await submit(repo, 'Long task [[fake:sleep=60]]');
      await waitStatus(jobId, ['running']);

      const p = await openRepoChat(repo);
      await sendChat(p, '/cancel');
      const mid = await until(() => cardIdWith(p, `Proposed: cancel on ${repo}`), { timeout: 30000, what: 'cancel card' });
      assert.equal(await cardState(p, mid), 'pending', 'the card waits for a click');
      await staysTrue(async () => (await getJob(jobId)).status === 'running', 3000, 'the job before Confirm');

      await clickTestId(p, `action-confirm-${mid}`);
      await until(() => p.eval(`document.querySelector('[data-testid="action-state-${mid}"]')?.textContent === 'confirmed'`),
        { timeout: 30000, what: 'the card to show confirmed' });
      await waitStatus(jobId, ['cancelled'], 30000);
      await waitChatText(p, `cancelled job ${jobId}`);
    }));

  test('E2E-3 gap / AC3: /cancel with a job of another project replies "job <id> is not in this project" and cancels nothing',
    { timeout: JOB_WAIT_MS * 2 + 60000 }, withShot('E2E-3-other-project', async () => {
      const owner = await createInPlace('cancel-ui-e3a', 'dev', 'proj-e3a');
      const other = await createInPlace('cancel-ui-e3b', 'dev', 'proj-e3b');
      const jobId = await submit(owner, 'Long task [[fake:sleep=60]]');
      await waitStatus(jobId, ['running']);

      const p = await openRepoChat(other);
      await sendChat(p, `/cancel ${jobId}`);
      await waitChatText(p, `job ${jobId} is not in this project`);
      assert.equal((await getJob(jobId)).status, 'running', 'the job of the other project keeps running');
      await api('POST', `/admin/api/jobs/${jobId}/cancel`);
      await waitStatus(jobId, ['cancelled'], 30000);
    }));

  test('E2E-4 / AC3: in the web chat, /cancel without a job id replies "usage: /cancel <job id>"',
    { timeout: JOB_WAIT_MS }, withShot('E2E-4-usage', async () => {
      const p = await openChat();
      await sendChat(p, '/cancel');
      await waitChatText(p, 'usage: /cancel <job id>');
    }));

  test('E2E-5 / AC4: /help lists /cancel in the web chat',
    { timeout: JOB_WAIT_MS }, withShot('E2E-5-help', async () => {
      const p = await openChat();
      await sendChat(p, '/help');
      await waitChatText(p, '/cancel <job id>');
    }));
});
