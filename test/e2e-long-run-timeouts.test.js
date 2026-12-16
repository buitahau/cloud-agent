// Browser and API E2E for the long-run timeouts (interactive-long-running-jobs 003, E2E-1, E2E-2, plus coverage gaps G1, G2).
// Opt-in: E2E=1 node --test test/e2e-long-run-timeouts.test.js
//
// How it runs: three services with fake claude (CLAUDE_BIN=test-support/fake-claude.js, prompt directive [[fake:...]]), each a
// child process with temp DB, JOBS and WORKSPACE folders (never the project .env or DB):
//   idle instance     E2E_TIMEOUT_IDLE_PORT (default 3924)   JOB_IDLE_TIMEOUT_SECONDS=$E2E_IDLE_TIMEOUT_SECONDS (default 3)
//   default instance  E2E_TIMEOUT_DEFAULT_PORT (default 3925) no timeout or turn settings (defaults: 21600 s, 1800 s, 300 turns)
//   cap instance      E2E_TIMEOUT_CAP_PORT (default 3926)    JOB_TIMEOUT_SECONDS=4, JOB_IDLE_TIMEOUT_SECONDS=2
// The dashboard (/admin/) is driven in headless Chrome over the DevTools protocol for E2E-1 and E2E-2.
// Needs the dashboard build (npm run build) and google-chrome (CHROME_BIN).
//
// Knobs (env):
//   CHROME_BIN=/usr/bin/google-chrome        browser binary
//   E2E_IDLE_TIMEOUT_SECONDS=3               idle timeout of the idle instance (the fake agent stays silent for 10 s more)
//   E2E_JOB_WAIT_SECONDS=300                 max wait for each job to reach a status
//   E2E_ARTIFACTS=<dir>                      where failure screenshots are written (default: a temp dir, kept)
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the long-run timeout flows';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAKE_CLAUDE = path.join(ROOT, 'test-support', 'fake-claude.js');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const IDLE_SECONDS = Number(process.env.E2E_IDLE_TIMEOUT_SECONDS || 3);
const IDLE_PORT = Number(process.env.E2E_TIMEOUT_IDLE_PORT || 3924);
const DEFAULT_PORT = Number(process.env.E2E_TIMEOUT_DEFAULT_PORT || 3925);
const CAP_PORT = Number(process.env.E2E_TIMEOUT_CAP_PORT || 3926);
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 300) * 1000;
const API_KEY = 'e2e-timeouts-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-timeouts-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
const PANEL = '[data-testid="attention-panel"]';
const TERMINAL = ['succeeded', 'failed', 'timeout', 'cancelled', 'asked'];
const RESUME_LABEL = 'Resume (experimental)';

let tmp = '';
let artifacts = '';
let roots = '';
const projects = {};
const services = [];
let chrome = null;
let cdp = null;
let page = null;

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

/** Starts a service instance as a child process. extraEnv sets the timeout knobs under test. */
async function startService({ port, name, extraEnv = {} }) {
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
    PORT: String(port),
    EXISTING_SOURCE_ROOTS: roots,
    CLAUDE_BIN: FAKE_CLAUDE,
    ...extraEnv,
  };
  // cwd is the instance folder: src/index.js loads ./.env from the cwd, so the project's own .env (which sets
  // CLAUDE_MAX_TURNS and JOB_TIMEOUT_SECONDS) never reaches these instances. The defaults under test stay defaults.
  const proc = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });
  const origin = `http://127.0.0.1:${port}`;
  services.push({ proc, name });
  await until(async () => (await fetch(`${origin}/admin/api/summary`, { headers: { Authorization: BASIC } })).ok,
    { timeout: 30000, what: `${name} to answer on ${origin}` }).catch((err) => {
    throw new Error(`${err.message}\n${log}`);
  });
  return origin;
}

/** Creates an in-place project through the admin API (the same call the dashboard makes). */
async function createInPlace(origin, id, sourcePath) {
  const created = await api(origin, 'POST', '/admin/api/repos', { id, sourcePath });
  assert.ok(created.status === 200 || created.status === 201, `create ${id} failed: ${created.status} ${JSON.stringify(created.body)}`);
}

