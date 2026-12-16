// Browser E2E for interrupted jobs after a service restart (interactive-long-running-jobs 007, E2E-1..E2E-5 plus gaps).
// Opt-in: E2E=1 node --test test/e2e-interrupted-jobs.test.js
//
// How it runs: each scenario starts its own service (child process, temp DB/JOBS/WORKSPACE folders, never the project .env
// or DB) on its own port, with CLAUDE_BIN=test-support/fake-claude.js. Projects are in-place git folders under a temp
// EXISTING_SOURCE_ROOTS. The service is killed (SIGKILL, E2E-1/3/4) or stopped gracefully (SIGTERM, E2E-2/5) and started
// again on the same folders and port. The dashboard (/admin/) is driven in headless Chrome over the DevTools protocol.
//
// E2E-1 also has a real-CLI variant (`E2E_REAL_CLAUDE=1`): the same flow with the real claude login (subscription usage),
// asserting the codeword from before the restart comes back in the resumed session.
//
// Knobs (env):
//   CHROME_BIN=/usr/bin/google-chrome          browser binary
//   E2E_INTERRUPTED_PORT=3925                  first port; each scenario takes the next one
//   E2E_JOB_WAIT_SECONDS=120                   max wait for each job step
//   E2E_REAL_CLAUDE=1                          also run the real-CLI variant of E2E-1
//   E2E_ARTIFACTS=<dir>                        where failure screenshots are written (default: a temp dir, kept)
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the interrupted-job browser flows';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const FAKE_CLAUDE = path.join(ROOT, 'test-support', 'fake-claude.js');
const FIRST_PORT = Number(process.env.E2E_INTERRUPTED_PORT || 3925);
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 120) * 1000;
const REAL_CLAUDE = process.env.E2E_REAL_CLAUDE === '1';
const API_KEY = 'e2e-interrupted-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-interrupted-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
const PANEL = '[data-testid="attention-panel"]';
const OPTIONS_GROUP = '[role="group"][aria-label="Answer options"]';
const MODAL = '.ant-modal';
const RESTART_ERROR = 'Service restarted while job was running';
const CONTINUE = 'Continue where you stopped.';
const DETAIL_LABEL = 'Interrupted by a service restart';
const FINISHED = ['succeeded', 'failed', 'timeout', 'cancelled'];
/** A job that prints its init line (so the session id is stored) and then stays silent: it is running until stopped. */
const LONG = (text) => `[[fake:idle=120]] ${text}`;

let tmp = '';
let artifacts = '';
let roots = '';
let chrome = null;
let cdp = null;
let page = null;
let nextPort = FIRST_PORT;
/** Every service instance started by the suite, stopped in `after`. */
const instances = [];

// ---- generic helpers --------------------------------------------------------------------------------------------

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

/** Creates an in-place project through the admin API (the same call the dashboard makes). */
async function createInPlace(origin, id, sourcePath) {
  const created = await api(origin, 'POST', '/admin/api/repos', { id, sourcePath });
  assert.ok(created.status === 200 || created.status === 201, `create ${id} failed: ${created.status} ${JSON.stringify(created.body)}`);
}

// ---- service instances ------------------------------------------------------------------------------------------

function exited(proc, ms) {
  return new Promise((resolve, reject) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
    const t = setTimeout(() => reject(new Error(`service ${proc.pid} did not exit within ${ms} ms`)), ms);
    proc.once('exit', () => { clearTimeout(t); resolve(); });
  });
}

/** Direct child pids of a process (the claude run the service started), via ps. */
function childPids(pid) {
  try {
    return execFileSync('ps', ['-o', 'pid=', '--ppid', String(pid)], { encoding: 'utf8' })
      .split('\n').map((s) => Number(s.trim())).filter(Boolean);
  } catch { return []; }
}

/** Starts (or restarts) the service of an instance on its folders and port, and waits until it answers. */
async function start(inst) {
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    MASTER_KEY: inst.masterKey,
    API_KEY,
    ADMIN_USER,
    ADMIN_PASSWORD: ADMIN_PASS,
    DB_FILE: path.join(inst.dir, 'db.sqlite'),
    JOBS_FILE: path.join(inst.dir, 'jobs.jsonl'),
    WORKSPACE_ROOT: path.join(inst.dir, 'ws'),
    PORT: String(inst.port),
    EXISTING_SOURCE_ROOTS: roots,
  };
  if (!REAL_CLAUDE || !inst.real) env.CLAUDE_BIN = FAKE_CLAUDE;
  inst.log = '';
  inst.proc = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  inst.proc.stdout.setEncoding('utf8').on('data', (c) => { inst.log += c; });
  inst.proc.stderr.setEncoding('utf8').on('data', (c) => { inst.log += c; });
  await until(async () => (await fetch(`${inst.origin}/admin/api/summary`, { headers: { Authorization: BASIC } })).ok,
    { timeout: 30000, what: `${inst.name} to answer on ${inst.origin}` }).catch((err) => {
    throw new Error(`${err.message}\n${inst.log}`);
  });
}

