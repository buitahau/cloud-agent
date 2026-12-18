// Browser E2E for the job page chain panel (interactive-long-running-jobs 016, E2E-1..2 plus coverage gaps).
// Opt-in: E2E=1 node --test test/e2e-chain-view.test.js
//
// How it runs: starts a service instance (child process, fake claude via CLAUDE_BIN, temp DB/JOBS/WORKSPACE/roots folders,
// never the project .env or DB) on an ephemeral port, creates the chain through the API (a needs-input run answered through
// the admin route), then drives /admin/jobs/<id> in headless Chrome over the DevTools protocol.
//
// Knobs (env):
//   CHROME_BIN=/usr/bin/google-chrome        browser binary
//   E2E_ARTIFACTS=<dir>                      where failure screenshots are written (default: a temp dir, kept)
//   E2E_JOB_WAIT_SECONDS=300                 max wait for a job to reach a status
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the chain panel in headless Chrome';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAKE_CLAUDE = path.join(ROOT, 'test-support', 'fake-claude.js');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 300) * 1000;
const API_KEY = 'e2e-chain-view-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-chain-view-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;

let tmp = '';
let roots = '';
let artifacts = '';
let origin = '';
let proc = null;
let log = '';
let chrome = null;
let cdp = null;
let page = null;
/** Job ids started by a test, cancelled in `after` if still open so no process outlives the suite. */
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

/** Admin request as the dashboard sends it: Basic auth, JSON, X-Admin-Request on writes. */
async function admin(method, apiPath, body) {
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

/** Caller call with x-api-key (the job routes). */
async function caller(method, apiPath, body) {
  const res = await fetch(origin + apiPath, {
    method,
    headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: json ?? text };
}

/** Creates an in-place project through the admin API and returns its id. */
async function freshRepo(id) {
  const dir = makeProject(id);
  const created = await admin('POST', '/admin/api/repos', { id, sourcePath: dir });
  assert.ok(created.status === 200 || created.status === 201, `create ${id} failed: ${created.status} ${JSON.stringify(created.body)}`);
  return id;
}

async function submit(repoId, prompt) {
  const run = await caller('POST', `/${repoId}/run-agent`, { prompt });
  assert.equal(run.status, 202, `run-agent on ${repoId} failed: ${run.status} ${JSON.stringify(run.body)}`);
  opened.push({ repoId, id: run.body.id });
  return run.body.id;
}

async function getJob(repoId, id) {
  const r = await caller('GET', `/${repoId}/run-agent/${id}`);
  assert.equal(r.status, 200, `GET job ${id} failed: ${r.status}`);
  return r.body;
}

/** Waits until the job reaches one of the statuses and returns the job. */
function waitStatus(repoId, id, statuses, timeout = 60000) {
  return until(async () => {
    const job = await getJob(repoId, id);
    return statuses.includes(job.status) ? job : null;
  }, { timeout, what: `job ${id} to be ${statuses.join(' or ')}` });
}

/** The input request raised by a job (admin list, any state). */
async function requestOf(repoId, jobId) {
  const r = await admin('GET', `/admin/api/requests?state=all&repoId=${encodeURIComponent(repoId)}`);
  assert.equal(r.status, 200, `list requests failed: ${r.status}`);
  const req = r.body.requests.find((x) => x.job_id === jobId);
  assert.ok(req, `no input request for job ${jobId}`);
  return req;
}

/**
 * Builds a two-run chain the way a user does: run 1 asks a question (fake needs_input), the admin answers it and
 * run 2 (reason `answer`) is started. `answer` may carry a fake directive to keep run 2 busy. Returns the ids.
 */
async function answeredChain(repo, answer, { waitResume = true } = {}) {
  const root = await submit(repo, 'Plan the work [[fake:needs_input]]');
  await waitStatus(repo, root, ['succeeded']);
  const req = await requestOf(repo, root);
  const answered = await admin('POST', `/admin/api/requests/${req.id}/answer`, { text: answer });
  assert.equal(answered.status, 202, `answer failed: ${answered.status} ${JSON.stringify(answered.body)}`);
  const resumeId = answered.body.job_id;
  opened.push({ repoId: repo, id: resumeId });
  const resumed = waitResume ? await waitStatus(repo, resumeId, ['succeeded', 'failed'], JOB_WAIT_MS) : null;
  return { root, resumeId, resumed };
}

// ---- service and Chrome -------------------------------------------------------------------------------------------

/** Starts the service instance (fake claude, temp folders) and waits until it listens and answers the admin API. */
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
    PORT: '0',
    EXISTING_SOURCE_ROOTS: roots,
    CLAUDE_BIN: FAKE_CLAUDE,
  };
  proc = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stdout.setEncoding('utf8').on('data', (c) => { log += c; });
  proc.stderr.setEncoding('utf8').on('data', (c) => { log += c; });
  const m = await until(() => /Listening on :(\d+)/.exec(log), { timeout: 30000, what: 'service to listen' }).catch((err) => {
    throw new Error(`${err.message}\n${log}`);
  });
  origin = `http://127.0.0.1:${m[1]}`;
  await until(async () => (await admin('GET', '/admin/api/summary')).status === 200, { timeout: 30000, what: 'service admin API' });
}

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

