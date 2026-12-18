// Browser E2E for the job page "Send to agent" composer (interactive-long-running-jobs 022, E2E-1..4 plus gaps for AC1 and AC5).
// Opt-in: E2E=1 node --test test/e2e-job-page-send-to-agent.test.js
//
// How it runs: starts one service instance (child process, temp DB/JOBS/WORKSPACE folders, never the project .env or DB)
// on an ephemeral port with EXISTING_SOURCE_ROOTS=<temp folder>. Every test creates its own in-place projects through the
// admin API. Running jobs are fake-claude runs: [[fake:idle=<sec>]] prints its init line and then stays silent, so the job is
// `running` long enough for the browser to act; [[fake:background=open-orphan-hang]] also leaves a background task open.
// No subscription run is needed. The browser is headless Chrome driven over the DevTools protocol. Needs the dashboard build (npm run build).
//
// Knobs (env):
//   CHROME_BIN=/usr/bin/google-chrome        browser binary
//   E2E_ARTIFACTS=<dir>                      where failure screenshots are written (default: a temp dir, kept)
//   E2E_JOB_WAIT_SECONDS=60                  max wait for a fake-claude job to reach a status
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the job page composer in headless Chrome';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const FAKE_CLAUDE = path.join(ROOT, 'test-support', 'fake-claude.js');
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 60) * 1000;
const API_KEY = 'e2e-api-key-send-to-agent-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-admin-password-send-to-agent-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
// Copied from web/src/lib/sendToAgent.ts (the browser suites do not import the web sources).
const COMPOSER_HINT = 'Sending interrupts the agent; it continues with your message. Background tasks it started (for example a running workflow) are stopped and the agent is told to restart them.';
const NOT_STARTED_TEXT = 'The agent has not started yet';
const DEPLOY_CONFIRM = 'Send this to a deploy agent?';
const SENT_PENDING = 'Sent; the agent continues shortly';
const FINISHED_TEXT = 'The job is no longer running';
const TERMINAL = ['cancelled', 'failed', 'succeeded', 'timeout'];

const TEXTAREA = '[data-testid="send-text"]';
const SEND_BUTTON = '[data-testid="send-button"]';
const PANEL = '[data-testid="send-to-agent"]';

let tmp = '';
let artifacts = '';
let roots = '';
const services = [];
let chrome = null;
let cdp = null;
let page = null;
let base = '';
let pidfile = '';

const stamp = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const jobUrl = (id) => `${base}/admin/jobs/${encodeURIComponent(id)}`;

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

let projectSeq = 0;
/** Creates an in-place project with a unique id through the admin API. Returns the id. `extra` is merged into the body (e.g. projectType). */
async function newProject(origin, label, extra = {}) {
  const id = `e2e-${label}-${Date.now().toString(36)}-${++projectSeq}`;
  const dir = makeProject(id);
  const created = await api(origin, 'POST', '/admin/api/repos', { id, sourcePath: dir, ...extra });
  assert.ok(created.status === 200 || created.status === 201, `create ${id} failed: ${created.status} ${JSON.stringify(created.body)}`);
  return id;
}

/** Starts a run through the public API (the same call a caller makes). Returns the job id. */
async function startRun(origin, repoId, prompt) {
  const run = await fetch(`${origin}/${repoId}/run-agent`, {
    method: 'POST',
    headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt }),
  });
  assert.ok(run.ok, `run-agent on ${repoId} failed: ${run.status}`);
  return (await run.json()).id;
}

/** The admin view of one job. */
async function jobOf(origin, id) {
  return (await api(origin, 'GET', `/admin/api/jobs/${id}`)).body;
}

/** Waits until the job is `running` (claude has started: the init line has been printed). */
async function waitRunning(origin, id) {
  return until(async () => (await jobOf(origin, id))?.status === 'running' ? true : null, { timeout: JOB_WAIT_MS, what: `job ${id} to run` });
}

