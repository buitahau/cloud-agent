// Browser E2E for plain text in the project chat: answer the open request or start a new run (orchestrator-chat task 012,
// E2E-1..6 plus gaps for the advisory wording, web unknown commands, /help, and the disabled project).
// Opt-in: E2E=1 node --test test/e2e-project-chat-reply-or-new-run.test.js
//
// How it runs: starts one service instance (child process, temp DB/JOBS/WORKSPACE folders, never the project .env or DB)
// on an ephemeral port with EXISTING_SOURCE_ROOTS=<temp folder>. Every test creates its own in-place projects through the
// admin API. Open requests come from jobs run through the API with CLAUDE_BIN pointed at test-support/fake-claude.js
// (prompt directives [[fake:needs_input]] and [[fake:error]]), so no subscription run is needed. The fake's success mode
// returns "echo: <prompt>", so a resume job's result is asserted to contain the answer text. The browser is headless
// Chrome driven over the DevTools protocol. Needs the dashboard build (npm run build).
//
// Knobs (env):
//   CHROME_BIN=/usr/bin/google-chrome        browser binary
//   E2E_ARTIFACTS=<dir>                      where failure screenshots are written (default: a temp dir, kept)
//   E2E_JOB_WAIT_SECONDS=60                  max wait for each fake-claude job to finish
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run plain text in the project chat in headless Chrome';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const FAKE_CLAUDE = path.join(ROOT, 'test-support', 'fake-claude.js');
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 60) * 1000;
const API_KEY = 'e2e-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
const FINISHED = ['succeeded', 'failed', 'timeout'];
/** A RegExp that matches the given text literally. */
const literal = (s) => new RegExp(s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'));
const DRAWER = '[data-testid="project-chat"]';
const TEST_TIMEOUT = 150000;
// fake-claude's needs_input mode asks "Use Postgres 16?" with OPTIONS: yes | no
const ASKED_PROMPT = '[[fake:needs_input]]';
const SUCCEED_PROMPT = 'say hello';
// The instance runs with ORCHESTRATOR_DAILY_TURNS=0, so free text in `web` gets this fixed reply and no claude process starts.
const LIMIT_REPLY = 'daily assistant limit reached; slash commands still work'; // src/orchestrator.js LIMIT_REPLY
const UNKNOWN_REPLY = 'unknown command, see /help';
const PLAIN_TEXT_RULE = 'Plain text (and repo slash commands such as /implement-ticket …) goes to the agent: it answers the open question #N, or starts a new job.'; // src/chat/commands.js PROJECT_PLAIN_TEXT_RULE

let tmp = '';
let artifacts = '';
let roots = '';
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

/** Posts a message into a conversation through the admin API (the same call the composer makes). */
async function postMessage(origin, conversation, text) {
  const r = await api(origin, 'POST', '/admin/api/chat/messages', { conversation, text });
  assert.equal(r.status, 202, `POST chat message should be 202, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body.id;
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

let projectSeq = 0;
/** Creates an in-place project with a unique id through the admin API. Returns the id. */
async function newProject(origin, label, projectType = 'dev') {
  const id = `e2e-${label}-${Date.now().toString(36)}-${++projectSeq}`;
  const dir = makeProject(id);
  const created = await api(origin, 'POST', '/admin/api/repos', { id, sourcePath: dir, projectType });
  assert.ok(created.status === 200 || created.status === 201, `create ${id} failed: ${created.status} ${JSON.stringify(created.body)}`);
  return id;
}

/** Job list of one project (admin API). */
async function jobsOf(origin, repoId) {
  return (await api(origin, 'GET', `/admin/api/jobs?repo=${encodeURIComponent(repoId)}`)).body.jobs ?? [];
}

/** One job with its full record (admin API). */
async function jobOf(origin, id) {
  return (await api(origin, 'GET', `/admin/api/jobs/${id}`)).body;
}

/** Submits a prompt as a caller would (x-api-key). Returns the job id. */
async function startRun(origin, repoId, prompt) {
  const run = await fetch(`${origin}/${repoId}/run-agent`, {
    method: 'POST',
    headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt }),
  });
  assert.ok(run.ok, `run-agent on ${repoId} failed: ${run.status}`);
  return (await run.json()).id;
}

/** Waits until a job reached a final status. Returns the job record. */
async function waitFinished(origin, id) {
  return until(async () => {
    const j = await jobOf(origin, id);
    return FINISHED.includes(j?.status) ? j : null;
  }, { timeout: JOB_WAIT_MS, what: `job ${id} to finish` });
}

/** Runs a job that asks the user a question and waits until its input request is stored. Returns { jobId, request }. */
async function askJob(origin, repoId, prompt = ASKED_PROMPT) {
  const jobId = await startRun(origin, repoId, prompt);
  const request = await until(async () => {
    const j = await jobOf(origin, jobId);
    return FINISHED.includes(j?.status) && j.input_request ? j.input_request : null;
  }, { timeout: JOB_WAIT_MS, what: `job ${jobId} on ${repoId} to ask a question` });
  return { jobId, request };
}

/** Audit rows of one project (admin API). */
async function auditOf(origin, repoId) {
  return (await api(origin, 'GET', `/admin/api/audit?repo=${encodeURIComponent(repoId)}`)).body.entries ?? [];
}

/** Starts the service instance (temp folders, never the project .env or DB) and waits until it answers. */
async function startService(name) {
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
    EXISTING_SOURCE_ROOTS: roots,
    CLAUDE_BIN: FAKE_CLAUDE,
    ORCHESTRATOR_DAILY_TURNS: '0',
    PORT: '0',
  };
  const proc = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  proc.stdout.setEncoding('utf8').on('data', (c) => { log += c; });
  proc.stderr.setEncoding('utf8').on('data', (c) => { log += c; });
  services.push({ proc, name });
  const m = await until(() => /Listening on :(\d+)/.exec(log), { timeout: 30000, what: `${name} to listen` }).catch((err) => {
    throw new Error(`${err.message}\n${log}`);
  });
  const origin = `http://127.0.0.1:${m[1]}`;
  await until(async () => (await api(origin, 'GET', '/admin/api/summary')).status === 200, { timeout: 30000, what: `${name} admin API` });
  return origin;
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
  // Close the previous tab first: an open tab keeps its project stream (EventSource) and Chrome allows only six
  // connections per host over HTTP/1.1, so leftover tabs stall the next page's requests.
  if (page?.targetId) await cdp.send('Target.closeTarget', { targetId: page.targetId }).catch(() => {});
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

// ---- page helpers -------------------------------------------------------------------------------------------------

/** Opens the repo page in a fresh tab. */
async function openRepo(origin, id) {
  const p = await newPage();
  page = p;
  await p.goto(`${origin}/admin/repos/${id}`);
  await until(() => p.eval(`document.querySelector('[data-testid="repo-chat-button"]') !== null`), { what: 'repo page with the Chat button' });
  return p;
}

async function clickChat(p) {
  await p.eval(`document.querySelector('[data-testid="repo-chat-button"]').click()`);
  await until(() => p.eval(`document.querySelector('${DRAWER}') !== null`), { what: 'project chat drawer' });
  await loaded(p);
}

/** Waits until the drawer's first history load has finished. */
async function loaded(p, scope = DRAWER) {
  await until(() => p.eval(`document.querySelector('${scope} [data-testid="chat-loading"]') === null`), { what: 'chat history to load' });
}

/** Types into the composer with real key events, so React sees the change. */
async function typeIn(p, value, scope = DRAWER) {
  await until(() => p.eval(`document.querySelector('${scope} [data-testid="chat-send"]:not(.ant-btn-loading)') !== null`), { what: 'composer idle' });
  await until(() => p.eval(`(() => { const el = document.querySelector('${scope} [data-testid="chat-input"]'); if (!el) return false; el.focus(); return true; })()`),
    { what: 'composer focus' });
  await p.send('Input.insertText', { text: value });
}

async function pressEnter(p) {
  await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
}

/** Sends a message from the drawer composer (typed with key events, then Enter). */
async function sendFromDrawer(p, text) {
  await typeIn(p, text);
  await pressEnter(p);
}

/** innerText of every message with the given role (user / assistant / system) inside scope. */
async function messagesOf(p, role, scope = DRAWER) {
  return p.eval(`[...document.querySelectorAll('${scope} [data-testid="chat-message-${role}"]')].map((e) => e.innerText)`);
}

/** The first message of the given role whose text matches re (retries until it appears). */
async function waitMessage(p, role, re, what, scope = DRAWER) {
  return until(async () => (await messagesOf(p, role, scope)).find((t) => re.test(t)) ?? null, { timeout: 30000, what });
}

/** href of the last "Open job" link in scope (the reply that was posted last). */
async function lastJobLinkHref(p, scope = DRAWER) {
  return p.eval(`(() => { const all = document.querySelectorAll('${scope} [data-testid="chat-job-link"]'); const a = all[all.length - 1]; return a ? a.getAttribute('href') : null; })()`);
}

/** Waits until the request card of request id is shown in the drawer. */
async function waitRequestCard(p, id) {
  await until(() => p.eval(`document.querySelector('${DRAWER} [data-testid="request-card-${id}"]') !== null`),
    { timeout: JOB_WAIT_MS, what: `request card #${id} in the drawer` });
}

/** The data-testid of the first Confirm button in the drawer (a pending action card), or null. */
async function pendingConfirmTestId(p) {
  return p.eval(`document.querySelector('${DRAWER} [data-testid^="action-confirm-"]')?.getAttribute('data-testid') ?? null`);
}

/** Clicks a data-testid element inside the drawer. */
async function clickIn(p, testid) {
  await until(() => p.eval(`document.querySelector('${DRAWER} [data-testid="${testid}"]') !== null`), { what: `${testid} in the drawer` });
  await p.eval(`document.querySelector('${DRAWER} [data-testid="${testid}"]').click()`);
}

// ---- suite --------------------------------------------------------------------------------------------------------

describe('plain text in the project chat in headless Chrome (orchestrator-chat 012)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-chat-reply-'));
    roots = fs.mkdtempSync(path.join(tmp, 'roots-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-chat-reply-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
    base = await startService('instance-reply');
    await launchChrome();
  });

  after(() => {
    try { cdp?.ws.close(); } catch { /* ignore */ }
    chrome?.kill();
    for (const s of services) s.proc.kill('SIGTERM');
    console.log(`E2E artifacts: ${artifacts}`);
  });

  test('E2E-1 / AC1: plain text answers the open request; a resume job on the same session starts and its result appears in the chat',
    { timeout: TEST_TIMEOUT }, withShot('E2E-1', async () => {
      const P = await newProject(base, 'reply-answer');
      const asked = await askJob(base, P);
      const p = await openRepo(base, P);
      await clickChat(p);
      await waitRequestCard(p, asked.request.id);

      const text = 'use the blue one, please';
      await sendFromDrawer(p, text);
      const reply = await waitMessage(p, 'assistant', new RegExp(`#${asked.request.id} answered; resume job \\S+ queued`),
        `#${asked.request.id} answered reply`);
      const resumeId = /resume job (\S+) queued/.exec(reply)?.[1];
      assert.ok(resumeId, `the reply names the resume job: ${reply}`);
      assert.match(await lastJobLinkHref(p) ?? '', new RegExp(`/jobs/${resumeId}$`), 'the reply links to the resume job page');

      const resume = await waitFinished(base, resumeId);
      assert.equal(resume.status, 'succeeded', `resume job status=${resume.status} error=${resume.error}`);
      assert.equal(resume.resume_of, asked.jobId, 'the resume job points back at the asking job');
      assert.equal(resume.prompt, text, 'the resume job prompt is the exact text');
      const asking = await jobOf(base, asked.jobId);
      assert.equal(resume.session_id, asking.session_id, 'the resume job keeps the asking job session');
      assert.ok((resume.result ?? '').includes(text), `the resume result carries the answer: ${resume.result}`);

      const audit = (await auditOf(base, P)).find((e) => e.action === 'job.resume');
      assert.ok(audit, 'the resume is audited as job.resume');
      assert.equal(audit.actor, ADMIN_USER, 'the audit row has the admin as actor');
      await until(() => p.eval(`document.querySelector('[data-testid="request-state-${asked.request.id}"]')?.textContent === 'answered'`),
        { timeout: 20000, what: 'the request card to show answered' });
    }));

  test('AC1 (gap): plain text on an advisory request from a failed job gets the advisory wording and resumes it',
    { timeout: TEST_TIMEOUT }, withShot('AC1-advisory', async () => {
      const P = await newProject(base, 'reply-advisory');
      const failed = await askJob(base, P, '[[fake:error]]');
      assert.equal(failed.request.reason, 'failed', `the failed job opens an advisory request: ${JSON.stringify(failed.request)}`);
      const p = await openRepo(base, P);
      await clickChat(p);
      await waitRequestCard(p, failed.request.id);

      const text = 'retry with the staging config';
      await sendFromDrawer(p, text);
      const expected = `#${failed.request.id} (failed job) resumed with your text; use /run <prompt> for a fresh job`;
      const reply = await waitMessage(p, 'assistant', new RegExp(`#${failed.request.id} \\(failed job\\) resumed with your text`),
        'advisory reply');
      assert.ok(reply.includes(expected), `the advisory reply wording: ${reply}`);

      const resumeId = /resume job (\S+) queued/.exec(reply)?.[1] ?? (await until(async () => {
        const jobs = await jobsOf(base, P);
        return jobs.find((j) => j.resume_of === failed.jobId)?.id ?? null;
      }, { what: 'the resume job of the failed job' }));
      const resume = await waitFinished(base, resumeId);
      assert.equal(resume.prompt, text, 'the resume job prompt is the exact text');
      assert.equal(resume.status, 'succeeded', `resume job status=${resume.status} error=${resume.error}`);
    }));

  test('E2E-2 / AC3: with no open request, plain text starts a new run on the project whose result appears in the chat',
    { timeout: TEST_TIMEOUT }, withShot('E2E-2', async () => {
      const P = await newProject(base, 'reply-newrun');
      const first = await startRun(base, P, SUCCEED_PROMPT);
      assert.equal((await waitFinished(base, first)).status, 'succeeded', 'the earlier job succeeded');
      const p = await openRepo(base, P);
      await clickChat(p);

      const text = 'also add a CHANGELOG entry';
      await sendFromDrawer(p, text);
      const reply = await waitMessage(p, 'assistant', /started job \S+ on /, 'started-job reply');
      const jobId = /started job (\S+) on /.exec(reply)?.[1];
      assert.ok(jobId, `the reply names the new job: ${reply}`);
      assert.match(await lastJobLinkHref(p) ?? '', new RegExp(`/jobs/${jobId}$`), 'the reply links to the new job');

      const job = await waitFinished(base, jobId);
      assert.equal(job.prompt, text, 'the new job prompt is the exact text');
      assert.equal(job.status, 'succeeded', `new job status=${job.status} error=${job.error}`);
      assert.equal(job.resume_of, null, 'a new run is not a resume');
      const created = (await auditOf(base, P)).find((e) => e.action === 'job.create' && e.details?.job === jobId);
      assert.ok(created, 'the new run is audited as job.create');
      assert.equal(created.actor, ADMIN_USER, 'the job.create audit row has the admin as actor');
      await waitMessage(p, 'system', new RegExp(`job ${jobId} succeeded`), `"job ${jobId} succeeded" in the project chat`);
    }));

  test('E2E-3 / AC4: plain text in a deploy project shows a run card with the exact text; nothing runs until Confirm',
    { timeout: TEST_TIMEOUT }, withShot('E2E-3', async () => {
      const D = await newProject(base, 'reply-deploy-run', 'deploy');
      const p = await openRepo(base, D);
      await clickChat(p);

      const text = 'ship the docs to staging';
      await sendFromDrawer(p, text);
      const confirmId = await until(() => pendingConfirmTestId(p), { what: 'run card Confirm button' });
      assert.ok(await p.eval(`document.querySelector('${DRAWER}').innerText.includes(${JSON.stringify(text)})`),
        'the run card carries the exact text');
      assert.equal((await jobsOf(base, D)).length, 0, 'no job starts before Confirm');

      await clickIn(p, confirmId);
      const job = await until(async () => (await jobsOf(base, D))[0] ?? null, { what: 'the run to be queued after Confirm' });
      const done = await waitFinished(base, job.id);
      assert.equal(done.prompt, text, 'the confirmed run prompt is the exact text');
      assert.equal(done.status, 'succeeded', `confirmed run status=${done.status} error=${done.error}`);
    }));

  test('E2E-4 / AC2: an option number outside the range is refused with the valid range and starts nothing; an in-range number answers',
    { timeout: TEST_TIMEOUT }, withShot('E2E-4', async () => {
      const P = await newProject(base, 'reply-option');
      const asked = await askJob(base, P);
      assert.equal(asked.request.options.length, 2, 'the request has two options');
      const p = await openRepo(base, P);
      await clickChat(p);
      await waitRequestCard(p, asked.request.id);
      const jobsBefore = (await jobsOf(base, P)).length;

      await sendFromDrawer(p, '9');
      await waitMessage(p, 'assistant', new RegExp(`#${asked.request.id}: option 9 does not exist \\(1–2\\)`), 'out-of-range reply');
      assert.equal((await jobsOf(base, P)).length, jobsBefore, 'an out-of-range option starts no job');
      assert.equal((await jobOf(base, asked.jobId)).input_request.state, 'open', 'the request is still open');

      await sendFromDrawer(p, '2');
      const reply = await waitMessage(p, 'assistant', new RegExp(`#${asked.request.id} answered; resume job \\S+ queued`), 'in-range answer reply');
      const resumeId = /resume job (\S+) queued/.exec(reply)[1];
      const resume = await waitFinished(base, resumeId);
      assert.equal(resume.prompt, 'no', 'option 2 is answered with its text');
      assert.equal(resume.status, 'succeeded', `resume job status=${resume.status} error=${resume.error}`);
    }));

  test('E2E-5 / AC6: a repo slash command that is not a chat command starts a new job whose prompt is the exact text',
    { timeout: TEST_TIMEOUT }, withShot('E2E-5', async () => {
      const P = await newProject(base, 'reply-slash');
      const p = await openRepo(base, P);
      await clickChat(p);

      const text = '/implement-ticket docs/tasks/x/003-foo.md';
      await sendFromDrawer(p, text);
      const reply = await waitMessage(p, 'assistant', /started job \S+ on /, 'started-job reply for the repo command');
      assert.ok(!reply.includes(UNKNOWN_REPLY), 'the repo command is not answered as unknown');
      const jobId = /started job (\S+) on /.exec(reply)?.[1];
      assert.ok(jobId, `the reply names the new job: ${reply}`);
      const job = await waitFinished(base, jobId);
      assert.equal(job.prompt, text, 'the job prompt is exactly the typed command');
      assert.equal(job.status, 'succeeded', `job status=${job.status} error=${job.error}`);
    }));

  test('AC6 (gap): in web, plain text still reaches the orchestrator and an unknown command gets "unknown command, see /help"',
    { timeout: TEST_TIMEOUT }, withShot('AC6-web', async () => {
      const g = await newPage();
      page = g;
      await g.goto(`${base}/admin/chat`);
      await until(() => g.eval(`document.querySelector('[data-testid="chat-input"]') !== null`), { what: 'global chat composer' });
      await loaded(g, 'body');

      await typeIn(g, '/implement-ticket docs/tasks/x/003-foo.md', 'body');
      await pressEnter(g);
      await waitMessage(g, 'assistant', literal(UNKNOWN_REPLY), 'unknown command reply in web', 'body');

      await typeIn(g, 'hello from web', 'body');
      await pressEnter(g);
      await until(() => g.eval(`[...document.querySelectorAll('body [data-testid^="chat-message-"]')].some((e) => e.innerText.includes(${JSON.stringify(LIMIT_REPLY)}))`),
        { timeout: 30000, what: 'orchestrator reply in web' });
    }));

  test('AC6 (gap): /help in a project chat ends with the plain-text rule; /help in web does not',
    { timeout: TEST_TIMEOUT }, withShot('AC6-help', async () => {
      const P = await newProject(base, 'reply-help');
      const p = await openRepo(base, P);
      await clickChat(p);
      await sendFromDrawer(p, '/help');
      const help = await waitMessage(p, 'assistant', /\/help|Commands|commands/, '/help reply in the project chat');
      assert.ok(help.includes(PLAIN_TEXT_RULE), `the project /help ends with the plain-text rule: ${help}`);

      const g = await newPage();
      page = g;
      await g.goto(`${base}/admin/chat`);
      await until(() => g.eval(`document.querySelector('[data-testid="chat-input"]') !== null`), { what: 'global chat composer' });
      await loaded(g, 'body');
      await typeIn(g, '/help', 'body');
      await pressEnter(g);
      const webHelp = await until(async () => {
        const all = await messagesOf(g, 'assistant', 'body');
        return all.find((t) => /\/help|Commands|commands/.test(t)) ?? null;
      }, { what: '/help reply in web' });
      assert.equal(webHelp.includes(PLAIN_TEXT_RULE), false, 'web /help does not carry the plain-text rule');
    }));

  test('AC5 (gap): plain text to a disabled project gets "project is disabled" and starts nothing',
    { timeout: TEST_TIMEOUT }, withShot('AC5-disabled', async () => {
      const D = await newProject(base, 'reply-disabled');
      const disabled = await api(base, 'PATCH', `/admin/api/repos/${D}`, { enabled: false });
      assert.equal(disabled.status, 200, `disable ${D} failed: ${disabled.status} ${JSON.stringify(disabled.body)}`);
      try {
        await postMessage(base, `project:${D}`, 'run this while disabled');
        const p = await openRepo(base, D);
        await clickChat(p);
        await waitMessage(p, 'assistant', /project is disabled/, '"project is disabled" reply');
        assert.equal((await jobsOf(base, D)).length, 0, 'no job starts for a disabled project');
      } finally {
        // Never leave the project disabled, even when an assertion above failed.
        await api(base, 'PATCH', `/admin/api/repos/${D}`, { enabled: true });
      }
    }));

  test('E2E-6 / AC4: plain text in a deploy project with an open request shows an answer card; the resume job starts only after Confirm',
    { timeout: TEST_TIMEOUT }, withShot('E2E-6', async () => {
      const D = await newProject(base, 'reply-deploy-answer', 'deploy');
      const asked = await askJob(base, D);
      const p = await openRepo(base, D);
      await clickChat(p);
      await waitRequestCard(p, asked.request.id);
      const jobsBefore = (await jobsOf(base, D)).length;

      const text = 'use red';
      await sendFromDrawer(p, text);
      const confirmId = await until(() => pendingConfirmTestId(p), { what: 'answer card Confirm button' });
      assert.ok(await p.eval(`document.querySelector('${DRAWER}').innerText.includes(${JSON.stringify(text)})`),
        'the answer card carries the exact text');
      assert.equal((await jobsOf(base, D)).length, jobsBefore, 'no resume job before Confirm');

      await clickIn(p, confirmId);
      const resumeJob = await until(async () => (await jobsOf(base, D)).find((j) => j.resume_of === asked.jobId) ?? null,
        { what: 'the resume job after Confirm' });
      const resume = await waitFinished(base, resumeJob.id);
      assert.equal(resume.prompt, text, 'the resume job prompt is the exact text');
      assert.equal(resume.status, 'succeeded', `resume job status=${resume.status} error=${resume.error}`);
    }));
});
