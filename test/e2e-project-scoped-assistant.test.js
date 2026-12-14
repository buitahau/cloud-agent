// Browser E2E for `/ask` in a project chat: the assistant scoped to one project (orchestrator-chat task 013, E2E-1..3
// plus gaps for the usage text, the web redirect, the /help line, the back-to-back order and the paths that need an
// injected failure or a second project).
// Opt-in: E2E=1 node --test test/e2e-project-scoped-assistant.test.js
//
// How it runs: starts service instances (child processes, temp DB/JOBS/WORKSPACE folders, never the project .env or DB)
// on ephemeral ports, with the real claude CLI (subscription usage) for the assistant turns and the agent jobs. Every
// test creates its own in-place projects through the admin API. The browser is headless Chrome driven over the DevTools
// protocol. Assistant replies are asserted on structure only (author, non-empty, a card created, a job created or not),
// never on wording. Needs the dashboard build (npm run build) and a real claude login.
//
// Knobs (env):
//   CHROME_BIN=/usr/bin/google-chrome        browser binary
//   E2E_ARTIFACTS=<dir>                      where failure screenshots are written (default: a temp dir, kept)
//   E2E_JOB_WAIT_SECONDS=300                 max wait for each agent job (real claude)
//   E2E_ORCHESTRATOR_DAILY_TURNS=1           ORCHESTRATOR_DAILY_TURNS of the second instance (E2E-3 cap scenario)
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run /ask in the project chat in headless Chrome with the real claude CLI';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 300) * 1000;
const CAP_TURNS = Number(process.env.E2E_ORCHESTRATOR_DAILY_TURNS || 1);
const API_KEY = 'e2e-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
const FINISHED = ['succeeded', 'failed', 'timeout'];
const DRAWER = '[data-testid="project-chat"]';
const TEST_TIMEOUT = 420000; // a real agent job plus one or more assistant turns
const TURN_TIMEOUT = 240000; // ORCHESTRATOR_TIMEOUT_SECONDS defaults to 120; allow for the queue and a slow CLI
const LIMIT_REPLY = 'daily assistant limit reached; slash commands still work'; // src/orchestrator.js LIMIT_REPLY
const USAGE_REPLY = 'usage: /ask <question>';
const WEB_REPLY = 'use plain text in the global chat';
const HELP_LINE = '/ask <question>'; // src/chat/commands.js PROJECT_COMMANDS
// A quick, harmless agent run: the answer to "what did the last job do?" is about this job.
const LAST_JOB_PROMPT = 'Do not change any file. Reply with the single word hello.';

let tmp = '';
let artifacts = '';
let roots = '';
const services = [];
let chrome = null;
let cdp = null;
let page = null;
let base = '';
let baseCap = '';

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

