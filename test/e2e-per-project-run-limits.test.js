// Browser and API E2E for per-project run limits (interactive-long-running-jobs 004): E2E-1, E2E-2, plus coverage gaps.
// Opt-in: E2E=1 node --test test/e2e-per-project-run-limits.test.js
//
// How it runs: one service instance (child process; cwd is its own temp folder so the project .env is never read; temp
// DB, JOBS and WORKSPACE folders; fake claude via CLAUDE_BIN) on E2E_RUN_LIMITS_PORT (default 3927), with the global
// defaults (hard cap 21600 s, idle 1800 s, 300 turns). The projects are in-place git folders under a temp root, so no
// network is needed. The dashboard (/admin/) is driven in headless Chrome over the DevTools protocol.
// Needs the dashboard build (npm run build) and google-chrome.
//
// Knobs (env):
//   CHROME_BIN=/usr/bin/google-chrome   browser binary
//   E2E_RUN_LIMITS_PORT=3927            port of the service instance
//   E2E_JOB_WAIT_SECONDS=300            max wait for each job to reach a status
//   E2E_ARTIFACTS=<dir>                 where failure screenshots are written (default: a temp dir, kept)
import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the per-project run limit flows';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAKE_CLAUDE = path.join(ROOT, 'test-support', 'fake-claude.js');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const PORT = Number(process.env.E2E_RUN_LIMITS_PORT || 3927);
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 300) * 1000;
const API_KEY = 'e2e-run-limits-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-run-limits-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
const MODAL = '.ant-modal';
const TERMINAL = ['succeeded', 'failed', 'timeout', 'cancelled', 'asked'];
// The global values of the instance (README "Run limits"): the placeholders of the per-project fields.
const GLOBAL_HARD_CAP = '21600';
const GLOBAL_IDLE = '1800';
const GLOBAL_TURNS = '300';

let tmp = '';
let artifacts = '';
let roots = '';
const projects = {};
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

async function startService({ port, name }) {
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
  };
  // cwd is the instance folder: src/index.js loads ./.env from the cwd, so the project's own .env (which sets
  // CLAUDE_MAX_TURNS and JOB_TIMEOUT_SECONDS) never reaches this instance. The defaults under test stay defaults.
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
async function createInPlace(origin, id, sourcePath, extra = {}) {
  const created = await api(origin, 'POST', '/admin/api/repos', { id, sourcePath, ...extra });
  assert.ok(created.status === 200 || created.status === 201, `create ${id} failed: ${created.status} ${JSON.stringify(created.body)}`);
}