/** Waits until the job reaches one of the given statuses and returns it. */
async function waitStatus(origin, id, statuses, timeout = JOB_WAIT_MS) {
  return until(async () => {
    const j = await jobOf(origin, id);
    return statuses.includes(j?.status) ? j : null;
  }, { timeout, what: `job ${id} to reach ${statuses.join('/')}` });
}

/** Cancels a job through the admin API so no fake claude outlives the test (ignores jobs already finished). */
async function cancelQuietly(origin, id) {
  await api(origin, 'POST', `/admin/api/jobs/${id}/cancel`, {}).catch(() => {});
}

/** Starts the service instance (temp folders, never the project .env or DB) and waits until it answers. */
async function startService(name) {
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
    CLAUDE_BIN: FAKE_CLAUDE,
    FAKE_CLAUDE_PIDFILE: pidfile, // written by [[fake:background=open-orphan-hang]] with the pid of its background sleep
    ORCHESTRATOR_DAILY_TURNS: '0',
    PORT: '0',
  };
  const proc = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  proc.stdout.setEncoding('utf8').on('data', (c) => { log += c; });
  proc.stderr.setEncoding('utf8').on('data', (c) => { log += c; });
  services.push({ proc, name });
  const m = await until(() => /Listening on :(\d+)/.exec(log), { timeout: 30000, what: `${name} to listen` }).catch((err) => {
    throw new Error(`${err.message}\n${log}`);
  });
  const origin = `http://127.0.0.1:${m[1]}`;
  await until(async () => (await api(origin, 'GET', '/admin/api/summary')).status === 200, { timeout: 30000, what: `${name} admin API` });
  return origin;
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
        for (const l of this.#listeners) if (l.sessionId === m.sessionId && l.method === m.method) l.fn(m.params);
        return;
      }
      if (!m.id || !this.#pending.has(m.id)) return;
      const p = this.#pending.get(m.id);
      this.#pending.delete(m.id);
      if (m.error) p.reject(new Error(`${m.error.message}`));
      else p.resolve(m.result);
    };
  }
  listen(sessionId, method, fn) {
    this.#listeners.push({ sessionId, method, fn });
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
    on: (method, fn) => cdp.listen(sessionId, method, fn),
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

// ---- page helpers -------------------------------------------------------------------------------------------------

/** Opens a URL in a fresh tab (the previous tab is closed first: Chrome allows six HTTP/1.1 connections per host). */
async function openPage(url) {
  if (page?.targetId) await cdp.send('Target.closeTarget', { targetId: page.targetId }).catch(() => {});
  const p = await newPage();
  page = p;
  await p.goto(url);
  await until(() => p.eval(`document.querySelector('[data-testid="job-status"]') !== null`), { what: 'job page to load' });
  return p;
}

/** Waits until the composer's textarea is enabled (the job is running). */
async function composerEnabled(p) {
  await until(() => p.eval(`(() => { const t = document.querySelector('${TEXTAREA}'); return !!t && !t.disabled; })()`), { what: 'composer enabled' });
}

/** Focuses the composer and inserts text with real input events, so React sees the change. */
async function typeInComposer(p, value) {
  await until(() => p.eval(`(() => { const el = document.querySelector('${TEXTAREA}'); if (!el || el.disabled) return false; el.focus(); return document.activeElement === el; })()`),
    { what: 'composer focus' });
  await p.send('Input.insertText', { text: value });
}

/** Ctrl+Enter, the composer's send shortcut. */
async function pressCtrlEnter(p) {
  await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 2, text: '\r' });
  await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 2 });
}

/** Clicks Send once the button is enabled. */
async function clickSend(p) {
  await until(() => p.eval(`(() => { const b = document.querySelector('${SEND_BUTTON}'); return !!b && !b.disabled; })()`), { what: 'Send button enabled' });
  await p.eval(`document.querySelector('${SEND_BUTTON}').click()`);
}