async function openInstance(name, { real = false } = {}) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  const port = nextPort++;
  const inst = { name, dir, real, port, origin: `http://127.0.0.1:${port}`, proc: null, log: '', masterKey: crypto.randomBytes(32).toString('base64') };
  instances.push(inst);
  await start(inst);
  return inst;
}

/** SIGKILL: the service dies without a chance to record anything. Its claude child is killed too, so nothing outlives the test. */
async function killHard(inst) {
  const kids = childPids(inst.proc.pid);
  inst.proc.kill('SIGKILL');
  for (const k of kids) { try { process.kill(k, 'SIGKILL'); } catch { /* already gone */ } }
  await exited(inst.proc, 15000);
}

/** SIGTERM: what `docker compose restart` sends. The service shuts down by itself. */
async function stopGraceful(inst) {
  inst.proc.kill('SIGTERM');
  await exited(inst.proc, 60000);
}

// ---- jobs and requests over the API ------------------------------------------------------------------------------

/** Submits a prompt as a caller would (x-api-key) and returns the job id. */
async function runJob(origin, repoId, prompt) {
  const run = await fetch(`${origin}/${repoId}/run-agent`, {
    method: 'POST',
    headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt }),
  });
  assert.ok(run.ok, `run-agent on ${repoId} failed: ${run.status}`);
  return (await run.json()).id;
}

async function jobOf(origin, id) {
  return (await api(origin, 'GET', `/admin/api/jobs/${id}`)).body;
}

async function waitJob(origin, id, ready, what) {
  return until(async () => {
    const j = await jobOf(origin, id);
    return ready(j) ? j : null;
  }, { timeout: JOB_WAIT_MS, what: `${what} (job ${id})` });
}

/**
 * Running and past claude's init event. `session_id` is assigned at spawn, so it is not a sign of init; the worker writes
 * `claude.session_id` when the init event arrives (AC2), and only then can a restart leave an interrupted request.
 */
const hasSession = (j) => j.status === 'running' && !!j.claude?.session_id;

/**
 * Resolves once the job's live event stream (admin SSE) carries an assistant event, i.e. claude has completed a turn.
 * Needed before a kill for a real-CLI session: right after init claude may not have written the user turn yet, and
 * `--resume` of such a session fails with "No conversation found".
 */
async function waitForAssistantEvent(origin, jobId, timeoutMs) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(`${origin}/admin/api/jobs/${jobId}/events`, { headers: { Authorization: BASIC }, signal: ac.signal });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`event stream of job ${jobId} ended before an assistant event`);
      buf += decoder.decode(value, { stream: true });
      // Frames are `event: <kind>`; the kinds of an assistant message are assistant_text, thinking and tool_use (src/claudeRunner.js).
      if (/^event: (assistant_text|thinking|tool_use)$/m.test(buf)) { ac.abort(); return; }
    }
  } finally {
    clearTimeout(timer);
  }
}
const finished = (j) => FINISHED.includes(j.status);

// ---- Chrome over the DevTools protocol ---------------------------------------------------------------------------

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

/** Text of the first element matching the selector, or null. */
async function textOf(p, selector) {
  return p.eval(`(() => { const e = document.querySelector(${q(selector)}); return e ? e.textContent.trim() : null; })()`);
}

async function textsOf(p, selector) {
  return p.eval(`[...document.querySelectorAll(${q(selector)})].map((e) => e.innerText)`);
}

async function exists(p, selector) {
  return p.eval(`document.querySelector(${q(selector)}) !== null`);
}

/** Clicks the element matching the selector (a test id button). Waits until it exists and is enabled. */
async function clickSelector(p, selector) {
  await until(() => p.eval(`(() => {
    const b = document.querySelector(${q(selector)});
    if (!b || b.disabled) return false;
    b.click();
    return true;
  })()`), { what: `clickable ${selector}` });
}

