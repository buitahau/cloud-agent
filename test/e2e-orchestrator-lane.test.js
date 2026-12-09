// Browser E2E for the LLM orchestrator lane of the chat (orchestrator-chat task 007, E2E-1..2 plus gaps).
// Opt-in: E2E=1 node --test test/e2e-orchestrator-lane.test.js
//
// How it runs: starts service instances (child processes, temp DB/JOBS/WORKSPACE folders, never the project .env or DB)
// on ephemeral ports, makes an in-place project through the admin API, starts a long-running job with the real claude
// CLI (subscription usage), then types free text into /admin/chat in headless Chrome over the DevTools protocol. Each
// free-text turn is one real `claude -p` call, so replies are asserted on structure only (author, non-empty, project id,
// Vietnamese diacritics, job counts), never on wording. Needs the dashboard build (npm run build) and a real claude login.
//
// Knobs (env):
//   CHROME_BIN=/usr/bin/google-chrome        browser binary
//   E2E_TIMEOUT_PROMPT=...                   prompt of the long-running job (edits the tree, then sleeps past the timeout)
//   E2E_ORCHESTRATOR_DAILY_TURNS=1           ORCHESTRATOR_DAILY_TURNS of the second instance (E2E-2 cap scenario)
//   E2E_ARTIFACTS=<dir>                      where failure screenshots are written (default: a temp dir, kept)
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the orchestrator lane in headless Chrome with the real claude CLI';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const TIMEOUT_PROMPT = process.env.E2E_TIMEOUT_PROMPT
  || 'Create the file e2e-timeout.txt with the text x, then run the shell command "sleep 600".';
const CAP_TURNS = Number(process.env.E2E_ORCHESTRATOR_DAILY_TURNS || 1);
const API_KEY = 'e2e-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
const LIMIT_REPLY = 'daily assistant limit reached; slash commands still work'; // src/orchestrator.js LIMIT_REPLY
const TURN_QUESTION = 'Dự án nào đang chạy?'; // "Which projects are running right now?"
// A hyphenated id: the prompt tells the model to copy ids exactly and in full; the reply must contain the whole id
// (an earlier run shortened it to "orch-lane"; the instructions were tightened in task 007 and the run is repeated).
const PROJECT = 'orch-lane-running';
const DIACRITIC = /[ăâđêôơưàáạảãầấậẩẫằắặẳẵèéẹẻẽềếệểễìíịỉĩòóọỏõồốộổỗờớợởỡùúụủũừứựửữỳýỵỷỹ]/i;
const TEST_TIMEOUT = 420000;
const TURN_TIMEOUT = 240000; // ORCHESTRATOR_TIMEOUT_SECONDS defaults to 120; allow for the queue and a slow CLI

let tmp = '';
let artifacts = '';
let roots = '';
const services = [];
let chrome = null;
let cdp = null;
let page = null;
let base = '';
let log = '';
let instanceB = null; // { origin, log } of the second instance (daily cap)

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

/** All chat messages of the web conversation, in id order (admin API). */
async function chatMessages(origin) {
  const res = await api(origin, 'GET', '/admin/api/chat/messages?conversation=web&after=0&limit=200');
  assert.equal(res.status, 200, `GET chat messages failed: ${res.status}`);
  return res.body.messages;
}

/** All jobs (admin API). */
async function allJobs(origin) {
  return (await api(origin, 'GET', '/admin/api/jobs')).body.jobs ?? [];
}

function git(cwd, ...args) {
  execFileSync('git', ['-C', cwd, '-c', 'user.email=e2e@example.invalid', '-c', 'user.name=e2e', ...args], { stdio: 'ignore' });
}

/** A clean git folder under the roots (in-place projects need one). */
function makeProject(name) {
  const dir = path.join(roots, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'README.md'), `${name}\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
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
  services.push(proc);
  const out = { log: '' };
  proc.stdout.setEncoding('utf8').on('data', (c) => { out.log += c; });
  proc.stderr.setEncoding('utf8').on('data', (c) => { out.log += c; });
  const m = await until(() => /Listening on :(\d+)/.exec(out.log), { timeout: 30000, what: `${name} to listen` }).catch((err) => {
    throw new Error(`${err.message}\n${out.log}`);
  });
  out.origin = `http://127.0.0.1:${m[1]}`;
  await until(async () => (await api(out.origin, 'GET', '/admin/api/summary')).status === 200, { timeout: 30000, what: `${name} admin API` });
  return out;
}

/** Submits a job as a caller would (x-api-key) and returns its id. */
async function submitJob(origin, repoId, prompt) {
  const run = await fetch(`${origin}/${repoId}/run-agent`, {
    method: 'POST',
    headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt }),
  });
  assert.ok(run.ok, `run-agent on ${repoId} failed: ${run.status}`);
  return (await run.json()).id;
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

