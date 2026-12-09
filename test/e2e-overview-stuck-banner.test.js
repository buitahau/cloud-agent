// Browser E2E for the Overview stuck banner and the repo-card run times (project-status-digest task 004, E2E-1..3 plus a gap).
// Opt-in: E2E=1 node --test test/e2e-overview-stuck-banner.test.js
//
// How it runs: starts two service instances (child processes, temp DB/JOBS/WORKSPACE folders, never the project .env or DB):
//   instance A on E2E_OVERVIEW_PORT (default 3921): runs the jobs that wait for an answer (E2E-1, polling gap),
//   instance B on E2E_OVERVIEW_EMPTY_PORT (default 3922): never asks a question (E2E-2 no banner, E2E-3 running times).
// Projects are in-place git folders under a temp EXISTING_SOURCE_ROOTS, so no network is needed. Jobs run the real claude CLI
// (subscription usage). The Overview (/admin/) is driven in headless Chrome over the DevTools protocol, with no browser test
// dependency. Needs the dashboard build (npm run build:web) and a real claude login.
//
// Knobs (env):
//   CHROME_BIN=/usr/bin/google-chrome        browser binary
//   E2E_OVERVIEW_PORT=3921, E2E_OVERVIEW_EMPTY_PORT=3922
//   E2E_NEEDS_INPUT_PROMPT=...               prompt that makes the agent end with NEEDS_INPUT / OPTIONS lines (E2E-1, polling gap)
//   E2E_RUNNING_PROMPT=...                   prompt that keeps the job running for a while without asking (E2E-3)
//   E2E_JOB_WAIT_SECONDS=300                 max wait for each job to finish
//   E2E_ARTIFACTS=<dir>                      where failure screenshots are written (default: a temp dir, kept)
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the browser flows';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const PORT = Number(process.env.E2E_OVERVIEW_PORT || 3921);
const EMPTY_PORT = Number(process.env.E2E_OVERVIEW_EMPTY_PORT || 3922);
const ASKED_PROMPT = process.env.E2E_NEEDS_INPUT_PROMPT
  || 'Do not change any file. End your final message with exactly these two lines:\nNEEDS_INPUT: Which colour should I use?\nOPTIONS: red | blue';
const RUNNING_PROMPT = process.env.E2E_RUNNING_PROMPT
  || 'Do not change any file. Run the shell command "sleep 60", then reply with the word DONE.';
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 300) * 1000;
const API_KEY = 'e2e-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
const BANNER = '[data-testid="stuck-banner"]';
const PANEL = '[data-testid="attention-panel"]';
const QUESTION_CHARS = 80; // the banner clips the question to its first 80 characters (web/src/lib/digest.ts)
const FINISHED = ['succeeded', 'failed', 'timeout'];

let tmp = '';
let artifacts = '';
let roots = '';
const projects = {};
const services = [];
let chrome = null;
let cdp = null;
let page = null;
let base = '';
let emptyBase = '';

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
  };
  const proc = spawn(process.execPath, ['src/index.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });
  const origin = `http://127.0.0.1:${port}`;
  services.push({ proc, name, log: () => log });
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

/** Submits a prompt as a caller would (x-api-key) and returns the job id. */
async function submit(origin, repoId, prompt) {
  const run = await fetch(`${origin}/${repoId}/run-agent`, {
    method: 'POST',
    headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt }),
  });
  assert.ok(run.ok, `run-agent on ${repoId} failed: ${run.status}`);
  return (await run.json()).id;
}

/** Submits a prompt and waits until the job finished with an open input request. Returns the admin view of the job. */
async function askJob(origin, repoId, prompt, { wait = JOB_WAIT_MS } = {}) {
  const id = await submit(origin, repoId, prompt);
  const job = await until(async () => {
    const j = (await api(origin, 'GET', `/admin/api/jobs/${id}`)).body;
    return FINISHED.includes(j?.status) && j.input_request ? j : null;
  }, { timeout: wait, what: `job ${id} on ${repoId} to finish with an input request` });
  return { id, job };
}

const digestOf = async (origin) => (await api(origin, 'GET', '/admin/api/digest')).body;

/** The banner's question as the Overview shows it: one line, at most 80 characters (plus "…"), no split characters. */
function bannerQuestion(question) {
  const chars = [...question.replace(/\s+/g, ' ').trim()];
  return chars.length > QUESTION_CHARS ? `${chars.slice(0, QUESTION_CHARS).join('')}…` : chars.join('');
}

