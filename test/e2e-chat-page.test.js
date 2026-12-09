// Browser E2E for the chat page in the dashboard (orchestrator-chat task 002, E2E-1..3 plus gaps).
// Opt-in: E2E=1 node --test test/e2e-chat-page.test.js
//
// How it runs: starts service instances (child processes, temp DB/JOBS/WORKSPACE folders, never the project .env or DB)
// on ephemeral ports, then drives /admin/chat in headless Chrome over the DevTools protocol. No claude CLI run and no
// network: the chat core answers with the task-001 limit reply. Needs the dashboard build (npm run build).
//
// Knobs (env):
//   CHROME_BIN=/usr/bin/google-chrome        browser binary
//   E2E_ARTIFACTS=<dir>                      where failure screenshots are written (default: a temp dir, kept)
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the chat page in headless Chrome';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const API_KEY = 'e2e-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
// The instances run with ORCHESTRATOR_DAILY_TURNS=0, so free text gets this fixed reply and no claude process starts.
const LIMIT_REPLY = 'daily assistant limit reached; slash commands still work'; // src/orchestrator.js LIMIT_REPLY
const EMPTY_HINT = 'Type /help for commands';
const MAX_BYTES = 8 * 1024;
const SCROLL_SLACK = 48; // src/lib/chat.ts isNearBottom default

let tmp = '';
let artifacts = '';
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

async function postChat(origin, text) {
  const r = await api(origin, 'POST', '/admin/api/chat/messages', { text });
  assert.equal(r.status, 202, `POST chat message should be 202, got ${r.status}`);
  return r.body.id;
}

/** Starts one service instance (temp folders, never the project .env or DB) and waits until it answers. */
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
    PORT: '0',
    ORCHESTRATOR_DAILY_TURNS: '0',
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

/** Opens the chat page in a fresh tab; resolves when the composer is there. */
async function openChat(origin) {
  const p = await newPage();
  await p.goto(`${origin}/admin/chat`);
  await until(() => p.eval(`document.querySelector('[data-testid="chat-input"]') !== null`), { what: 'chat composer' });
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

/** Presses a key with CDP key events. Enter sends unless shift is held; Shift+Enter inserts a newline. */
async function pressEnter(p, { shift = false } = {}) {
  const modifiers = shift ? 8 : 0;
  await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers, text: '\r' });
  await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers });
}

/** innerText of every message with the given role (user / assistant / system). */
async function messagesOf(p, role) {
  return p.eval(`[...document.querySelectorAll('[data-testid="chat-message-${role}"]')].map((e) => e.innerText)`);
}

/** Waits until the first history load has finished (the loading spinner is gone). */
async function loaded(p) {
  await until(() => p.eval(`document.querySelector('[data-testid="chat-loading"]') === null`), { what: 'chat history to load' });
}

async function composerValue(p) {
  return p.eval(`document.querySelector('[data-testid="chat-input"]').value`);
}

async function sendDisabled(p) {
  return p.eval(`document.querySelector('[data-testid="chat-send"]').disabled`);
}

// ---- suite --------------------------------------------------------------------------------------------------------

