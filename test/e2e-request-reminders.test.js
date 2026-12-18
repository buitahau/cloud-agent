// Browser E2E for request reminders (interactive-long-running-jobs 024, E2E-1 plus gap tests G1..G6).
// Opt-in: E2E=1 node --test test/e2e-request-reminders.test.js
//
// How it runs: service instances (child processes, temp DB/JOBS/WORKSPACE folders, never the project .env or DB) on
// ephemeral ports with EXISTING_SOURCE_ROOTS=<temp folder> and CLAUDE_BIN=test-support/fake-claude.js. Open requests come
// from a run with the prompt directive [[fake:needs_input]] (or [[fake:usage_limit=<iso reset>]] for a usage-limit timer).
// The reminder check runs with the test-only knobs: REQUEST_REMINDER_HOURS=E2E_REMINDER_HOURS (default 0.002 h = 7.2 s)
// and REQUEST_REMINDER_CHECK_SECONDS=1. The browser is headless Chrome driven over the DevTools protocol; the admin JSON API
// reads the counters (reminder_count, reminded_at) and the chat rows. No subscription run is needed. Needs the dashboard build.
//
// Knobs (env):
//   CHROME_BIN=/usr/bin/google-chrome        browser binary
//   E2E_REMINDER_HOURS=0.002                 REQUEST_REMINDER_HOURS of the test instances (a fraction of an hour)
//   E2E_ARTIFACTS=<dir>                      where failure screenshots are written (default: a temp dir, kept)
//   E2E_JOB_WAIT_SECONDS=90                  max wait for a fake-claude run to reach its state
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the request reminders in headless Chrome';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const FAKE_CLAUDE = path.join(ROOT, 'test-support', 'fake-claude.js');
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 90) * 1000;
const HOURS = process.env.E2E_REMINDER_HOURS || '0.002';
const PERIOD_MS = Number(HOURS) * 3600 * 1000; // one reminder period (N hours)
const API_KEY = 'e2e-reminders-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-reminders-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;

let tmp = '';
let roots = '';
let artifacts = '';
let chrome = null;
let cdp = null;
let page = null;
let projectSeq = 0;
const services = [];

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

/** The first array in an admin list body (the body itself when it is an array). */
const listOf = (body) => (Array.isArray(body) ? body : Object.values(body ?? {}).find(Array.isArray) ?? []);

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

/** Starts a run through the public API (the same call a caller makes). Returns the job id. */
async function postRun(origin, repoId, prompt) {
  const run = await fetch(`${origin}/${repoId}/run-agent`, {
    method: 'POST',
    headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt }),
  });
  assert.ok(run.ok, `run-agent on ${repoId} failed: ${run.status}`);
  return (await run.json()).id;
}

/** The input requests of one project (admin list, state=all). */
async function requestsOf(origin, repoId) {
  const r = await api(origin, 'GET', `/admin/api/requests?state=all&repoId=${encodeURIComponent(repoId)}`);
  assert.equal(r.status, 200, `list requests failed: ${r.status}`);
  return listOf(r.body);
}

/** One request of a project by id. */
async function requestById(origin, repoId, id) {
  return (await requestsOf(origin, repoId)).find((x) => Number(x.id) === Number(id)) ?? null;
}

/**
 * Runs a job that asks a question (fake claude) and waits until its input request is stored.
 * Returns that request (state, options, reminded_at, reminder_count, resume_after, ...).
 */
async function askJob(origin, repoId, prompt = '[[fake:needs_input]]') {
  const jobId = await postRun(origin, repoId, prompt);
  return until(async () => {
    const j = (await api(origin, 'GET', `/admin/api/jobs/${jobId}`)).body;
    if (!['succeeded', 'failed', 'timeout'].includes(j?.status)) return null;
    return (await requestsOf(origin, repoId)).find((r) => r.job_id === jobId) ?? null;
  }, { timeout: JOB_WAIT_MS, what: `job ${jobId} on ${repoId} to store its request` });
}

/** Chat messages of one conversation ('web' or 'project:<id>'). */
async function chatOf(origin, conversation) {
  const r = await api(origin, 'GET', `/admin/api/chat/messages?conversation=${encodeURIComponent(conversation)}&limit=200`);
  assert.equal(r.status, 200, `chat failed: ${r.status}`);
  return listOf(r.body);
}

/** Whether a chat message is the reminder of this request (the text the reminder check posts). */
const isReminderOf = (m, req) => String(m.text ?? '').startsWith(`Reminder: #${req.id} ${req.repo_id} is waiting for your answer since `);

