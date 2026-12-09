// Browser E2E for the read-only slash commands in the orchestrator chat (orchestrator-chat task 003, E2E-1..3 plus gaps).
// Opt-in: E2E=1 node --test test/e2e-read-only-slash-commands.test.js
//
// How it runs: starts service instances (child processes, temp DB/JOBS/WORKSPACE folders, never the project .env or DB)
// on ephemeral ports with two in-place projects (git folders under a temp EXISTING_SOURCE_ROOTS). The commands are typed
// into /admin/chat in headless Chrome over the DevTools protocol and the replies are read from the page.
// To get an open request for /stuck, one job is run through the API with CLAUDE_BIN pointed at test-support/fake-claude.js
// (prompt directive [[fake:needs_input]]). The commands themselves never spawn claude (the handler has no runner).
// Needs the dashboard build (npm run build).
//
// Knobs (env):
//   CHROME_BIN=/usr/bin/google-chrome        browser binary
//   E2E_ARTIFACTS=<dir>                      where failure screenshots are written (default: a temp dir, kept)
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the slash commands in headless Chrome';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const FAKE_CLAUDE = path.join(ROOT, 'test-support', 'fake-claude.js');
const API_KEY = 'e2e-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
const PROJ_IDLE = 'chat-idle';
const PROJ_ASKED = 'chat-asked';
const JOB_WAIT_MS = 60000;

let tmp = '';
let roots = '';
let artifacts = '';
const services = [];
let chrome = null;
let cdp = null;
let page = null;
let current = null; // the chat tab the last test opened
let base = '';   // instance with an open request on PROJ_ASKED
let quiet = '';  // instance with no open request and nothing running
let askedRequest = null; // the open request on PROJ_ASKED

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

/** Runs a job that asks the user a question (fake claude, NEEDS_INPUT) and waits until its input request is stored. */
async function askJob(origin, repoId, prompt) {
  const run = await fetch(`${origin}/${repoId}/run-agent`, {
    method: 'POST',
    headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt }),
  });
  assert.ok(run.ok, `run-agent on ${repoId} failed: ${run.status}`);
  const { id } = await run.json();
  return until(async () => {
    const j = (await api(origin, 'GET', `/admin/api/jobs/${id}`)).body;
    return ['succeeded', 'failed', 'timeout'].includes(j?.status) && j.input_request ? j.input_request : null;
  }, { timeout: JOB_WAIT_MS, what: `job ${id} on ${repoId} to ask a question` });
}

/** Starts one service instance (temp folders, never the project .env or DB) and waits until it answers. */
async function startService(name, { withFakeClaude = false } = {}) {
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
  };
  if (withFakeClaude) env.CLAUDE_BIN = FAKE_CLAUDE;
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

/** Wraps a test body: on failure, saves a screenshot of the last chat page and adds its path to the error. */
function withShot(name, fn) {
  return async () => {
    try {
      await fn();
    } catch (err) {
      const file = path.join(artifacts, `${name.replace(/[^a-z0-9]+/gi, '-').slice(0, 80)}.png`);
      try {
        const target = current ?? page;
        if (target) {
          const { data } = await target.send('Page.captureScreenshot', { format: 'png' });
          fs.writeFileSync(file, Buffer.from(data, 'base64'));
          err.message += `\nScreenshot: ${file}`;
        }
      } catch { /* no screenshot */ }
      throw err;
    }
  };
}

/** Opens the chat page in a fresh tab; resolves when the composer is there and the history has loaded. */
async function openChat(origin) {
  const p = await newPage();
  await p.goto(`${origin}/admin/chat`);
  await until(() => p.eval(`document.querySelector('[data-testid="chat-input"]') !== null`), { what: 'chat composer' });
  await until(() => p.eval(`document.querySelector('[data-testid="chat-loading"]') === null`), { what: 'chat history to load' });
  current = p;
  return p;
}

/** Types into the composer with real key events, so React sees the change. */
async function typeInChat(p, value) {
  // Enter is ignored while the previous send is in flight, and its reply can show before that send returns.
  await until(() => p.eval(`document.querySelector('[data-testid="chat-send"]:not(.ant-btn-loading)') !== null`), { what: 'composer idle' });
  await until(() => p.eval(`(() => { const el = document.querySelector('[data-testid="chat-input"]'); if (!el) return false; el.focus(); return true; })()`),
    { what: 'chat composer focus' });
  await p.send('Input.insertText', { text: value });
}

/** Presses Enter with CDP key events, which sends the composer text. */
async function pressEnter(p) {
  await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
}

/** innerText of every message with the given role (user / assistant / system). */
async function messagesOf(p, role) {
  return p.eval(`[...document.querySelectorAll('[data-testid="chat-message-${role}"]')].map((e) => e.innerText)`);
}

/**
 * Body text of every reply on the page (assistant and system messages, in order). The bubble shows a header line
 * ("author · time") above the body, so the body is everything after the first line.
 */
async function repliesOf(p) {
  return p.eval(`[...document.querySelectorAll('[data-testid^="chat-message-"]')]
    .filter((e) => e.getAttribute('data-testid') !== 'chat-message-user')
    .map((e) => e.innerText.split('\\n').slice(1).join('\\n').trim())`);
}

