// Browser E2E for the job page attention panel, reply and resume chain (agent-resume-needs-input task 010, E2E-1..4 plus gaps).
// Opt-in: E2E=1 node --test test/e2e-attention-reply.test.js
//
// How it runs: starts two service instances (child processes, temp DB/JOBS/WORKSPACE folders, never the project .env or DB):
//   instance A on E2E_ATTN_PORT (default 3911): default JOB_TIMEOUT_SECONDS, runs the needs-input jobs (E2E-1..3),
//   instance B on E2E_ATTN_TIMEOUT_PORT (default 3912): JOB_TIMEOUT_SECONDS=E2E_TIMEOUT_SECONDS, runs the timed-out job (E2E-4).
// Both use in-place projects (git folders under a temp EXISTING_SOURCE_ROOTS), so no network is needed. Jobs run the real claude CLI
// (subscription usage). The dashboard (/admin/) is driven in headless Chrome over the DevTools protocol, with no browser test dependency.
// Needs the dashboard build (npm run build) and a real claude login.
//
// Knobs (env):
//   CHROME_BIN=/usr/bin/google-chrome        browser binary
//   E2E_ATTN_PORT=3911, E2E_ATTN_TIMEOUT_PORT=3912
//   E2E_NEEDS_INPUT_PROMPT=...               prompt that makes the agent end with NEEDS_INPUT / OPTIONS lines (E2E-1..3)
//   E2E_TIMEOUT_SECONDS=20                   JOB_TIMEOUT_SECONDS of instance B (E2E-4)
//   E2E_TIMEOUT_PROMPT=...                   prompt that edits the tree then sleeps past the timeout (E2E-4)
//   E2E_JOB_WAIT_SECONDS=300                 max wait for each job to finish
//   E2E_RESUME_EXPECT=blue                   regex the resume job's result must match after the option-2 click (E2E-1)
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
const PORT = Number(process.env.E2E_ATTN_PORT || 3911);
const TIMEOUT_PORT = Number(process.env.E2E_ATTN_TIMEOUT_PORT || 3912);
const TIMEOUT_SECONDS = Number(process.env.E2E_TIMEOUT_SECONDS || 20);
const ASKED_PROMPT = process.env.E2E_NEEDS_INPUT_PROMPT
  || 'Do not change any file. End your final message with exactly these two lines:\nNEEDS_INPUT: Which colour should I use?\nOPTIONS: red | blue';
const TIMEOUT_PROMPT = process.env.E2E_TIMEOUT_PROMPT
  || 'Create the file e2e-timeout.txt with the text x, then run the shell command "sleep 600".';
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 300) * 1000;
const RESUME_EXPECT = new RegExp(process.env.E2E_RESUME_EXPECT || 'blue', 'i');
const API_KEY = 'e2e-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
const PANEL = '[data-testid="attention-panel"]';
const OPTIONS_GROUP = '[role="group"][aria-label="Answer options"]';
const FRESH_WARNING = 'clone projects are reset to the latest commit first';

let tmp = '';
let artifacts = '';
let roots = '';
const projects = {};
const services = [];
let chrome = null;
let cdp = null;
let page = null;
let base = '';
let timeoutBase = '';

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

async function startService({ port, name, jobTimeoutSeconds }) {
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
  if (jobTimeoutSeconds) env.JOB_TIMEOUT_SECONDS = String(jobTimeoutSeconds);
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

/**
 * Submits a prompt as a caller would (x-api-key) and waits until the job finished with an input request.
 * Returns the admin view of the job (status, input_request, resumed_by, ...).
 */
async function askJob(origin, repoId, prompt, { wait = JOB_WAIT_MS } = {}) {
  const run = await fetch(`${origin}/${repoId}/run-agent`, {
    method: 'POST',
    headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt }),
  });
  assert.ok(run.ok, `run-agent on ${repoId} failed: ${run.status}`);
  const { id } = await run.json();
  const job = await until(async () => {
    const r = await api(origin, 'GET', `/admin/api/jobs/${id}`);
    const j = r.body;
    return ['succeeded', 'failed', 'timeout'].includes(j?.status) && j.input_request ? j : null;
  }, { timeout: wait, what: `job ${id} on ${repoId} to finish with an input request` });
  return { id, job };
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

