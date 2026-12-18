// Browser E2E for the project channel on the repo page and in the project chat drawer (interactive-long-running-jobs 015,
// E2E-1..3 plus an AC1 gap). Opt-in: E2E=1 node --test test/e2e-project-live-updates.test.js
//
// How it runs: starts one service instance (child process, temp DB/JOBS/WORKSPACE folders, never the project .env or DB)
// with EXISTING_SOURCE_ROOTS=<temp folder> and CLAUDE_BIN=test-support/fake-claude.js, so no subscription run is needed.
// Every test creates its own in-place project through the admin API. The browser is headless Chrome driven over the
// DevTools protocol (no test dependency added). Needs the dashboard build (npm run build).
//
// Timing checks compare the server timestamp of an event (job finished_at, input request created_at) with the moment the
// browser shows it, measured in the page itself (MutationObserver), on the same machine clock. Budget: 2 s.
//
// Knobs (env):
//   CHROME_BIN=/usr/bin/google-chrome        browser binary
//   E2E_ARTIFACTS=<dir>                      where failure screenshots and service logs are written (default: a temp dir, kept)
//   E2E_JOB_WAIT_SECONDS=60                  max wait for a fake-claude job to finish
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the project live updates in headless Chrome';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const FAKE_CLAUDE = path.join(ROOT, 'test-support', 'fake-claude.js');
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 60) * 1000;
const BUDGET_MS = 2000; // the ticket's "within 2 s"
const API_KEY = 'e2e-api-key-live-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-admin-password-live-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
const LIVE_CHECK = `document.querySelector('[data-testid="chat-live-indicator"]')?.textContent`;

let tmp = '';
let artifacts = '';
let roots = '';
let chrome = null;
let cdp = null;
let page = null;
let svc = null; // { name, proc, env, port, origin, log }
const services = [];
let projectSeq = 0;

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

async function postMessage(origin, conversation, text) {
  const r = await api(origin, 'POST', '/admin/api/chat/messages', { conversation, text });
  assert.equal(r.status, 202, `POST chat message should be 202, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body.id;
}

function git(cwd, ...args) {
  execFileSync('git', ['-C', cwd, '-c', 'user.email=e2e@example.invalid', '-c', 'user.name=e2e', ...args], { stdio: 'ignore' });
}

/** A clean git folder under the roots (in-place projects need a git folder). */
function makeProject(id) {
  const dir = path.join(roots, id);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'README.md'), `${id}\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

/** Creates an in-place project with a unique id through the admin API. Returns the id. */
async function newProject(origin, label) {
  const id = `e2e-${label}-${Date.now().toString(36)}-${++projectSeq}`;
  const dir = makeProject(id);
  const created = await api(origin, 'POST', '/admin/api/repos', { id, sourcePath: dir });
  assert.ok(created.status === 200 || created.status === 201, `create ${id} failed: ${created.status} ${JSON.stringify(created.body)}`);
  return id;
}

/** Starts a job through the public run route (x-api-key) and returns its id. */
async function startJob(origin, repoId, prompt) {
  const run = await fetch(`${origin}/${repoId}/run-agent`, {
    method: 'POST',
    headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt }),
  });
  assert.ok(run.ok, `run-agent on ${repoId} failed: ${run.status}`);
  return (await run.json()).id;
}

const jobOf = async (origin, id) => (await api(origin, 'GET', `/admin/api/jobs/${id}`)).body;

/** Starts the service on `port` (0 = any free port) with the environment of the first start, and waits until it answers. */
async function spawnService(name, port, env) {
  const proc = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], {
    cwd: ROOT,
    env: { ...env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const s = { name, proc, env, port, origin: '', log: '' };
  proc.stdout.setEncoding('utf8').on('data', (c) => { s.log += c; });
  proc.stderr.setEncoding('utf8').on('data', (c) => { s.log += c; });
  services.push(s);
  const m = await until(() => /Listening on :(\d+)/.exec(s.log), { timeout: 30000, what: `${name} to listen` }).catch((err) => {
    throw new Error(`${err.message}\n${s.log}`);
  });
  s.port = Number(m[1]);
  s.origin = `http://127.0.0.1:${s.port}`;
  await until(async () => (await api(s.origin, 'GET', '/admin/api/summary')).status === 200, { timeout: 30000, what: `${name} admin API` });
  return s;
}

async function startFirstService() {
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
  };
  svc = await spawnService('instance', 0, env);
  return svc;
}

/** Stops the service and waits until its port refuses connections. */
async function stopService() {
  const s = svc;
  s.proc.kill('SIGTERM');
  await until(() => s.proc.exitCode !== null || s.proc.signalCode !== null, { timeout: 15000, what: 'service to exit' });
  await until(async () => {
    try { await fetch(s.origin); return false; } catch { return true; }
  }, { timeout: 15000, what: 'service port to close' });
}