/** All messages of one conversation ('web' or 'project:<id>'), in id order (admin API). */
async function messagesIn(origin, conversation) {
  const res = await api(origin, 'GET', `/admin/api/chat/messages?conversation=${encodeURIComponent(conversation)}&after=0&limit=200`);
  assert.equal(res.status, 200, `GET messages of ${conversation} failed: ${res.status}`);
  return res.body.messages;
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
/** Creates an in-place dev project with a unique id through the admin API. Returns the id. */
async function newProject(origin, label) {
  const id = `e2e-${label}-${Date.now().toString(36)}-${++projectSeq}`;
  const dir = makeProject(id);
  const created = await api(origin, 'POST', '/admin/api/repos', { id, sourcePath: dir, projectType: 'dev' });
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

/** The full record of the project's job whose prompt is exactly this text (the job list omits the prompt). */
async function jobWithPrompt(origin, repoId, prompt) {
  for (const j of await jobsOf(origin, repoId)) {
    const full = await jobOf(origin, j.id);
    if (full?.prompt === prompt) return full;
  }
  return null;
}

/** Waits until a job reached a final status. Returns the job record. */
async function waitFinished(origin, id) {
  return until(async () => {
    const j = await jobOf(origin, id);
    return FINISHED.includes(j?.status) ? j : null;
  }, { timeout: JOB_WAIT_MS, what: `job ${id} to finish` });
}

/** Starts a service instance (temp folders, never the project .env or DB) and waits until the admin API answers. */
async function startService(name, extraEnv = {}) {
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
    PORT: '0',
    ...extraEnv,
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

/** Opens the project chat drawer of the repo page and waits for its history. */
async function clickChat(p) {
  await p.eval(`document.querySelector('[data-testid="repo-chat-button"]').click()`);
  await until(() => p.eval(`document.querySelector('${DRAWER}') !== null`), { what: 'project chat drawer' });
  await loaded(p);
}

/** Opens the global chat page in a fresh tab and waits for its composer and history. */
async function openWebChat(origin) {
  const p = await newPage();
  page = p;
  await p.goto(`${origin}/admin/chat`);
  await until(() => p.eval(`document.querySelector('[data-testid="chat-input"]') !== null`), { what: 'chat composer' });
  await until(() => p.eval(`document.querySelector('[data-testid="chat-loading"]') === null`), { what: 'chat history to load' });
  return p;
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

/** Sends a message from the composer (typed with key events, then Enter). */
async function sendFrom(p, text, scope = DRAWER) {
  await typeIn(p, text, scope);
  await pressEnter(p);
}

/** Waits until the composer accepts the next message: the previous POST returned 202 and the input cleared. */
function composerReady(p, scope = DRAWER) {
  return until(() => p.eval(`(() => {
    const el = document.querySelector('${scope} [data-testid="chat-input"]');
    const btn = document.querySelector('${scope} [data-testid="chat-send"]');
    return !!el && el.value === '' && !!btn && !btn.classList.contains('ant-btn-loading');
  })()`), { timeout: 30000, what: 'the composer to accept the next message' });
}

/** innerText of every message with the given role (user / assistant / system) inside scope. */
async function messagesOf(p, role, scope = DRAWER) {
  return p.eval(`[...document.querySelectorAll('${scope} [data-testid="chat-message-${role}"]')].map((e) => e.innerText)`);
}

/** Clicks a data-testid element inside the scope. */
async function clickIn(p, testid, scope = DRAWER) {
  await until(() => p.eval(`document.querySelector('${scope} [data-testid="${testid}"]') !== null`), { what: `${testid} in the drawer` });
  await p.eval(`document.querySelector('${scope} [data-testid="${testid}"]').click()`);
}

/** Collapses whitespace so an innerText check does not depend on line breaks. */
const squash = (s) => s.replace(/\s+/g, ' ').trim();

// ---- conversation helpers -----------------------------------------------------------------------------------------

/** The first message of `conversation` that is a user message with exactly this text (its id). */
async function userMessageId(origin, conversation, text) {
  const msg = await until(async () => (await messagesIn(origin, conversation)).filter((m) => m.role === 'user' && m.text === text).pop(),
    { what: `user message "${text}" in ${conversation} to be stored` });
  return msg.id;
}

/** The first message of `conversation` after `afterId` that the orchestrator wrote with this role. */
function orchestratorReplyAfter(origin, conversation, afterId, { role = 'assistant', timeout = TURN_TIMEOUT } = {}) {
  return until(async () => (await messagesIn(origin, conversation))
    .find((m) => m.id > afterId && m.author === 'orchestrator' && m.role === role) ?? null,
  { timeout, what: `orchestrator ${role} reply in ${conversation} after message ${afterId}` });
}

/** The first message of `conversation` after `afterId` written by the commands handler with this text. */
function commandReplyAfter(origin, conversation, afterId, text) {
  return until(async () => (await messagesIn(origin, conversation))
    .find((m) => m.id > afterId && m.author === 'commands' && m.text.includes(text)) ?? null,
  { timeout: 30000, what: `commands reply "${text}" in ${conversation}` });
}

// ---- suite --------------------------------------------------------------------------------------------------------

describe('/ask in the project chat in headless Chrome (orchestrator-chat 013)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-ask-'));
    roots = fs.mkdtempSync(path.join(tmp, 'roots-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-ask-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
    // Instance A: default orchestrator cap, real claude. Instance B (E2E-3) starts lazily with the small cap.
    base = await startService('instance-ask');
    await launchChrome();
  });

  after(async () => {
    try { cdp?.ws.close(); } catch { /* ignore */ }
    if (chrome && chrome.exitCode === null) {
      await new Promise((r) => { chrome.once('exit', r); chrome.kill('SIGTERM'); setTimeout(r, 10_000); });
    }
    for (const s of services) if (s.proc.exitCode === null) s.proc.kill('SIGTERM');
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    console.log(`E2E artifacts: ${artifacts}`);
  });

  test('E2E-1 / AC1: /ask about the last job gets an orchestrator reply in the project chat, and starts no job',
    { timeout: TEST_TIMEOUT }, withShot('E2E-1', async () => {
      const P = await newProject(base, 'ask-last');
      const last = await waitFinished(base, await startRun(base, P, LAST_JOB_PROMPT));
      assert.equal(last.status, 'succeeded', `the earlier job succeeded: status=${last.status} error=${last.error}`);
      const jobsBefore = (await jobsOf(base, P)).length;

      const p = await openRepo(base, P);
      await clickChat(p);
      const question = '/ask what did the last job do?';
      await sendFrom(p, question);
      const userId = await userMessageId(base, `project:${P}`, question);
      const reply = await orchestratorReplyAfter(base, `project:${P}`, userId);
      assert.ok(reply.text && reply.text.trim().length > 0, 'the reply is non-empty');
      assert.equal(reply.role, 'assistant');
      assert.equal(reply.author, 'orchestrator');
      await until(async () => (await messagesOf(p, 'assistant')).some((t) => squash(t).includes(squash(reply.text).slice(0, 12))),
        { timeout: 30000, what: 'the orchestrator reply rendered in the drawer' });

      assert.equal((await jobsOf(base, P)).length, jobsBefore, 'the question starts no job');
    }));

  test('E2E-2 / AC2: /ask a run on P shows an action card with P and the exact text; the job starts only after Confirm',
    { timeout: TEST_TIMEOUT }, withShot('E2E-2', async () => {
      const P = await newProject(base, 'ask-card');
      const text = 'write the word ASKTEST into notes.txt';
      const p = await openRepo(base, P);
      await clickChat(p);
      await sendFrom(p, `/ask propose exactly one run on this project, with exactly this prompt: ${text}`);

      const cardId = await until(() => p.eval(`document.querySelector('${DRAWER} [data-testid^="action-card-"]')?.getAttribute('data-testid') ?? null`),
        { timeout: TURN_TIMEOUT, what: 'an action card in the drawer' });
      const id = cardId.replace('action-card-', '');
      const cardText = await p.eval(`document.querySelector('${DRAWER} [data-testid="action-text-${id}"]')?.textContent ?? ''`);
      assert.ok(cardText.includes(text), `the card carries the exact text: ${cardText}`);

      const stored = (await messagesIn(base, `project:${P}`)).find((m) => m.meta?.action);
      assert.ok(stored, 'the card is stored in the project conversation');
      assert.equal(stored.meta.action.project, P, 'the card is for this project');
      assert.equal(stored.meta.action.type, 'run', 'the card proposes a run');
      assert.equal((await jobsOf(base, P)).length, 0, 'no job starts before Confirm');

      await clickIn(p, `action-confirm-${id}`);
      const job = await until(() => jobWithPrompt(base, P, text), { timeout: 60000, what: 'the run to be queued after Confirm' });
      const done = await waitFinished(base, job.id);
      assert.equal(done.status, 'succeeded', `confirmed run status=${done.status} error=${done.error}`);
    }));

  test('E2E-3 / AC3: after the daily cap is used, /ask gets the limit reply while plain text still starts a job',
    { timeout: TEST_TIMEOUT }, withShot('E2E-3', async () => {
      baseCap = await startService('instance-cap', { ORCHESTRATOR_DAILY_TURNS: String(CAP_TURNS) });
      const P = await newProject(baseCap, 'ask-cap');
      const p = await openRepo(baseCap, P);
      await clickChat(p);
      const conv = `project:${P}`;

      // Spend the cap: each of these is one real assistant turn.
      for (let i = 1; i <= CAP_TURNS; i += 1) {
        const q = `/ask question number ${i}`;
        await sendFrom(p, q);
        const id = await userMessageId(baseCap, conv, q);
        const reply = await orchestratorReplyAfter(baseCap, conv, id);
        assert.ok(reply.text.trim().length > 0, `turn ${i} reply is non-empty`);
        await composerReady(p);
      }

      // Over the cap: no assistant process starts; the reply is the fixed limit line.
      const over = '/ask one more question';
      await sendFrom(p, over);
      const overId = await userMessageId(baseCap, conv, over);
      const limit = await orchestratorReplyAfter(baseCap, conv, overId, { role: 'system', timeout: 30000 });
      assert.equal(limit.text, LIMIT_REPLY, 'the limit reply is the fixed line');
      await composerReady(p);

      // Plain text is not an assistant turn: it still starts a job on the project.
      const text = 'write the word CAPTEST into notes.txt';
      await sendFrom(p, text);
      const job = await until(() => jobWithPrompt(baseCap, P, text), { timeout: 60000, what: 'the plain-text job after the cap' });
      const done = await waitFinished(baseCap, job.id);
      assert.equal(done.status, 'succeeded', `plain-text job status=${done.status} error=${done.error}`);
    }));

  test('AC4 (gap): /ask without a question gets "usage: /ask <question>" and starts no assistant turn or job',
    { timeout: TEST_TIMEOUT }, withShot('AC4-usage', async () => {
      const P = await newProject(base, 'ask-usage');
      const p = await openRepo(base, P);
      await clickChat(p);
      const conv = `project:${P}`;
      await sendFrom(p, '/ask');
      const id = await userMessageId(base, conv, '/ask');
      const reply = await commandReplyAfter(base, conv, id, USAGE_REPLY);
      assert.equal(reply.text, USAGE_REPLY, 'the usage text is exact');
      assert.equal((await messagesIn(base, conv)).some((m) => m.id > id && m.author === 'orchestrator'), false,
        'no assistant turn runs');
      assert.equal((await jobsOf(base, P)).length, 0, 'no job starts');
    }));

  test('AC4 (gap): /ask in the web conversation gets "use plain text in the global chat" and no turn runs',
    { timeout: TEST_TIMEOUT }, withShot('AC4-web', async () => {
      const p = await openWebChat(base);
      const question = '/ask which project failed?';
      await sendFrom(p, question, '');
      const id = await userMessageId(base, 'web', question);
      const reply = await commandReplyAfter(base, 'web', id, WEB_REPLY);
      assert.equal(reply.text, WEB_REPLY, 'the web redirect text is exact');
      assert.equal((await messagesIn(base, 'web')).some((m) => m.id > id && m.author === 'orchestrator'), false,
        'no assistant turn runs in web');
    }));

  test('AC1 (gap): /help in a project chat lists "/ask <question>"',
    { timeout: TEST_TIMEOUT }, withShot('AC1-help', async () => {
      const P = await newProject(base, 'ask-help');
      const p = await openRepo(base, P);
      await clickChat(p);
      const conv = `project:${P}`;
      await sendFrom(p, '/help');
      const id = await userMessageId(base, conv, '/help');
      const reply = await commandReplyAfter(base, conv, id, HELP_LINE);
      assert.ok(reply.text.includes(HELP_LINE), `/help lists ${HELP_LINE}: ${reply.text}`);
    }));

  test('AC3 (gap): two /ask questions sent back to back are answered one after the other, in order',
    { timeout: TEST_TIMEOUT }, withShot('AC3-fifo', async () => {
      const P = await newProject(base, 'ask-fifo');
      const p = await openRepo(base, P);
      await clickChat(p);
      const conv = `project:${P}`;
      const q1 = '/ask first question, answer in one short line';
      const q2 = '/ask second question, answer in one short line';
      await sendFrom(p, q1);
      await composerReady(p); // the composer ignores a second send while the first one is in flight
      await sendFrom(p, q2);
      const id1 = await userMessageId(base, conv, q1);
      const id2 = await userMessageId(base, conv, q2);
      const r1 = await orchestratorReplyAfter(base, conv, id1);
      const r2 = await orchestratorReplyAfter(base, conv, r1.id);
      assert.ok(r2.id > id2, 'the second reply follows the second question');
      assert.ok(r1.id < r2.id, `replies keep the lane order: ${r1.id} then ${r2.id}`);
    }));

  test('AC2 (gap): an action proposed on another project is rejected and no card is created',
    { skip: 'the assistant decides which project it names; the rejection path is deterministic only in test/orchestrator.test.js' }, () => {});

  test('AC5 (gap): a timeout or failure posts "assistant unavailable" to project:P, and an /ask pending at restart is resolved',
    { skip: 'needs an injected claude failure or a service kill mid-turn; unit tests in test/orchestrator.test.js cover the timeout, failure and startup-recovery paths' }, () => {});
});
