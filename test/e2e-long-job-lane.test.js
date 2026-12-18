// Browser + API E2E for the long-job lane (interactive-long-running-jobs 025, E2E-1..3 plus gap tests G1..G3).
// Opt-in: E2E=1 node --test test/e2e-long-job-lane.test.js
//
// How it runs: service instances (child processes, temp DB/JOBS/WORKSPACE folders, never the project DB) on ephemeral
// ports with EXISTING_SOURCE_ROOTS=<temp folder> and CLAUDE_BIN=test-support/fake-claude.js. The prompt directive
// [[fake:slow=<sec>]] keeps a run busy for that long, [[fake:needs_input]] ends a run with a question. The dashboard is
// driven in headless Chrome over the DevTools protocol (needs the dashboard build: npm run build). No subscription run.
//
// Knobs (env):
//   CHROME_BIN=/usr/bin/google-chrome        browser binary
//   E2E_ARTIFACTS=<dir>                      where failure screenshots are written (default: a temp dir, kept)
//   E2E_JOB_WAIT_SECONDS=90                  max wait for a fake-claude job to reach a status
import { test, describe, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the long-job lane flows in headless Chrome';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const FAKE_CLAUDE = path.join(ROOT, 'test-support', 'fake-claude.js');
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 90) * 1000;
const API_KEY = 'e2e-long-lane-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-long-lane-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
const TERMINAL = ['cancelled', 'failed', 'succeeded', 'timeout'];
const ACTIVE = ['pulling', 'running'];
const BUSY = '[[fake:slow=60]]'; // a run that stays busy for 60 s; every such run is cancelled at the end of its test
const OPTIONS_GROUP = '[role="group"][aria-label="Answer options"]';
const PANEL = '[data-testid="attention-panel"]';
const q = (v) => JSON.stringify(v);

let tmp = '';
let roots = '';
let artifacts = '';
let chrome = null;
let cdp = null;
let page = null;
let projectSeq = 0;
const services = [];
const started = [];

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

const summaryOf = async (origin) => (await api(origin, 'GET', '/admin/api/summary')).body;
const jobOf = async (origin, id) => (await api(origin, 'GET', `/admin/api/jobs/${id}`)).body;

/** Waits until the job reaches one of the given statuses and returns the admin view of it. */
async function waitStatus(origin, id, statuses, timeout = JOB_WAIT_MS) {
  return until(async () => {
    const j = await jobOf(origin, id);
    return statuses.includes(j?.status) ? j : null;
  }, { timeout, what: `job ${id} to reach ${statuses.join('/')}` });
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
  const id = `lane-${label}-${Date.now().toString(36)}-${++projectSeq}`;
  const dir = makeProject(id);
  const created = await api(origin, 'POST', '/admin/api/repos', { id, sourcePath: dir });
  assert.ok(created.status === 200 || created.status === 201, `create ${id} failed: ${created.status} ${JSON.stringify(created.body)}`);
  return id;
}

