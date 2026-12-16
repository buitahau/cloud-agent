// API-level E2E for the project-level SSE channel (interactive-long-running-jobs 014, E2E-1..2 plus AC3 gaps).
// Opt-in: E2E=1 node --test test/e2e-project-event-channel.test.js
//
// How it runs: starts two service instances (child processes, temp DB/JOBS/WORKSPACE folders, never the project .env or DB):
//   instance A on E2E_EVENTS_PORT (default 3921): default SSE_MAX_STREAMS (E2E-1 and the AC3 gaps),
//   instance B on E2E_EVENTS_CAP_PORT (default 3922): SSE_MAX_STREAMS=2 (E2E-2).
// The project is an in-place git folder under a temp EXISTING_SOURCE_ROOTS, so no network is needed. E2E-1 runs a real
// job through the real claude CLI (subscription usage). No browser is involved: the flow is driven over HTTP and SSE.
//
// Knobs (env):
//   E2E_EVENTS_PORT=3921, E2E_EVENTS_CAP_PORT=3922
//   E2E_EVENTS_PROMPT=...        prompt for the E2E-1 job (default: reply OK, change no file)
//   E2E_JOB_WAIT_SECONDS=300     max wait for the E2E-1 job to finish
//   E2E_ARTIFACTS=<dir>          where the service logs are written on failure (default: a temp dir, kept)
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the project event channel flows';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.E2E_EVENTS_PORT || 3921);
const CAP_PORT = Number(process.env.E2E_EVENTS_CAP_PORT || 3922);
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 300) * 1000;
const PROMPT = process.env.E2E_EVENTS_PROMPT || 'Do not change any file. Reply with the single word OK.';
const API_KEY = 'e2e-api-key-events-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-admin-password-events-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
const MAX_FRAME_BYTES = 2 * 1024;

let tmp = '';
let artifacts = '';
let roots = '';
const projects = {};
const services = [];
let base = '';
let capBase = '';

// ---- helpers ------------------------------------------------------------------------------------------------------

/** Polls fn until it returns a truthy value (auto-wait; no fixed sleep). Throws on timeout. */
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

async function startService({ port, name, env: extraEnv = {} }) {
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
    ...extraEnv,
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
 * Opens GET <path> as an API client (x-api-key). Returns { status, body } for a non-200 answer, or a live stream handle:
 * `raw` accumulates the decoded text, `close()` aborts the connection (the server frees the stream slot).
 */
async function openStream(origin, streamPath, { key = API_KEY } = {}) {
  const ctrl = new AbortController();
  const headers = { accept: 'text/event-stream' };
  if (key !== null) headers['x-api-key'] = key;
  const res = await fetch(origin + streamPath, { headers, signal: ctrl.signal });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    return { status: res.status, body, headers: res.headers };
  }
  const handle = { status: res.status, headers: res.headers, raw: '', close: () => ctrl.abort() };
  const decoder = new TextDecoder();
  (async () => {
    try {
      for await (const chunk of res.body) handle.raw += decoder.decode(chunk, { stream: true });
    } catch { /* aborted by close() or the server ended the stream */ }
  })();
  return handle;
}

/** Parses the SSE text into frames: { event, data, bytes } for named events, { comment } for `: ...` lines. */
function frames(raw) {
  const out = [];
  for (const block of raw.split('\n\n')) {
    if (!block.trim()) continue;
    const lines = block.split('\n');
    if (lines.every((l) => l.startsWith(':'))) { out.push({ comment: lines.join('\n') }); continue; }
    const event = lines.find((l) => l.startsWith('event: '))?.slice(7);
    const dataLine = lines.find((l) => l.startsWith('data: '));
    if (!event || !dataLine) { out.push({ other: block }); continue; }
    out.push({ event, data: JSON.parse(dataLine.slice(6)), bytes: Buffer.byteLength(dataLine.slice(6)) });
  }
  return out;
}

const eventsOf = (stream, type) => frames(stream.raw).filter((f) => f.event === type);

async function dumpLogsOnFailure(name, svc) {
  if (!svc) return;
  fs.mkdirSync(artifacts, { recursive: true });
  fs.writeFileSync(path.join(artifacts, `${name}.log`), svc.log());
}

// ---- suite --------------------------------------------------------------------------------------------------------