/** The reminder messages of this request in one conversation. */
async function remindersIn(origin, conversation, req) {
  return (await chatOf(origin, conversation)).filter((m) => isReminderOf(m, req));
}

/** Starts a service instance (temp folders, never the project .env or DB) and waits until it answers. Same name = same DB. */
const keys = {};
async function startService(name, extraEnv = {}) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  keys[name] ??= crypto.randomBytes(32).toString('base64');
  const proc = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], { cwd: ROOT, env: serviceEnv(name, extraEnv), stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  proc.stdout.setEncoding('utf8').on('data', (c) => { log += c; });
  proc.stderr.setEncoding('utf8').on('data', (c) => { log += c; });
  services.push(proc);
  const m = await until(() => /Listening on :(\d+)/.exec(log), { timeout: 30000, what: `${name} to listen` }).catch((err) => {
    throw new Error(`${err.message}\n${log}`);
  });
  const origin = `http://127.0.0.1:${m[1]}`;
  await until(async () => (await api(origin, 'GET', '/admin/api/summary')).status === 200, { timeout: 30000, what: `${name} admin API` });
  return { origin, proc, log: () => log };
}

/** The environment of a test instance: reminders on at the test fraction, checked every second, unless overridden. */
function serviceEnv(name, extraEnv = {}) {
  const dir = path.join(tmp, name);
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    MASTER_KEY: keys[name],
    API_KEY,
    ADMIN_USER,
    ADMIN_PASSWORD: ADMIN_PASS,
    DB_FILE: path.join(dir, 'db.sqlite'),
    JOBS_FILE: path.join(dir, 'jobs.jsonl'),
    WORKSPACE_ROOT: path.join(dir, 'ws'),
    EXISTING_SOURCE_ROOTS: roots,
    CLAUDE_BIN: FAKE_CLAUDE,
    ORCHESTRATOR_DAILY_TURNS: '0',
    REQUEST_REMINDER_HOURS: HOURS,
    REQUEST_REMINDER_CHECK_SECONDS: '1',
    PORT: '0',
    ...extraEnv,
  };
}

/** Stops a service instance and waits for its process to exit (no-op if it already exited). */
function stopService(proc) {
  return new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
    proc.once('exit', resolve);
    proc.kill('SIGTERM');
  });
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
    targetId,
    goto: (url) => send('Page.navigate', { url }),
    async eval(expr) {
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    },
  };
}