async function waitText(p, text, timeout = 15000) {
  await until(async () => (await bodyText(p)).includes(text), { timeout, what: `text "${text}"` });
}

/** Text of the first element matching the selector, or null. */
async function textOf(p, selector) {
  return p.eval(`(() => { const e = document.querySelector(${q(selector)}); return e ? e.textContent.trim() : null; })()`);
}

async function textsOf(p, selector) {
  return p.eval(`[...document.querySelectorAll(${q(selector)})].map((e) => e.textContent.trim())`);
}

async function exists(p, selector) {
  return p.eval(`document.querySelector(${q(selector)}) !== null`);
}

/** Clicks the button with this exact text inside the scope (a selector). Waits until it exists and is enabled. */
async function clickIn(p, scope, name) {
  await until(() => p.eval(`(() => {
    const root = document.querySelector(${q(scope)});
    const b = root && [...root.querySelectorAll('button')].find((x) => x.textContent.trim() === ${q(name)});
    if (!b || b.disabled) return false;
    b.click();
    return true;
  })()`), { what: `button "${name}" in ${scope}` });
}

/** The antd confirm dialog (modal.confirm) is a separate overlay, so its buttons are clicked by scope. */
const MODAL = '.ant-modal';

/** Types into a textarea with real key events, so React sees the change. */
async function typeIn(p, selector, value) {
  await until(() => p.eval(`(() => { const el = document.querySelector(${q(selector)}); if (!el) return false; el.focus(); return true; })()`),
    { what: `field ${selector}` });
  await p.send('Input.insertText', { text: value });
}

/** Lists the row (antd table row or list row) of a job on a page and whether it carries the "needs input" tag. */
const rowTag = (jobId) => `(() => {
  const a = [...document.querySelectorAll('a')].find((x) => (x.getAttribute('href') || '').endsWith('/jobs/${jobId}'));
  if (!a) return 'no-row';
  const row = a.closest('tr') || a.closest('.list-row');
  if (!row) return 'no-row';
  return row.textContent.includes('needs input') ? 'tagged' : 'plain';
})()`;