const stuckTitle = (n) => (n === 1 ? '1 project needs your answer' : `${n} projects need your answer`);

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

async function exists(p, selector) {
  return p.eval(`document.querySelector(${q(selector)}) !== null`);
}

/** Waits until the Overview has fetched the digest at least once (the banner and run times come from it). */
async function waitDigestLoaded(p) {
  await until(() => p.eval(`performance.getEntriesByType('resource').some((e) => e.name.includes('/admin/api/digest'))`),
    { what: 'the Overview to load the digest' });
}

/** Banner state: null when not rendered; otherwise its class, text and rows (text and link target of each list item). */
async function bannerState(p) {
  return p.eval(`(() => {
    const b = document.querySelector(${q(BANNER)});
    if (!b) return null;
    return {
      warning: b.className.includes('ant-alert-warning'),
      text: b.textContent.trim(),
      rows: [...b.querySelectorAll('li')].map((li) => ({ text: li.textContent.trim(), href: li.querySelector('a')?.getAttribute('href') ?? null })),
    };
  })()`);
}

/** Run times of a project's repo card: null when the card shows no running job. */
async function runTimesOf(p, id) {
  return p.eval(`(() => {
    const card = [...document.querySelectorAll('.repo-card')].find((c) => c.querySelector('.repo-card-name')?.textContent.trim() === ${q(id)});
    const el = card?.querySelector('[data-testid="run-times"]');
    return el ? { text: el.textContent.trim(), stale: el.hasAttribute('data-stale') } : null;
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

// ---- suite --------------------------------------------------------------------------------------------------------

describe('Overview stuck banner and repo-card run times in headless Chrome (project-status-digest 004)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-overview-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-overview-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
    roots = path.join(tmp, 'roots');
    fs.mkdirSync(roots);
    // One project per scenario: an open request blocks new runs on its project.
    projects.e1 = makeProject('proj-ov-e1');
    projects.e2 = makeProject('proj-ov-e2');
    projects.e3 = makeProject('proj-ov-e3');
    projects.r1 = makeProject('proj-ov-r1');
    projects.r2 = makeProject('proj-ov-r2');
    base = await startService({ port: PORT, name: 'instance-asked' });
    emptyBase = await startService({ port: EMPTY_PORT, name: 'instance-empty' });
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

  test('E2E-1 / AC1: the Overview shows a warning banner for a project waiting for an answer, and its link opens the stuck job',
    { timeout: JOB_WAIT_MS + 120000 }, withShot('E2E-1', async () => {
      const id = 'ov-e1';
      await createInPlace(base, id, projects.e1);
      const { id: jobId, job } = await askJob(base, id, ASKED_PROMPT);
      const req = job.input_request;
      assert.equal(req.state, 'open', JSON.stringify(req));

      await page.goto(`${base}/admin/`);
      await waitDigestLoaded(page);
      const banner = await until(() => bannerState(page), { what: 'the stuck banner' });
      assert.equal(banner.warning, true, 'the banner must use the warning style');
      assert.ok(banner.text.includes(stuckTitle(banner.rows.length)), `title for ${banner.rows.length} rows: ${banner.text}`);

      // AC1: "project — #code — question (first 80 chars)", each row links to the stuck job.
      const want = [id, req.code, bannerQuestion(req.question)].filter(Boolean).join(' — ');
      const row = banner.rows.find((r) => r.text === want);
      assert.ok(row, `no banner row "${want}" in ${JSON.stringify(banner.rows)}`);
      assert.ok(row.href?.endsWith(`/jobs/${jobId}`), `row must link to the stuck job, got ${row.href}`);

      // The link opens the job: the job page shows its attention panel.
      await page.eval(`[...document.querySelectorAll(${q(`${BANNER} a`)})].find((a) => a.getAttribute('href')?.endsWith(${q(`/jobs/${jobId}`)})).click()`);
      await until(async () => (await page.eval('location.pathname')).endsWith(`/jobs/${jobId}`), { what: 'navigation to the stuck job' });
      await until(() => exists(page, PANEL), { what: 'attention panel on the stuck job' });
    }));

  test('E2E-2 / AC2: with no open requests the Overview renders no banner',
    { timeout: 120000 }, withShot('E2E-2', async () => {
      const id = 'ov-e2';
      await createInPlace(emptyBase, id, projects.e2);
      const digest = await digestOf(emptyBase);
      assert.ok(digest.projects.length >= 1, 'the instance must have a project, so the Overview is not empty');
      assert.ok(digest.projects.every((p) => p.open_request === null), `no open requests expected: ${JSON.stringify(digest.projects)}`);

      await page.goto(`${emptyBase}/admin/`);
      await waitDigestLoaded(page);
      await until(() => page.eval(`[...document.querySelectorAll('.repo-card-name')].some((e) => e.textContent.trim() === ${q(id)})`),
        { what: `repo card ${id}` });
      assert.equal(await exists(page, BANNER), false, 'no banner without open requests');
      assert.equal(await page.eval(`document.body.innerText.includes('need your answer')`), false, 'no banner text either');
    }));

  test('E2E-3 / AC3: a running project\'s card shows "running Xm, silent Ym" from the digest, and the time goes once the job ends',
    { timeout: JOB_WAIT_MS + 120000 }, withShot('E2E-3', async () => {
      const id = 'ov-e3';
      await createInPlace(emptyBase, id, projects.e3);
      const jobId = await submit(emptyBase, id, RUNNING_PROMPT);
      await until(async () => (await digestOf(emptyBase)).projects.find((p) => p.id === id)?.run?.state === 'running',
        { what: 'the digest to report the job as running' });

      await page.goto(`${emptyBase}/admin/`);
      await waitDigestLoaded(page);
      const times = await until(() => runTimesOf(page, id), { what: 'run times on the running project card' });
      assert.match(times.text, /^running \d+m, silent \d+m$/, `run times text: ${times.text}`);
      // AC3: the highlight only starts at 10 silent minutes; a job that just started is not highlighted.
      assert.equal(times.stale, false, `a fresh job must not be highlighted: ${times.text}`);

      const finished = await until(async () => {
        const j = (await api(emptyBase, 'GET', `/admin/api/jobs/${jobId}`)).body;
        return FINISHED.includes(j?.status) ? j : null;
      }, { timeout: JOB_WAIT_MS, what: `job ${jobId} to finish` });
      assert.equal(finished.status, 'succeeded', `status=${finished.status} error=${finished.error}`);
      // The card polls every 5 s, so the run times leave the card without a reload.
      await until(async () => (await runTimesOf(page, id)) === null, { timeout: 20000, what: 'run times removed after the job ended' });
    }));

  test('AC4 (gap, not in the E2E scenarios): the banner follows the 5 s polling: a new request appears and an abandoned one leaves it, without a reload',
    { timeout: JOB_WAIT_MS * 2 + 180000 }, withShot('AC4-gap-polling', async () => {
      // The first request exists before the page opens (own project, so this test does not depend on E2E-1).
      await createInPlace(base, 'ov-r1', projects.r1);
      await askJob(base, 'ov-r1', ASKED_PROMPT);
      await page.goto(`${base}/admin/`);
      await waitDigestLoaded(page);
      const before = await until(() => bannerState(page), { what: 'a banner from the first request' });
      const baseline = before.rows.length;
      assert.ok(before.rows.some((r) => r.text.startsWith('ov-r1 — ')), `first request not listed: ${before.text}`);

      // A second project starts waiting while the page is open: the banner gains a row by polling.
      const second = 'ov-r2';
      await createInPlace(base, second, projects.r2);
      const { job: secondJob } = await askJob(base, second, ASKED_PROMPT);
      await until(async () => {
        const b = await bannerState(page);
        return b && b.rows.length === baseline + 1 && b.rows.some((r) => r.text.startsWith(`${second} — `));
      }, { timeout: 20000, what: 'the banner to list the new request without a reload' });
      assert.ok((await bannerState(page)).text.includes(stuckTitle(baseline + 1)));

      // Abandon the new request through the admin API: its row leaves the banner by polling.
      const abandoned = await api(base, 'POST', `/admin/api/requests/${secondJob.input_request.id}/abandon`);
      assert.equal(abandoned.status, 200, JSON.stringify(abandoned.body));
      await until(async () => {
        const b = await bannerState(page);
        return b && b.rows.length === baseline && !b.rows.some((r) => r.text.startsWith(`${second} — `));
      }, { timeout: 20000, what: 'the banner to drop the abandoned request without a reload' });
    }));
});