/** Starts the same service again on the same port and database. */
async function restartService() {
  const next = await spawnService('instance-restarted', svc.port, svc.env);
  svc = next;
  return next;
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

/**
 * Records every EventSource the page creates and whether it was closed, so AC1 can be checked from the outside.
 * window.__es = [{ url, closed }]. Installed before any page script runs.
 */
const RECORD_EVENT_SOURCES = `(() => {
  const Orig = window.EventSource;
  if (!Orig) return;
  window.__es = [];
  const Rec = function (url, opts) {
    const s = new Orig(url, opts);
    const rec = { url: String(url), closed: false };
    window.__es.push(rec);
    const close = s.close.bind(s);
    s.close = () => { rec.closed = true; close(); };
    return s;
  };
  Rec.prototype = Orig.prototype;
  Object.assign(Rec, { CONNECTING: 0, OPEN: 1, CLOSED: 2 });
  window.EventSource = Rec;
})();`;

async function newPage() {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => cdp.send(method, params, sessionId);
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Network.setExtraHTTPHeaders', { headers: { Authorization: BASIC, 'X-Admin-Request': '1' } });
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await send('Page.addScriptToEvaluateOnNewDocument', { source: RECORD_EVENT_SOURCES });
  return {
    send,
    targetId,
    goto: (url) => send('Page.navigate', { url }),
    async eval(expr) {
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    },
    close: () => cdp.send('Target.closeTarget', { targetId }).catch(() => {}),
  };
}

/**
 * Records the first time `cond` (a JS expression) is true in the page: window.__seen[key] = Date.now().
 * Install it before the change it watches. Returns the page's clock reading at install time for reference.
 */
async function watch(p, key, cond) {
  return p.eval(`(() => {
    window.__seen = window.__seen || {};
    const check = () => { if (!window.__seen[${JSON.stringify(key)}] && (${cond})) window.__seen[${JSON.stringify(key)}] = Date.now(); };
    new MutationObserver(check).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    check();
    return true;
  })()`);
}

const seenAt = (p, key) => p.eval(`window.__seen?.[${JSON.stringify(key)}] ?? null`);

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

// ---- page helpers -------------------------------------------------------------------------------------------------

const DRAWER = '[data-testid="project-chat"]';

/** Opens the repo page in a fresh tab (the Jobs tab is the default). */
async function openRepo(origin, id) {
  const p = await newPage();
  page = p;
  await p.goto(`${origin}/admin/repos/${id}`);
  await until(() => p.eval(`document.querySelector('[data-testid="repo-chat-button"]') !== null`), { what: 'repo page with the Chat button' });
  return p;
}

async function clickChat(p) {
  await p.eval(`document.querySelector('[data-testid="repo-chat-button"]').click()`);
  await until(() => p.eval(`document.querySelector('${DRAWER}') !== null`), { what: 'project chat drawer' });
  await until(() => p.eval(`document.querySelector('${DRAWER} [data-testid="chat-loading"]') === null`), { what: 'chat history to load' });
}

async function closeDrawer(p) {
  await p.eval(`document.querySelector('.ant-drawer-close').click()`);
  await until(() => p.eval(`document.querySelector('${DRAWER}') === null`), { what: 'drawer to close' });
}

/** innerText of every user message inside the drawer. */
async function userMessages(p) {
  return p.eval(`[...document.querySelectorAll('${DRAWER} [data-testid="chat-message-user"]')].map((e) => e.innerText)`);
}

/** Records the given JS condition and asserts it appeared within the 2 s budget after `serverMs`. */
async function assertWithin(p, key, serverMs, label) {
  await until(() => seenAt(p, key), { timeout: JOB_WAIT_MS, what: `${label} to show in the page` });
  const shown = await seenAt(p, key);
  const delta = shown - serverMs;
  console.log(`${label}: shown ${delta} ms after the server event`);
  assert.ok(delta <= BUDGET_MS, `${label} showed ${delta} ms after the server event (budget ${BUDGET_MS} ms)`);
  return delta;
}

// ---- suite --------------------------------------------------------------------------------------------------------

describe('project live updates in headless Chrome (interactive-long-running-jobs 015)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-live-'));
    roots = fs.mkdtempSync(path.join(tmp, 'roots-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-live-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
    await startFirstService();
    await launchChrome();
  });

  after(async () => {
    try { cdp?.ws.close(); } catch { /* ignore */ }
    chrome?.kill();
    for (const s of services) s.proc.kill('SIGTERM');
    for (const s of services) fs.writeFileSync(path.join(artifacts, `${s.name}.log`), s.log);
    console.log(`E2E artifacts: ${artifacts}`);
  });

  test('E2E-1 / AC2: the open drawer shows a finished job result within 2 s, without a reload',
    { timeout: JOB_WAIT_MS + 60000 }, withShot('E2E-1', async () => {
      const id = await newProject(svc.origin, 'live-result');
      const p = await openRepo(svc.origin, id);
      await clickChat(p);
      // The project is new, so the first job link in the drawer can only be this job's result.
      await watch(p, 'result', `!!document.querySelector('${DRAWER} [data-testid="chat-job-link"]')`);
      // long=30: about 3 s of output, so the drawer is open while the job runs and finishes.
      const jobId = await startJob(svc.origin, id, '[[fake:long=30]]');
      const job = await until(async () => {
        const j = await jobOf(svc.origin, jobId);
        return ['succeeded', 'failed', 'timeout'].includes(j?.status) ? j : null;
      }, { timeout: JOB_WAIT_MS, what: `job ${jobId} to finish` });
      assert.equal(job.status, 'succeeded', `fake-claude job should succeed, got ${job.status}`);
      await assertWithin(p, 'result', Date.parse(job.finished_at), 'job result in the drawer');
      const links = await p.eval(`[...document.querySelectorAll('${DRAWER} [data-testid="chat-job-link"]')].map((e) => e.textContent)`);
      assert.ok(links.some((t) => t.includes(jobId)), `the drawer should link job ${jobId}, got ${JSON.stringify(links)}`);
      await p.close();
    }));

  test('E2E-2 / AC3: the open repo page shows a new question (needs input, red dot) within 2 s',
    { timeout: 120000 }, withShot('E2E-2', async () => {
      const id = await newProject(svc.origin, 'live-question');
      const p = await openRepo(svc.origin, id);
      await watch(p, 'needsInput', `!!document.querySelector('[data-testid="needs-input"]')`);
      await watch(p, 'dot', `!!document.querySelector('[data-testid="chat-open-dot"] .ant-badge-dot')`);
      const jobId = await startJob(svc.origin, id, '[[fake:needs_input]]');
      const job = await until(async () => {
        const j = await jobOf(svc.origin, jobId);
        return j?.input_request ? j : null;
      }, { timeout: JOB_WAIT_MS, what: `job ${jobId} to ask a question` });
      const opened = Date.parse(job.input_request.created_at);
      await assertWithin(p, 'needsInput', opened, 'needs-input tag in the job list');
      await assertWithin(p, 'dot', opened, 'red dot on the Chat button');
      await p.close();
    }));

  test('E2E-3 / AC4: when the stream drops the drawer shows "reconnecting…", then "live", and messages sent meanwhile appear',
    { timeout: 120000 }, withShot('E2E-3', async () => {
      const id = await newProject(svc.origin, 'live-restart');
      const p = await openRepo(svc.origin, id);
      await clickChat(p);
      await until(async () => (await p.eval(LIVE_CHECK)) === 'live', { timeout: 15000, what: 'live indicator before the restart' });

      await stopService();
      await until(async () => (await p.eval(LIVE_CHECK)) === 'reconnecting…', { timeout: 20000, what: 'reconnecting indicator while the service is down' });

      await restartService();
      const token = `sent-while-reconnecting-${Date.now().toString(36)}`;
      await postMessage(svc.origin, `project:${id}`, token);
      await until(async () => (await p.eval(LIVE_CHECK)) === 'live', { timeout: 30000, what: 'live indicator after the restart' });
      await until(async () => (await userMessages(p)).some((t) => t.includes(token)), { timeout: 15000, what: 'message sent during the outage' });
      await p.close();
    }));

  test('AC1 (gap): the repo page and its drawer share one project stream, and closing the drawer keeps it open',
    { timeout: 60000 }, withShot('AC1-shared-stream', async () => {
      const id = await newProject(svc.origin, 'live-shared');
      const p = await openRepo(svc.origin, id);
      await clickChat(p);
      const streams = () => p.eval(`(window.__es || []).filter((e) => e.url.includes('/admin/api/repos/${id}/stream'))`);
      await until(async () => (await streams()).length > 0, { what: 'project stream to open' });
      const all = await streams();
      assert.equal(all.filter((e) => !e.closed).length, 1, `one open EventSource expected, got ${JSON.stringify(all)}`);
      await closeDrawer(p);
      const after = await streams();
      assert.equal(after.filter((e) => !e.closed).length, 1, 'the page still uses the stream after the drawer closes');
      await p.close();
    }));
});
