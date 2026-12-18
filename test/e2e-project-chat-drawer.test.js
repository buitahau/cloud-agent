// Browser E2E for the project chat drawer on the repo page (orchestrator-chat task 010, E2E-1..4 plus gaps AC4/AC5/AC6).
// Opt-in: E2E=1 node --test test/e2e-project-chat-drawer.test.js
//
// How it runs: starts one service instance (child process, temp DB/JOBS/WORKSPACE folders, never the project .env or DB)
// on an ephemeral port with EXISTING_SOURCE_ROOTS=<temp folder>. Every test creates its own in-place projects through the
// admin API. Open requests come from one job run through the API with CLAUDE_BIN pointed at test-support/fake-claude.js
// (prompt directive [[fake:needs_input]]), so no subscription run is needed. The browser is headless Chrome driven over the
// DevTools protocol. Needs the dashboard build (npm run build).
//
// Knobs (env):
//   CHROME_BIN=/usr/bin/google-chrome        browser binary
//   E2E_ARTIFACTS=<dir>                      where failure screenshots are written (default: a temp dir, kept)
//   E2E_JOB_WAIT_SECONDS=60                  max wait for the fake-claude job to finish
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the project chat drawer in headless Chrome';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const FAKE_CLAUDE = path.join(ROOT, 'test-support', 'fake-claude.js');
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 60) * 1000;
const API_KEY = 'e2e-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
// The instance runs with ORCHESTRATOR_DAILY_TURNS=0, so free text gets this fixed reply and no claude process starts.
const LIMIT_REPLY = 'daily assistant limit reached; slash commands still work'; // src/orchestrator.js LIMIT_REPLY
const EMPTY_HINT = 'Messages about {id} appear here. Plain text goes to the agent: it answers its open question or starts a new job. Repo slash commands (e.g. /implement-ticket …) work too. Use /ask <question> to ask the assistant about this project. Type /help for commands.'; // web/src/lib/chat.ts projectEmptyHint
const DISABLED_NOTE = 'Project is disabled; enable it to send messages'; // web/src/lib/chat.ts DISABLED_PROJECT_NOTE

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
async function newProject(origin, label) {
  const id = `e2e-${label}-${Date.now().toString(36)}-${++projectSeq}`;
  const dir = makeProject(id);
  const created = await api(origin, 'POST', '/admin/api/repos', { id, sourcePath: dir });
  assert.ok(created.status === 200 || created.status === 201, `create ${id} failed: ${created.status} ${JSON.stringify(created.body)}`);
  return id;
}