describe('chat page in headless Chrome (orchestrator-chat 002)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-chat-page-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-chat-page-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
    base = await startService('instance-chat');
    emptyBase = await startService('instance-empty');
    await launchChrome();
  });

  after(() => {
    try { cdp?.ws.close(); } catch { /* ignore */ }
    chrome?.kill();
    for (const s of services) s.proc.kill('SIGTERM');
    console.log(`E2E artifacts: ${artifacts}`);
  });

  test('E2E-3 / AC5: an empty conversation shows the "Type /help for commands" hint',
    { timeout: 60000 }, withShot('E2E-3', async () => {
      const p = await openChat(emptyBase);
      const hint = await until(() => p.eval(`(() => { const e = document.querySelector('[data-testid="chat-empty"]'); return e ? e.textContent.trim() : null; })()`),
        { what: 'empty-state hint' });
      assert.equal(hint, EMPTY_HINT);
      assert.equal((await messagesOf(p, 'user')).length, 0, 'no user message in an empty chat');
    }));

  test('AC1: the Chat nav entry opens /admin/chat, and the deep link loads the page directly',
    { timeout: 60000 }, withShot('AC1', async () => {
      const p = await newPage();
      await p.goto(`${base}/admin/`);
      await until(() => p.eval(`[...document.querySelectorAll('a')].some((a) => a.getAttribute('href') && a.getAttribute('href').endsWith('/chat') && a.textContent.trim() === 'Chat')`),
        { what: 'Chat nav entry' });
      await p.eval(`(() => { const a = [...document.querySelectorAll('a')].find((x) => x.getAttribute('href') && x.getAttribute('href').endsWith('/chat') && x.textContent.trim() === 'Chat'); a.click(); })()`);
      await until(() => p.eval(`location.pathname === '/admin/chat' && document.querySelector('[data-testid="chat-input"]') !== null`),
        { what: 'navigation to /admin/chat' });

      const deep = await openChat(base);
      assert.match(await deep.eval('location.pathname'), /\/admin\/chat$/);
      assert.ok(await deep.eval(`document.body.innerText.includes('Chat')`), 'the Chat page heading is shown on a deep link');
    }));

  test('E2E-1 / AC1, AC2, AC3: typing /status and pressing Enter shows the message and the reply without a reload',
    { timeout: 60000 }, withShot('E2E-1', async () => {
      const p = await openChat(base);
      await p.eval(`window.__sameDocument = 'yes'`);
      const before = (await messagesOf(p, 'assistant')).length;
      await typeInChat(p, '/status');
      await pressEnter(p);

      const user = await until(async () => (await messagesOf(p, 'user')).find((t) => t.includes('/status')), { what: 'user message to appear' });
      assert.match(user, /admin/, 'user message shows its author');
      const reply = await until(async () => { const a = await messagesOf(p, 'assistant'); return a.length > before ? a.at(-1) : undefined; }, { what: 'command reply to follow' });
      assert.match(reply, /running \d+ \| queued \d+/, '/status gets a digest reply from the command handler');
      assert.ok(!reply.includes(LIMIT_REPLY), 'the reply is not the free-text reply');
      assert.equal(await composerValue(p), '', 'the composer clears after the 202');
      assert.equal(await p.eval('window.__sameDocument'), 'yes', 'the page was not reloaded');
    }));

  test('AC2: message text is rendered as plain text, never as HTML, with a time', { timeout: 60000 }, withShot('AC2-plain', async () => {
    const p = await openChat(base);
    const payload = '<img src=x onerror="window.__xss = 1">plain <i>text</i>';
    await typeInChat(p, payload);
    await pressEnter(p);
    const shown = await until(async () => (await messagesOf(p, 'user')).find((t) => t.includes('<img src=x')), { what: 'payload to appear as text' });
    assert.ok(shown.includes(payload), 'the literal markup is shown as text');
    assert.equal(await p.eval(`document.querySelectorAll('[data-testid="chat-messages"] img').length`), 0, 'no <img> element is created');
    assert.equal(await p.eval('window.__xss'), undefined, 'the onerror handler never runs');
    assert.equal(await p.eval(`document.querySelectorAll('[data-testid="chat-message-user"] time[datetime]').length > 0`), true, 'each message shows a time');
  }));

  test('AC3: Shift+Enter inserts a newline and does not send', { timeout: 60000 }, withShot('AC3-shift-enter', async () => {
    const p = await openChat(base);
    await loaded(p);
    const before = (await messagesOf(p, 'user')).length;
    await typeInChat(p, 'line one');
    await pressEnter(p, { shift: true });
    await typeInChat(p, 'line two');
    assert.equal(await composerValue(p), 'line one\nline two', 'the composer holds two lines');
    assert.equal((await messagesOf(p, 'user')).length, before, 'Shift+Enter did not send a message');
    // Plain Enter still sends the two-line message.
    await pressEnter(p);
    await until(async () => (await messagesOf(p, 'user')).length === before + 1, { what: 'the two-line message to be sent' });
  }));

  test('E2E-2 / AC3: text over 8 kB disables Send with a size warning, and shorter text re-enables it',
    { timeout: 60000 }, withShot('E2E-2', async () => {
      const p = await openChat(base);
      await typeInChat(p, 'x'.repeat(MAX_BYTES + 1));
      await until(() => sendDisabled(p), { what: 'Send to be disabled' });
      const counter = await p.eval(`document.querySelector('[data-testid="chat-counter"]').textContent`);
      assert.match(counter, /too long to send/, 'the counter shows the size warning');
      assert.equal(await p.eval(`document.querySelector('[data-testid="chat-counter"]').getAttribute('role')`), 'alert');

      // Exactly 8 kB is allowed (boundary).
      await p.eval(`(() => { const t = document.querySelector('[data-testid="chat-input"]'); t.focus(); t.select(); })()`);
      await p.send('Input.insertText', { text: 'x'.repeat(MAX_BYTES) });
      await until(() => p.eval(`!document.querySelector('[data-testid="chat-send"]').disabled`), { what: 'Send enabled at exactly 8 kB' });

      await p.eval(`(() => { const t = document.querySelector('[data-testid="chat-input"]'); t.focus(); t.select(); })()`);
      await p.send('Input.insertText', { text: 'short' });
      await until(() => p.eval(`!document.querySelector('[data-testid="chat-send"]').disabled`), { what: 'Send enabled for short text' });
    }));

  test('AC3: a failed send shows the error inline and keeps the typed text', { timeout: 60000 }, withShot('AC3-error', async () => {
    const p = await openChat(base);
    // Fail the next POST to the chat API once, as the server would answer an error. The page code is unchanged.
    await p.eval(`window.fetch = ((orig) => (input, init) => {
      if (!window.__failedOnce && String(input).includes('/chat/messages') && init && init.method === 'POST') {
        window.__failedOnce = true;
        return Promise.resolve(new Response(JSON.stringify({ error: 'Injected failure' }), { status: 500, headers: { 'content-type': 'application/json' } }));
      }
      return orig(input, init);
    })(window.fetch)`);
    await loaded(p);
    const before = (await messagesOf(p, 'user')).length;
    await typeInChat(p, 'keep me');
    await pressEnter(p);
    const err = await until(() => p.eval(`(() => { const e = document.querySelector('[data-testid="chat-error"]'); return e ? e.textContent : null; })()`),
      { what: 'inline error' });
    assert.match(err, /Injected failure/, 'the server error is shown inline');
    assert.equal(await composerValue(p), 'keep me', 'the text is kept after a failed send');
    assert.equal((await messagesOf(p, 'user')).length, before, 'no user message was stored by the failed send');
  }));

  test('AC4 (gap): replies arrive by polling and are not duplicated', { timeout: 60000 }, withShot('AC4-dedupe', async () => {
    const p = await openChat(base);
    await loaded(p);
    const token = `ping-${Date.now()}`;
    const sysBefore = (await messagesOf(p, 'system')).length;
    await typeInChat(p, token);
    await pressEnter(p);
    await until(async () => (await messagesOf(p, 'system')).length > sysBefore, { what: 'reply to arrive' });
    // Wait for two more poll requests after the reply, then check nothing was appended twice.
    const polls = () => p.eval(`performance.getEntriesByType('resource').filter((e) => e.name.includes('/chat/messages')).length`);
    const base0 = await polls();
    await until(async () => (await polls()) >= base0 + 2, { timeout: 20000, what: 'two more poll requests' });
    const sys = await messagesOf(p, 'system');
    const usr = await messagesOf(p, 'user');
    assert.equal(sys.length, sysBefore + 1, 'exactly one reply was added, none duplicated by polling');
    assert.ok(sys.at(-1).endsWith(LIMIT_REPLY), 'the new reply is the limit reply');
    assert.equal(usr.filter((t) => t.includes(token)).length, 1, 'the user message is shown once');
  }));

  test('AC2 (gap): the list follows new messages only while the reader is at the bottom', { timeout: 120000 }, withShot('AC2-scroll', async () => {
    const origin = await startService('instance-scroll');
    for (let i = 0; i < 30; i++) await postChat(origin, `history ${i}`); // 60 messages with their limit replies
    const p = await openChat(origin);
    const box = '[data-testid="chat-messages"]';
    const dist = () => p.eval(`(() => { const b = document.querySelector('${box}'); return b.scrollHeight - b.scrollTop - b.clientHeight; })()`);
    await until(async () => (await messagesOf(p, 'system')).length === 30, { timeout: 30000, what: 'history to load' });
    await until(async () => (await dist()) <= SCROLL_SLACK, { what: 'list to start at the bottom' });

    // Reader scrolls up: a new message must not move the view.
    await p.eval(`(() => { const b = document.querySelector('${box}'); b.scrollTop = 0; })()`);
    await postChat(origin, 'arrives while scrolled up');
    await until(async () => (await messagesOf(p, 'user')).some((t) => t.includes('arrives while scrolled up')), { timeout: 20000, what: 'new message to be polled' });
    assert.ok((await p.eval(`document.querySelector('${box}').scrollTop`)) < 100, 'the view stays where the reader scrolled');

    // Reader is back at the bottom: a new message is followed.
    await p.eval(`(() => { const b = document.querySelector('${box}'); b.scrollTop = b.scrollHeight; })()`);
    await postChat(origin, 'arrives at the bottom');
    await until(async () => (await messagesOf(p, 'user')).some((t) => t.includes('arrives at the bottom')), { timeout: 20000, what: 'second new message to be polled' });
    await until(async () => (await dist()) <= SCROLL_SLACK, { what: 'view to follow the new message' });
  }));
});