async function waitRowTag(p, jobId, want, what) {
  return until(async () => (await p.eval(rowTag(jobId))) === want, { what, timeout: 20000 });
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

describe('job page attention panel in headless Chrome (agent-resume-needs-input 010)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-attention-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-attention-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
    roots = path.join(tmp, 'roots');
    fs.mkdirSync(roots);
    // One project per scenario: an open request blocks new runs on its project.
    projects.e1 = makeProject('proj-e1');
    projects.e2 = makeProject('proj-e2');
    projects.e3 = makeProject('proj-e3');
    projects.e4 = makeProject('proj-e4');
    projects.e5 = makeProject('proj-e5');
    base = await startService({ port: PORT, name: 'instance-asked' });
    timeoutBase = await startService({ port: TIMEOUT_PORT, name: 'instance-timeout', jobTimeoutSeconds: TIMEOUT_SECONDS });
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

  test('E2E-1 / AC1, AC2, AC5: admin opens an asked job, picks option 2, confirms, and lands on the resume job showing "Resumed from"; the resume keeps the session and its result matches E2E_RESUME_EXPECT',
    { timeout: JOB_WAIT_MS * 2 + 120000 }, withShot('E2E-1', async () => {
      const id = 'att-e1';
      await createInPlace(base, id, projects.e1);
      const { id: jobId, job } = await askJob(base, id, ASKED_PROMPT);
      const req = job.input_request;
      assert.equal(req.state, 'open', JSON.stringify(req));
      assert.equal(req.reason, 'asked', JSON.stringify(req));
      assert.ok(req.options.length >= 2, 'the asked job needs two options: option 2 is picked in this scenario');
      const picked = req.options[1];

      await page.goto(`${base}/admin/jobs/${jobId}`);
      await until(() => exists(page, PANEL), { what: 'attention panel' });
      // AC1: reason tag, request code, question as text, one button per option, reply box, Send, Abandon, Fresh run.
      assert.equal(await textOf(page, '[data-testid="attention-reason"]'), 'asked');
      assert.equal(await textOf(page, '[data-testid="request-code"]'), req.code);
      assert.equal(await textOf(page, '[data-testid="attention-question"]'), req.question);
      assert.deepEqual(await textsOf(page, `${OPTIONS_GROUP} button`), req.options);
      assert.equal(await exists(page, '#attention-reply'), true, 'reply textarea');
      const actions = (await textsOf(page, `${PANEL} button`)).filter((x) => ['Send', 'Abandon', 'Fresh run with context'].includes(x));
      assert.deepEqual([...actions].sort(), ['Abandon', 'Fresh run with context', 'Send'], `actions: ${actions}`);

      // AC2: the confirmation shows the exact project and text before anything is sent.
      await clickIn(page, OPTIONS_GROUP, picked);
      await until(() => exists(page, '[data-testid="send-confirm"]'), { what: 'send confirmation' });
      assert.equal(await textOf(page, '[data-testid="send-confirm-text"]'), picked);
      assert.ok((await bodyText(page)).includes(req.repo_id), 'confirmation must name the project');
      await clickIn(page, MODAL, 'Send');

      // AC2 + AC5: the original page links to the resume job, and the resume job points back.
      const orig = await until(async () => {
        const j = (await api(base, 'GET', `/admin/api/jobs/${jobId}`)).body;
        return j.resumed_by ? j : null;
      }, { what: 'the original job to show resumed_by' });
      const resumeId = orig.resumed_by;
      assert.equal(orig.input_request.answer_job_id, resumeId, 'the answered request must point at the resume job');
      await until(() => exists(page, '[data-testid="answer-job-link"]'), { what: 'answer link in the panel' });
      await until(() => exists(page, '[data-testid="resumed-by"]'), { what: '"Resumed by" link on the original job' });
      assert.match(await textOf(page, '[data-testid="resumed-by"]'), /^Resumed by #/);

      // Resume job: same session as the asking job, finished, result matches the expectation (checked by pattern, not wording).
      const resumeJob = await until(async () => {
        const j = (await api(base, 'GET', `/admin/api/jobs/${resumeId}`)).body;
        return ['succeeded', 'failed', 'timeout'].includes(j.status) ? j : null;
      }, { timeout: JOB_WAIT_MS, what: `resume job ${resumeId} to finish` });
      assert.equal(resumeJob.status, 'succeeded', `status=${resumeJob.status} error=${resumeJob.error}`);
      assert.equal(resumeJob.resume_of, jobId, 'resume_of must point at the asking job');
      assert.equal(resumeJob.session_id, job.session_id, 'the resume job must inherit the session id');
      if (resumeJob.claude) assert.equal(resumeJob.claude.session_id, job.session_id, 'claude resumed another session');
      assert.match(resumeJob.result ?? '', RESUME_EXPECT, `result: ${resumeJob.result}`);
      assert.equal(resumeJob.prompt, picked, 'option 2 must be the resume prompt');

      await page.goto(`${base}/admin/jobs/${resumeId}`);
      const from = await until(() => textOf(page, '[data-testid="resumed-from"]'), { what: '"Resumed from" link on the resume job' });
      assert.match(from, /^Resumed from #/);
      const href = await page.eval(`document.querySelector('[data-testid="resumed-from"]').getAttribute('href')`);
      assert.ok(href.endsWith(`/jobs/${jobId}`), `"Resumed from" must link to the original job, got ${href}`);
    }));

  test('E2E-2 / AC1, AC4: admin types a free-text reply, sends it, and the panel turns read-only showing who answered',
    { timeout: JOB_WAIT_MS + 120000 }, withShot('E2E-2', async () => {
      const id = 'att-e2';
      await createInPlace(base, id, projects.e2);
      const { id: jobId, job } = await askJob(base, id, ASKED_PROMPT);
      const reply = 'Use teal, please';

      await page.goto(`${base}/admin/jobs/${jobId}`);
      await until(() => exists(page, PANEL), { what: 'attention panel' });
      await typeIn(page, '#attention-reply', reply);
      await clickIn(page, PANEL, 'Send');
      await until(() => exists(page, MODAL), { what: 'send confirmation' });
      assert.equal(await textOf(page, '[data-testid="send-confirm-text"]'), reply, 'confirmation must show the exact text');
      await clickIn(page, MODAL, 'Send');

      // AC4: read-only, with the answering user and the time.
      await until(() => exists(page, '[data-testid="attention-closed"]'), { what: 'closed panel' });
      const closed = await textOf(page, '[data-testid="attention-closed"]');
      assert.match(closed, /answered by admin/, closed);
      assert.equal(await exists(page, '#attention-reply'), false, 'the reply box must be gone once answered');
      assert.equal(await exists(page, `${PANEL} [data-testid="fresh-run"]`), false, 'no action buttons once answered');
      const saved = (await api(base, 'GET', `/admin/api/jobs/${jobId}`)).body.input_request;
      assert.equal(saved.state, 'answered', JSON.stringify(saved));
      assert.equal(saved.answered_by, ADMIN_USER);
      assert.equal(job.input_request.id, saved.id);
    }));

  test('E2E-3 / AC1, AC6: admin abandons the request; the panel shows "abandoned" and the needs-input tag leaves the job and repo lists',
    { timeout: JOB_WAIT_MS + 120000 }, withShot('E2E-3', async () => {
      const id = 'att-e3';
      await createInPlace(base, id, projects.e3);
      const { id: jobId } = await askJob(base, id, ASKED_PROMPT);

      // AC6: the tag is shown while the request is open, on the job list and on the repo page.
      await page.goto(`${base}/admin/jobs`);
      await waitRowTag(page, jobId, 'tagged', 'needs-input tag in the job list');
      await page.goto(`${base}/admin/repos/${id}`);
      await waitRowTag(page, jobId, 'tagged', 'needs-input tag on the repo page');

      await page.goto(`${base}/admin/jobs/${jobId}`);
      await until(() => exists(page, PANEL), { what: 'attention panel' });
      await clickIn(page, PANEL, 'Abandon');
      await until(() => exists(page, MODAL), { what: 'abandon confirmation' });
      await clickIn(page, MODAL, 'Abandon');
      await until(() => exists(page, '[data-testid="attention-closed"]'), { what: 'closed panel' });
      const closed = await textOf(page, '[data-testid="attention-closed"]');
      assert.match(closed, /abandoned by admin/, closed);

      await page.goto(`${base}/admin/jobs`);
      await waitRowTag(page, jobId, 'plain', 'needs-input tag removed from the job list');
      await page.goto(`${base}/admin/repos/${id}`);
      await waitRowTag(page, jobId, 'plain', 'needs-input tag removed from the repo page');
    }));

  test('E2E-4 / AC3: a timed-out job shows the reason "timeout", "Resume (experimental)" and the fresh-run warning',
    { timeout: JOB_WAIT_MS + 120000 }, withShot('E2E-4', async () => {
      const id = 'att-e4';
      await createInPlace(timeoutBase, id, projects.e4);
      const { id: jobId, job } = await askJob(timeoutBase, id, TIMEOUT_PROMPT);
      assert.equal(job.status, 'timeout', `expected the job to time out, got ${job.status}: ${job.error ?? ''}`);
      assert.equal(job.input_request.reason, 'timeout', JSON.stringify(job.input_request));

      await page.goto(`${timeoutBase}/admin/jobs/${jobId}`);
      await until(() => exists(page, PANEL), { what: 'attention panel' });
      assert.equal(await textOf(page, '[data-testid="attention-reason"]'), 'timeout');
      // AC3: the reply is labelled as experimental; the fresh-run warning is shown.
      assert.deepEqual(await textsOf(page, `${PANEL} button`).then((t) => t.filter((x) => x === 'Resume (experimental)')), ['Resume (experimental)']);
      assert.equal(await textOf(page, '[data-testid="fresh-run"]'), 'Fresh run with context');
      await until(async () => (await textOf(page, '[data-testid="fresh-run-warning"]') ?? '').includes(FRESH_WARNING), { what: 'fresh-run warning text' });
      // No reply text yet: the fresh-run and reply buttons stay disabled, so nothing can be sent by accident.
      const disabled = await page.eval(`(() => { const b = document.querySelector('[data-testid="fresh-run"]'); return b ? b.disabled : null; })()`);
      assert.equal(disabled, true, 'Fresh run with context must be disabled while the reply is empty');
    }));

  test('E2E-5 / AC13: on a timed-out job the admin types a reply, picks "Fresh run with context" and confirms; the new job is not a resume, carries the original prompt, the reason and the reply',
    { timeout: JOB_WAIT_MS * 2 + 120000 }, withShot('E2E-5', async () => {
      const id = 'att-e5';
      const reply = 'Use blue.';
      await createInPlace(timeoutBase, id, projects.e5);
      const { id: jobId, job } = await askJob(timeoutBase, id, TIMEOUT_PROMPT);
      assert.equal(job.status, 'timeout', `expected the job to time out, got ${job.status}: ${job.error ?? ''}`);
      const req = job.input_request;
      assert.equal(req.reason, 'timeout', JSON.stringify(req));

      await page.goto(`${timeoutBase}/admin/jobs/${jobId}`);
      await until(() => exists(page, PANEL), { what: 'attention panel' });
      await typeIn(page, '#attention-reply', reply);
      await clickIn(page, PANEL, 'Fresh run with context');
      await until(() => exists(page, MODAL), { what: 'fresh-run confirmation' });
      // A fresh run's confirmation shows the composed prompt that will be sent: original prompt, reason, then the reply.
      const sent = await textOf(page, '[data-testid="send-confirm-text"]');
      assert.ok(sent.endsWith(`Answer: ${reply}`) && sent.includes('The previous run stopped with: timeout'), `confirmation text: ${JSON.stringify(sent)}`);
      await clickIn(page, MODAL, 'Start fresh run');

      // The request is answered by the fresh run; the panel links to it.
      const answered = await until(async () => {
        const r = (await api(timeoutBase, 'GET', `/admin/api/jobs/${jobId}`)).body.input_request;
        return r?.state === 'answered' && r.answer_job_id ? r : null;
      }, { what: 'the timed-out request to be answered by a fresh run' });
      assert.equal(answered.answered_by, ADMIN_USER);
      await until(() => exists(page, '[data-testid="answer-job-link"]'), { what: 'link to the fresh run' });
      assert.match(await textOf(page, '[data-testid="answer-job-link"]'), /Open the fresh run #/);

      // The fresh run: new session, not a resume, prompt = original prompt, then the reason, then the reply.
      const fresh = await until(async () => {
        const j = (await api(timeoutBase, 'GET', `/admin/api/jobs/${answered.answer_job_id}`)).body;
        return ['succeeded', 'failed', 'timeout'].includes(j.status) ? j : null;
      }, { timeout: JOB_WAIT_MS, what: 'the fresh run to finish' });
      assert.equal(fresh.fresh_run_of, req.id, 'fresh_run_of must point at the timed-out request');
      assert.equal(fresh.resume_of, null, 'a fresh run is not a resume');
      assert.notEqual(fresh.session_id, job.session_id, 'a fresh run starts a new session');
      assert.ok(fresh.prompt.startsWith(job.prompt), `the original prompt must lead the fresh prompt: ${JSON.stringify(fresh.prompt)}`);
      assert.ok(fresh.prompt.includes('The previous run stopped with: timeout'), JSON.stringify(fresh.prompt));
      assert.ok(fresh.prompt.endsWith(`Answer: ${reply}`), JSON.stringify(fresh.prompt));
    }));

  test('AC2 (gap, not in the E2E scenarios): the confirmation of a free-text reply can be cancelled without sending anything',
    { timeout: JOB_WAIT_MS + 120000 }, withShot('AC2-gap-cancel', async () => {
      const id = 'att-cancel';
      const cancelProject = makeProject('proj-cancel');
      await createInPlace(base, id, cancelProject);
      const { id: jobId } = await askJob(base, id, ASKED_PROMPT);
      await page.goto(`${base}/admin/jobs/${jobId}`);
      await until(() => exists(page, PANEL), { what: 'attention panel' });
      await typeIn(page, '#attention-reply', 'not sent');
      await clickIn(page, PANEL, 'Send');
      await until(() => exists(page, MODAL), { what: 'send confirmation' });
      await clickIn(page, MODAL, 'Cancel');
      await until(async () => !(await exists(page, MODAL)), { what: 'confirmation closed' });
      const saved = (await api(base, 'GET', `/admin/api/jobs/${jobId}`)).body.input_request;
      assert.equal(saved.state, 'open', 'a cancelled confirmation must leave the request open');
      assert.equal(await exists(page, '#attention-reply'), true, 'the typed text stays in the reply box');
    }));
});
