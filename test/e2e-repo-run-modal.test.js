// Browser E2E for the repo page "Run" modal (agent-resume-needs-input task 011, E2E-1..4 plus gaps).
// Opt-in: E2E=1 node --test test/e2e-repo-run-modal.test.js
//
// How it runs: starts one service instance (child process, temp DB/JOBS/WORKSPACE folders, never the project .env or DB)
// on E2E_RUN_PORT (default 3921) with EXISTING_SOURCE_ROOTS=<temp roots>. Projects are in-place git folders under that root,
// so no network is needed. Jobs run the real claude CLI (subscription usage). The dashboard (/admin/) is driven in headless
// Chrome over the DevTools protocol, with no browser test dependency. Needs the dashboard build (npm run build) and a real claude login.
//
// Knobs (env):
//   CHROME_BIN=/usr/bin/google-chrome        browser binary
//   E2E_RUN_PORT=3921                        port of the service instance
//   E2E_NEEDS_INPUT_PROMPT=...               prompt that makes the agent end with NEEDS_INPUT / OPTIONS lines (blocking request)
//   E2E_RUN_PROMPT=...                       plain prompt for a run that should just start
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
const PORT = Number(process.env.E2E_RUN_PORT || 3921);
const ASKED_PROMPT = process.env.E2E_NEEDS_INPUT_PROMPT
  || 'Do not change any file. End your final message with exactly these two lines:\nNEEDS_INPUT: Which colour should I use?\nOPTIONS: red | blue';
const RUN_PROMPT = process.env.E2E_RUN_PROMPT || 'Reply with the single word hello. Do not change any file.';
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 300) * 1000;
const API_KEY = 'e2e-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
const MODAL = '.ant-modal';
const MODAL_PROMPT = '.ant-modal textarea';
const NOTICE = '[data-testid="run-request-notice"]';
const MAX_BYTES = 8192;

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