/** Opens a fresh tab with the dashboard's Basic auth header and a desktop viewport. */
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
    async eval(expr) {
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    },
  };
}

/** Opens a job page and waits until its status tag is rendered (the job query has loaded). */
async function openJob(id) {
  page = await newPage();
  await page.send('Page.navigate', { url: `${origin}/admin/jobs/${encodeURIComponent(id)}` });
  await until(() => page.eval(`document.querySelector('[data-testid="job-status"]') !== null`), { what: `job page ${id}` });
  return page;
}

/** Waits for the chain panel to render and returns its rows (reason, status, current flag, cells). */
async function chainRows(p) {
  await until(() => p.eval(`document.querySelector('[data-testid="chain-panel"]') !== null`), { what: 'chain panel' });
  return p.eval(`[...document.querySelectorAll('[data-testid="chain-row"]')].map((r) => ({
    text: r.innerText,
    current: r.getAttribute('aria-current'),
    cells: [...r.querySelectorAll('td')].map((td) => td.innerText),
  }))`);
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
      err.message += `\n--- service log (tail) ---\n${log.slice(-2000)}`;
      throw err;
    }
  };
}

// ---- suite --------------------------------------------------------------------------------------------------------

describe('chain panel in headless Chrome (interactive-long-running-jobs 016)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-chain-view-'));
    roots = path.join(tmp, 'roots');
    fs.mkdirSync(roots);
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-chain-view-artifacts-'));
    await startService();
    await launchChrome();
  });

  after(async () => {
    for (const { repoId, id } of opened) {
      try {
        const job = await getJob(repoId, id);
        if (!['succeeded', 'failed', 'timeout', 'cancelled', 'asked'].includes(job.status)) {
          await caller('POST', `/${repoId}/run-agent/${id}/cancel`);
        }
      } catch { /* best effort */ }
    }
    try { cdp?.ws.close(); } catch { /* ignore */ }
    chrome?.kill();
    proc?.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
  });

  test('E2E-1 / AC1, AC2: opening run 2 of an answered job lists both runs with reasons, a current row and totals',
    { timeout: JOB_WAIT_MS + 60_000 }, withShot('E2E-1 chain panel on run 2', async () => {
      const repo = await freshRepo('chain-e1');
      const { root, resumeId, resumed } = await answeredChain(repo, 'Use plan A');
      assert.equal(resumed.status, 'succeeded', `resume run failed: ${resumed.error ?? ''}`);
      assert.deepEqual(resumed.chain.map((e) => e.id), [root, resumeId]);

      await openJob(resumeId);
      const rows = await chainRows(page);
      assert.equal(rows.length, 2, `one row per run, got ${rows.length}`);
      // Run 1 has no reason (first run); run 2 is the answer.
      assert.match(rows[0].text, /run 1/);
      assert.match(rows[0].text, /first run/);
      assert.match(rows[1].text, /run 2/);
      assert.match(rows[1].text, /answer/);
      assert.equal(rows[0].current, null, 'run 1 is not the current run');
      assert.equal(rows[1].current, 'true', 'run 2 (this page) is highlighted as the current run');
      for (const row of rows) {
        assert.equal(row.cells.length, 6, 'run, reason, status, started, duration, turns');
        assert.ok(row.cells[2].trim().length > 0, 'status tag is shown');
        assert.notEqual(row.cells[4], '—', 'a finished run shows its duration');
      }

      // Totals: wall time and run time are shown, turns is the sum over the chain (AC2).
      const totals = await page.eval(`document.querySelector('[data-testid="chain-totals"]')?.innerText ?? ''`);
      assert.match(totals, /Wall time\s+\S+/);
      assert.match(totals, /run time\s+\S+/);
      const turnsShown = Number(/turns\s+(\d+)/.exec(totals)?.[1]);
      const turnsExpected = resumed.chain.reduce((a, e) => a + (e.num_turns ?? 0), 0);
      assert.equal(turnsShown, turnsExpected, `turns in totals (${totals})`);

      // Run 2 is the newest run, so there is no "follow to newest" link on its page.
      assert.equal(await page.eval(`document.querySelector('[data-testid="chain-newest"]') === null`), true);
    }));

  test('E2E-2 / AC3: opening run 1 shows a banner that links to run 2, and the link opens run 2',
    { timeout: JOB_WAIT_MS + 60_000 }, withShot('E2E-2 continued banner on run 1', async () => {
      const repo = await freshRepo('chain-e2');
      const { root, resumeId, resumed } = await answeredChain(repo, 'Use plan A');
      assert.equal(resumed.status, 'succeeded', `resume run failed: ${resumed.error ?? ''}`);

      await openJob(root);
      const banner = await until(() => page.eval(`(() => {
        const el = document.querySelector('[data-testid="continued-banner"]');
        return el ? el.innerText : null;
      })()`), { what: 'continued banner on run 1' });
      assert.match(banner, /This run continued as run 2: open it/);
      assert.equal(await page.eval(`document.querySelector('[data-testid="continued-live"]') === null`), true,
        'the next run is finished, so the banner does not say running now');
      const newest = await page.eval(`document.querySelector('[data-testid="chain-newest"]')?.innerText ?? null`);
      assert.equal(newest, 'Follow to newest run (run 2)');

      // Clicking the link opens run 2 (its page highlights run 2 and has no banner of its own).
      await page.eval(`document.querySelector('[data-testid="continued-link"]').click(), true`);
      await until(() => page.eval(`location.pathname === ${JSON.stringify(`/admin/jobs/${resumeId}`)}`), { what: 'navigation to run 2' });
      const rows = await chainRows(page);
      assert.equal(rows[1].current, 'true');
      assert.equal(await page.eval(`document.querySelector('[data-testid="continued-banner"]') === null`), true);
    }));

  test('AC3 (coverage gap): while the next run is live, the banner says "running now"',
    { timeout: JOB_WAIT_MS + 60_000 }, withShot('AC3 running now banner', async () => {
      const repo = await freshRepo('chain-live');
      // The fake idles for 20 s, so run 2 is still live when the page opens.
      const { root, resumeId } = await answeredChain(repo, 'Use plan B [[fake:idle=20]]', { waitResume: false });
      await waitStatus(repo, resumeId, ['pulling', 'running', 'queued'], 60000);

      await openJob(root);
      await until(() => page.eval(`document.querySelector('[data-testid="continued-live"]') !== null`), { what: 'running now marker' });
      const banner = await page.eval(`document.querySelector('[data-testid="continued-banner"]').innerText`);
      assert.match(banner, /running now/);
      await waitStatus(repo, resumeId, ['succeeded', 'failed'], JOB_WAIT_MS);
    }));

  test('AC1 (coverage gap): a job that is a single run shows no chain panel and no banner',
    { timeout: JOB_WAIT_MS + 60_000 }, withShot('AC1 single run has no chain panel', async () => {
      const repo = await freshRepo('chain-single');
      const id = await submit(repo, 'Say hello');
      await waitStatus(repo, id, ['succeeded', 'failed'], JOB_WAIT_MS);

      await openJob(id);
      await until(() => page.eval(`document.querySelector('[data-testid="prompt-text"]') !== null`), { what: 'job page body' });
      assert.equal(await page.eval(`document.querySelector('[data-testid="chain-panel"]') === null`), true);
      assert.equal(await page.eval(`document.querySelector('[data-testid="continued-banner"]') === null`), true);
    }));

  test('AC4 (coverage gap): the jobs list shows "run 2" next to the resumed run and no index for run 1',
    { timeout: JOB_WAIT_MS + 60_000 }, withShot('AC4 run index in job list', async () => {
      const repo = await freshRepo('chain-list');
      const { root, resumeId, resumed } = await answeredChain(repo, 'Use plan A');
      assert.equal(resumed.status, 'succeeded', `resume run failed: ${resumed.error ?? ''}`);

      page = await newPage();
      await page.send('Page.navigate', { url: `${origin}/admin/jobs` });
      // The table row is found by the job's short id (as the table shows it); the row holds "run n" when run_index > 1.
      const rowRunIndex = (id) => page.eval(`(() => {
        const short = ${JSON.stringify(id.replace(/^job_/, '').slice(0, 8))};
        const row = [...document.querySelectorAll('tr')].find((r) => r.innerText.includes(short));
        if (!row) return undefined;
        return row.querySelector('[data-testid="run-index"]')?.innerText ?? null;
      })()`);
      const resumeIndex = await until(async () => (await rowRunIndex(resumeId)) ?? false, { what: 'run 2 row in the jobs list' });
      assert.equal(resumeIndex, 'run 2');
      assert.equal(await rowRunIndex(root), null, 'run 1 shows no run index');
    }));
});
