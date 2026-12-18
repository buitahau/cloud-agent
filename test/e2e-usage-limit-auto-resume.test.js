// Browser E2E for the usage-limit auto-resume (interactive-long-running-jobs 023, E2E-1..2 plus gap tests G1..G3).
// Opt-in: E2E=1 node --test test/e2e-usage-limit-auto-resume.test.js
//
// How it runs: service instances (child processes, temp DB/JOBS/WORKSPACE folders, never the project .env or DB) on ephemeral
// ports with EXISTING_SOURCE_ROOTS=<temp folder> and CLAUDE_BIN=test-support/fake-claude.js. A prompt directive
// [[fake:usage_limit=<iso reset>]] makes the run stop at the subscription usage limit with that reset time (contract item 13 shape).
// The browser is headless Chrome driven over the DevTools protocol (dashboard build needed: npm run build). Chat and audit
// rows are checked through the admin JSON API that the dashboard reads. No subscription run is needed.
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

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the usage-limit flows in headless Chrome';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const FAKE_CLAUDE = path.join(ROOT, 'test-support', 'fake-claude.js');
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 90) * 1000;
const API_KEY = 'e2e-usage-limit-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-usage-limit-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
const TERMINAL = ['cancelled', 'failed', 'succeeded', 'timeout'];
const AUTO_PROMPT = 'Continue where you stopped.';
const LIMIT_CHAT_RE = /hit the usage limit; resumes at .+ \(or answer now\)/;

let tmp = '';
let roots = '';
let artifacts = '';
let pidfile = '';
let chrome = null;
let cdp = null;
let page = null;
let projectSeq = 0;
const services = [];
const started = [];
const keys = {};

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

/** Waits until the wall clock is past t (deadline poll, used to let a reset time pass). */
const waitPast = (t, what = 'the reset time to pass') => until(() => Date.now() > t + 3000, { timeout: t - Date.now() + 15000, what });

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

/** Starts a run through the public API (the same call a caller makes) and remembers it for cleanup. Returns the job id. */
async function startTracked(origin, repoId, prompt) {
  const run = await fetch(`${origin}/${repoId}/run-agent`, {
    method: 'POST',
    headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt }),
  });
  assert.ok(run.ok, `run-agent on ${repoId} failed: ${run.status}`);
  const id = (await run.json()).id;
  started.push({ origin, id });
  return id;
}

/** The admin view of one job (status, error, prompt, chain). */
async function jobOf(origin, id) {
  return (await api(origin, 'GET', `/admin/api/jobs/${id}`)).body;
}

/** Waits until the job reaches one of the given statuses and returns it. */
async function waitStatus(origin, id, statuses, timeout = JOB_WAIT_MS) {
  return until(async () => {
    const j = await jobOf(origin, id);
    return statuses.includes(j?.status) ? j : null;
  }, { timeout, what: `job ${id} to reach ${statuses.join('/')}` });
}

/** Waits until the root job's chain has n runs and returns the admin view of the root. */
async function waitChain(origin, rootId, n, timeout = JOB_WAIT_MS) {
  return until(async () => {
    const j = await jobOf(origin, rootId);
    return (j?.chain?.length ?? 0) >= n ? j : null;
  }, { timeout, what: `chain of ${rootId} to have ${n} runs` });
}

/** The input requests of one job (admin list, state=all). */
async function requestsOf(origin, repoId, jobId) {
  const r = await api(origin, 'GET', `/admin/api/requests?state=all&repoId=${encodeURIComponent(repoId)}`);
  assert.equal(r.status, 200, `list requests failed: ${r.status}`);
  return r.body.requests.filter((x) => x.job_id === jobId);
}

/** Audit rows of one project. */
async function auditOf(origin, repoId) {
  const r = await api(origin, 'GET', `/admin/api/audit?repoId=${encodeURIComponent(repoId)}`);
  assert.equal(r.status, 200, `audit failed: ${r.status}`);
  return listOf(r.body);
}

/** The parsed details of an audit row (the service stores them as JSON). */
const detailsOf = (r) => (typeof r.details === 'string' ? JSON.parse(r.details) : (r.details ?? {}));