/** Submits a prompt as a caller would (x-api-key). Returns the job id. */
async function submitJob(origin, repoId, prompt) {
  const run = await fetch(`${origin}/${repoId}/run-agent`, {
    method: 'POST',
    headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt }),
  });
  assert.equal(run.status, 202, `run-agent on ${repoId} failed: ${run.status}`);
  const { id } = await run.json();
  return id;
}

async function getJob(origin, id) {
  return (await api(origin, 'GET', `/admin/api/jobs/${id}`)).body;
}

/** Waits until the job is terminal and returns it. */
function waitTerminal(origin, jobId) {
  return until(async () => {
    const j = await getJob(origin, jobId);
    return TERMINAL.includes(j?.status) ? j : null;
  }, { timeout: JOB_WAIT_MS, what: `job ${jobId} to finish` });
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

async function textOf(p, selector) {
  return p.eval(`(() => { const e = document.querySelector(${q(selector)}); return e ? e.textContent.trim() : null; })()`);
}

async function exists(p, selector) {
  return p.eval(`document.querySelector(${q(selector)}) !== null`);
}

/** Clicks the tab whose label starts with the given text (antd Tabs render role="tab"). Waits until it exists. */
async function clickTab(p, label) {
  await until(() => p.eval(`(() => {
    const t = [...document.querySelectorAll('[role="tab"]')].find((x) => x.textContent.trim().startsWith(${q(label)}));
    if (!t) return false;
    t.click();
    return true;
  })()`), { what: `tab "${label}"` });
}

/** True when a button with this exact text inside the scope exists and is enabled. */
async function enabledButton(p, scope, name) {
  return p.eval(`(() => {
    const root = document.querySelector(${q(scope)});
    const b = root && [...root.querySelectorAll('button')].find((x) => x.textContent.trim() === ${q(name)});
    return !!b && !b.disabled;
  })()`);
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

// ---- suite A: browser flows (E2E-1, E2E-2) and the idle reset (G2) -------------------------------------------------

let idleBase = '';
let defaultBase = '';
let capBase = '';

describe('long-run timeouts in headless Chrome (interactive-long-running-jobs 003)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-timeouts-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-timeouts-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
    roots = path.join(tmp, 'roots');
    fs.mkdirSync(roots);
    projects.idle = makeProject('proj-idle');
    projects.stream = makeProject('proj-idle-stream');
    projects.def = makeProject('proj-default');
    projects.cap = makeProject('proj-cap');
    idleBase = await startService({ port: IDLE_PORT, name: 'instance-idle', extraEnv: { JOB_IDLE_TIMEOUT_SECONDS: String(IDLE_SECONDS) } });
    defaultBase = await startService({ port: DEFAULT_PORT, name: 'instance-default' });
    capBase = await startService({ port: CAP_PORT, name: 'instance-cap', extraEnv: { JOB_TIMEOUT_SECONDS: '4', JOB_IDLE_TIMEOUT_SECONDS: '2' } });
    await launchChrome();
    page = await newPage();
  });

  after(async () => {
    try { cdp?.ws.close(); } catch { /* ignore */ }
    chrome?.kill();
    for (const s of services) s.proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    console.log(`E2E artifacts: ${artifacts}`);
  });

  test(`E2E-1 / AC2: a run silent for longer than the idle timeout is killed; the job page shows timeout, "No output for ${IDLE_SECONDS}s" and a Resume option`,
    { timeout: JOB_WAIT_MS + 60000 }, withShot('E2E-1', async () => {
      const id = 'timeouts-e1';
      await createInPlace(idleBase, id, projects.idle);
      // The fake agent prints its init line, then stays silent for 10 s more: longer than the idle timeout.
      const jobId = await submitJob(idleBase, id, 'Go quiet [[fake:idle=10]]');
      const job = await until(async () => {
        const j = await getJob(idleBase, jobId);
        return TERMINAL.includes(j?.status) && j.input_request ? j : null;
      }, { timeout: JOB_WAIT_MS, what: `job ${jobId} to time out with an input request` });
      assert.equal(job.status, 'timeout', JSON.stringify(job));
      assert.equal(job.error, `No output for ${IDLE_SECONDS}s; claude process killed`);
      assert.equal(job.input_request.reason, 'timeout', JSON.stringify(job.input_request));
      assert.equal(job.input_request.state, 'open', JSON.stringify(job.input_request));

      await page.goto(`${idleBase}/admin/jobs/${jobId}`);
      await until(() => exists(page, '[data-testid="job-status"]'), { what: 'job page' });
      await until(async () => (await textOf(page, '[data-testid="job-status"]'))?.includes('timeout'), { what: 'timeout status on the page' });
      await until(() => exists(page, PANEL), { what: 'attention panel' });
      assert.equal(await textOf(page, '[data-testid="attention-reason"]'), 'timeout');
      assert.ok((await textOf(page, '[data-testid="error-text"]'))?.includes(`No output for ${IDLE_SECONDS}s`), 'error text on the job page');
      // The Resume control is the panel's reply button; it stays disabled until a reply is typed.
      await until(() => exists(page, '#attention-reply'), { what: 'reply box' });
      await page.eval("document.querySelector('#attention-reply').focus(); true");
      await page.send('Input.insertText', { text: 'Please continue the work.' });
      await until(() => enabledButton(page, PANEL, RESUME_LABEL), { what: `enabled "${RESUME_LABEL}" button` });
    }));

  test('G2 / AC2: a run that keeps printing stdout for longer than the idle timeout is not killed and succeeds',
    { timeout: JOB_WAIT_MS + 60000 }, async () => {
      // 60 assistant lines 100 ms apart take about 6 s, twice the 3 s idle timeout: every line must reset the timer.
      const id = 'timeouts-g2';
      await createInPlace(idleBase, id, projects.stream);
      const jobId = await submitJob(idleBase, id, 'Stream for a while [[fake:long=60]]');
      const job = await waitTerminal(idleBase, jobId);
      assert.equal(job.status, 'succeeded', `job ended ${job.status}: ${JSON.stringify(job.error)}`);
      assert.equal(job.error, null);
    });

  test('E2E-2 / AC1: with default settings the job log shows the claude command line with --max-turns 300',
    { timeout: JOB_WAIT_MS + 60000 }, withShot('E2E-2', async () => {
      const id = 'timeouts-e2';
      await createInPlace(defaultBase, id, projects.def);
      const jobId = await submitJob(defaultBase, id, 'Reply with hello [[fake:success]]');
      const job = await waitTerminal(defaultBase, jobId);
      assert.equal(job.status, 'succeeded', JSON.stringify(job.error));
      const cmd = job.log.find((l) => l.includes('[claude] $'));
      assert.ok(cmd, `no claude command line in the job log: ${job.log.join('\n')}`);
      assert.ok(/--max-turns 300(\s|$)/.test(cmd), `command line has no "--max-turns 300": ${cmd}`);

      await page.goto(`${defaultBase}/admin/jobs/${jobId}`);
      await until(() => exists(page, '[data-testid="job-status"]'), { what: 'job page' });
      await clickTab(page, 'Log');
      await until(async () => (await bodyText(page)).includes('--max-turns 300'), { what: '--max-turns 300 on the job log' });
    }));

  test('G1 / AC3: when the hard cap is reached while the run still prints, the error stays "Timed out after Ns; claude process killed"',
    { timeout: JOB_WAIT_MS + 60000 }, async () => {
      // 60 lines 100 ms apart keep the idle timer (2 s) from firing; the 4 s hard cap ends the run first.
      const id = 'timeouts-g1';
      await createInPlace(capBase, id, projects.cap);
      const jobId = await submitJob(capBase, id, 'Print for a long time [[fake:long=60]]');
      const job = await waitTerminal(capBase, jobId);
      assert.equal(job.status, 'timeout', JSON.stringify(job));
      assert.equal(job.error, 'Timed out after 4s; claude process killed');
      assert.equal(job.input_request?.reason, 'timeout', JSON.stringify(job.input_request));
    });
});