async function newPage(origin) {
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
    origin,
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

/** Opens the chat page in a fresh tab; resolves when the composer and the history are there. */
async function openChat(origin) {
  page = await newPage(origin);
  await page.goto(`${origin}/admin/chat`);
  await until(() => page.eval(`document.querySelector('[data-testid="chat-input"]') !== null`), { what: 'chat composer' });
  await until(() => page.eval(`document.querySelector('[data-testid="chat-loading"]') === null`), { what: 'chat history to load' });
  return page;
}

/** Types into the composer with real key events, then sends with Enter. */
async function sendChat(p, value) {
  // Enter is ignored while the previous send is in flight, and its reply can show before that send returns.
  await until(() => p.eval(`document.querySelector('[data-testid="chat-send"]:not(.ant-btn-loading)') !== null`), { what: 'composer idle' });
  await until(() => p.eval(`(() => { const el = document.querySelector('[data-testid="chat-input"]'); if (!el) return false; el.focus(); return true; })()`),
    { what: 'chat composer focus' });
  await p.send('Input.insertText', { text: value });
  await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
}

/** Waits until the composer accepts the next message: the previous POST returned 202 and the input cleared. */
function composerReady(p) {
  return until(() => p.eval(`(() => {
    const el = document.querySelector('[data-testid="chat-input"]');
    const btn = document.querySelector('[data-testid="chat-send"]');
    return !!el && el.value === '' && !!btn && !btn.classList.contains('ant-btn-loading');
  })()`), { timeout: 30000, what: 'the composer to accept the next message' });
}

/** innerText of every message with the given role (user / assistant / system). */
async function messagesOf(p, role) {
  return p.eval(`[...document.querySelectorAll('[data-testid="chat-message-${role}"]')].map((e) => e.innerText)`);
}

/** The first message of `origin`'s web conversation that is a user message with exactly this text (its id). */
async function userMessageId(origin, text) {
  const msg = await until(async () => (await chatMessages(origin)).filter((m) => m.role === 'user' && m.text === text).pop(),
    { what: `user message "${text}" to be stored` });
  return msg.id;
}

/** Waits for a stored assistant/system reply by the orchestrator, after the user message `afterId`. */
function orchestratorReplyAfter(origin, afterId, { role = 'assistant', timeout = TURN_TIMEOUT } = {}) {
  return until(async () => (await chatMessages(origin)).find((m) => m.id > afterId && m.author === 'orchestrator' && m.role === role),
    { timeout, what: `orchestrator ${role} reply after message ${afterId}` });
}

// ---- suite --------------------------------------------------------------------------------------------------------

describe('orchestrator lane (task 007) against the real claude CLI', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-orch-lane-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-orch-lane-shots-'));
    fs.mkdirSync(artifacts, { recursive: true });
    roots = path.join(tmp, 'roots');
    fs.mkdirSync(roots, { recursive: true });
    // Instance A: default orchestrator cap. JOB_TIMEOUT_SECONDS bounds the long-running job if the service is killed.
    const a = await startService('instance-a', { JOB_TIMEOUT_SECONDS: '600' });
    base = a.origin;
    log = a.log;
    await launchChrome();
  });

  after(async () => {
    if (chrome && chrome.exitCode === null) {
      await new Promise((r) => { chrome.once('exit', r); chrome.kill('SIGTERM'); setTimeout(r, 10_000); });
    }
    for (const s of services) if (s.exitCode === null) s.kill('SIGTERM');
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  test('E2E-1 / AC2, AC3, AC5: a free-text question while job P runs gets an orchestrator reply naming P, and starts no job',
    { timeout: TEST_TIMEOUT }, withShot('E2E-1', async () => {
      const make = await api(base, 'POST', '/admin/api/repos', { id: PROJECT, sourcePath: makeProject(PROJECT), projectType: 'dev' });
      assert.ok(make.status === 200 || make.status === 201, `create ${PROJECT} failed: ${make.status} ${JSON.stringify(make.body)}`);

      const jobId = await submitJob(base, PROJECT, TIMEOUT_PROMPT);
      await until(async () => (await api(base, 'GET', `/admin/api/jobs/${jobId}`)).body?.status === 'running',
        { timeout: 120000, what: `job ${jobId} on ${PROJECT} to be running` });
      const jobsBefore = (await allJobs(base)).length;

      const p = await openChat(base);
      await sendChat(p, TURN_QUESTION);
      // AC4: while the turn is pending the UI shows "Assistant is thinking…".
      await until(() => p.eval(`document.querySelector('[data-testid="chat-thinking"]')?.textContent ?? null`).then((t) => t === 'Assistant is thinking…'),
        { timeout: 30000, what: 'the "Assistant is thinking…" indicator' });

      const userId = await userMessageId(base, TURN_QUESTION);
      const reply = await orchestratorReplyAfter(base, userId);
      assert.ok(reply.text && reply.text.trim().length > 0, 'the reply is non-empty');
      assert.equal(reply.role, 'assistant');
      assert.equal(reply.author, 'orchestrator');
      assert.ok(reply.text.includes(PROJECT), `the reply names the running project ${PROJECT}: ${reply.text}`);
      assert.match(reply.text.normalize('NFC'), DIACRITIC, 'the reply is in Vietnamese (at least one diacritic)');

      await until(() => messagesOf(p, 'assistant').then((list) => list.some((t) => t.includes(PROJECT))),
        { timeout: 30000, what: 'the orchestrator reply rendered in the chat' });
      await until(async () => (await chatMessages(base)).find((m) => m.id === userId)?.meta?.pending === false,
        { timeout: 30000, what: 'the user message pending flag to clear' });

      assert.equal((await allJobs(base)).length, jobsBefore, 'the question starts no job');
      assert.equal((await chatMessages(base)).some((m) => m.author === 'orchestrator' && m.role === 'system' && m.text.startsWith('assistant unavailable')),
        false, 'no "assistant unavailable" reply');
    }));

  test('AC4 (gap): two free-text questions sent back to back are answered one after the other, in order',
    { timeout: TEST_TIMEOUT }, withShot('AC4-fifo', async () => {
      const p = await openChat(base);
      const q1 = 'Trả lời ngắn gọn: câu hỏi thứ nhất';
      const q2 = 'Trả lời ngắn gọn: câu hỏi thứ hai';
      await sendChat(p, q1);
      await composerReady(p); // the composer ignores a second send while the first one is in flight
      await sendChat(p, q2);
      const id1 = await userMessageId(base, q1);
      const id2 = await userMessageId(base, q2);
      // One turn at a time: the reply to q2 is the first orchestrator reply after the reply to q1.
      const r1 = await orchestratorReplyAfter(base, id1);
      const r2 = await orchestratorReplyAfter(base, r1.id);
      assert.ok(r1.id > id1, 'the first reply follows the first question');
      assert.ok(r2.id > id2, 'the second reply follows the second question');
      assert.ok(r1.id < r2.id, `replies keep the lane order: ${r1.id} then ${r2.id}`);
    }));

  test('AC6 / E2E-2: after the daily cap is used, free text gets the limit reply and /status still works',
    { timeout: TEST_TIMEOUT }, withShot('E2E-2', async () => {
      instanceB = await startService('instance-b', { ORCHESTRATOR_DAILY_TURNS: String(CAP_TURNS) });
      const origin = instanceB.origin;
      const p = await openChat(origin);

      // Spend the cap: each of these is one real turn.
      for (let i = 1; i <= CAP_TURNS; i += 1) {
        const q = `Câu hỏi số ${i}`;
        await sendChat(p, q);
        const id = await userMessageId(origin, q);
        const reply = await orchestratorReplyAfter(origin, id);
        assert.ok(reply.text.trim().length > 0, `turn ${i} reply is non-empty`);
      }

      // Over the cap: no process is spawned; the reply is the fixed limit line from the orchestrator.
      const over = 'Câu hỏi vượt giới hạn';
      await composerReady(p);
      await sendChat(p, over);
      const overId = await userMessageId(origin, over);
      const limit = await orchestratorReplyAfter(origin, overId, { role: 'system', timeout: 30000 });
      assert.equal(limit.text, LIMIT_REPLY);
      assert.ok(!(await chatMessages(origin)).some((m) => m.id > overId && m.role === 'assistant' && m.author === 'orchestrator'),
        'no assistant reply after the limit message');

      // Slash commands still work, and the digest reports no turns left.
      await composerReady(p);
      await sendChat(p, '/status');
      const statusId = await userMessageId(origin, '/status');
      const status = await until(async () => (await chatMessages(origin)).find((m) => m.id > statusId && m.author === 'commands'),
        { timeout: 30000, what: '/status reply' });
      assert.match(status.text, new RegExp(`orchestrator turns left 0`), '/status reports orchestrator turns left 0');
    }));

  test('AC5 (gap): an assistant failure posts "assistant unavailable (<reason>)" and recovery after restart',
    { skip: 'needs an injected claude failure or a service kill mid-turn; unit tests in test/orchestrator.test.js cover the timeout, failure and startup-recovery paths' }, () => {});

  test('AC2 (gap): the exact claude argv, cwd and stripped env are not observable from the browser',
    { skip: 'covered by unit tests in test/orchestrator.test.js (args, cwd, stdin, env); the browser only sees the reply' }, () => {});

  test('AC6 (gap): the cap counter resets at the UTC day boundary',
    { skip: 'needs a clock change to cross UTC midnight; unit tests cover the per-UTC-day counter' }, () => {});
});