/** innerText of the composer panel, or null when it is not rendered. */
const panelText = (p) => p.eval(`document.querySelector('${PANEL}')?.innerText ?? null`);

/** Text of the composer's inline error alert (role=alert inside the panel), or null. */
const composerError = (p) => p.eval(`document.querySelector('${PANEL} [role="alert"]')?.innerText ?? null`);

/** Current value of the composer's textarea. */
const composerValue = (p) => p.eval(`document.querySelector('${TEXTAREA}')?.value ?? null`);

/** Event-stream bubbles of a kind (user-message, event-warning) that contain text, on the open page. */
const eventText = (p, testId, text) => p.eval(`[...document.querySelectorAll('[data-testid="${testId}"]')].map((e) => e.innerText).find((t) => t.includes(${JSON.stringify(text)})) ?? null`);

/** Chain rows on the open page: count and which row is the current run. */
const chainRows = (p) => p.eval(`[...document.querySelectorAll('[data-testid="chain-row"]')].map((e) => e.getAttribute('aria-current') === 'true')`);

// ---- suite --------------------------------------------------------------------------------------------------------

describe('job page "Send to agent" composer in headless Chrome (interactive-long-running-jobs 022)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-send-to-agent-'));
    roots = fs.mkdtempSync(path.join(tmp, 'roots-'));
    pidfile = path.join(tmp, 'background.pid');
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-send-to-agent-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
    base = await startService('instance-send-to-agent');
    await launchChrome();
  });

  after(() => {
    try { cdp?.ws.close(); } catch { /* ignore */ }
    chrome?.kill();
    for (const s of services) s.proc.kill('SIGTERM');
    console.log(`E2E artifacts: ${artifacts}`);
  });

  test('E2E-1 / AC1, AC2, AC3: a message typed in "Send to agent" on a running job shows as a bubble, and the page follows the job to run 2',
    { timeout: 150000 }, withShot('E2E-1', async () => {
      const a = await newProject(base, 'send-a');
      const job = await startRun(base, a, '[[fake:idle=90]] refactor the parser');
      await waitRunning(base, job);

      const p = await openPage(jobUrl(job));
      await composerEnabled(p);
      assert.ok((await panelText(p)).includes(COMPOSER_HINT), 'the hint about interrupting the agent is shown under the box while running');
      const text = `also cover the empty-input case ${stamp()}`;
      await typeInComposer(p, text);
      await clickSend(p);

      // AC2: at once, the notice says the agent continues shortly (the page may follow the chain right after, so keep the check tolerant).
      const sent = await until(() => p.eval(`document.querySelector('[data-testid="send-sent"]')?.innerText ?? null`), { timeout: 3000, what: 'sent notice' }).catch(() => null);
      if (sent !== null) assert.ok(sent.includes(SENT_PENDING) || sent.includes('the agent continues as run'), `sent notice: ${sent}`);

      // AC3: the page follows the job to its resume run (run 2) once, without a click.
      const resume = await waitStatus(base, job, TERMINAL);
      assert.ok(resume.continued_by, 'the message ends run 1 and a resume run continues the chain');
      const resumeId = resume.continued_by;
      await until(() => p.eval(`location.pathname.endsWith('/jobs/${resumeId}')`), { timeout: 30000, what: `the page to follow to ${resumeId}` });

      const run2 = await waitStatus(base, resumeId, ['succeeded', 'failed', 'timeout']);
      assert.equal(run2.status, 'succeeded', `resume run failed: ${run2.error ?? ''}`);
      assert.equal(run2.resume_of, job, 'run 2 resumes run 1');
      assert.equal(run2.continue_reason, 'message', 'run 2 is a message run');
      assert.equal(run2.run_index, 2, 'run 2 is the second run of the chain');
      assert.ok(String(run2.prompt).includes(text), 'the resume run prompt carries the typed message');

      // AC3: the chain panel highlights the new run (the second row is the current one).
      await until(async () => { const rows = await chainRows(p); return rows.length === 2 && rows[1] === true && rows[0] === false; }, { what: 'chain panel to highlight run 2' });

      // AC2: the message appears in the event stream as a bubble with the actor and time (checked on run 2, then on run 1).
      let bubble = await until(() => eventText(p, 'user-message', text), { timeout: 30000, what: 'message bubble on run 2' }).catch(() => null);
      if (!bubble) {
        const q = await openPage(jobUrl(job));
        bubble = await until(() => eventText(q, 'user-message', text), { timeout: 30000, what: 'message bubble on run 1' });
      }
      assert.match(bubble, /\d{1,2}:\d{2}/, 'the bubble shows the time');
      assert.ok(bubble.includes(ADMIN_USER), `the bubble names the actor: ${bubble}`);
    }));

  test('E2E-2 / AC4: sending just after the job ended shows "job is not running" inline and keeps the text in the box',
    { timeout: 150000 }, withShot('E2E-2', async () => {
      const b = await newProject(base, 'send-b');
      const job = await startRun(base, b, '[[fake:idle=90]] write the summary');
      await waitRunning(base, job);

      const p = await openPage(jobUrl(job));
      await composerEnabled(p);
      const text = `the summary must list the open issues ${stamp()}`;
      await typeInComposer(p, text);

      // Serve the job's GET the "running" snapshot taken now, so the page still shows "running" after the job has ended.
      const snapshot = Buffer.from(JSON.stringify(await jobOf(base, job))).toString('base64');
      p.on('Fetch.requestPaused', (params) => {
        p.send('Fetch.fulfillRequest', { requestId: params.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: snapshot }).catch(() => {});
      });
      await p.send('Fetch.enable', { patterns: [{ urlPattern: `${base}/admin/api/jobs/${job}`, requestStage: 'Request' }] });
      await api(base, 'POST', `/admin/api/jobs/${job}/cancel`, {});
      await waitStatus(base, job, ['cancelled']);
      await clickSend(p);

      const err = await until(() => composerError(p), { timeout: 30000, what: 'inline error in the composer' });
      assert.match(err, /job is not running/, `the inline error says the job is not running: ${err}`);
      assert.equal(await composerValue(p), text, 'the text stays in the box after the refused send');
      const after = await jobOf(base, job);
      assert.equal(after.continued_by ?? null, null, 'the refused message created no resume run');

      await p.send('Fetch.disable');
    }));

  test('E2E-3 / AC5: on a deploy project, Ctrl+Enter asks "Send this to a deploy agent?" and nothing is sent before Send is confirmed',
    { timeout: 150000 }, withShot('E2E-3', async () => {
      const dp = await newProject(base, 'send-deploy', { projectType: 'deploy' });
      const job = await startRun(base, dp, '[[fake:idle=90]] apply the migration');
      await waitRunning(base, job);

      const p = await openPage(jobUrl(job));
      await composerEnabled(p);
      const text = `also run the smoke test ${stamp()}`;
      await typeInComposer(p, text);
      await pressCtrlEnter(p);

      await until(() => p.eval(`document.body.innerText.includes(${JSON.stringify(DEPLOY_CONFIRM)})`), { what: 'deploy confirm popover' });
      const before = await jobOf(base, job);
      assert.equal(before.status, 'running', 'the job still runs while the popover is open');
      assert.equal(before.continued_by ?? null, null, 'nothing is sent before the confirm');
      assert.equal(await composerValue(p), text, 'the text is still in the box while the popover is open');

      // Cancel closes the popover and sends nothing.
      await p.eval(`[...document.querySelectorAll('.ant-popover button')].find((b) => b.offsetParent !== null && b.innerText.trim() === 'Cancel').click()`);
      await until(() => p.eval(`!document.body.innerText.includes(${JSON.stringify(DEPLOY_CONFIRM)})`), { what: 'popover to close on Cancel' });
      assert.equal((await jobOf(base, job)).continued_by ?? null, null, 'Cancel sends nothing');

      // Ctrl+Enter again, then confirm: the message is sent.
      await pressCtrlEnter(p);
      await until(() => p.eval(`document.body.innerText.includes(${JSON.stringify(DEPLOY_CONFIRM)})`), { what: 'deploy confirm popover again' });
      await p.eval(`[...document.querySelectorAll('.ant-popover button')].find((b) => b.offsetParent !== null && b.innerText.trim() === 'Send').click()`);

      const after = await waitStatus(base, job, TERMINAL);
      assert.ok(after.continued_by, 'the confirmed message continues the job as a resume run');
      const resume = await waitStatus(base, after.continued_by, ['succeeded', 'failed', 'timeout']);
      assert.equal(resume.continue_reason, 'message');
      assert.ok(String(resume.prompt).includes(text), 'the resume run prompt carries the confirmed text');
    }));

  test('E2E-4 / inherited 018 E2E-4: a message to a running job with a background task open shows the "stopped" warning; run 2 starts with no leftover background process',
    { timeout: 150000 }, withShot('E2E-4', async () => {
      const c = await newProject(base, 'send-bg');
      const job = await startRun(base, c, '[[fake:background=open-orphan-hang]] start the background workflow');
      await waitRunning(base, job);
      // The fake writes the background sleep's pid once it has started it.
      const pid = await until(() => (fs.existsSync(pidfile) ? Number(fs.readFileSync(pidfile, 'utf8').trim()) : null), { timeout: 30000, what: 'background pid file' });

      const p = await openPage(jobUrl(job));
      await composerEnabled(p);
      const text = `continue without the workflow ${stamp()}`;
      await typeInComposer(p, text);
      await clickSend(p);

      const after = await waitStatus(base, job, TERMINAL);
      assert.ok(after.continued_by, 'the message continues the job as run 2');
      const run2 = await waitStatus(base, after.continued_by, ['succeeded', 'failed', 'timeout']);
      assert.equal(run2.status, 'succeeded', `run 2 failed: ${run2.error ?? ''}`);
      assert.equal(run2.continue_reason, 'message');

      // The warning is an event of the job's stream: look on run 1, then on run 2.
      const warning = `background task fake workflow was stopped to deliver your message`;
      const q1 = await openPage(jobUrl(job));
      let shown = await until(() => eventText(q1, 'event-warning', warning), { timeout: 30000, what: 'stopped warning on run 1' }).catch(() => null);
      if (!shown) {
        const q2 = await openPage(jobUrl(after.continued_by));
        shown = await until(() => eventText(q2, 'event-warning', warning), { timeout: 30000, what: 'stopped warning on run 2' });
      }
      assert.ok(shown.includes(warning), `the warning names the stopped task: ${shown}`);

      // No leftover background process: the pid is gone (or a zombie) once run 2 has started.
      const alive = (() => {
        try {
          const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
          return !/\) Z /.test(stat);
        } catch { return false; }
      })();
      assert.equal(alive, false, `background process ${pid} is still running`);
    }));

  test('AC1 (gap): while running the composer shows the hint and a byte counter, and refuses a message over 8 kB with the Send button disabled',
    { timeout: 150000 }, withShot('AC1-running-rules', async () => {
      const e = await newProject(base, 'send-rules');
      const job = await startRun(base, e, '[[fake:idle=90]] long analysis');
      await waitRunning(base, job);

      const p = await openPage(jobUrl(job));
      await composerEnabled(p);
      assert.ok((await panelText(p)).includes(COMPOSER_HINT), 'the hint is shown while running');
      await until(() => p.eval(`document.querySelector('[data-testid="send-counter"]')?.innerText === '0 / 8192 bytes'`), { what: 'empty counter' });

      await typeInComposer(p, 'héllo');
      await until(() => p.eval(`document.querySelector('[data-testid="send-counter"]')?.innerText === '6 / 8192 bytes'`), { what: 'UTF-8 byte counter' });

      await p.eval(`(() => { const el = document.querySelector('${TEXTAREA}'); el.select(); })()`);
      await p.send('Input.insertText', { text: 'a'.repeat(8193) });
      await until(() => p.eval(`document.querySelector('[data-testid="send-counter"]')?.innerText === '8193 / 8192 bytes'`), { what: 'over-limit counter' });
      await until(() => p.eval(`document.querySelector('${SEND_BUTTON}')?.disabled === true`), { what: 'Send disabled over the limit' });
      await pressCtrlEnter(p);
      assert.equal(await composerError(p), null, 'nothing was sent over the limit');
      assert.equal((await jobOf(base, job)).status, 'running', 'the job is still running');
      await cancelQuietly(base, job);
    }));

  test('AC1 (gap): a queued job shows "The agent has not started yet" with the box disabled and no hint',
    { timeout: 150000 }, withShot('AC1-queued', async () => {
      const f = await newProject(base, 'send-queued');
      const first = await startRun(base, f, '[[fake:idle=90]] first long task');
      await waitRunning(base, first);
      const second = await startRun(base, f, '[[fake:idle=90]] second task waits');
      await until(async () => (await jobOf(base, second))?.status === 'queued' ? true : null, { what: 'second job to be queued' });

      const p = await openPage(jobUrl(second));
      await until(() => p.eval(`document.querySelector('[data-testid="send-not-started"]')?.innerText ?? null`), { what: 'not-started notice' })
        .then((t) => assert.equal(t, NOT_STARTED_TEXT));
      assert.equal(await p.eval(`document.querySelector('${TEXTAREA}')?.disabled`), true, 'the box is disabled');
      assert.equal(await p.eval(`document.querySelector('${SEND_BUTTON}')?.disabled`), true, 'Send is disabled');
      assert.equal((await panelText(p)).includes(COMPOSER_HINT), false, 'the hint is shown only while running');

      await cancelQuietly(base, second);
      await cancelQuietly(base, first);
    }));

  test('AC1 (gap): a finished job hides the composer',
    { timeout: 150000 }, withShot('AC1-finished', async () => {
      const g = await newProject(base, 'send-finished');
      const job = await startRun(base, g, 'say hello');
      await waitStatus(base, job, ['succeeded']);

      const p = await openPage(jobUrl(job));
      await until(() => p.eval(`document.querySelector('[data-testid="prompt-text"]') !== null`), { what: 'job page content' });
      assert.equal(await p.eval(`document.querySelector('${PANEL}')`), null, 'the Send to agent panel is not rendered for a finished job');
    }));

  test('AC5 (gap): on a normal (dev) project Ctrl+Enter sends at once, with no confirm popover',
    { timeout: 150000 }, withShot('AC5-dev-no-confirm', async () => {
      const h = await newProject(base, 'send-dev');
      const job = await startRun(base, h, '[[fake:idle=90]] dev task');
      await waitRunning(base, job);

      const p = await openPage(jobUrl(job));
      await composerEnabled(p);
      const text = `keep the tests green ${stamp()}`;
      await typeInComposer(p, text);
      await pressCtrlEnter(p);

      const after = await waitStatus(base, job, TERMINAL);
      assert.ok(after.continued_by, 'Ctrl+Enter sent the message without a confirm');
      assert.equal(await p.eval(`document.body.innerText.includes(${JSON.stringify(DEPLOY_CONFIRM)})`), false, 'no deploy confirm on a dev project');
      const resume = await waitStatus(base, after.continued_by, ['succeeded', 'failed', 'timeout']);
      assert.ok(String(resume.prompt).includes(text), 'the resume run prompt carries the message');
    }));
});