describe('project-level SSE channel (interactive-long-running-jobs 014)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-events-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-events-artifacts-'));
    roots = path.join(tmp, 'roots');
    fs.mkdirSync(roots);
    projects.e1 = makeProject('proj-evt-e1');
    projects.e2 = makeProject('proj-evt-e2');
    projects.gapB = makeProject('proj-evt-gap-b');
    base = await startService({ port: PORT, name: 'instance-default' });
    capBase = await startService({ port: CAP_PORT, name: 'instance-cap', env: { SSE_MAX_STREAMS: '2' } });
  });

  after(async () => {
    for (const s of services) s.proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    console.log(`E2E artifacts: ${artifacts}`);
  });

  test('E2E-1 / AC1, AC2: an API client opens GET /<repo>/events, starts a job, and receives job.status and job.finished without polling',
    { timeout: JOB_WAIT_MS + 120000 }, async (t) => {
      const id = 'evt-e1';
      await createInPlace(base, id, projects.e1);
      const stream = await openStream(base, `/${id}/events`);
      t.after(() => stream.close?.());
      assert.equal(stream.status, 200, JSON.stringify(stream.body ?? stream));
      assert.match(stream.headers.get('content-type') ?? '', /^text\/event-stream/);
      assert.equal(stream.headers.get('cache-control'), 'no-cache, no-transform');
      assert.equal(stream.headers.get('x-accel-buffering'), 'no');
      await until(() => eventsOf(stream, 'hello').length > 0, { what: 'hello event' });
      assert.ok(stream.raw.startsWith('retry: 3000\n'), `stream should open with retry: 3000, got ${JSON.stringify(stream.raw.slice(0, 40))}`);
      assert.ok(eventsOf(stream, 'hello')[0].data.at, 'hello carries `at`');
      await until(() => stream.raw.includes(': ping\n\n'), { timeout: 25000, what: 'a : ping comment (15 s heartbeat)' });

      const run = await fetch(`${base}/${id}/run-agent`, {
        method: 'POST',
        headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: PROMPT }),
      });
      assert.ok(run.ok, `run-agent failed: ${run.status}`);
      const { id: jobId } = await run.json();

      const finished = await until(() => eventsOf(stream, 'job.finished').find((f) => f.data.job_id === jobId),
        { timeout: JOB_WAIT_MS, what: `job.finished for ${jobId}` }).catch((err) => {
        dumpLogsOnFailure('E2E-1', services[0]);
        throw err;
      });
      assert.equal(finished.data.status, 'succeeded', `job ended ${finished.data.status}: ${JSON.stringify(finished.data)}`);
      assert.ok('error_preview' in finished.data, 'job.finished carries error_preview');

      const statuses = eventsOf(stream, 'job.status').filter((f) => f.data.job_id === jobId).map((f) => f.data.status);
      assert.ok(statuses.length >= 2, `expected job.status transitions for the job, got ${JSON.stringify(statuses)}`);
      assert.equal(statuses.at(-1), 'succeeded', `last job.status should be the terminal one: ${JSON.stringify(statuses)}`);

      const oversize = frames(stream.raw).filter((f) => f.bytes > MAX_FRAME_BYTES);
      assert.deepEqual(oversize.map((f) => f.event), [], 'every frame data is under 2 kB');
      assert.ok(!eventsOf(stream, 'chat.message').length, 'the public route never sends chat.message');
      stream.close();
    });

  test('E2E-2 / AC4: with SSE_MAX_STREAMS=2 the third open stream gets 429 "too many open streams", and a closed stream frees its place',
    { timeout: 60000 }, async (t) => {
      const id = 'evt-e2';
      await createInPlace(capBase, id, projects.e2);
      const s1 = await openStream(capBase, `/${id}/events`);
      const s2 = await openStream(capBase, `/${id}/events`);
      t.after(() => { s1.close?.(); s2.close?.(); });
      assert.equal(s1.status, 200);
      assert.equal(s2.status, 200);
      await until(() => eventsOf(s2, 'hello').length > 0, { what: 'second stream to open' });

      const third = await openStream(capBase, `/${id}/events`);
      assert.equal(third.status, 429, JSON.stringify(third));
      assert.deepEqual(third.body, { error: 'too many open streams' });

      s1.close();
      let fourth = null;
      await until(async () => {
        const r = await openStream(capBase, `/${id}/events`);
        if (r.status === 200) { fourth = r; return true; }
        return false;
      }, { timeout: 10000, what: 'a freed stream slot' });
      t.after(() => fourth?.close());
      assert.equal(fourth.status, 200);
    });

  test('AC3 (gap): an unknown project gives 404 and a missing or wrong key gives 401 on the project stream',
    { timeout: 30000 }, async () => {
      const unknown = await openStream(base, '/no-such-project-evt/events');
      assert.equal(unknown.status, 404);
      assert.deepEqual(unknown.body, { error: 'repo not found' });

      const missing = await openStream(base, '/evt-e1/events', { key: null });
      assert.equal(missing.status, 401);
      assert.deepEqual(missing.body, { error: 'unauthorized' });

      const wrong = await openStream(base, '/evt-e1/events', { key: 'not-the-key' });
      assert.equal(wrong.status, 401);
      assert.deepEqual(wrong.body, { error: 'unauthorized' });
    });

  test('AC3 (gap): a disabled project still streams (hello arrives after PATCH enabled=false)',
    { timeout: 30000 }, async (t) => {
      const id = 'evt-gap-b';
      await createInPlace(base, id, projects.gapB);
      const patched = await api(base, 'PATCH', `/admin/api/repos/${id}`, { enabled: false });
      assert.equal(patched.status, 200, JSON.stringify(patched.body));
      const stream = await openStream(base, `/${id}/events`);
      t.after(() => stream.close?.());
      assert.equal(stream.status, 200, JSON.stringify(stream.body ?? stream));
      await until(() => eventsOf(stream, 'hello').length > 0, { what: 'hello on a disabled project' });
    });
});