/** Clicks the button with this exact text inside the scope (a selector). */
async function clickIn(p, scope, name) {
  await until(() => p.eval(`(() => {
    const root = document.querySelector(${q(scope)});
    const b = root && [...root.querySelectorAll('button')].find((x) => x.textContent.trim() === ${q(name)});
    if (!b || b.disabled) return false;
    b.click();
    return true;
  })()`), { what: `button "${name}" in ${scope}` });
}

/** Types into a field with real key events, so React sees the change. */
async function typeIn(p, selector, value) {
  await until(() => p.eval(`(() => { const el = document.querySelector(${q(selector)}); if (!el) return false; el.focus(); return true; })()`),
    { what: `field ${selector}` });
  await p.send('Input.insertText', { text: value });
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

/** The job page's attention panel: open the job, wait for the panel. */
async function openJobPage(origin, jobId) {
  await page.goto(`${origin}/admin/jobs/${jobId}`);
  await until(() => exists(page, PANEL), { what: 'attention panel' });
}

/** Types a reply in the attention panel and confirms the send. */
async function replyInPanel(text) {
  await typeIn(page, '#attention-reply', text);
  await clickIn(page, PANEL, 'Send');
  await until(() => exists(page, MODAL), { what: 'send confirmation' });
  await clickIn(page, MODAL, 'Send');
}

/** Picks an option button of the panel and confirms the send. */
async function pickOptionInPanel(label) {
  await clickIn(page, OPTIONS_GROUP, label);
  await until(() => exists(page, MODAL), { what: 'send confirmation' });
  await clickIn(page, MODAL, 'Send');
}

/**
 * Starts a job that asks a question, answers it (typed text or option 2) while another job holds the only job slot, so the
 * answer's resume run is queued. Returns the ids. Nothing is restarted here.
 */
async function queueAnswerBehindBlocker(inst, { repo, blocker, answer }) {
  const askedId = await runJob(inst.origin, repo, '[[fake:needs_input]] Which colour should I use?');
  const asked = await waitJob(inst.origin, askedId, (j) => finished(j) && j.input_request?.state === 'open', 'question asked');
  const blockerId = await runJob(inst.origin, blocker, LONG('hold the only job slot'));
  const running = await waitJob(inst.origin, blockerId, hasSession, 'blocker running with a session');
  await openJobPage(inst.origin, askedId);
  if (answer.typed) await replyInPanel(answer.typed);
  else await pickOptionInPanel(answer.option);
  const { resumed_by: resumeId } = await waitJob(inst.origin, askedId, (j) => !!j.resumed_by, 'answer queued a resume');
  await waitJob(inst.origin, resumeId, (j) => j.status === 'queued', 'answer resume queued behind the blocker');
  return { askedId, asked, blockerId, running, resumeId };
}

// ---- suite ---------------------------------------------------------------------------------------------------------

describe('interrupted jobs after a service restart in headless Chrome (interactive-long-running-jobs 007)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-interrupted-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-interrupted-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
    roots = path.join(tmp, 'roots');
    fs.mkdirSync(roots);
    await launchChrome();
    page = await newPage();
  });

  after(async () => {
    try { cdp?.ws.close(); } catch { /* ignore */ }
    chrome?.kill();
    for (const inst of instances) {
      if (inst.proc && inst.proc.exitCode === null && inst.proc.signalCode === null) {
        for (const k of childPids(inst.proc.pid)) { try { process.kill(k, 'SIGKILL'); } catch { /* gone */ } }
        inst.proc.kill('SIGKILL');
      }
    }
    console.log(`E2E artifacts: ${artifacts}`);
  });

  test('E2E-1 / AC3, AC5: SIGKILL while a job runs; after the restart the job is failed with an interrupted request, and Resume continues the same session in the same folder (fake claude)',
    { timeout: JOB_WAIT_MS * 2 + 120000 }, withShot('E2E-1', async () => {
      const repo = 'int-e1';
      const inst = await openInstance('e1');
      await createInPlace(inst.origin, repo, makeProject('proj-e1'));
      const jobId = await runJob(inst.origin, repo, LONG('Remember the codeword ORCHID.'));
      const before = await waitJob(inst.origin, jobId, hasSession, 'job running with a session');

      await killHard(inst);
      await start(inst);

      // AC3: failed with the restart error; an open advisory request with detail interrupted and the one Resume option.
      const after = await waitJob(inst.origin, jobId, (j) => j.status === 'failed', 'interrupted job failed after the restart');
      assert.equal(after.error, RESTART_ERROR);
      assert.equal(after.session_id, before.session_id, 'the session id must survive the restart');
      const req = after.input_request;
      assert.ok(req, `no request for the interrupted job: ${JSON.stringify(after)}`);
      assert.equal(req.state, 'open', JSON.stringify(req));
      assert.equal(req.reason, 'failed', JSON.stringify(req));
      assert.equal(req.detail, 'interrupted', JSON.stringify(req));
      assert.deepEqual(req.options, [CONTINUE]);

      // AC5: the attention panel shows the interrupted tag and a one-click Resume.
      await openJobPage(inst.origin, jobId);
      assert.equal(await textOf(page, '[data-testid="attention-detail"]'), DETAIL_LABEL);
      await clickSelector(page, '[data-testid="resume-button"]');

      const orig = await waitJob(inst.origin, jobId, (j) => !!j.resumed_by, 'the interrupted job to point at its resume');
      const resumed = await waitJob(inst.origin, orig.resumed_by, finished, 'resume job to finish');
      assert.equal(resumed.status, 'succeeded', `status=${resumed.status} error=${resumed.error}`);
      assert.equal(resumed.resume_of, jobId, 'resume_of must point at the interrupted job');
      assert.equal(resumed.prompt, CONTINUE, 'Resume sends the one option');
      assert.equal(resumed.session_id, before.session_id, 'the resume must continue the same session');
      assert.ok((resumed.result ?? '').includes(CONTINUE), `result: ${resumed.result}`);
    }));

  test('E2E-1 (real CLI) / AC3, AC5: the same flow with the real claude CLI keeps the codeword from before the restart',
    { skip: REAL_CLAUDE ? false : 'set E2E_REAL_CLAUDE=1 to run the real-CLI variant (subscription usage)', timeout: JOB_WAIT_MS * 3 + 120000 },
    withShot('E2E-1-real', async () => {
      const repo = 'int-e1-real';
      const inst = await openInstance('e1-real', { real: true });
      await createInPlace(inst.origin, repo, makeProject('proj-e1-real'));
      const jobId = await runJob(inst.origin, repo,
        'Remember the codeword ORCHID-7 for later. Then run the shell command "sleep 300" and do not reply until it finishes.');
      // Kill only after claude has completed a turn (see waitForAssistantEvent): otherwise the session has no transcript yet.
      const before = await waitJob(inst.origin, jobId, hasSession, 'real claude job running with a session');
      await waitForAssistantEvent(inst.origin, jobId, JOB_WAIT_MS);

      await killHard(inst);
      await start(inst);
      const after = await waitJob(inst.origin, jobId, (j) => j.status === 'failed', 'interrupted real job failed after the restart');
      assert.equal(after.error, RESTART_ERROR);
      assert.equal(after.input_request?.detail, 'interrupted', JSON.stringify(after.input_request));

      await openJobPage(inst.origin, jobId);
      // Typed reply (still works next to the Resume button): ask for the codeword from before the restart.
      await replyInPanel('What codeword did I ask you to remember? Reply with the codeword only.');
      const orig = await waitJob(inst.origin, jobId, (j) => !!j.resumed_by, 'the interrupted job to point at its resume');
      const resumed = await waitJob(inst.origin, orig.resumed_by, finished, 'real resume job to finish');
      assert.equal(resumed.status, 'succeeded', `status=${resumed.status} error=${resumed.error}`);
      assert.equal(resumed.session_id, before.session_id, 'claude must resume the same session');
      assert.match(resumed.result ?? '', /ORCHID-7/, `result: ${resumed.result}`);
    }));

  test('E2E-2 / AC4, AC6: SIGTERM (a deploy) while a job runs; the job ends failed with the restart error, and the project chat gets one "resume possible" message after the restart',
    { timeout: JOB_WAIT_MS * 2 + 120000 }, withShot('E2E-2', async () => {
      const repo = 'int-e2';
      const inst = await openInstance('e2');
      await createInPlace(inst.origin, repo, makeProject('proj-e2'));
      const jobId = await runJob(inst.origin, repo, LONG('a long run that a deploy stops'));
      await waitJob(inst.origin, jobId, hasSession, 'job running with a session');

      await stopGraceful(inst);
      await start(inst);

      // AC4: the graceful path gives the same restart error and interrupted request as a SIGKILL.
      const after = await waitJob(inst.origin, jobId, (j) => j.status === 'failed', 'job failed after the graceful stop');
      assert.equal(after.error, RESTART_ERROR, `error: ${after.error}`);
      assert.equal(after.input_request?.detail, 'interrupted', JSON.stringify(after.input_request));
      assert.equal(after.input_request?.state, 'open');

      // AC6: the project chat has exactly one message for the interrupted job.
      const line = new RegExp(`#\\d+ job ${jobId} was interrupted by a service restart \\(resume possible\\)`);
      await page.goto(`${inst.origin}/admin/repos/${repo}?chat=1`);
      await until(async () => (await textsOf(page, '[data-testid="project-chat"] [data-testid^="chat-message-"]')).some((t) => line.test(t)),
        { what: 'interrupted message in the project chat' });
      const matches = (await textsOf(page, '[data-testid="project-chat"] [data-testid^="chat-message-"]')).filter((t) => line.test(t));
      assert.equal(matches.length, 1, `expected one message, got ${matches.length}`);

      // AC6: the attention panel of the job shows the interrupted tag.
      await openJobPage(inst.origin, jobId);
      assert.equal(await textOf(page, '[data-testid="attention-detail"]'), DETAIL_LABEL);
    }));

  test('E2E-3 / AC3: a new job that was still queued when the service was killed shows failed after the restart, with no resume request',
    { timeout: JOB_WAIT_MS * 2 + 120000 }, withShot('E2E-3', async () => {
      const repo = 'int-e3';
      const inst = await openInstance('e3');
      await createInPlace(inst.origin, repo, makeProject('proj-e3'));
      const runningId = await runJob(inst.origin, repo, LONG('the first job, running'));
      await waitJob(inst.origin, runningId, hasSession, 'first job running');
      const queuedId = await runJob(inst.origin, repo, 'a new job that never started');
      await waitJob(inst.origin, queuedId, (j) => j.status === 'queued', 'second job queued behind the first');

      await killHard(inst);
      await start(inst);

      const queued = await waitJob(inst.origin, queuedId, (j) => j.status === 'failed', 'queued job failed after the restart');
      assert.equal(queued.error, RESTART_ERROR, `error: ${queued.error}`);
      assert.equal(queued.input_request, null, `a new, non-resume job must get no request: ${JSON.stringify(queued.input_request)}`);

      // The running job did have a session, so it keeps its interrupted request (contrast).
      const running = await waitJob(inst.origin, runningId, (j) => j.status === 'failed', 'running job failed after the restart');
      assert.equal(running.input_request?.detail, 'interrupted', JSON.stringify(running.input_request));

      await page.goto(`${inst.origin}/admin/jobs/${queuedId}`);
      await until(() => textOf(page, '[data-testid="error-text"]').then((t) => t === RESTART_ERROR), { what: 'restart error on the job page' });
      assert.equal(await exists(page, PANEL), false, 'no attention panel for a queued new job');
      assert.equal(await exists(page, '[data-testid="resume-button"]'), false, 'no Resume for a queued new job');
    }));

  test('E2E-4 / AC3, AC5: a resume run queued behind another job (answer typed in the panel) is interrupted by SIGKILL; after the restart its request shows the typed answer, and one click on Resume delivers it',
    { timeout: JOB_WAIT_MS * 3 + 120000 }, withShot('E2E-4', async () => {
      const inst = await openInstance('e4');
      const repoQ = 'int-e4';
      const repoB = 'int-e4-blocker';
      await createInPlace(inst.origin, repoQ, makeProject('proj-e4'));
      await createInPlace(inst.origin, repoB, makeProject('proj-e4-blocker'));
      const reply = 'Use teal, please';
      const { askedId, asked, blockerId, resumeId } = await queueAnswerBehindBlocker(inst, { repo: repoQ, blocker: repoB, answer: { typed: reply } });
      // The reply is still in the browser's panel of the asked job; the resume run is queued (not started).
      assert.equal((await jobOf(inst.origin, resumeId)).status, 'queued');

      await killHard(inst);
      await start(inst);

      const resume = await waitJob(inst.origin, resumeId, (j) => j.status === 'failed', 'queued answer resume failed after the restart');
      assert.equal(resume.error, RESTART_ERROR);
      const req = resume.input_request;
      assert.ok(req, `the queued answer resume needs an interrupted request: ${JSON.stringify(resume)}`);
      assert.equal(req.detail, 'interrupted', JSON.stringify(req));
      assert.equal(req.state, 'open');
      assert.deepEqual(req.options, [reply, CONTINUE], 'option 1 must be the typed answer');
      assert.ok(req.question.includes(reply), `the question must carry the answer: ${req.question}`);
      const blocker = await waitJob(inst.origin, blockerId, (j) => j.status === 'failed', 'blocker failed after the restart');
      assert.equal(blocker.input_request?.detail, 'interrupted');

      await openJobPage(inst.origin, resumeId);
      assert.equal(await textOf(page, '[data-testid="attention-detail"]'), DETAIL_LABEL);
      await clickSelector(page, '[data-testid="resume-button"]');

      const next = await waitJob(inst.origin, resumeId, (j) => !!j.resumed_by, 'the interrupted resume to point at its resume');
      const delivered = await waitJob(inst.origin, next.resumed_by, finished, 'resume with the typed answer to finish');
      assert.equal(delivered.status, 'succeeded', `status=${delivered.status} error=${delivered.error}`);
      assert.equal(delivered.prompt, reply, 'the answer is delivered without retyping');
      assert.equal(delivered.resume_of, resumeId);
      assert.equal(delivered.session_id, asked.session_id, 'the answer resumes the same session');
      assert.ok((delivered.result ?? '').includes(reply), `result: ${delivered.result}`);
      void askedId;
    }));

  test('E2E-5 / AC4, AC5: SIGTERM while an answer resume is queued; after the restart option 1 is the chosen option, and one click on Resume delivers it',
    { timeout: JOB_WAIT_MS * 3 + 120000 }, withShot('E2E-5', async () => {
      const inst = await openInstance('e5');
      const repoQ = 'int-e5';
      const repoB = 'int-e5-blocker';
      await createInPlace(inst.origin, repoQ, makeProject('proj-e5'));
      await createInPlace(inst.origin, repoB, makeProject('proj-e5-blocker'));
      const { resumeId, asked } = await queueAnswerBehindBlocker(inst, { repo: repoQ, blocker: repoB, answer: { option: 'no' } });
      assert.equal((await jobOf(inst.origin, resumeId)).status, 'queued');

      await stopGraceful(inst);
      await start(inst);

      // AC4: the queued resume ends failed with the restart error (not "Service shutting down") and an interrupted request.
      const resume = await waitJob(inst.origin, resumeId, (j) => j.status === 'failed', 'queued answer resume failed after the graceful stop');
      assert.equal(resume.error, RESTART_ERROR, `error: ${resume.error}`);
      const req = resume.input_request;
      assert.equal(req?.detail, 'interrupted', JSON.stringify(req));
      assert.equal(req?.state, 'open');
      assert.equal(req.options[0], 'no', 'option 1 must be the chosen option');
      assert.deepEqual(req.options, ['no', CONTINUE]);

      await openJobPage(inst.origin, resumeId);
      await clickSelector(page, '[data-testid="resume-button"]');
      const next = await waitJob(inst.origin, resumeId, (j) => !!j.resumed_by, 'the interrupted resume to point at its resume');
      const delivered = await waitJob(inst.origin, next.resumed_by, finished, 'resume with the chosen option to finish');
      assert.equal(delivered.status, 'succeeded', `status=${delivered.status} error=${delivered.error}`);
      assert.equal(delivered.prompt, 'no');
      assert.equal(delivered.session_id, asked.session_id);
      assert.ok((delivered.result ?? '').includes('no'), `result: ${delivered.result}`);
    }));

  test('AC5 (gap, not in the E2E scenarios): the Resume button is only on an interrupted request; a plain failed job with no session shows no Resume',
    { timeout: JOB_WAIT_MS + 120000 }, withShot('AC5-gap-plain', async () => {
      const repo = 'int-gap-plain';
      const inst = await openInstance('gap-plain');
      await createInPlace(inst.origin, repo, makeProject('proj-gap-plain'));
      // A run that fails without ever reaching init: a plain job, no session, no request.
      const jobId = await runJob(inst.origin, repo, '[[fake:error]] fail at once');
      await waitJob(inst.origin, jobId, (j) => j.status === 'failed', 'plain job failed');
      await page.goto(`${inst.origin}/admin/jobs/${jobId}`);
      await until(() => exists(page, '[data-testid="error-text"]'), { what: 'error text on the job page' });
      assert.equal(await exists(page, '[data-testid="resume-button"]'), false);
      assert.equal(await exists(page, '[data-testid="attention-detail"]'), false);
    }));
});