/** Project chat messages of one project. */
async function projectChat(origin, repoId) {
  const r = await api(origin, 'GET', `/admin/api/chat/messages?conversation=${encodeURIComponent(`project:${repoId}`)}&limit=200`);
  assert.equal(r.status, 200, `chat failed: ${r.status}`);
  return listOf(r.body);
}

/** Starts a service instance (temp folders, never the project .env or DB) and waits until it answers. Same name = same DB. */
async function startService(name, extraEnv = {}) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  keys[name] ??= crypto.randomBytes(32).toString('base64');
  const env = {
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
    FAKE_CLAUDE_PIDFILE: pidfile,
    ORCHESTRATOR_DAILY_TURNS: '0',
    PORT: '0',
    ...extraEnv,
  };
  const proc = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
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

/** Stops a service instance and waits for its process to exit. */
function stopService(proc) {
  return new Promise((resolve) => {
    proc.once('exit', resolve);
    proc.kill('SIGTERM');
  });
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

/** Opens a URL in a fresh tab (the previous tab is closed first: Chrome allows six HTTP/1.1 connections per host). */
async function openPage(url) {
  if (page?.targetId) await cdp.send('Target.closeTarget', { targetId: page.targetId }).catch(() => {});
  const p = await newPage();
  page = p;
  await p.goto(url);
  await until(() => p.eval(`document.querySelector('[data-testid="job-status"]') !== null`), { what: 'job page to load' });
  return p;
}

/** Clicks the element that the JS expression evaluates to. Returns false while it does not exist yet. */
const clickIn = (p, expr) => p.eval(`(() => { const el = (${expr}); if (!el) return false; el.click(); return true; })()`);

const jobUrl = (base, id) => `${base}/admin/jobs/${encodeURIComponent(id)}`;

// ---- suite --------------------------------------------------------------------------------------------------------

describe('usage-limit auto-resume in headless Chrome (interactive-long-running-jobs 023)', { skip: SKIP }, () => {
  /** @type {string} */ let D = '';
  /** @type {string} */ let base = '';

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-usage-limit-'));
    roots = fs.mkdtempSync(path.join(tmp, 'roots-'));
    pidfile = path.join(tmp, 'background.pid');
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-usage-limit-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
    const inst = await startService('instance-usage-limit');
    D = inst.origin;
    base = inst.origin;
    await launchChrome();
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

  test('E2E-1 / AC1, AC2, AC5: a usage-limit stop shows "resumes at <time>" in the job page, and the service continues the chain by itself at that time',
    { timeout: 150000 }, withShot('E2E-1', async () => {
      const repo = await newProject(D, 'ul-a');
      const reset = Date.now() + 25000;
      const resetIso = new Date(reset).toISOString();
      const job = await startTracked(D, repo, `[[fake:usage_limit=${resetIso}]] survey the repo`);

      // AC1: the run ends failed with the resume time, and one open advisory request carries it.
      const failed = await waitStatus(D, job, ['failed'], 60000);
      assert.equal(failed.error, `Usage limit reached; resumes at ${resetIso}`);
      const [req] = await requestsOf(D, repo, job);
      assert.ok(req, 'the stopped run has an input request');
      assert.equal(req.state, 'open', 'the request is open');
      assert.equal(req.detail, 'usage_limit', 'the request is a usage-limit request');
      assert.equal(req.reason, 'failed', 'the request reason is failed');
      assert.equal(req.resume_after, resetIso, 'the request resumes at the reset time from the result');

      // AC5: the job page shows the resume time, the Usage limit tag and the Resume now action.
      const p = await openPage(jobUrl(base, job));
      const banner = await until(() => p.eval(`document.querySelector('[data-testid="usage-limit-banner"]')?.innerText ?? null`),
        { what: 'usage-limit banner on the job page' });
      assert.match(banner, /Usage limit reached: resumes at \S/, `banner text: ${banner}`);
      assert.equal(await p.eval(`document.querySelector('[data-testid="attention-detail"]')?.innerText ?? null`), 'Usage limit');
      assert.equal(await p.eval(`!!document.querySelector('[data-testid="resume-now"]')`), true, 'Resume now is offered');

      // AC5: the project chat gets the "resumes at" line.
      const line = (await projectChat(D, repo)).find((m) => LIMIT_CHAT_RE.test(m.text ?? ''));
      assert.ok(line, `project chat lacks the usage-limit line: ${JSON.stringify((await projectChat(D, repo)).map((m) => m.text))}`);

      // AC2: at the reset time the service answers as system; run 2 of the chain continues with the auto-resume prompt.
      const resumed = await waitChain(D, job, 2, reset - Date.now() + 60000);
      const run2 = resumed.chain[1];
      assert.equal(run2.run_index, 2);
      assert.equal(run2.continue_reason, 'usage_limit', 'run 2 is a usage-limit continuation');
      const run2Job = await jobOf(D, run2.id);
      assert.equal(run2Job.prompt, AUTO_PROMPT, 'run 2 is started with "Continue where you stopped."');
      await waitStatus(D, run2.id, ['succeeded', 'failed', 'timeout', 'cancelled'], 60000).then((j) => {
        assert.equal(j.status, 'succeeded', `run 2 ended ${j.status}: ${j.error ?? ''}`);
      });
      const [after2] = await requestsOf(D, repo, job);
      assert.equal(after2.state, 'answered', 'the request is answered');
      assert.equal(after2.answered_by, 'system', 'the request is answered by the system actor');
      const audit = (await auditOf(D, repo)).find((r) => r.action === 'job.auto_resume' && detailsOf(r).request === req.id);
      assert.ok(audit, 'an audit row job.auto_resume exists');
      assert.equal(audit.actor, 'system');
    }));

  test('E2E-2 / AC5: "Resume now" answers the usage-limit request at once, and no second run starts at the reset time',
    { timeout: 150000 }, withShot('E2E-2', async () => {
      const repo = await newProject(D, 'ul-b');
      const reset = Date.now() + 25000;
      const resetIso = new Date(reset).toISOString();
      const job = await startTracked(D, repo, `[[fake:usage_limit=${resetIso}]] map the modules`);
      await waitStatus(D, job, ['failed'], 60000);

      const p = await openPage(jobUrl(base, job));
      await until(() => p.eval(`document.querySelector('[data-testid="resume-now"]') !== null`), { what: 'Resume now on the job page' });
      await until(() => clickIn(p, `document.querySelector('[data-testid="resume-now"]')`), { what: 'click Resume now' });

      // The resume run starts well before the reset time: the answer does not wait for the timer.
      const resumed = await waitChain(D, job, 2, 20000);
      assert.ok(Date.now() < reset - 3000, 'run 2 started before the reset time');
      const run2 = resumed.chain[1];
      assert.equal(run2.continue_reason, 'usage_limit', 'run 2 is a usage-limit continuation');
      assert.equal((await jobOf(D, run2.id)).prompt, AUTO_PROMPT);
      const [req] = await requestsOf(D, repo, job);
      assert.equal(req.state, 'answered', 'the request is answered');
      assert.notEqual(req.answered_by, 'system', 'a person answered it, not the timer');
      await until(() => p.eval(`document.querySelector('[data-testid="attention-closed"]') !== null`), { what: 'the attention panel to show the closed request' });

      // After the reset time the timer must not start a second resume.
      await waitPast(reset);
      const after = await jobOf(D, job);
      assert.equal(after.chain.length, 2, `no run 3 after the reset time: ${after.chain.map((e) => e.id).join(',')}`);
      const audit = (await auditOf(D, repo)).filter((r) => r.action === 'job.auto_resume' && detailsOf(r).request === req.id);
      assert.equal(audit.length, 0, 'the timer did not answer the request');
    }));

  test('G3 / AC5 (coverage gap): "Abandon" in the attention panel cancels the timer, so no resume starts at the reset time',
    { timeout: 150000 }, withShot('G3', async () => {
      const repo = await newProject(D, 'ul-c');
      const reset = Date.now() + 25000;
      const resetIso = new Date(reset).toISOString();
      const job = await startTracked(D, repo, `[[fake:usage_limit=${resetIso}]] check the logs`);
      await waitStatus(D, job, ['failed'], 60000);

      const p = await openPage(jobUrl(base, job));
      await until(() => clickIn(p, `[...(document.querySelector('[data-testid="attention-panel"]') ?? document).querySelectorAll('button')].find((b) => b.textContent.trim() === 'Abandon')`),
        { what: 'Abandon on the attention panel' });
      await until(() => clickIn(p, `[...document.querySelectorAll('.ant-modal-confirm-btns button')].find((b) => b.textContent.trim() === 'Abandon')`),
        { what: 'the Abandon confirmation' });

      const [req] = await until(async () => {
        const rs = await requestsOf(D, repo, job);
        return rs[0]?.state === 'abandoned' ? rs : null;
      }, { what: 'the request to be abandoned' });
      assert.equal(req.answered_by !== 'system', true, 'a person abandoned it');

      await waitPast(reset);
      const after = await jobOf(D, job);
      assert.equal(after.chain.length, 1, 'no resume run after the reset time');
      assert.equal((await auditOf(D, repo)).filter((r) => r.action === 'job.auto_resume' && detailsOf(r).request === req.id).length, 0, 'no job.auto_resume audit row');
    }));
});

describe('usage-limit timers across a restart and the chain cap (interactive-long-running-jobs 023, gap tests)', { skip: SKIP }, () => {
  before(() => {
    tmp = tmp || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-usage-limit-'));
    roots = roots || fs.mkdtempSync(path.join(tmp, 'roots-'));
    pidfile = pidfile || path.join(tmp, 'background.pid');
    artifacts = artifacts || process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-usage-limit-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
  });

  after(() => {
    for (const proc of services) proc.kill('SIGTERM');
  });

  test('G1 / AC3 (coverage gap): a timer whose time passed while the service was down fires within ~10 s of the next startup',
    { timeout: 150000 }, async () => {
      const dir = 'instance-restart';
      const first = await startService(dir);
      const repo = await newProject(first.origin, 'ul-restart');
      const reset = Date.now() + 15000;
      const resetIso = new Date(reset).toISOString();
      const job = await startTracked(first.origin, repo, `[[fake:usage_limit=${resetIso}]] restart me`);
      await waitStatus(first.origin, job, ['failed'], 60000);
      assert.equal((await requestsOf(first.origin, repo, job))[0]?.state, 'open', 'the request is open before the restart');

      await stopService(first.proc);
      await waitPast(reset);
      const second = await startService(dir);
      const resumed = await waitChain(second.origin, job, 2, 20000);
      assert.equal(resumed.chain[1].continue_reason, 'usage_limit', 'the restarted service resumes the chain');
      const [req] = await requestsOf(second.origin, repo, job);
      assert.equal(req.state, 'answered', 'the request is answered after the restart');
      assert.equal(req.answered_by, 'system', 'the timer answered it as system');
    });

  test('G2 / AC4 (coverage gap): after USAGE_LIMIT_MAX_AUTO_RESUMES=1 timed resume, the next usage-limit stop opens the request without a timer',
    { timeout: 150000 }, async () => {
      const reset = Date.now() + 20000;
      const resetIso = new Date(reset).toISOString();
      // Every fake run stops at the usage limit with the same reset time (run 2 included, so the cap is what stops it).
      const inst = await startService('instance-cap', { USAGE_LIMIT_MAX_AUTO_RESUMES: '1', CLAUDE_AUTH_PROBE: '0', FAKE_CLAUDE_MODE: `usage_limit=${resetIso}` });
      const repo = await newProject(inst.origin, 'ul-cap');
      const job = await startTracked(inst.origin, repo, 'survey the repo');
      await waitStatus(inst.origin, job, ['failed'], 60000);

      const run2 = await waitChain(inst.origin, job, 2, reset - Date.now() + 60000);
      const second = run2.chain[1];
      const failed2 = await waitStatus(inst.origin, second.id, ['failed', 'succeeded'], 60000);
      assert.equal(failed2.error, 'Usage limit reached; auto-resume limit reached', `run 2 error: ${failed2.error}`);
      const reqs = await requestsOf(inst.origin, repo, second.id);
      assert.equal(reqs.length, 1, 'run 2 opens its own request');
      assert.equal(reqs[0].state, 'open', 'the request waits for a person');
      assert.equal(reqs[0].resume_after, null, 'no resume time: no timer');

      const chat = await projectChat(inst.origin, repo);
      assert.ok(chat.some((m) => /auto-resume limit reached \(answer to continue\)/.test(m.text ?? '')),
        `chat says the limit was reached: ${JSON.stringify(chat.map((m) => m.text))}`);

      await waitPast(reset);
      const after = await jobOf(inst.origin, job);
      assert.equal(after.chain.length, 2, 'no run 3 after the cap');
    });
});