/** Opens a URL in a fresh tab (the previous tab is closed first: Chrome allows six HTTP/1.1 connections per host). */
async function openTab(url) {
  if (page?.targetId) await cdp.send('Target.closeTarget', { targetId: page.targetId }).catch(() => {});
  page = await newPage();
  await page.goto(url);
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

// ---- page helpers -------------------------------------------------------------------------------------------------

const DRAWER = '[data-testid="project-chat"]';
/** innerText of every message in the open project chat drawer, of the given role. */
const drawerMessages = (p, role) => p.eval(`[...document.querySelectorAll('${DRAWER} [data-testid="chat-message-${role}"]')].map((e) => e.innerText)`);

// ---- suite --------------------------------------------------------------------------------------------------------

describe('request reminders in headless Chrome (interactive-long-running-jobs 024)', { skip: SKIP }, () => {
  /** @type {string} */ let base = '';

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-reminders-'));
    roots = fs.mkdtempSync(path.join(tmp, 'roots-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-reminders-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
    base = (await startService('instance-reminders')).origin;
    await launchChrome();
  });

  after(async () => {
    try { cdp?.ws.close(); } catch { /* ignore */ }
    chrome?.kill();
    for (const proc of services) await stopService(proc);
    console.log(`E2E artifacts: ${artifacts}`);
  });

  test('E2E-1 / AC1: a request unanswered past the reminder time shows "Reminder: #N <project> is waiting for your answer" with its option buttons in the project chat and the web chat, and its counters are stored',
    { timeout: JOB_WAIT_MS + 60000 }, withShot('E2E-1', async () => {
      const repo = await newProject(base, 'rem-e1');
      const req = await askJob(base, repo);
      assert.equal(req.state, 'open', JSON.stringify(req));
      assert.ok(req.options.length >= 2, `the asked job has two options: ${JSON.stringify(req.options)}`);

      // Project chat (repo page, drawer opened by the deep link ?chat=1).
      await openTab(`${base}/admin/repos/${repo}?chat=1`);
      await until(() => page.eval(`document.querySelector('${DRAWER}') !== null`), { timeout: JOB_WAIT_MS, what: 'project chat drawer' });
      const drawerText = await until(async () => (await drawerMessages(page, 'system')).find((t) => t.includes(`Reminder: #${req.id} ${repo} is waiting for your answer since`)),
        { timeout: JOB_WAIT_MS, what: 'reminder in the project chat' });
      assert.ok(drawerText.includes(`is waiting for your answer since `) && drawerText.includes(`ago: ${req.question}`), drawerText);
      await until(() => page.eval(`document.querySelector('[data-testid="request-option-${req.id}-2"]') !== null`), { what: 'option buttons on the reminder' });
      assert.ok((await page.eval(`document.querySelector('[data-testid="request-option-${req.id}-2"]').textContent`)).includes(req.options[1]));

      // Web chat (global assistant chat page).
      await openTab(`${base}/admin/chat`);
      await until(() => page.eval(`document.querySelector('[data-testid="chat-messages"]') !== null`), { what: 'web chat page' });
      await until(() => page.eval(`(document.querySelector('[data-testid="chat-messages"]')?.innerText ?? '').includes('Reminder: #${req.id} ${repo} is waiting for your answer since')`),
        { timeout: JOB_WAIT_MS, what: 'reminder in the web chat' });

      // Counters (AC1: reminded_at and reminder_count are stored with the reminder).
      const stored = await requestById(base, repo, req.id);
      assert.ok(stored.reminded_at, `reminded_at is stored: ${JSON.stringify(stored)}`);
      assert.ok(stored.reminder_count >= 1, `reminder_count is stored: ${stored.reminder_count}`);
      assert.ok((await remindersIn(base, `project:${repo}`, req)).length >= 1, 'project chat has the reminder (API)');
      assert.ok((await remindersIn(base, 'web', req)).length >= 1, 'web chat has the reminder (API)');
    }));

  test('G1 / AC2 (coverage gap): a request with a usage-limit timer still in the future, and a request that is no longer open, get no reminder; an open request in the same window does',
    { timeout: JOB_WAIT_MS * 3 }, async () => {
      const timerRepo = await newProject(base, 'rem-g1-timer');
      const reset = new Date(Date.now() + 180000).toISOString(); // the timer fires after the test has ended
      const timerReq = await askJob(base, timerRepo, `[[fake:usage_limit=${reset}]]`);
      assert.equal(timerReq.state, 'open', JSON.stringify(timerReq));
      assert.ok(timerReq.resume_after, `the request has a resume time: ${JSON.stringify(timerReq)}`);

      const closedRepo = await newProject(base, 'rem-g1-closed');
      const closedReq = await askJob(base, closedRepo);
      const ab = await api(base, 'POST', `/admin/api/requests/${closedReq.id}/abandon`);
      assert.ok(ab.status >= 200 && ab.status < 300, `abandon failed: ${ab.status} ${JSON.stringify(ab.body)}`);

      const controlRepo = await newProject(base, 'rem-g1-control');
      const controlReq = await askJob(base, controlRepo);
      // The control is due in the same check as the two above, so it proves the window is live before the negative asserts.
      await until(async () => (await remindersIn(base, `project:${controlRepo}`, controlReq)).length >= 1,
        { timeout: JOB_WAIT_MS, what: 'reminder of the open control request' });

      const timerStored = await requestById(base, timerRepo, timerReq.id);
      assert.equal(timerStored.reminder_count, 0, 'the timer request is not reminded');
      assert.equal(timerStored.reminded_at, null);
      assert.equal((await remindersIn(base, `project:${timerRepo}`, timerReq)).length, 0, 'no reminder in the timer project chat');
      assert.equal((await remindersIn(base, 'web', timerReq)).length, 0, 'no reminder in the web chat');

      const closedStored = await requestById(base, closedRepo, closedReq.id);
      assert.notEqual(closedStored.state, 'open', 'the abandoned request is closed');
      assert.equal(closedStored.reminder_count, 0, 'the closed request is not reminded');
      assert.equal((await remindersIn(base, `project:${closedRepo}`, closedReq)).length, 0, 'no reminder for the closed request');
      assert.equal((await remindersIn(base, 'web', closedReq)).length, 0, 'no reminder for the closed request in the web chat');
    });

  test('G3 / AC1 (coverage gap): a request is reminded at most 3 times',
    { timeout: JOB_WAIT_MS + 8 * PERIOD_MS }, async () => {
      const repo = await newProject(base, 'rem-g3');
      const req = await askJob(base, repo);
      await until(async () => ((await requestById(base, repo, req.id))?.reminder_count ?? 0) >= 3,
        { timeout: JOB_WAIT_MS, what: 'third reminder' });
      const reachedAt = Date.now();
      // Two more periods pass with the request still open: a fourth reminder would be due by now.
      await until(() => Date.now() > reachedAt + 2 * PERIOD_MS + 1000, { timeout: 2 * PERIOD_MS + 15000, what: 'two more reminder periods' });
      const stored = await requestById(base, repo, req.id);
      assert.equal(stored.reminder_count, 3, `reminder_count stays at 3: ${stored.reminder_count}`);
      assert.equal((await remindersIn(base, `project:${repo}`, req)).length, 3, 'exactly 3 reminders in the project chat');
      assert.equal((await remindersIn(base, 'web', req)).length, 3, 'exactly 3 reminders in the web chat');
    });

  test('G4 / AC4 (coverage gap): after a restart the reminder continues from the stored reminded_at: no reminder at startup, the next one one period after the stored time',
    { timeout: JOB_WAIT_MS + 8 * PERIOD_MS }, async () => {
      const name = 'instance-restart';
      const first = await startService(name);
      const repo = await newProject(first.origin, 'rem-g4');
      const req = await askJob(first.origin, repo);
      const before = await until(async () => {
        const r = await requestById(first.origin, repo, req.id);
        return r?.reminder_count >= 1 ? r : null;
      }, { timeout: JOB_WAIT_MS, what: 'first reminder before the restart' });
      await stopService(first.proc);

      const again = await startService(name); // same database: the counters survive
      const afterStart = Date.now();
      const stored = await requestById(again.origin, repo, req.id);
      assert.ok(stored, 'the request survives the restart');
      if (afterStart < Date.parse(before.reminded_at) + PERIOD_MS) {
        assert.equal(stored.reminder_count, 1, `no duplicate reminder at startup (reminded_at ${before.reminded_at})`);
      }
      const second = await until(async () => {
        const r = await requestById(again.origin, repo, req.id);
        return r?.reminder_count >= 2 ? r : null;
      }, { timeout: JOB_WAIT_MS, what: 'second reminder after the restart' });
      const gap = Date.parse(second.reminded_at) - Date.parse(before.reminded_at);
      assert.ok(gap >= PERIOD_MS - 50, `second reminder came ${gap} ms after the first; expected at least ${PERIOD_MS} ms`);
      await stopService(again.proc);
    });

  test('G5 / AC3 (coverage gap): REQUEST_REMINDER_HOURS=0 turns reminders off',
    { timeout: JOB_WAIT_MS + 4 * PERIOD_MS }, async () => {
      const off = await startService('instance-off', { REQUEST_REMINDER_HOURS: '0' });
      const repo = await newProject(off.origin, 'rem-g5');
      const req = await askJob(off.origin, repo);
      const askedAt = Date.now();
      await until(() => Date.now() > askedAt + 2 * PERIOD_MS + 1000, { timeout: 2 * PERIOD_MS + 15000, what: 'two reminder periods with reminders off' });
      const stored = await requestById(off.origin, repo, req.id);
      assert.equal(stored.reminder_count, 0, 'no reminder counted');
      assert.equal((await remindersIn(off.origin, `project:${repo}`, req)).length, 0, 'no reminder in the project chat');
      assert.equal((await remindersIn(off.origin, 'web', req)).length, 0, 'no reminder in the web chat');
      await stopService(off.proc);
    });

  test('G6 / AC3 (coverage gap): invalid REQUEST_REMINDER_HOURS values (negative, not a number, above 168) stop the service at startup',
    { timeout: 120000 }, async () => {
      for (const bad of ['-1', 'soon', '169']) {
        const name = `instance-invalid-${bad.replace(/[^a-z0-9]/gi, 'x')}`;
        fs.mkdirSync(path.join(tmp, name), { recursive: true });
        keys[name] ??= crypto.randomBytes(32).toString('base64');
        const proc = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], { cwd: ROOT, env: serviceEnv(name, { REQUEST_REMINDER_HOURS: bad }), stdio: ['ignore', 'pipe', 'pipe'] });
        let log = '';
        proc.stdout.setEncoding('utf8').on('data', (c) => { log += c; });
        proc.stderr.setEncoding('utf8').on('data', (c) => { log += c; });
        const code = await until(() => (proc.exitCode !== null ? { code: proc.exitCode } : null), { timeout: 30000, what: `exit for REQUEST_REMINDER_HOURS=${bad}` });
        assert.notEqual(code.code, 0, `REQUEST_REMINDER_HOURS=${bad} must not start`);
        assert.match(log, /REQUEST_REMINDER_HOURS/, `the startup problem names the setting (REQUEST_REMINDER_HOURS=${bad}): ${log}`);
        assert.doesNotMatch(log, /Listening on :/, 'the service did not listen');
      }
    });
});
