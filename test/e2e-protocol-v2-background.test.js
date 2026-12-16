// Browser and real-CLI E2E for protocol v2 and background workflows (interactive-long-running-jobs task 002, E2E-1..3).
// Opt-in: E2E=1 node --test test/e2e-protocol-v2-background.test.js
//
// How it runs:
//   E2E-2, E2E-3: a service with fake claude (CLAUDE_BIN=test-support/fake-claude.js, prompt directive [[fake:...]]) on
//                 E2E_PROTO_PORT (default 3921). The dashboard (/admin/) is driven in headless Chrome over the DevTools protocol.
//                 Needs the dashboard build (npm run build) and google-chrome (CHROME_BIN).
//   E2E-1:        a service with the REAL claude CLI on E2E_PROTO_REAL_PORT (default 3922) on an in-place test repo. Uses subscription
//                 usage and takes about two minutes. Needs a real claude login; no browser.
// All services run as child processes with temp DB, JOBS and WORKSPACE folders (never the project .env or DB).
//
// Knobs (env):
//   CHROME_BIN=/usr/bin/google-chrome        browser binary
//   E2E_PROTO_PORT=3921, E2E_PROTO_REAL_PORT=3922
//   E2E_BACKGROUND_PROMPT=<prompt>           E2E-1: prompt that starts a ~2-minute background workflow in the test repo which writes
//                                            e2e-bg-marker.txt at its end (the default asks for the Bash tool with run_in_background)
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

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the browser and real-CLI flows';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAKE_CLAUDE = path.join(ROOT, 'test-support', 'fake-claude.js');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const PORT = Number(process.env.E2E_PROTO_PORT || 3921);
const REAL_PORT = Number(process.env.E2E_PROTO_REAL_PORT || 3922);
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 300) * 1000;
const BACKGROUND_PROMPT = process.env.E2E_BACKGROUND_PROMPT
  || 'Use the Bash tool with run_in_background set to true to run: sleep 120 && echo done > e2e-bg-marker.txt . '
    + 'Wait until that background task has finished, then reply with the single word BG-DONE.';
const MARKER = 'e2e-bg-marker.txt';
const API_KEY = 'e2e-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
const PANEL = '[data-testid="attention-panel"]';
const TERMINAL = ['succeeded', 'failed', 'timeout', 'cancelled', 'asked'];
const BACKGROUND_CUT_ERROR = 'Run ended while a background task was still running';
const PROTOCOL_LINE = '<needs-input protocol v2>';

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