async function repoOf(origin, id) {
  return (await api(origin, 'GET', `/admin/api/repos/${encodeURIComponent(id)}`)).body;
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

/** The claude command line of a job's log (the line the runner writes before it starts claude). */
function commandLineOf(job) {
  const line = (job.log ?? []).find((l) => l.includes('[claude] $'));
  assert.ok(line, `no claude command line in the job log: ${(job.log ?? []).join('\n')}`);
  return line;
}

// ---- Chrome over the DevTools protocol ----------------------------------------------------------------------------

class Cdp {
  #id = 0;
  #pending = new Map();
  #waiters = new Set();
  constructor(ws) {
    this.ws = ws;
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (!m.id) {
        for (const w of this.#waiters) {
          if (w.method !== m.method || w.sessionId !== m.sessionId) continue;
          this.#waiters.delete(w);
          w.resolve(m.params);
        }
        return;
      }
      if (!this.#pending.has(m.id)) return;
      const p = this.#pending.get(m.id);
      this.#pending.delete(m.id);
      if (m.error) p.reject(new Error(`${m.error.message}`));
      else p.resolve(m.result);
    };
  }
  /** Resolves on the next event of that name in that session. Call before the action that triggers it. */
  waitForEvent(method, sessionId, timeout = 15000) {
    return new Promise((resolve, reject) => {
      const w = { method, sessionId };
      const timer = setTimeout(() => {
        this.#waiters.delete(w);
        reject(new Error(`timed out waiting for ${method}`));
      }, timeout);
      w.resolve = (params) => { clearTimeout(timer); resolve(params); };
      this.#waiters.add(w);
    });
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
    targetId,
    send,
    /** Navigates and waits for the new page to load, so later checks cannot match the previous page. */
    async goto(url) {
      const loaded = cdp.waitForEvent('Page.loadEventFired', sessionId);
      const { errorText } = await send('Page.navigate', { url });
      if (errorText) throw new Error(`navigate ${url}: ${errorText}`);
      await loaded;
    },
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

/** Types into a field with real key events, so React sees the change. */
async function typeIn(p, selector, value) {
  await until(() => p.eval(`(() => { const el = document.querySelector(${q(selector)}); if (!el) return false; el.focus(); el.select?.(); return true; })()`),
    { what: `field ${selector}` });
  await p.send('Input.insertText', { text: value });
}

/** A button in the page (outside the modal) or in the open modal, by its exact text. */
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

async function modalText(p) {
  return p.eval(`(() => { const m = document.querySelector('.ant-modal'); return m ? m.innerText : ''; })()`);
}

/** Expands the "Run limits" section of the open form (collapsed by default) and waits until its fields are visible. */
async function openRunLimits(p) {
  await until(() => p.eval(`(() => {
    const h = [...document.querySelectorAll('.ant-modal .ant-collapse-header')].find((x) => x.textContent.trim().startsWith('Run limits'));
    const item = h && h.closest('.ant-collapse-item');
    if (!item) return false;
    if (!item.classList.contains('ant-collapse-item-active')) h.click();
    const i = document.getElementById('maxTurns');
    return item.classList.contains('ant-collapse-item-active') && !!i && i.offsetParent !== null;
  })()`), { what: 'Run limits section of the form' });
}

/** Opens the Edit modal of a repo page and waits until its form is there. */
async function openEdit(p, id) {
  await p.goto(`${base}/admin/repos/${id}`);
  await until(() => p.eval(`!!${buttonFinder('Edit', false)}`), { what: `Edit button on ${id}` });
  await clickButton(p, 'Edit');
  await until(() => exists(p, '#maxTurns'), { what: 'Edit modal run limit fields' });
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

// ---- suite --------------------------------------------------------------------------------------------------------

describe('per-project run limits in headless Chrome (interactive-long-running-jobs 004)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-run-limits-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-run-limits-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
    roots = path.join(tmp, 'roots');
    fs.mkdirSync(roots);
    // One folder per scenario so each test owns its state.
    for (const n of ['e1', 'e2', 'api', 'cap', 'turns', 'create']) projects[n] = makeProject(`proj-limits-${n}`);
    base = await startService({ port: PORT, name: 'instance-limits' });
    await launchChrome();
  });

  // Each test gets its own tab, so navigations, open connections and the query cache do not carry over.
  beforeEach(async () => {
    page = await newPage();
  });

  afterEach(async () => {
    await cdp.send('Target.closeTarget', { targetId: page.targetId }).catch(() => {});
  });

  after(async () => {
    try { cdp?.ws.close(); } catch { /* ignore */ }
    chrome?.kill();
    for (const s of services) s.proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    console.log(`E2E artifacts: ${artifacts}`);
  });

  test('E2E-1 / AC2, AC4: admin sets Max turns 0 and Idle timeout 7200 in the edit form; the repo page shows them and the next job command line has no --max-turns',
    { timeout: JOB_WAIT_MS + 120000 }, withShot('E2E-1', async () => {
      const id = 'limits-e1';
      await createInPlace(base, id, projects.e1);
      await openEdit(page, id);
      // AC4: the placeholders show the global values; the fields start empty (= global).
      await openRunLimits(page);
      assert.equal(await page.eval("document.getElementById('jobTimeoutSeconds').placeholder"), GLOBAL_HARD_CAP, 'hard cap placeholder');
      assert.equal(await page.eval("document.getElementById('idleTimeoutSeconds').placeholder"), GLOBAL_IDLE, 'idle placeholder');
      assert.equal(await page.eval("document.getElementById('maxTurns').placeholder"), GLOBAL_TURNS, 'max turns placeholder');
      assert.equal(await page.eval("document.getElementById('maxTurns').value"), '', 'the max turns field starts empty');
      await typeIn(page, '#maxTurns', '0');
      await typeIn(page, '#idleTimeoutSeconds', '7200');
      await clickButton(page, 'Save changes', true);
      await until(() => page.eval(`!document.querySelector(${q(MODAL)})`), { what: 'the edit modal to close after saving' });

      // AC2: the API stores the values; the hard cap stays on the global value (null).
      const saved = await repoOf(base, id);
      assert.equal(saved.max_turns, 0, JSON.stringify(saved));
      assert.equal(saved.idle_timeout_seconds, 7200, JSON.stringify(saved));
      assert.equal(saved.job_timeout_seconds, null, JSON.stringify(saved));

      // AC4: the repo page lists the non-default values.
      await page.goto(`${base}/admin/repos/${id}`);
      await until(async () => (await textOf(page, '[data-testid="run-limits"]'))?.includes('idle timeout 7200 s'), { what: 'run limits line on the repo page' });
      assert.ok((await textOf(page, '[data-testid="run-limits"]')).includes('no turn limit'), 'the repo page must say there is no turn limit');

      // AC3 (through the UI-saved values): the next job's claude command line has no --max-turns.
      const jobId = await submitJob(base, id, 'Reply with hello [[fake:success]]');
      const job = await waitTerminal(base, jobId);
      assert.equal(job.status, 'succeeded', JSON.stringify(job.error));
      assert.ok(!commandLineOf(job).includes('--max-turns'), `command line still has --max-turns: ${commandLineOf(job)}`);

      // AC2: the change is audited.
      const audit = (await api(base, 'GET', `/admin/api/audit?repo=${id}`)).body.entries;
      assert.ok(audit.some((e) => e.action === 'repo.update'), `an audit entry repo.update must exist, got ${JSON.stringify(audit.map((e) => e.action))}`);
    }));

  test('E2E-2 / AC2: admin enters -1 as idle timeout; the form shows the validation message and nothing is saved',
    { timeout: 120000 }, withShot('E2E-2', async () => {
      const id = 'limits-e2';
      await createInPlace(base, id, projects.e2);
      await openEdit(page, id);
      await openRunLimits(page);
      await typeIn(page, '#idleTimeoutSeconds', '-1');
      await clickButton(page, 'Save changes', true);

      await until(async () => (await modalText(page)).includes('Whole number from 0 to 86400'), { what: 'the idle timeout error message' });
      assert.equal(await exists(page, MODAL), true, 'the modal must stay open after a rejected value');
      assert.equal(await page.eval("document.getElementById('idleTimeoutSeconds').value"), '-1', 'the typed value must stay in the form');
      const unchanged = await repoOf(base, id);
      assert.equal(unchanged.idle_timeout_seconds, null, 'a rejected idle timeout must not be saved');
      assert.equal(unchanged.job_timeout_seconds, null);
      assert.equal(unchanged.max_turns, null);
    }));

  test('AC2 (gap, API): PATCH and POST refuse out-of-range run limits and an idle timeout above the hard cap with 400 and problems; nothing is saved',
    { timeout: 60000 }, withShot('AC2-gap-api', async () => {
      const id = 'limits-api';
      await createInPlace(base, id, projects.api);

      const zeroCap = await api(base, 'PATCH', `/admin/api/repos/${id}`, { jobTimeoutSeconds: 0 });
      assert.equal(zeroCap.status, 400, JSON.stringify(zeroCap.body));
      assert.ok(zeroCap.body.problems.some((p) => p.startsWith('jobTimeoutSeconds ')), JSON.stringify(zeroCap.body.problems));

      const manyTurns = await api(base, 'PATCH', `/admin/api/repos/${id}`, { maxTurns: 10001 });
      assert.equal(manyTurns.status, 400, JSON.stringify(manyTurns.body));
      assert.ok(manyTurns.body.problems.some((p) => p.startsWith('maxTurns ')), JSON.stringify(manyTurns.body.problems));

      const idleTooLong = await api(base, 'PATCH', `/admin/api/repos/${id}`, { idleTimeoutSeconds: 86401 });
      assert.equal(idleTooLong.status, 400, JSON.stringify(idleTooLong.body));
      assert.ok(idleTooLong.body.problems.some((p) => p.startsWith('idleTimeoutSeconds ')), JSON.stringify(idleTooLong.body.problems));

      const idleAboveCap = await api(base, 'PATCH', `/admin/api/repos/${id}`, { jobTimeoutSeconds: 100, idleTimeoutSeconds: 200 });
      assert.equal(idleAboveCap.status, 400, JSON.stringify(idleAboveCap.body));
      assert.ok(idleAboveCap.body.problems.includes('idleTimeoutSeconds must not exceed jobTimeoutSeconds'), JSON.stringify(idleAboveCap.body.problems));

      const created = await api(base, 'POST', '/admin/api/repos', { id: 'limits-api-new', sourcePath: projects.api, maxTurns: -5 });
      assert.equal(created.status, 400, JSON.stringify(created.body));
      assert.ok(created.body.problems.some((p) => p.startsWith('maxTurns ')), JSON.stringify(created.body.problems));

      const unchanged = await repoOf(base, id);
      assert.equal(unchanged.job_timeout_seconds, null, 'refused values must not be saved');
      assert.equal(unchanged.idle_timeout_seconds, null);
      assert.equal(unchanged.max_turns, null);
    }));

  test('AC3 (gap, run): a per-project hard cap replaces the global one; the run ends "Timed out after 4s"',
    { timeout: JOB_WAIT_MS + 60000 }, withShot('AC3-gap-hard-cap', async () => {
      // The global hard cap is 21600 s, so only the project value (4 s) can end this run that early.
      // 60 lines 100 ms apart keep the idle timer (1800 s) from firing.
      const id = 'limits-cap';
      await createInPlace(base, id, projects.cap);
      const patched = await api(base, 'PATCH', `/admin/api/repos/${id}`, { jobTimeoutSeconds: 4 });
      assert.equal(patched.status, 200, JSON.stringify(patched.body));
      const jobId = await submitJob(base, id, 'Print for a long time [[fake:long=60]]');
      const job = await waitTerminal(base, jobId);
      assert.equal(job.status, 'timeout', JSON.stringify(job));
      assert.equal(job.error, 'Timed out after 4s; claude process killed');
    }));

  test('AC3 (gap, run): a per-project max turns value is passed to the next run; clearing it returns to the global 300',
    { timeout: JOB_WAIT_MS + 60000 }, withShot('AC3-gap-max-turns', async () => {
      const id = 'limits-turns';
      await createInPlace(base, id, projects.turns);
      const set = await api(base, 'PATCH', `/admin/api/repos/${id}`, { maxTurns: 7 });
      assert.equal(set.status, 200, JSON.stringify(set.body));
      const first = await waitTerminal(base, await submitJob(base, id, 'Reply with hello [[fake:success]]'));
      assert.equal(first.status, 'succeeded', JSON.stringify(first.error));
      assert.ok(commandLineOf(first).includes('--max-turns 7'), commandLineOf(first));

      // null clears the override (AC2) and the next run starts after it, so it uses the global value (AC3).
      const cleared = await api(base, 'PATCH', `/admin/api/repos/${id}`, { maxTurns: null });
      assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
      assert.equal((await repoOf(base, id)).max_turns, null);
      const second = await waitTerminal(base, await submitJob(base, id, 'Reply with hello again [[fake:success]]'));
      assert.equal(second.status, 'succeeded', JSON.stringify(second.error));
      assert.ok(commandLineOf(second).includes(`--max-turns ${GLOBAL_TURNS}`), commandLineOf(second));
    }));

  test('AC4 (gap, create form): the Add repository form has a collapsed "Run limits" section whose fields show the global values as placeholders',
    { timeout: 60000 }, withShot('AC4-gap-create-form', async () => {
      await page.goto(`${base}/admin/`);
      await clickButton(page, 'Add repo');
      await until(async () => (await modalText(page)).includes('Add repository'), { what: 'the Add repository form' });
      await openRunLimits(page);
      const text = await modalText(page);
      for (const label of ['Hard cap (seconds)', 'Idle timeout (seconds)', 'Max turns']) {
        assert.ok(text.includes(label), `create form must show "${label}"`);
      }
      assert.equal(await page.eval("document.getElementById('jobTimeoutSeconds').placeholder"), GLOBAL_HARD_CAP);
      assert.equal(await page.eval("document.getElementById('idleTimeoutSeconds').placeholder"), GLOBAL_IDLE);
      assert.equal(await page.eval("document.getElementById('maxTurns').placeholder"), GLOBAL_TURNS);
    }));
});