/**
 * Submits a prompt as a caller would (x-api-key) and waits until the job finished with an input request.
 * Returns the admin view of the job (status, input_request, ...).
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
    const j = (await api(origin, 'GET', `/admin/api/jobs/${id}`)).body;
    return ['succeeded', 'failed', 'timeout'].includes(j?.status) && j.input_request ? j : null;
  }, { timeout: wait, what: `job ${id} on ${repoId} to finish with an input request` });
  return { id, job };
}

/** The open request of a project as the admin API lists it (state=all, so a closed one can be found too). */
async function requestsOf(origin, repoId, state = 'all') {
  const r = await api(origin, 'GET', `/admin/api/requests?state=${state}&repoId=${encodeURIComponent(repoId)}`);
  return r.body.requests;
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

async function exists(p, selector) {
  return p.eval(`document.querySelector(${q(selector)}) !== null`);
}

/** Text of the first element matching the selector, or null. */
async function textOf(p, selector) {
  return p.eval(`(() => { const e = document.querySelector(${q(selector)}); return e ? e.textContent.trim() : null; })()`);
}

/** Types into a field with real key events, so React sees the change. */
async function typeIn(p, selector, value) {
  await until(() => p.eval(`(() => { const el = document.querySelector(${q(selector)}); if (!el) return false; el.focus(); return true; })()`),
    { what: `field ${selector}` });
  await p.send('Input.insertText', { text: value });
}

/** A button in the page (outside the modal) or in the open modal, by its exact text. */
const buttonFinder = (name, inModal) => `[...document.querySelectorAll('button')]
  .find((x) => (${inModal ? '!!x.closest(".ant-modal")' : '!x.closest(".ant-modal")'}) && x.textContent.trim() === ${q(name)})`;

async function buttonDisabled(p, name, inModal = false) {
  return p.eval(`(() => { const b = ${buttonFinder(name, inModal)}; return b ? b.disabled : null; })()`);
}

/** Clicks the button once it exists and is enabled (auto-wait). */
async function clickButton(p, name, inModal = false) {
  await until(() => p.eval(`(() => {
    const b = ${buttonFinder(name, inModal)};
    if (!b || b.disabled) return false;
    b.click();
    return true;
  })()`), { what: `button "${name}"${inModal ? ' in the modal' : ''}` });
}

/** The "Force (abandon #N)" checkbox of the modal: {present, checked}. */
async function forceBox(p, code) {
  return p.eval(`(() => {
    const w = [...document.querySelectorAll('.ant-modal .ant-checkbox-wrapper')].find((x) => x.textContent.includes(${q(`Force (abandon ${code})`)}));
    return w ? { present: true, checked: w.querySelector('input').checked } : { present: false, checked: false };
  })()`);
}

async function clickForceBox(p, code) {
  await until(() => p.eval(`(() => {
    const w = [...document.querySelectorAll('.ant-modal .ant-checkbox-wrapper')].find((x) => x.textContent.includes(${q(`Force (abandon ${code})`)}));
    if (!w) return false;
    w.click();
    return true;
  })()`), { what: `Force (abandon ${code}) checkbox` });
}

async function modalText(p) {
  return p.eval(`(() => { const m = document.querySelector('.ant-modal'); return m ? m.innerText : ''; })()`);
}

/** Opens the Run modal from the repo page and waits until its prompt field is there. */
async function openRunModal(p, id) {
  await p.goto(`${base}/admin/repos/${id}`);
  await until(async () => (await buttonDisabled(p, 'Run')) === false, { what: `enabled Run button on ${id}` });
  await clickButton(p, 'Run');
  await until(() => exists(p, MODAL_PROMPT), { what: 'Run modal prompt field' });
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

describe('repo page Run modal in headless Chrome (agent-resume-needs-input 011)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-run-modal-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-run-modal-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
    roots = path.join(tmp, 'roots');
    fs.mkdirSync(roots);
    // One project per scenario: an open blocking request blocks new runs on its project.
    projects.e1 = makeProject('proj-run-e1');
    projects.e2 = makeProject('proj-run-e2');
    projects.e3 = makeProject('proj-run-e3');
    projects.e4 = makeProject('proj-run-e4');
    projects.len = makeProject('proj-run-len');
    projects.gap = makeProject('proj-run-gap');
    base = await startService({ port: PORT, name: 'instance-run' });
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

  test('E2E-1 / AC1, AC2, AC4: admin runs a prompt from the repo page and lands on the new job, which lists them as actor',
    { timeout: JOB_WAIT_MS + 120000 }, withShot('E2E-1', async () => {
      const id = 'run-e1';
      await createInPlace(base, id, projects.e1);

      // AC1: an enabled project has an enabled Run button.
      await openRunModal(page, id);
      // AC2: the modal has a counter; an empty prompt cannot be submitted.
      assert.match(await modalText(page), /0 \/ 8192 bytes/, 'the byte counter is shown');
      assert.equal(await buttonDisabled(page, 'Run', true), true, 'an empty prompt must not be submittable');
      assert.equal(await exists(page, NOTICE), false, 'no request notice without an open request');
      assert.equal((await forceBox(page, '#0')).present, false, 'no Force checkbox without an open request');

      await typeIn(page, MODAL_PROMPT, RUN_PROMPT);
      await until(async () => (await buttonDisabled(page, 'Run', true)) === false, { what: 'Run enabled for a valid prompt' });
      await clickButton(page, 'Run', true);

      // AC4: on 202 the modal closes and the app navigates to the new job page.
      const jobPath = await until(async () => {
        const at = await page.eval('location.pathname');
        return at.includes('/jobs/') ? at : null;
      }, { what: 'navigation to the new job page' });
      const jobId = decodeURIComponent(jobPath.split('/jobs/')[1]);
      assert.equal(await exists(page, MODAL), false, 'the modal must close on success');
      const job = (await api(base, 'GET', `/admin/api/jobs/${jobId}`)).body;
      assert.equal(job.actor, ADMIN_USER, `the job must list the admin as actor, got ${job.actor}`);
      assert.equal(job.prompt, RUN_PROMPT);
    }));

  test('AC2: the prompt limit counts UTF-8 bytes; 8192 bytes can be submitted, 8193 cannot',
    { timeout: 120000 }, withShot('AC2-bytes', async () => {
      const id = 'run-len';
      await createInPlace(base, id, projects.len);
      await openRunModal(page, id);
      // 'é' is 2 bytes in UTF-8: 4096 of them are exactly the limit, so the counter (bytes, not characters) reads 8192.
      await typeIn(page, MODAL_PROMPT, 'é'.repeat(MAX_BYTES / 2));
      await until(async () => /8192 \/ 8192 bytes/.test(await modalText(page)), { what: 'byte counter at the limit' });
      assert.equal(await buttonDisabled(page, 'Run', true), false, 'exactly 8192 bytes must be submittable');
      await typeIn(page, MODAL_PROMPT, 'a');
      await until(async () => (await modalText(page)).includes(`The prompt is longer than ${MAX_BYTES} bytes`), { what: 'too-long message' });
      assert.equal(await buttonDisabled(page, 'Run', true), true, '8193 bytes must not be submittable');
      // Nothing was sent: the project has no job.
      assert.deepEqual(await requestsOf(base, id), [], 'no request exists on this project');
    }));

  test('E2E-2 / AC3, AC4: admin sees the blocking request in the modal, ticks Force and runs; the request is abandoned and the new job opens',
    { timeout: JOB_WAIT_MS + 120000 }, withShot('E2E-2', async () => {
      const id = 'run-e2';
      await createInPlace(base, id, projects.e2);
      const { job } = await askJob(base, id, ASKED_PROMPT);
      const req = job.input_request;
      assert.equal(req.state, 'open', JSON.stringify(req));
      assert.equal(req.blocking, true, 'the asked request must be blocking for this scenario');

      await openRunModal(page, id);
      // AC3: the modal names the request and offers the Force checkbox (unticked).
      await until(async () => (await modalText(page)).includes(`Project waits for an answer to ${req.code}`), { what: 'blocking notice' });
      assert.deepEqual(await forceBox(page, req.code), { present: true, checked: false }, 'Force checkbox must be unticked');

      // AC4: with Force ticked the run starts and the app navigates to the new job.
      await typeIn(page, MODAL_PROMPT, RUN_PROMPT);
      await clickForceBox(page, req.code);
      assert.equal((await forceBox(page, req.code)).checked, true, 'Force must be ticked');
      await clickButton(page, 'Run', true);

      const jobPath = await until(async () => {
        const at = await page.eval('location.pathname');
        return at.includes('/jobs/') ? at : null;
      }, { what: 'navigation to the new job page' });
      const newJobId = decodeURIComponent(jobPath.split('/jobs/')[1]);
      assert.notEqual(newJobId, job.id, 'the navigation must go to the new job');
      const closed = (await requestsOf(base, id)).find((r) => r.id === req.id);
      assert.equal(closed?.state, 'abandoned', `request ${req.code} must be abandoned, got ${closed?.state}`);
      assert.equal(closed.answered_by, ADMIN_USER);
    }));

  test('E2E-3 / AC3, AC5: without Force the server refuses with 409; the modal stays open and keeps the prompt',
    { timeout: JOB_WAIT_MS + 120000 }, withShot('E2E-3', async () => {
      const id = 'run-e3';
      await createInPlace(base, id, projects.e3);
      const { job } = await askJob(base, id, ASKED_PROMPT);
      const req = job.input_request;
      const typed = 'Keep this prompt after the refusal';

      await openRunModal(page, id);
      await until(async () => (await modalText(page)).includes(`Project waits for an answer to ${req.code}`), { what: 'blocking notice' });
      await typeIn(page, MODAL_PROMPT, typed);
      await clickButton(page, 'Run', true);

      // AC5: the server's 409 text is shown in the modal, the modal stays open and the prompt is still there.
      await until(async () => (await modalText(page)).includes(`waits for an answer to ${req.code}`), { what: 'the 409 message in the modal' });
      assert.equal(await exists(page, MODAL), true, 'the modal must stay open after a 409');
      assert.equal(await page.eval(`document.querySelector(${q(MODAL_PROMPT)}).value`), typed, 'the prompt must not be lost');
      assert.equal((await forceBox(page, req.code)).checked, false, 'Force stays unticked');
      assert.equal((await page.eval('location.pathname')).includes('/jobs/'), false, 'no navigation on a refusal');
      const still = (await requestsOf(base, id)).find((r) => r.id === req.id);
      assert.equal(still?.state, 'open', 'a refused run must not abandon the request');
    }));

  test('E2E-4 / AC1: the Run button of a disabled project is disabled and explains why on hover',
    { timeout: 120000 }, withShot('E2E-4', async () => {
      const id = 'run-e4';
      await createInPlace(base, id, projects.e4);
      const patched = await api(base, 'PATCH', `/admin/api/repos/${id}`, { enabled: false });
      assert.equal(patched.status, 200, `disable ${id} failed: ${patched.status} ${JSON.stringify(patched.body)}`);

      await page.goto(`${base}/admin/repos/${id}`);
      await until(() => exists(page, 'button'), { what: 'repo page' });
      await until(async () => (await buttonDisabled(page, 'Run')) !== null, { what: 'Run button' });
      assert.equal(await buttonDisabled(page, 'Run'), true, 'Run must be disabled for a disabled project');

      const at = await until(() => page.eval(`(() => {
        const b = ${buttonFinder('Run', false)};
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })()`), { what: 'Run button position' });
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y });
      await until(async () => (await bodyText(page)).includes('Project is disabled'), { what: 'tooltip "Project is disabled"' });
    }));

  test('AC3 (gap, not in the E2E scenarios): a request opened while the modal is open shows the warning and Force after the 409',
    { timeout: JOB_WAIT_MS + 120000 }, withShot('AC3-gap-late-request', async () => {
      const id = 'run-gap';
      await createInPlace(base, id, projects.gap);
      await openRunModal(page, id);
      assert.equal(await exists(page, NOTICE), false, 'no notice before the request opens');

      // The request opens while the modal is still open (the modal polls, but the 409 refetch must also show it).
      const { job } = await askJob(base, id, ASKED_PROMPT);
      const req = job.input_request;
      await typeIn(page, MODAL_PROMPT, 'Run after the request opened');
      await clickButton(page, 'Run', true);

      await until(async () => (await modalText(page)).includes(`Project waits for an answer to ${req.code}`), { what: 'notice after the 409' });
      assert.deepEqual(await forceBox(page, req.code), { present: true, checked: false }, 'Force checkbox after the 409');
      assert.equal(await exists(page, MODAL), true, 'the modal must stay open');
    }));
});