/** Starts a run through the public API (the same call a caller makes) and remembers it for cleanup. Returns the job id. */
async function startTracked(origin, repoId, body) {
  const run = await fetch(`${origin}/${repoId}/run-agent`, {
    method: 'POST',
    headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(run.status, 202, `run-agent on ${repoId} failed: ${run.status}`);
  const id = (await run.json()).id;
  started.push({ origin, id });
  return id;
}

/** Starts a service instance (temp folders, never the project .env or DB) and waits until it answers. */
function serviceEnv(name, extraEnv) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  return {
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
    PORT: '0',
    // The lane knobs are set explicitly: the operator's .env (loaded by the child) may override the defaults.
    MAX_CONCURRENT_JOBS: '3',
    LONG_JOB_SLOTS: '1',
    ...extraEnv,
  };
}

function spawnService(name, extraEnv = {}) {
  const proc = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], { cwd: ROOT, env: serviceEnv(name, extraEnv), stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  proc.stdout.setEncoding('utf8').on('data', (c) => { log += c; });
  proc.stderr.setEncoding('utf8').on('data', (c) => { log += c; });
  services.push(proc);
  return { proc, log: () => log };
}

async function startService(name, extraEnv = {}) {
  const svc = spawnService(name, extraEnv);
  const m = await until(() => /Listening on :(\d+)/.exec(svc.log()), { timeout: 30000, what: `${name} to listen` }).catch((err) => {
    throw new Error(`${err.message}\n${svc.log()}`);
  });
  const origin = `http://127.0.0.1:${m[1]}`;
  await until(async () => (await api(origin, 'GET', '/admin/api/summary')).status === 200, { timeout: 30000, what: `${name} admin API` });
  return { origin, proc: svc.proc, log: svc.log };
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

// The "Long job" checkbox: its data-testid sits on the input or on a wrapper, depending on the antd version.
const LONG_BOX = `(() => { const el = document.querySelector('[data-testid="run-long"]'); return el && (el.tagName === 'INPUT' ? el : el.querySelector('input')); })()`;
const LONG_BOX_CHECKED = `(() => { const i = ${LONG_BOX}; return i ? i.checked : null; })()`;
const LONG_BOX_CLICK = `(() => { const i = ${LONG_BOX}; if (i) i.click(); })()`;

const exists = (p, selector) => p.eval(`document.querySelector(${q(selector)}) !== null`);

/** Text of the first element matching the selector, or null. */
const textOf = (p, selector) => p.eval(`(() => { const e = document.querySelector(${q(selector)}); return e ? e.textContent.trim() : null; })()`);

/** Types into a field with real key events, so React sees the change. */
async function typeIn(p, selector, value) {
  await until(() => p.eval(`(() => { const el = document.querySelector(${q(selector)}); if (!el) return false; el.focus(); return true; })()`),
    { what: `field ${selector}` });
  await p.send('Input.insertText', { text: value });
}

/** A button by its exact text, outside the modal (inModal false) or inside the open modal (true). */
const buttonFinder = (name, inModal) => `[...document.querySelectorAll('button')]
  .find((x) => (${inModal ? '!!x.closest(".ant-modal")' : '!x.closest(".ant-modal")'}) && x.textContent.trim() === ${q(name)})`;

/** Clicks the button once it exists and is enabled (auto-wait). */
async function clickButton(p, name, inModal = false) {
  await until(() => p.eval(`(() => {
    const b = ${buttonFinder(name, inModal)};
    if (!b || b.disabled) return false;
    b.click();
    return true;
  })()`), { what: `button "${name}"${inModal ? ' in the modal' : ''}` });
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

// ---- suite --------------------------------------------------------------------------------------------------------

const SKIP_REASON = SKIP;

describe('long-job lane in headless Chrome and over the API (interactive-long-running-jobs 025)', { skip: SKIP_REASON }, () => {
  /** @type {{ origin: string, proc: import('node:child_process').ChildProcess, log: () => string }} */ let lane;
  /** @type {{ origin: string }} */ let promote;

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-long-lane-'));
    roots = fs.mkdtempSync(path.join(tmp, 'roots-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-long-lane-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
    // The lane instance uses the AC1 values (MAX_CONCURRENT_JOBS=3, LONG_JOB_SLOTS=1); the 900 s default is unit-tested.
    lane = await startService('instance-lane');
    // Time-based promotion: a run that is busy for more than 3 s counts as long.
    promote = await startService('instance-promote', { LONG_JOB_AFTER_SECONDS: '3' });
    await launchChrome();
    page = await newPage();
  });

  afterEach(async () => {
    for (const { origin, id } of started.splice(0)) {
      await api(origin, 'POST', `/admin/api/jobs/${id}/cancel`, {}).catch(() => {});
      await waitStatus(origin, id, TERMINAL).catch(() => {});
    }
  });

  after(() => {
    try { cdp?.ws.close(); } catch { /* ignore */ }
    chrome?.kill();
    for (const proc of services) proc.kill('SIGTERM');
    console.log(`E2E artifacts: ${artifacts}`);
  });

  test('E2E-1 / AC1, AC3, AC5: with the long lane full, a queued short job of project B starts while the queued long job of C waits',
    { timeout: JOB_WAIT_MS * 2 + 60000 }, withShot('E2E-1', async () => {
      const s0 = await summaryOf(lane.origin);
      assert.equal(s0.max_concurrent, 3, `max_concurrent ${s0.max_concurrent}`);
      assert.equal(s0.long_slots, 1, `long_slots ${s0.long_slots}`);

      const a = await newProject(lane.origin, 'a');
      const b = await newProject(lane.origin, 'b');
      const c = await newProject(lane.origin, 'c');
      const jobA = await startTracked(lane.origin, a, { prompt: BUSY, long: true });
      await waitStatus(lane.origin, jobA, ACTIVE);
      // AC5: the running long job is listed with long: true, and the lane has one slot.
      const sA = await summaryOf(lane.origin);
      assert.ok(sA.running.some((r) => r.job_id === jobA && r.long === true), `running: ${JSON.stringify(sA.running)}`);

      // C is long and queued first; it must wait because the long lane is full.
      const jobC = await startTracked(lane.origin, c, { prompt: BUSY, long: true });
      // B is short and queued after C; it takes a free slot at once.
      const jobB = await startTracked(lane.origin, b, { prompt: 'say hello' });
      const doneB = await waitStatus(lane.origin, jobB, ['succeeded', 'failed', 'timeout', 'cancelled']);
      assert.equal(doneB.status, 'succeeded', JSON.stringify(doneB));
      const cWhile = await jobOf(lane.origin, jobC);
      assert.equal(cWhile.status, 'queued', `long job of C must still wait while A holds the lane: ${cWhile.status}`);
      assert.equal((await jobOf(lane.origin, jobA)).status, 'running', 'A must keep running (never preempted)');

      // Cancelling A frees the lane; C keeps its FIFO place and starts.
      await api(lane.origin, 'POST', `/admin/api/jobs/${jobA}/cancel`, {});
      await waitStatus(lane.origin, jobA, TERMINAL);
      await waitStatus(lane.origin, jobC, ACTIVE);
    }));

  test('E2E-2 / AC2, AC5: admin ticks "Long job" in the Run modal and the overview lists the job as long',
    { timeout: JOB_WAIT_MS + 60000 }, withShot('E2E-2', async () => {
      const d = await newProject(lane.origin, 'd');
      await page.goto(`${lane.origin}/admin/repos/${d}`);
      await until(async () => (await page.eval(buttonFinder('Run', false) + '?.disabled === false')) === true, { what: 'enabled Run button' });
      await clickButton(page, 'Run');
      await until(() => exists(page, '.ant-modal textarea'), { what: 'Run modal prompt field' });
      assert.equal(await page.eval(LONG_BOX_CHECKED), false, 'Long job must be unticked by default');
      await typeIn(page, '.ant-modal textarea', BUSY);
      await until(() => page.eval('(() => { const b = ' + buttonFinder('Run', true) + '; return !!b && !b.disabled; })()'), { what: 'Run enabled in the modal' });
      await page.eval(LONG_BOX_CLICK);
      await until(() => page.eval(LONG_BOX_CHECKED), { what: 'Long job ticked' });
      await clickButton(page, 'Run', true);

      // The job of project D is running in the long lane.
      const running = await until(async () => {
        const s = await summaryOf(lane.origin);
        return s.running.find((r) => r.repo_id === d) ?? null;
      }, { what: `running job of ${d}` });
      started.push({ origin: lane.origin, id: running.job_id });
      assert.equal(running.long, true, JSON.stringify(running));
      assert.equal((await jobOf(lane.origin, running.job_id)).long, true, 'the job must store long: true');

      // AC5: the overview shows "long" next to the job and the lane count.
      await page.goto(`${lane.origin}/admin/`);
      const text = await until(async () => {
        const t = await textOf(page, '[data-testid="running-long"]');
        return t && t.includes(running.job_id) && t.includes('long lane 1 / 1') ? t : null;
      }, { what: 'overview "long" marker for the running job' });
      assert.match(text, /long/);
    }));

  test('E2E-3 / AC6: admin answers a question on project B while a long job on A fills the lane; the resume run starts at once',
    { timeout: JOB_WAIT_MS * 2 + 60000 }, withShot('E2E-3', async () => {
      const a = await newProject(lane.origin, 'e3a');
      const b = await newProject(lane.origin, 'e3b');
      const jobA = await startTracked(lane.origin, a, { prompt: BUSY, long: true });
      await waitStatus(lane.origin, jobA, ACTIVE);

      const jobB = await startTracked(lane.origin, b, { prompt: '[[fake:needs_input]]' });
      await until(async () => (await jobOf(lane.origin, jobB))?.input_request?.state === 'open', { what: `open question on ${jobB}` });

      await page.goto(`${lane.origin}/admin/jobs/${jobB}`);
      await until(() => exists(page, PANEL), { what: 'attention panel' });
      await until(() => page.eval(`(() => { const b = document.querySelector('${OPTIONS_GROUP} button'); if (!b) return false; b.click(); return true; })()`),
        { what: 'answer option' });
      await until(() => exists(page, '[data-testid="send-confirm"]'), { what: 'send confirmation' });
      await clickButton(page, 'Send', true);

      const resumeId = (await until(async () => (await jobOf(lane.origin, jobB))?.resumed_by ?? null, { what: 'resume job of B' }));
      started.push({ origin: lane.origin, id: resumeId });
      const resume = await waitStatus(lane.origin, resumeId, ['pulling', 'running', 'succeeded', 'failed', 'timeout']);
      assert.notEqual(resume.status, 'queued', 'the resume run of B must not wait behind the long job of A');
      assert.ok(!resume.long, 'a resume run alone never makes a job long (the field is present only when true)');
      assert.equal((await jobOf(lane.origin, jobA)).status, 'running', 'A must still hold the long lane while B resumes');
    }));

  test('G1 / AC4: a short job whose run time passes LONG_JOB_AFTER_SECONDS is shown as long and is not stopped',
    { timeout: JOB_WAIT_MS + 60000 }, async () => {
      const g = await newProject(promote.origin, 'g');
      const jobG = await startTracked(promote.origin, g, { prompt: '[[fake:slow=8]]' });
      const seen = await until(async () => {
        const s = await summaryOf(promote.origin);
        return s.running.find((r) => r.job_id === jobG && r.long === true) ?? null;
      }, { timeout: 20000, what: 'time-based long flag on the running job' });
      assert.equal(seen.long, true);
      const done = await waitStatus(promote.origin, jobG, ['succeeded', 'failed', 'timeout', 'cancelled']);
      assert.equal(done.status, 'succeeded', 'a job promoted to long is never stopped: ' + JSON.stringify(done));
    });

  test('G2 / AC1: LONG_JOB_SLOTS above MAX_CONCURRENT_JOBS stops the service at startup with a problem line', async () => {
    const svc = spawnService('instance-bad-slots', { MAX_CONCURRENT_JOBS: '2', LONG_JOB_SLOTS: '3' });
    await until(() => svc.proc.exitCode !== null, { timeout: 30000, what: 'service to exit' });
    assert.notEqual(svc.proc.exitCode, 0, svc.log());
    assert.match(svc.log(), /LONG_JOB_SLOTS/, svc.log());
  });

  test('G3 / AC2: run-agent rejects a non-boolean long flag with 400', async () => {
    const d = await newProject(lane.origin, 'g3');
    const res = await fetch(`${lane.origin}/${d}/run-agent`, {
      method: 'POST',
      headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'say hello', long: 'yes' }),
    });
    assert.equal(res.status, 400, `status ${res.status}`);
  });
});
