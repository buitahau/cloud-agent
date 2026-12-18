// Browser E2E for the job page progress line and the compact notice (interactive-long-running-jobs 013, E2E-1..2 plus gaps).
// Opt-in: E2E=1 node --test test/e2e-progress-and-compact-events.test.js
//
// How it runs: starts one service instance (child process, temp DB/JOBS/WORKSPACE folders, never the project .env or DB)
// on an ephemeral port with EXISTING_SOURCE_ROOTS=<temp folder>. Jobs are fake-claude runs: [[fake:active=<sec>]] prints
// two assistant turns (usage + a Bash tool_use) and then stays silent, so the job is `running` while the 30 s progress tick
// fires; [[fake:compact=auto]] prints the compaction line (contract item 14). No subscription run is needed.
// The browser is headless Chrome driven over the DevTools protocol. Needs the dashboard build (npm run build).
//
// Knobs (env):
//   CHROME_BIN=/usr/bin/google-chrome        browser binary
//   E2E_ARTIFACTS=<dir>                      where failure screenshots are written (default: a temp dir, kept)
//   E2E_JOB_WAIT_SECONDS=60                  max wait for a fake-claude job to reach a status
import { test, describe, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the progress line in headless Chrome';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const FAKE_CLAUDE = path.join(ROOT, 'test-support', 'fake-claude.js');
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 60) * 1000;
const API_KEY = 'e2e-api-key-progress-events-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-admin-password-progress-events-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
const TERMINAL = ['cancelled', 'failed', 'succeeded', 'timeout'];
// The active fake prints 2 assistant lines (17 + 8 tokens) and a Bash tool_use; the progress tick counts them.
const PROGRESS_RE = /^Running \S+ · 2 turns · 25 tokens · last tool: Bash · silent \d+s$/;

let tmp = '';
let artifacts = '';
let roots = '';
const services = [];
let chrome = null;
let cdp = null;
let page = null;
let base = '';
let pidfile = '';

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

// ---- page helpers ----

/** Opens a URL in a fresh tab (the previous tab is closed first: Chrome allows six HTTP/1.1 connections per host). */
async function openPage(url) {
  if (page?.targetId) await cdp.send('Target.closeTarget', { targetId: page.targetId }).catch(() => {});
  const p = await newPage();
  page = p;
  await p.goto(url);
  await until(() => p.eval(`document.querySelector('[data-testid="job-status"]') !== null`), { what: 'job page to load' });
  return p;
}

// ---- suite --------------------------------------------------------------------------------------------------------

const jobUrl = (id) => `${base}/admin/jobs/${encodeURIComponent(id)}`;
const started = [];
/** Starts a run and remembers it, so a failing test cannot leave a fake claude holding the job lane. */
async function startTracked(origin, repoId, prompt) {
  const id = await startRun(origin, repoId, prompt);
  started.push(id);
  return id;
}

const progressLine = (p) => p.eval(`document.querySelector('[data-testid="progress-line"]')?.innerText ?? null`);

/** Event list of a job from the admin events page (the same events the page's activity stream shows). */
async function eventsOf(origin, id) {
  const body = (await api(origin, 'GET', `/admin/api/jobs/${id}/events/page?limit=500`)).body;
  return Array.isArray(body) ? body : body.events;
}

