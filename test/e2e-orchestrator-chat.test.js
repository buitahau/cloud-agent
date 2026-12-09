// Browser-free E2E for the orchestrator chat messages API (orchestrator-chat task 001, E2E-1 plus gaps).
// Opt-in: E2E=1 node --test test/e2e-orchestrator-chat.test.js
//
// How it runs: spawns the real service (node src/index.js) on an ephemeral port with a temp DB/JOBS/WORKSPACE folder,
// never the project .env or DB, then drives it over HTTP exactly like the admin dashboard would (Basic auth,
// X-Admin-Request, JSON). No claude CLI run and no network: the chat core answers with the limit reply of task 001.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the chat API flows against the real service';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const API_KEY = 'e2e-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
// The instances run with ORCHESTRATOR_DAILY_TURNS=0, so free text gets this fixed reply and no claude process starts.
const LIMIT_REPLY = 'daily assistant limit reached; slash commands still work'; // src/orchestrator.js LIMIT_REPLY
const WAIT_MS = 15000;

let tmp = '';
let proc = null;
let log = '';
let base = '';

/** Polls fn until it returns a truthy value (auto-wait; no fixed sleep). */
async function until(fn, { timeout = WAIT_MS, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    let v = null;
    try { v = await fn(); } catch { v = null; }
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\nservice log:\n${log}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** Admin request as the dashboard sends it: Basic auth, JSON, X-Admin-Request on writes. */
function admin(method, apiPath, body, extra = {}) {
  return fetch(base + apiPath, {
    method,
    headers: { Authorization: BASIC, 'X-Admin-Request': '1', 'Content-Type': 'application/json', ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function postMessage(text) {
  return admin('POST', '/admin/api/chat/messages', { text });
}

async function listAfter(after = 0, limit = 100) {
  const res = await admin('GET', `/admin/api/chat/messages?conversation=web&after=${after}&limit=${limit}`);
  assert.equal(res.status, 200, `GET chat messages failed: ${res.status}`);
  return (await res.json()).messages;
}

describe('orchestrator chat API (task 001)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-chat-'));
    proc = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        MASTER_KEY: crypto.randomBytes(32).toString('base64'),
        API_KEY,
        ADMIN_USER,
        ADMIN_PASSWORD: ADMIN_PASS,
        DB_FILE: path.join(tmp, 'db.sqlite'),
        JOBS_FILE: path.join(tmp, 'jobs.jsonl'),
        WORKSPACE_ROOT: path.join(tmp, 'ws'),
        PORT: '0',
        ORCHESTRATOR_DAILY_TURNS: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.stdout.setEncoding('utf8').on('data', (c) => { log += c; });
    proc.stderr.setEncoding('utf8').on('data', (c) => { log += c; });
    const m = await until(() => /Listening on :(\d+)/.exec(log), { what: 'service to listen' });
    base = `http://127.0.0.1:${m[1]}`;
    await until(async () => (await admin('GET', '/admin/api/summary')).ok, { what: 'admin API to answer' });
  });

  after(() => {
    if (proc && proc.exitCode === null) proc.kill('SIGTERM');
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('E2E-1 / AC4: admin posts a chat message and polls for the system reply after its id', async () => {
    const res = await postMessage('/status');
    assert.equal(res.status, 202, `POST should be 202, got ${res.status}`);
    const { id } = await res.json();
    assert.equal(typeof id, 'number', 'POST returns {id: number}');

    // Poll for messages after the posted id: the command reply must show up.
    const reply = await until(async () => (await listAfter(id)).find((m) => m.role === 'assistant'), { what: 'command reply after the message id' });
    assert.equal(reply.author, 'commands');
    assert.equal(reply.meta.command, 'status');
    assert.notEqual(reply.text, LIMIT_REPLY, '/status is answered by the command handler, not the free-text reply');
    assert.ok(reply.id > id, 'reply id is after the user message id');
    assert.equal(reply.conversation_id, 'web');

    // The same conversation from the start: user message (author = admin) first, then the reply, in id order.
    const all = await listAfter(0);
    const userMsg = all.find((m) => m.id === id);
    assert.ok(userMsg, 'user message is listed');
    assert.equal(userMsg.role, 'user');
    assert.equal(userMsg.author, ADMIN_USER);
    assert.equal(userMsg.text, '/status');
    assert.equal(userMsg.conversation_id, 'web');
    const ids = all.map((m) => m.id);
    assert.deepEqual(ids, [...ids].sort((a, b) => a - b), 'messages come back in id order');
    assert.ok(ids.indexOf(userMsg.id) < ids.indexOf(reply.id), 'user message precedes the reply');
  });

  test('AC6 (gap): the user message is pending until the reply is stored, then meta.pending is cleared on GET', async () => {
    const { id } = await (await postMessage('hello after the limit')).json();
    const limit = await until(async () => (await listAfter(id)).find((m) => m.role === 'system'), { what: 'limit reply to free text' });
    assert.equal(limit.text, LIMIT_REPLY);
    const cleared = await until(async () => {
      const msg = (await listAfter(0)).find((m) => m.id === id);
      return msg && msg.meta && msg.meta.pending === false ? msg : null;
    }, { what: 'meta.pending to be cleared on the user message' });
    assert.equal(cleared.meta.pending, false);
  });

  test('AC3 (gap): empty text is rejected with 400 and nothing is stored', async () => {
    const before = (await listAfter(0, 200)).length;
    const res = await postMessage('');
    assert.equal(res.status, 400, `empty text should be 400, got ${res.status}`);
    assert.ok((await res.json()).error, 'error message is returned');
    assert.equal((await listAfter(0, 200)).length, before, 'no message stored for empty text');
  });

  test('AC3 (gap): text over 8 kB is rejected with 400 and nothing is stored', async () => {
    const before = (await listAfter(0, 200)).length;
    const res = await postMessage('x'.repeat(8 * 1024 + 1));
    assert.equal(res.status, 400, `oversized text should be 400, got ${res.status}`);
    assert.equal((await listAfter(0, 200)).length, before, 'no message stored for oversized text');
  });

  test('AC4 (gap): unauthenticated POST is refused (401) and a POST without X-Admin-Request is refused (403)', async () => {
    const anon = await fetch(`${base}/admin/api/chat/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Request': '1' },
      body: JSON.stringify({ text: 'anon' }),
    });
    assert.equal(anon.status, 401);
    const noHeader = await fetch(`${base}/admin/api/chat/messages`, {
      method: 'POST',
      headers: { Authorization: BASIC, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'no csrf header' }),
    });
    assert.equal(noHeader.status, 403);
    assert.ok(!(await listAfter(0, 200)).some((m) => m.text === 'anon' || m.text === 'no csrf header'), 'rejected posts are not stored');
  });
});