/**
 * Types a command, sends it, and resolves with the body of the reply it produces (the reply is the next non-user
 * message after the ones already on the page, so earlier history does not matter).
 */
async function ask(p, text) {
  const before = (await repliesOf(p)).length;
  await typeInChat(p, text);
  await pressEnter(p);
  await until(async () => (await repliesOf(p)).length > before, { what: `reply to "${text}"` });
  const replies = await repliesOf(p);
  return replies[replies.length - 1];
}

// ---- suite --------------------------------------------------------------------------------------------------------

describe('read-only slash commands in headless Chrome (orchestrator-chat 003)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-slash-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-slash-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
    roots = path.join(tmp, 'roots');
    fs.mkdirSync(roots);
    const idleDir = makeProject(PROJ_IDLE);
    const askedDir = makeProject(PROJ_ASKED);
    base = await startService('instance-asked', { withFakeClaude: true });
    quiet = await startService('instance-quiet');
    await createInPlace(base, PROJ_IDLE, idleDir);
    await createInPlace(base, PROJ_ASKED, askedDir);
    await createInPlace(quiet, PROJ_IDLE, idleDir);
    // The open request that /stuck must show: the fake claude asks a question and the job waits for an answer.
    askedRequest = await askJob(base, PROJ_ASKED, 'please check [[fake:needs_input]]');
    await launchChrome();
    page = await newPage();
  });

  after(() => {
    try { cdp?.ws.close(); } catch { /* ignore */ }
    chrome?.kill();
    for (const s of services) s.proc.kill('SIGTERM');
    console.log(`E2E artifacts: ${artifacts}`);
  });

  test('E2E-1 / AC1: typing /status shows the digest of every project',
    { timeout: 90000 }, withShot('E2E-1', async () => {
      const p = await openChat(base);
      const reply = await ask(p, '/status');
      assert.match(reply, /running 0 \| queued 0 \| cost today/, 'the digest header is shown');
      assert.ok(reply.includes(PROJ_IDLE), `the idle project is listed: ${reply}`);
      assert.ok(reply.includes(PROJ_ASKED), `the project with the open request is listed: ${reply}`);
      assert.ok(reply.includes('needs answer'), 'the open request is shown on its project line');
    }));

  test('E2E-2 / AC3: typing /stuck shows the project waiting for an answer, its request code and question',
    { timeout: 90000 }, withShot('E2E-2', async () => {
      const p = await openChat(base);
      const req = askedRequest;
      const reply = await ask(p, '/stuck');
      assert.ok(reply.includes(req.code), `the request code ${req.code} is shown: ${reply}`);
      assert.ok(reply.includes(PROJ_ASKED), 'the project is named');
      assert.ok(reply.includes(req.question), 'the question is shown');
      assert.ok(!reply.includes('no project needs an answer'), 'the empty message is not shown');
    }));

  test('E2E-3 / AC5: typing /foo replies "unknown command, see /help"',
    { timeout: 90000 }, withShot('E2E-3', async () => {
      const p = await openChat(base);
      const reply = await ask(p, '/foo');
      assert.equal(reply.trim(), 'unknown command, see /help');
    }));

  test('AC2 (gap): /running on an idle instance replies "nothing is running"',
    { timeout: 90000 }, withShot('AC2-running', async () => {
      const p = await openChat(quiet);
      assert.equal((await ask(p, '/running')).trim(), 'nothing is running');
    }));

  test('AC3 (gap): /stuck on an instance with no open request replies "no project needs an answer"',
    { timeout: 90000 }, withShot('AC3-none', async () => {
      const p = await openChat(quiet);
      assert.equal((await ask(p, '/stuck')).trim(), 'no project needs an answer');
    }));

  test('AC1 (gap): /status <project> shows only that project; an unknown project replies "unknown project <id>; try /status"',
    { timeout: 90000 }, withShot('AC1-project', async () => {
      const p = await openChat(base);
      const one = await ask(p, `/status ${PROJ_ASKED}`);
      assert.ok(one.includes(PROJ_ASKED), 'the named project is shown');
      assert.ok(!one.includes(PROJ_IDLE), 'the other project is not shown');
      assert.equal((await ask(p, '/status no-such-project')).trim(), 'unknown project no-such-project; try /status');
    }));

  test('AC4 (gap): /help lists every command with a one-line description',
    { timeout: 90000 }, withShot('AC4-help', async () => {
      const p = await openChat(base);
      const help = await ask(p, '/help');
      for (const name of ['/status', '/running', '/stuck', '/answer', '/abandon', '/run', '/help']) {
        assert.ok(help.includes(name), `/help lists ${name}`);
      }
    }));

  test('AC5 (gap): command names are case-insensitive',
    { timeout: 90000 }, withShot('AC5-case', async () => {
      const p = await openChat(base);
      const reply = await ask(p, '/STUCK');
      assert.ok(reply.includes(askedRequest.code), 'an upper-case /STUCK is answered like /stuck');
    }));

  test('AC6 (gap): free text is not taken by a command; it goes to the assistant (fake claude)',
    { timeout: 90000 }, withShot('AC6-free-text', async () => {
      const p = await openChat(base);
      assert.equal((await ask(p, 'how is the project doing?')).trim(), 'fake reply: [user (admin)] how is the project doing?');
    }));
});