async function startService({ port, name, claudeBin }) {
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
  if (claudeBin) env.CLAUDE_BIN = claudeBin;
  const proc = spawn(process.execPath, ['src/index.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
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
  assert.ok(run.ok, `run-agent on ${repoId} failed: ${run.status}`);
  const { id } = await run.json();
  return id;
}

async function getJob(origin, id) {
  return (await api(origin, 'GET', `/admin/api/jobs/${id}`)).body;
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

// ---- suite A: fake claude, headless Chrome (E2E-2, E2E-3) ---------------------------------------------------------

let base = '';

describe('protocol v2 and background cut-off in headless Chrome (interactive-long-running-jobs 002)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-protov2-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-protov2-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
    roots = path.join(tmp, 'roots');
    fs.mkdirSync(roots);
    projects.e2 = makeProject('proj-bg-e2');
    projects.e3 = makeProject('proj-bg-e3');
    base = await startService({ port: PORT, name: 'instance-fake', claudeBin: FAKE_CLAUDE });
    await launchChrome();
    page = await newPage();
  });

  after(async () => {
    try { cdp?.ws.close(); } catch { /* ignore */ }
    chrome?.kill();
    for (const s of services.filter((x) => x.name === 'instance-fake')) s.proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    console.log(`E2E artifacts: ${artifacts}`);
  });

  test('E2E-2 / AC1: the job log of a new run shows the claude command line with <needs-input protocol v2>',
    { timeout: JOB_WAIT_MS + 60000 }, withShot('E2E-2', async () => {
      const id = 'proto-e2';
      await createInPlace(base, id, projects.e2);
      const jobId = await submitJob(base, id, 'Reply with hello [[fake:success]]');
      const job = await until(async () => {
        const j = await getJob(base, jobId);
        return TERMINAL.includes(j?.status) ? j : null;
      }, { timeout: JOB_WAIT_MS, what: `job ${jobId} to finish` });
      assert.equal(job.status, 'succeeded', JSON.stringify(job.error));
      assert.ok(job.log.some((l) => l.includes(PROTOCOL_LINE)), `no log line with ${PROTOCOL_LINE}: ${job.log.join('\n')}`);

      await page.goto(`${base}/admin/jobs/${jobId}`);
      await until(() => exists(page, '[data-testid="job-status"]'), { what: 'job page' });
      await clickTab(page, 'Log');
      await until(async () => (await bodyText(page)).includes(PROTOCOL_LINE), { what: `log line ${PROTOCOL_LINE} on the job page` });
    }));

  test('E2E-3 / AC3, AC6: a run that leaves a background task open ends failed with the cut-off error, offers a reply to resume, and its log lists the killed background process',
    { timeout: JOB_WAIT_MS + 60000 }, withShot('E2E-3', async () => {
      const id = 'proto-e3';
      await createInPlace(base, id, projects.e3);
      const jobId = await submitJob(base, id, 'Start a background workflow [[fake:background=open]]');
      const job = await until(async () => {
        const j = await getJob(base, jobId);
        return TERMINAL.includes(j?.status) && j.input_request ? j : null;
      }, { timeout: JOB_WAIT_MS, what: `job ${jobId} to finish with an input request` });
      // AC3: failed with the error, and an advisory request so the run can be resumed.
      assert.equal(job.status, 'failed', JSON.stringify(job));
      assert.equal(job.error, BACKGROUND_CUT_ERROR);
      assert.equal(job.input_request.reason, 'failed', JSON.stringify(job.input_request));
      assert.equal(job.input_request.state, 'open', JSON.stringify(job.input_request));
      // AC6: the sweep at run end kills the background process and logs it.
      assert.ok(job.log.some((l) => /\[sweep\] killing leftover process group/.test(l)),
        `no [sweep] line in the job log: ${job.log.join('\n')}`);

      await page.goto(`${base}/admin/jobs/${jobId}`);
      await until(() => exists(page, PANEL), { what: 'attention panel' });
      assert.equal(await textOf(page, '[data-testid="attention-reason"]'), 'failed');
      assert.ok((await textOf(page, '[data-testid="error-text"]'))?.includes(BACKGROUND_CUT_ERROR), 'error text on the job page');
      // The offered resume control is the panel's reply button (labelled "Send" for reason failed, see web/src/lib/attention.ts).
      // It stays disabled until a reply is typed, so type one with real key events.
      await until(() => exists(page, '#attention-reply'), { what: 'reply box' });
      await page.eval("document.querySelector('#attention-reply').focus(); true");
      await page.send('Input.insertText', { text: 'Please continue the work.' });
      await until(() => enabledButton(page, PANEL, 'Send'), { what: 'enabled reply button that resumes the run' });
      await clickTab(page, 'Log');
      await until(async () => (await bodyText(page)).includes('[sweep] killing leftover process group'), { what: 'sweep line on the job page' });
    }));
});

// ---- suite B: real claude CLI (E2E-1) -----------------------------------------------------------------------------

describe('background workflow keeps a real claude run alive (interactive-long-running-jobs 002, real CLI)', { skip: SKIP }, () => {
  let realBase = '';
  let realServices = [];

  before(async () => {
    tmp = tmp || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-protov2-real-'));
    artifacts = artifacts || process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-protov2-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
    roots = roots || path.join(tmp, 'roots');
    fs.mkdirSync(roots, { recursive: true });
    projects.real = makeProject('proj-bg-real');
    realBase = await startService({ port: REAL_PORT, name: 'instance-real' });
    realServices = services.filter((s) => s.name === 'instance-real');
  });

  after(async () => {
    for (const s of realServices) s.proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
  });

  test('E2E-1 / AC4: a background workflow keeps the job running until its marker file appears, then the job ends succeeded (real CLI)',
    { timeout: JOB_WAIT_MS * 2 + 180000 }, async () => {
      const id = 'proto-e1';
      await createInPlace(realBase, id, projects.real);
      const jobId = await submitJob(realBase, id, BACKGROUND_PROMPT);
      const marker = path.join(projects.real, MARKER);

      // The job must still be running when the marker appears; ending earlier (or without the marker) fails the test.
      const seen = await until(async () => {
        const { status } = await getJob(realBase, jobId);
        if (fs.existsSync(marker)) return { status, marker: true };
        if (TERMINAL.includes(status)) return { status, marker: false };
        return null;
      }, { timeout: JOB_WAIT_MS * 2, what: `marker ${MARKER} or the end of job ${jobId}` });
      assert.equal(seen.marker, true, `job ${jobId} ended as ${seen.status} before the background workflow wrote ${MARKER}`);
      assert.equal(seen.status, 'running', 'the job must still be running when the background workflow has written its marker');

      const job = await until(async () => {
        const j = await getJob(realBase, jobId);
        return TERMINAL.includes(j?.status) ? j : null;
      }, { timeout: JOB_WAIT_MS, what: `job ${jobId} to end after the marker` });
      assert.equal(job.status, 'succeeded', `job ended ${job.status}: ${JSON.stringify(job.error)}`);
    });
});