describe('job page progress line and compact notice in headless Chrome (interactive-long-running-jobs 013)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-progress-events-'));
    roots = fs.mkdtempSync(path.join(tmp, 'roots-'));
    pidfile = path.join(tmp, 'background.pid');
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-progress-events-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
    base = await startService('instance-progress-events');
    await launchChrome();
  });

  afterEach(async () => {
    for (const id of started.splice(0)) {
      await cancelQuietly(base, id);
      await waitStatus(base, id, TERMINAL).catch(() => {});
    }
  });

  after(() => {
    try { cdp?.ws.close(); } catch { /* ignore */ }
    chrome?.kill();
    for (const s of services) s.proc.kill('SIGTERM');
    console.log(`E2E artifacts: ${artifacts}`);
  });

  test('E2E-1 / AC1, AC4: an open running job shows "Running … · 2 turns · 25 tokens · last tool: Bash · silent Ns" after the 30 s tick, and the line keeps moving without a reload',
    { timeout: 150000 }, withShot('E2E-1', async () => {
      const a = await newProject(base, 'progress-a');
      const job = await startTracked(base, a, '[[fake:active=100]] survey the repo');
      await waitRunning(base, job);

      const p = await openPage(jobUrl(job));
      // Before the first tick the line still shows the elapsed run time.
      await until(() => progressLine(p), { what: 'progress line on a running job' });
      await p.eval('window.__e2eNoReload = 1');

      const shown = await until(async () => {
        const t = await progressLine(p);
        return t && /2 turns/.test(t) ? t : null;
      }, { timeout: 60000, what: 'progress line to show the turns of the first tick' });
      assert.match(shown, PROGRESS_RE, `progress line: ${shown}`);

      // The 1 s local clock moves the line on its own (no reload: the marker survives).
      const first = await progressLine(p);
      await until(async () => (await progressLine(p)) !== first, { timeout: 8000, what: 'the progress line to tick' });
      assert.equal(await p.eval('window.__e2eNoReload'), 1, 'the page was not reloaded');

      // AC1: the same snapshot is stored on the job; the activity count leaves progress events out.
      const j = await jobOf(base, job);
      assert.equal(j.status, 'running', 'the job is still running');
      assert.equal(j.progress?.turns, 2, `stored progress turns: ${JSON.stringify(j.progress)}`);
      assert.equal(j.progress?.input_tokens + j.progress?.output_tokens, 25, 'stored tokens are the usage sum');
      assert.equal(j.progress?.last_tool, 'Bash', 'stored last tool');
      const evs = await eventsOf(base, job);
      const expected = evs.filter((e) => e.type !== 'progress').length;
      const count = await p.eval(`document.querySelector('[data-testid="events-count"]')?.innerText ?? null`);
      assert.equal(count, String(expected), `activity count excludes progress events (API events: ${evs.map((e) => e.type).join(',')})`);

      await cancelQuietly(base, job);
      await waitStatus(base, job, TERMINAL);
    }));

  test('E2E-1b / AC2 (gap): a page opened mid-run shows the stored progress snapshot at once, without waiting for the next tick',
    { timeout: 150000 }, withShot('E2E-1b', async () => {
      const b = await newProject(base, 'progress-b');
      const job = await startTracked(base, b, '[[fake:active=100]] map the modules');
      await waitRunning(base, job);
      await until(async () => (await jobOf(base, job))?.progress?.turns === 2, { timeout: 60000, what: 'the first progress snapshot on the job' });

      const p = await openPage(jobUrl(job));
      const text = await until(() => progressLine(p), { timeout: 5000, what: 'progress line right after opening' });
      assert.match(text, PROGRESS_RE, `progress line on open: ${text}`);

      await cancelQuietly(base, job);
      await waitStatus(base, job, TERMINAL);
    }));

  test('E2E-2 / AC3, AC4: a run that compacts its context shows a "Context compacted" notice in the event stream',
    { timeout: 150000 }, withShot('E2E-2', async () => {
      const c = await newProject(base, 'compact-c');
      const job = await startTracked(base, c, '[[fake:compact=auto]] keep going on the long refactor');
      const done = await waitStatus(base, job, ['succeeded', 'failed', 'timeout']);
      assert.equal(done.status, 'succeeded', `run failed: ${done.error ?? ''}`);

      const compact = (await eventsOf(base, job)).find((e) => e.type === 'compact');
      assert.ok(compact, 'the job stream has a compact event');
      assert.equal(compact.data.trigger, 'auto', 'the compact event carries the trigger');
      assert.equal(compact.data.pre_tokens, 24813, 'the compact event carries pre_tokens');

      const p = await openPage(jobUrl(job));
      const notice = await until(() => p.eval(`document.querySelector('[data-testid="event-compact"]')?.innerText ?? null`),
        { timeout: 30000, what: 'compact notice in the event stream' });
      assert.ok(notice.includes('Context compacted'), `notice text: ${notice}`);
      assert.equal(await progressLine(p), null, 'a finished job shows no progress line');
    }));
});