/** Runs a job that asks the user a question (fake claude, NEEDS_INPUT) and waits until its input request is stored. */
async function askJob(origin, repoId, prompt = '[[fake:needs_input]]') {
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

const DRAWER = '[data-testid="project-chat"]';

/** Opens the repo page in a fresh tab. Pass `{ drawer: true }` to click "Chat" (or deep-link with ?chat=1 when `deep`). */
async function openRepo(origin, id, { deep = false } = {}) {
  // Close the previous tab first: an open tab keeps its project stream (EventSource) and Chrome allows only six
  // connections per host over HTTP/1.1, so leftover tabs stall the next page's requests.
  if (page?.targetId) await cdp.send('Target.closeTarget', { targetId: page.targetId }).catch(() => {});
  const p = await newPage();
  page = p;
  await p.goto(`${origin}/admin/repos/${id}${deep ? '?chat=1' : ''}`);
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

/** Closes the drawer with its own close button and waits until it is gone. */
async function closeDrawer(p) {
  await p.eval(`document.querySelector('.ant-drawer-close').click()`);
  await until(() => p.eval(`document.querySelector('${DRAWER}') === null`), { what: 'drawer to close' });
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

/** innerText of every message with the given role (user / assistant / system) inside scope. */
async function messagesOf(p, role, scope = DRAWER) {
  return p.eval(`[...document.querySelectorAll('${scope} [data-testid="chat-message-${role}"]')].map((e) => e.innerText)`);
}

/** innerText of every message of any role inside scope, in order. */
async function allMessages(p, scope = DRAWER) {
  return p.eval(`[...document.querySelectorAll('${scope} [data-testid^="chat-message-"]')].map((e) => e.innerText)`);
}

/** Whether the red dot is shown on the Chat button. */
async function dotShown(p) {
  return p.eval(`document.querySelector('[data-testid="chat-open-dot"] .ant-badge-dot') !== null`);
}

// ---- suite --------------------------------------------------------------------------------------------------------

describe('project chat drawer on the repo page in headless Chrome (orchestrator-chat 010)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-project-chat-'));
    roots = fs.mkdtempSync(path.join(tmp, 'roots-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-project-chat-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
    base = await startService('instance-drawer');
    await launchChrome();
  });

  after(() => {
    try { cdp?.ws.close(); } catch { /* ignore */ }
    chrome?.kill();
    for (const s of services) s.proc.kill('SIGTERM');
    console.log(`E2E artifacts: ${artifacts}`);
  });

  test('E2E-1 / AC1, AC2, AC3: Chat sits right after Run, the drawer opens titled for the project, and /status shows that project only',
    { timeout: 90000 }, withShot('E2E-1', async () => {
      const alpha = await newProject(base, 'alpha');
      const beta = await newProject(base, 'beta');
      const p = await openRepo(base, alpha);

      const placement = await p.eval(`(() => {
        const run = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Run');
        const chat = document.querySelector('[data-testid="repo-chat-button"]');
        const badge = document.querySelector('[data-testid="chat-open-dot"]');
        return { runBeforeChat: !!run && !!badge && run.nextElementSibling === badge, chatEnabled: chat && !chat.disabled };
      })()`);
      assert.ok(placement.runBeforeChat, 'the Chat button is placed directly after Run');
      assert.equal(placement.chatEnabled, true, 'the Chat button is enabled for an enabled project');

      await clickChat(p);
      const title = await p.eval(`document.querySelector('.ant-drawer-title')?.textContent ?? ''`);
      assert.equal(title, `Chat — ${alpha}`, 'the drawer is titled "Chat — <repo id>"');

      const before = (await allMessages(p)).length;
      await typeIn(p, '/status');
      await pressEnter(p);
      const user = await until(async () => (await messagesOf(p, 'user')).find((t) => t.includes('/status')), { what: 'user message in the drawer' });
      assert.match(user, /admin/, 'the user message shows its author');
      const reply = await until(async () => {
        const all = await allMessages(p);
        return all.length > before + 1 ? all.at(-1) : undefined;
      }, { what: '/status reply in the drawer' });
      assert.ok(reply.includes(alpha), `the reply is about ${alpha}`);
      assert.ok(!reply.includes(beta), `the reply does not mention ${beta}`);
      assert.ok(!reply.includes(LIMIT_REPLY), 'the reply is the command reply, not the free-text reply');
      assert.equal(await p.eval(`document.querySelector('${DRAWER} [data-testid="chat-input"]').value`), '', 'the composer clears after the send');
    }));

  test('E2E-2 / AC2, AC5: a message in project A stays in A; global Chat and project B show neither it nor A',
    { timeout: 120000 }, withShot('E2E-2', async () => {
      const a = await newProject(base, 'pa');
      const b = await newProject(base, 'pb');
      const token = `only-in-a-${Date.now().toString(36)}`;

      const pa = await openRepo(base, a);
      await clickChat(pa);
      await typeIn(pa, token);
      await pressEnter(pa);
      await until(async () => (await messagesOf(pa, 'user')).some((t) => t.includes(token)), { what: 'message in project A drawer' });
      await closeDrawer(pa);

      // Global chat (web conversation) must not show project A's message.
      await pa.goto(`${base}/admin/chat`);
      await until(() => pa.eval(`document.querySelector('[data-testid="chat-input"]') !== null`), { what: 'global chat composer' });
      await loaded(pa, 'body');
      const globalHasToken = await pa.eval(`[...document.querySelectorAll('[data-testid^="chat-message-"]')].some((e) => e.innerText.includes(${JSON.stringify(token)}))`);
      assert.equal(globalHasToken, false, 'the global chat does not show the project message');

      // Project B's drawer: empty hint for B, and no message from A.
      const pb = await openRepo(base, b);
      await clickChat(pb);
      const hint = await until(() => pb.eval(`(() => { const e = document.querySelector('${DRAWER} [data-testid="chat-empty"]'); return e ? e.textContent.trim() : null; })()`),
        { what: 'empty hint in project B' });
      assert.equal(hint, EMPTY_HINT.replace('{id}', b), 'project B shows its own empty-state hint');
      assert.equal((await allMessages(pb)).some((t) => t.includes(token)), false, 'project B does not show project A\'s message');
    }));

  test('E2E-3 / AC1, AC2: a red dot shows while the project has an open request, and answering from the drawer clears it',
    { timeout: 120000 }, withShot('E2E-3', async () => {
      const c = await newProject(base, 'gamma');
      const request = await askJob(base, c);
      const p = await openRepo(base, c);
      await until(() => dotShown(p), { what: 'red dot on Chat for the open request' });

      await clickChat(p);
      // Request cards reach the project chat through a command reply that carries request_ids (/stuck). The notifier
      // posts request events only to `web` until orchestrator-chat task 011, so the drawer is asked for the card here.
      const before = (await allMessages(p)).length;
      await typeIn(p, '/stuck');
      await pressEnter(p);
      await until(async () => (await allMessages(p)).length > before + 1, { what: '/stuck reply in the drawer' });
      const option = `request-option-${request.id}-1`;
      await until(() => p.eval(`document.querySelector('[data-testid="${option}"]') !== null`), { what: 'request card option in the drawer' });
      await p.eval(`document.querySelector('[data-testid="${option}"]').click()`);

      await until(async () => !(await dotShown(p)), { timeout: 30000, what: 'red dot to disappear after the answer' });
      assert.equal(await p.eval(`document.querySelector('[data-testid="${option}"]') === null`), true, 'the option buttons are gone once the request is answered');
    }));

  test('E2E-4 / AC3: a disabled project keeps its history readable, and its composer is disabled with the note',
    { timeout: 90000 }, withShot('E2E-4', async () => {
      const d = await newProject(base, 'delta');
      const token = `history-${Date.now().toString(36)}`;
      await postMessage(base, `project:${d}`, token);
      const disabled = await api(base, 'PATCH', `/admin/api/repos/${d}`, { enabled: false });
      assert.equal(disabled.status, 200, `disable ${d} failed: ${disabled.status} ${JSON.stringify(disabled.body)}`);
      try {
        const p = await openRepo(base, d);
        const chatEnabled = await p.eval(`!document.querySelector('[data-testid="repo-chat-button"]').disabled`);
        assert.equal(chatEnabled, true, 'the Chat button stays enabled for a disabled project');
        await clickChat(p);
        await until(() => p.eval(`(() => { const e = document.querySelector('${DRAWER} [data-testid="chat-input"]'); return e && e.disabled; })()`), { what: 'composer to be disabled' });
        assert.equal(await p.eval(`document.querySelector('${DRAWER} [data-testid="chat-send"]').disabled`), true, 'Send is disabled');
        const note = await p.eval(`document.querySelector('${DRAWER} [data-testid="chat-disabled-note"]')?.textContent.trim() ?? null`);
        assert.equal(note, DISABLED_NOTE, 'the disabled note is shown');
        await until(async () => (await messagesOf(p, 'user')).some((t) => t.includes(token)), { what: 'history to be readable' });
      } finally {
        // Never leave the project disabled, even when an assertion above failed.
        await api(base, 'PATCH', `/admin/api/repos/${d}`, { enabled: true });
      }
    }));

  test('AC4 (gap): reopening the drawer shows messages that arrived while it was closed',
    { timeout: 90000 }, withShot('AC4-reopen', async () => {
      const e = await newProject(base, 'epsilon');
      const p = await openRepo(base, e);
      await clickChat(p);
      await closeDrawer(p);
      const token = `arrived-while-closed-${Date.now().toString(36)}`;
      await postMessage(base, `project:${e}`, token);
      await clickChat(p);
      await until(async () => (await messagesOf(p, 'user')).some((t) => t.includes(token)), { what: 'message that arrived while closed' });
    }));

  test('AC6 (gap): ?chat=1 opens the drawer directly, and closing it removes chat=1 from the URL',
    { timeout: 90000 }, withShot('AC6-deep-link', async () => {
      const z = await newProject(base, 'zeta');
      const p = await openRepo(base, z, { deep: true });
      await until(() => p.eval(`document.querySelector('${DRAWER}') !== null`), { what: 'drawer opened by ?chat=1' });
      await loaded(p);
      await closeDrawer(p);
      await until(() => p.eval(`!new URLSearchParams(location.search).has('chat')`), { what: 'chat=1 removed from the URL' });
      assert.match(await p.eval('location.pathname'), new RegExp(`/admin/repos/${z}$`));
    }));
});
