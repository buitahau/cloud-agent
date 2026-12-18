// Covers: T2 (202 + id, fast, non-blocking), T4 (404), x-api-key auth, body validation, error shapes,
// per-repo routing (/<repo>/run-agent), job listing, the admin dashboard API (Basic auth), and the admin write API
// (CSRF checks, TRUST_PROXY, repo create/update/token/delete, disabled repos, audit log).
// Start with startServer(createApp(...), 0) and use global fetch. Stub worker = { enqueue: id => calls.push(id) }.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { createApp, startServer, apiKeyAuth } from '../src/server.js';
import { createJobStore } from '../src/jobStore.js';
import { createRepoRegistry } from '../src/repoRegistry.js';
import { createAdminRouter, adminConfigFrom } from '../src/admin.js';
import { openDb, closeDb } from '../src/db.js';
import { migrate } from '../src/db/migrations.js';
import { createKeyRing } from '../src/secrets.js';
import { createRepoStore } from '../src/repoStore.js';
import { createRequestStore } from '../src/requestStore.js';
import { createChatStore } from '../src/chatStore.js';
import { createChatCore } from '../src/chat/core.js';
import { inspectFolder } from '../src/gitSync.js';
import { createGitFixture, git as gitCmd } from '../test-support/gitFixture.js';

const KEY = 'test-key';
const silent = { info() {}, warn() {}, error() {} };

const REPOS = [
  { id: 'web', url: '/srv/web.git', kind: 'local', defaultBranch: 'dev', sshKeyPath: null, enabled: true },
  { id: 'api', url: '/srv/api.git', kind: 'local', defaultBranch: 'main', sshKeyPath: null, enabled: true },
];
const repos = () => createRepoRegistry({
  repoStore: { list: () => REPOS, getToken: () => null, tokenInfo: () => null }, workspaceRoot: '/tmp/cloud-agent-test-nonexistent', gitTimeoutMs: 1000,
});
const appFor = (store, extra = {}) => createApp({ config: { apiKey: KEY }, store, worker: { enqueue() {} }, repos: repos(), logger: silent, ...extra });

async function withServer(fn, { worker } = {}) {
  const store = createJobStore();
  const calls = [];
  const w = worker ?? { enqueue: (id) => calls.push(id) };
  const app = createApp({ config: { apiKey: KEY }, store, worker: w, repos: repos(), logger: silent });
  const server = await startServer(app, 0, '127.0.0.1');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn({ base, store, calls });
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
}
const post = (base, body, headers = { 'x-api-key': KEY }, repo = 'web') => fetch(`${base}/${repo}/run-agent`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});
const get = (base, p, headers = { 'x-api-key': KEY }) => fetch(`${base}${p}`, { headers });

test('T2: POST /run-agent {prompt} -> 202 {id, status:"queued"} (exact keys) in < 1s, enqueue called once', async () => {
  await withServer(async ({ base, calls }) => {
    const t0 = Date.now();
    const res = await post(base, { prompt: 'say hello' });
    assert.ok(Date.now() - t0 < 1000);
    assert.equal(res.status, 202);
    const body = await res.json();
    assert.deepEqual(Object.keys(body), ['id', 'status']);
    assert.equal(body.status, 'queued');
    assert.match(body.id, /^job_[0-9a-f]{32}$/);
    assert.deepEqual(calls, [body.id]);
  });

  // A worker whose enqueue kicks off a never-resolving job must not delay the response.
  const pending = [];
  const worker = { enqueue: (id) => { pending.push(new Promise(() => {})); void id; } };
  await withServer(async ({ base }) => {
    const t0 = Date.now();
    const res = await post(base, { prompt: 'long one' });
    assert.equal(res.status, 202);
    assert.ok(Date.now() - t0 < 1000);
    assert.equal(pending.length, 1);
  }, { worker });
});

test('T2: POST without branch -> job.branch = that repo\'s defaultBranch; with branch -> that branch; repo_id from the path', async () => {
  await withServer(async ({ base, store }) => {
    const a = await (await post(base, { prompt: 'p' })).json();
    const b = await (await post(base, { prompt: 'p', branch: 'main' })).json();
    const c = await (await post(base, { prompt: 'p', repo: 'web' }, undefined, 'api')).json(); // body "repo" is ignored
    assert.equal(store.get(a.id).branch, 'dev');
    assert.equal(store.get(b.id).branch, 'main');
    assert.equal(store.get(a.id).repo_id, 'web');
    assert.equal(store.get(c.id).repo_id, 'api');
    assert.equal(store.get(c.id).branch, 'main');
  });
});

test('unknown repo -> 404 {error:"repo not found"} on every job route (after auth)', async () => {
  await withServer(async ({ base, calls }) => {
    const res = await post(base, { prompt: 'p' }, undefined, 'nope');
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'repo not found' });
    for (const p of ['/nope/run-agent', '/nope/run-agent/job_x', '/nope/run-agent/job_x/events', '/admin/run-agent']) {
      const r = await get(base, p);
      assert.equal(r.status, 404, p);
    }
    assert.equal((await post(base, { prompt: 'p' }, {}, 'nope')).status, 401); // auth first: no repo probing
    assert.equal(calls.length, 0);
  });
});

test('a job is only visible under its own repo', async () => {
  await withServer(async ({ base }) => {
    const { id } = await (await post(base, { prompt: 'p' })).json();
    assert.equal((await get(base, `/web/run-agent/${id}`)).status, 200);
    const other = await get(base, `/api/run-agent/${id}`);
    assert.equal(other.status, 404);
    assert.deepEqual(await other.json(), { error: 'job not found' });
    assert.equal((await get(base, `/api/run-agent/${id}/events`)).status, 404);
  });
});

test('GET /repos -> [{id, default_branch}] (no urls/paths); needs the API key', async () => {
  await withServer(async ({ base }) => {
    const res = await get(base, '/repos');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), [{ id: 'web', default_branch: 'dev' }, { id: 'api', default_branch: 'main' }]);
    assert.equal((await get(base, '/repos', {})).status, 401);
  });
});

test('GET /<repo>/run-agent lists that repo\'s jobs newest first, with filters and cursor', async () => {
  await withServer(async ({ base, store }) => {
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push((await (await post(base, { prompt: `p${i}` })).json()).id);
    await post(base, { prompt: 'other' }, undefined, 'api');
    store.transition(ids[0], 'pulling');
    store.transition(ids[0], 'failed', { error: 'x' });
    let body = await (await get(base, '/web/run-agent?limit=2')).json();
    assert.deepEqual(body.jobs.map((j) => j.id), [ids[2], ids[1]]);
    assert.equal(body.next, ids[1]);
    assert.ok(body.jobs.every((j) => j.repo_id === 'web'));
    assert.ok('prompt_preview' in body.jobs[0] && 'queue_ms' in body.jobs[0]);
    body = await (await get(base, `/web/run-agent?limit=2&before=${body.next}`)).json();
    assert.deepEqual(body.jobs.map((j) => j.id), [ids[0]]);
    assert.equal(body.next, null);
    body = await (await get(base, '/web/run-agent?status=failed')).json();
    assert.deepEqual(body.jobs.map((j) => j.id), [ids[0]]);
    const bad = await get(base, '/web/run-agent?status=bogus');
    assert.equal(bad.status, 400);
  });
});

test('GET /run-agent/:id -> 200 with all spec §5 fields', async () => {
  await withServer(async ({ base }) => {
    const { id } = await (await post(base, { prompt: '  keep spaces  ' })).json();
    const res = await get(base, `/web/run-agent/${id}`);
    assert.equal(res.status, 200);
    const job = await res.json();
    assert.deepEqual(Object.keys(job),
      ['id', 'status', 'prompt', 'repo_id', 'branch', 'commit', 'created_at', 'started_at', 'finished_at', 'result', 'error', 'logs_tail', 'claude', 'workspace', 'git', 'session_id', 'resume_of', 'fresh_run_of', 'chain_id', 'run_index', 'continued_by', 'continue_reason', 'request_id', 'actor', 'cancelled_by', 'progress', 'attention', 'chain']);
    assert.match(job.session_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(job.resume_of, null);
    assert.equal(job.request_id, null);
    assert.equal(job.actor, 'api');
    assert.equal(job.id, id);
    assert.equal(job.status, 'queued');
    assert.equal(job.prompt, '  keep spaces  ');
    assert.equal(job.branch, 'dev');
    assert.equal(job.repo_id, 'web');
    assert.equal(job.commit, null);
    assert.equal(job.logs_tail, '');
  });
});

test('T4: GET /run-agent/does-not-exist -> 404 {error}', async () => {
  await withServer(async ({ base }) => {
    const res = await get(base, '/web/run-agent/does-not-exist');
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'job not found' });
  });
});

test('auth: missing or wrong x-api-key -> 401 on POST and GET; /health needs no key', async () => {
  await withServer(async ({ base, calls }) => {
    for (const headers of [{}, { 'x-api-key': 'wrong' }, { 'x-api-key': `${KEY}x` }]) {
      const p = await post(base, { prompt: 'p' }, headers);
      assert.equal(p.status, 401);
      assert.deepEqual(await p.json(), { error: 'unauthorized' });
      const g = await get(base, '/web/run-agent/anything', headers);
      assert.equal(g.status, 401);
      assert.deepEqual(await g.json(), { error: 'unauthorized' });
    }
    assert.equal(calls.length, 0);
    const h = await get(base, '/health', {});
    assert.equal(h.status, 200);
    assert.deepEqual(await h.json(), { ok: true });
    assert.equal(h.headers.get('x-powered-by'), null);
  });
});

test('validation: missing prompt -> 400; bad branch -> 400; invalid JSON -> 400 "invalid JSON body"', async () => {
  await withServer(async ({ base, calls }) => {
    let res = await post(base, {});
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'prompt is required and must be a non-empty string' });
    res = await post(base, { prompt: 'p', branch: '--upload-pack=x' });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'branch is not a valid branch name' });
    res = await post(base, '{"prompt": ');
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'invalid JSON body' });
    res = await post(base, []);
    assert.equal(res.status, 400);
    res = await post(base, JSON.stringify({ prompt: 'x'.repeat(1024 * 1024 + 10) }));
    assert.equal(res.status, 413);
    assert.deepEqual(await res.json(), { error: 'body too large' });
    assert.equal(calls.length, 0);
  });
});

test('unknown route -> 404 {error:"not found"}', async () => {
  await withServer(async ({ base }) => {
    const res = await get(base, '/nope', {});
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'not found' });
  });
});

test('internal error -> 500 {error:"internal error"}', async () => {
  const worker = { enqueue: () => { throw new Error('kaboom'); } };
  await withServer(async ({ base }) => {
    const res = await post(base, { prompt: 'p' });
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { error: 'internal error' });
  }, { worker });
});

test('apiKeyAuth works standalone', async () => {
  const app = express();
  app.use(apiKeyAuth('k'));
  app.get('/', (_q, r) => r.json({ ok: 1 }));
  const server = await startServer(app, 0, '127.0.0.1');
  try {
    const base = `http://127.0.0.1:${server.address().port}/`;
    assert.equal((await fetch(base, { headers: { 'x-api-key': 'k' } })).status, 200);
    assert.equal((await fetch(base)).status, 401);
  } finally { await new Promise((r) => server.close(r)); }
});

test('startServer rejects on EADDRINUSE', async () => {
  const app = express();
  const s1 = await startServer(app, 0, '127.0.0.1');
  try {
    await assert.rejects(startServer(app, s1.address().port, '127.0.0.1'), /EADDRINUSE/);
  } finally { await new Promise((r) => s1.close(r)); }
});

// ---- SSE: GET /run-agent/:id/events ----------------------------------------------------------------------

/** Read an SSE response to completion (or until `until(frames)` is true) and parse the frames. */
async function readSse(res, until) {
  const frames = [];
  const dec = new TextDecoder();
  let buf = '';
  const reader = res.body.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const raw = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const f = { raw };
      for (const l of raw.split('\n')) {
        if (l.startsWith('id: ')) f.id = Number(l.slice(4));
        else if (l.startsWith('event: ')) f.event = l.slice(7);
        else if (l.startsWith('data: ')) f.data = JSON.parse(l.slice(6));
      }
      frames.push(f);
    }
    if (until?.(frames)) { await reader.cancel(); break; }
  }
  return frames;
}

test('SSE: 401 without key, 404 unknown job', async () => {
  await withServer(async ({ base }) => {
    assert.equal((await get(base, '/web/run-agent/job_x/events', {})).status, 401);
    const res = await get(base, '/web/run-agent/job_x/events');
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: 'job not found' });
  });
});

test('SSE: finished job -> headers, full replay, stream ends after the result event; Last-Event-ID resumes', async () => {
  await withServer(async ({ base, store }) => {
    const job = store.create({ prompt: 'p', branch: 'b', repoId: 'web' });
    store.transition(job.id, 'pulling');
    store.appendEvent(job.id, 'assistant_text', { text: 'hi' });
    store.transition(job.id, 'running');
    store.transition(job.id, 'succeeded', { result: 'all done' });

    const res = await get(base, `/web/run-agent/${job.id}/events`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/event-stream/);
    assert.match(res.headers.get('cache-control'), /no-cache/);
    assert.equal(res.headers.get('x-accel-buffering'), 'no');
    const frames = (await readSse(res)).filter((f) => f.event); // drops the "retry:" preamble
    assert.deepEqual(frames.map((f) => f.event), ['status', 'assistant_text', 'status', 'status', 'result']);
    assert.deepEqual(frames.map((f) => f.id), [1, 2, 3, 4, 5]);
    assert.equal(frames.at(-1).data.result, 'all done');

    const resumed = await fetch(`${base}/web/run-agent/${job.id}/events`, { headers: { 'x-api-key': KEY, 'last-event-id': '3' } });
    const rf = (await readSse(resumed)).filter((f) => f.event);
    assert.deepEqual(rf.map((f) => f.id), [4, 5]);

    const viaQuery = await get(base, `/web/run-agent/${job.id}/events?since=4`);
    assert.deepEqual((await readSse(viaQuery)).filter((f) => f.event).map((f) => f.id), [5]);
  });
});

test('SSE: evicted history -> gap event (no id) before the replay', async () => {
  const store = createJobStore({ eventCapacity: 2 });
  const app = appFor(store);
  const server = await startServer(app, 0, '127.0.0.1');
  try {
    const job = store.create({ prompt: 'p', branch: 'b', repoId: 'web' });
    store.transition(job.id, 'pulling');
    store.transition(job.id, 'failed', { error: 'x' }); // status, status, result = 3 events -> ring keeps the last 2
    const res = await get(`http://127.0.0.1:${server.address().port}`, `/web/run-agent/${job.id}/events`);
    const frames = (await readSse(res)).filter((f) => f.event);
    assert.equal(frames[0].event, 'gap');
    assert.equal(frames[0].id, undefined);
    assert.deepEqual(frames[0].data, { dropped: 1 });
    assert.equal(frames.at(-1).event, 'result');
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

test('SSE: live job -> events arrive as they happen, stream closes after the terminal result; heartbeat pings', async () => {
  const store = createJobStore();
  const app = appFor(store, { sseHeartbeatMs: 30 });
  const server = await startServer(app, 0, '127.0.0.1');
  try {
    const job = store.create({ prompt: 'p', branch: 'b', repoId: 'web' });
    store.transition(job.id, 'pulling');
    const res = await get(`http://127.0.0.1:${server.address().port}`, `/web/run-agent/${job.id}/events`);
    const collected = readSse(res);
    await new Promise((r) => setTimeout(r, 120)); // >= several heartbeats while nothing happens
    store.transition(job.id, 'running');
    store.appendEvent(job.id, 'tool_use', { name: 'Bash' });
    store.transition(job.id, 'succeeded', { result: 'ok' });
    const frames = await collected;
    assert.ok(frames.some((f) => f.raw === ': ping'), 'expected at least one heartbeat comment');
    const evs = frames.filter((f) => f.event).map((f) => f.event);
    assert.deepEqual(evs, ['status', 'status', 'tool_use', 'status', 'result']);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

test('SSE: client disconnect unsubscribes; closeStreams() ends open streams', async () => {
  const store = createJobStore();
  const app = appFor(store);
  const server = await startServer(app, 0, '127.0.0.1');
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const job = store.create({ prompt: 'p', branch: 'b', repoId: 'web' });
    store.transition(job.id, 'pulling');
    const ac = new AbortController();
    const res = await fetch(`${base}/web/run-agent/${job.id}/events`, { headers: { 'x-api-key': KEY }, signal: ac.signal });
    const first = res.body.getReader();
    await first.read();
    ac.abort();
    await new Promise((r) => setTimeout(r, 50));
    // after the disconnect an append must not throw and nobody is subscribed any more
    assert.doesNotThrow(() => store.appendEvent(job.id, 'log', {}));

    const res2 = await get(base, `/web/run-agent/${job.id}/events`);
    const done = readSse(res2);
    await new Promise((r) => setTimeout(r, 50));
    await app.closeStreams();
    const frames = await done; // resolves because the server ended the stream
    assert.ok(Array.isArray(frames)); // reaching here at all proves closeStreams() ended the response
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

// ---- admin dashboard (/admin) ------------------------------------------------------------------------------

const ADMIN = { adminUser: 'ops', adminPassword: 'admin-secret-pw', existingSourceRoots: ['/srv/projects'], claudePermissionMode: 'acceptEdits', workspaceRoot: '/srv/workspaces' };
const basic = (u, p) => ({ authorization: `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}` });
const AUTH = basic(ADMIN.adminUser, ADMIN.adminPassword);

const ADMIN_FIXTURE = new URL('../test-support/admin-fixture/', import.meta.url).pathname;

async function withAdmin(fn, { publicDir = ADMIN_FIXTURE } = {}) {
  const store = createJobStore();
  const registry = repos();
  const worker = { enqueue() {}, stats: () => ({ maxConcurrent: 2, longSlots: 1, queued: 0, running: [{ jobId: 'j1', repoId: 'web', long: true }] }), queueLength: () => 0, poke() {} };
  const adminRouter = createAdminRouter({ config: ADMIN, store, worker, repos: registry, persistence: true, publicDir });
  const app = createApp({ config: { apiKey: KEY }, store, worker, repos: registry, logger: silent, adminRouter });
  const server = await startServer(app, 0, '127.0.0.1');
  try {
    await fn({ base: `http://127.0.0.1:${server.address().port}`, store, app });
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
}

test('admin API: workspacePath on create -> 201 and shown by GET; $HOME -> 400 with problems (custom-workspace-path 001)', async () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'route-ws-')));
  const db = openDb(':memory:');
  migrate(db);
  const homeDir = path.join(base, 'home');
  fs.mkdirSync(homeDir);
  const workspaceRoot = path.join(base, 'ws');
  const registry = createRepoRegistry({
    repoStore: createRepoStore({ db, keyRing: createKeyRing(crypto.randomBytes(32)) }),
    workspaceRoot, gitTimeoutMs: 1000, protectedPaths: [['WORKSPACE_ROOT', workspaceRoot]], homeDir, homeDenied: [], log: silent,
  });
  const store = createJobStore();
  const worker = { enqueue() {}, poke() {}, stats: () => ({ maxConcurrent: 1, queued: 0, running: [] }), queueLength: () => 0 };
  const adminRouter = createAdminRouter({ config: ADMIN, store, worker, repos: registry, logger: silent, publicDir: ADMIN_FIXTURE });
  const server = await startServer(createApp({ config: { apiKey: KEY }, store, worker, repos: registry, logger: silent, adminRouter }), 0, '127.0.0.1');
  const url = `http://127.0.0.1:${server.address().port}/admin/api/repos`;
  const headers = { ...AUTH, 'x-admin-request': '1', 'content-type': 'application/json' };
  const create = (id, workspacePath) => fetch(url, {
    method: 'POST', headers, body: JSON.stringify({ id, url: 'https://github.com/o/r.git', token: 'ghp_routetoken1234', workspacePath }),
  });
  try {
    const target = path.join(base, 'app');
    assert.equal((await create('web', target)).status, 201);
    const shown = await (await fetch(`${url}/web`, { headers })).json();
    assert.deepEqual([shown.workspace_path, shown.workspace_dir], [target, target]);
    const refused = await create('two', homeDir);
    assert.equal(refused.status, 400);
    assert.deepEqual((await refused.json()).problems, ['workspacePath must not be $HOME or one of its parents']);
    assert.equal((await fetch(`${url}/two`, { headers })).status, 404);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    closeDb(db);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

// ---- custom workspace path: folder content check on create (custom-workspace-path 002) ------------------------------

/** Admin app with custom paths on, local repos allowed, a bare origin repo and every log line captured. */
async function withFolderCheckAdmin(fn, over = {}) {
  const fx = createGitFixture();
  const base = fs.realpathSync(fx.root);
  const db = openDb(':memory:');
  migrate(db);
  const lines = [];
  const logger = { info: (...a) => lines.push(a.join(' ')), error: (...a) => lines.push(a.join(' ')), warn: (...a) => lines.push(a.join(' ')) };
  const workspaceRoot = path.join(base, 'ws');
  const registry = createRepoRegistry({
    repoStore: createRepoStore({ db, keyRing: createKeyRing(crypto.randomBytes(32)) }),
    workspaceRoot, gitTimeoutMs: 30_000, allowLocal: true, protectedPaths: [['WORKSPACE_ROOT', workspaceRoot]],
    homeDir: path.join(base, 'home'), homeDenied: [], log: logger, ...over,
  });
  const store = createJobStore();
  const worker = { enqueue() {}, poke() {}, stats: () => ({ maxConcurrent: 1, queued: 0, running: [] }), queueLength: () => 0 };
  const adminRouter = createAdminRouter({ config: ADMIN, store, worker, repos: registry, logger, publicDir: ADMIN_FIXTURE });
  const server = await startServer(createApp({ config: { apiKey: KEY }, store, worker, repos: registry, logger, adminRouter }), 0, '127.0.0.1');
  const api = `http://127.0.0.1:${server.address().port}/admin/api`;
  const headers = { ...AUTH, 'x-admin-request': '1', 'content-type': 'application/json' };
  const create = async (id, workspacePath, url = fx.originUrl, token = undefined) => {
    const res = await fetch(`${api}/repos`, { method: 'POST', headers, body: JSON.stringify({ id, url, token, workspacePath }) });
    const text = await res.text();
    return { status: res.status, text, body: JSON.parse(text) };
  };
  const clone = (name) => {
    const dir = path.join(base, name);
    gitCmd(['clone', fx.originUrl, dir], base);
    return dir;
  };
  const patch = async (id, body) => {
    const res = await fetch(`${api}/repos/${id}`, { method: 'PATCH', headers, body: JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, text, body: JSON.parse(text) };
  };
  try {
    await fn({ fx, base, create, clone, patch, registry, lines });
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    closeDb(db);
    fx.cleanup();
  }
}

test('admin API: a hand-made clone of the same remote is adopted unchanged -> 201 (002 AC2)', async () => {
  await withFolderCheckAdmin(async ({ create, clone }) => {
    const dir = clone('mine');
    fs.writeFileSync(path.join(dir, 'local.txt'), 'keep');
    const head = gitCmd(['rev-parse', 'HEAD'], dir);
    const res = await create('web', dir);
    assert.equal(res.status, 201);
    assert.deepEqual([res.body.workspace_path, res.body.cloned], [dir, true]);
    assert.equal(gitCmd(['rev-parse', 'HEAD'], dir), head);
    assert.equal(fs.readFileSync(path.join(dir, 'local.txt'), 'utf8'), 'keep');
  });
});

test('admin API: other remote, no origin, unrelated files and a subfolder of a checkout -> 400, nothing added (002 AC3, AC4)', async () => {
  await withFolderCheckAdmin(async ({ fx, base, create, clone, registry }) => {
    const refused = async (dir, problem) => {
      const res = await create('web', dir);
      assert.equal(res.status, 400, res.text);
      assert.deepEqual(res.body.problems, [problem]);
      assert.equal(res.body.error, problem);
    };
    const other = clone('other');
    gitCmd(['remote', 'set-url', 'origin', `file://${fx.originUrl}`], other);
    await refused(other,
      `workspacePath is a clone of file://${fx.originUrl}, not ${fx.originUrl}; use that URL as the repo URL ` +
      `(with the matching token or ssh key), or change the folder's origin with: git remote set-url origin ${fx.originUrl}`);
    const bare = clone('noorigin');
    gitCmd(['remote', 'remove', 'origin'], bare);
    await refused(bare, 'workspacePath is a git repo without an origin remote');
    const notes = path.join(base, 'notes');
    fs.mkdirSync(notes);
    fs.writeFileSync(path.join(notes, 'notes.txt'), 'x');
    await refused(notes, 'workspacePath is not empty and is not a clone of this repo');
    const sub = path.join(clone('big'), 'sub');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, 'a.txt'), 'a');
    await refused(sub, 'workspacePath is not empty and is not a clone of this repo');
    assert.deepEqual(registry.ids(), []);
    // the fix named by the error works
    gitCmd(['remote', 'set-url', 'origin', fx.originUrl], other);
    assert.equal((await create('web', other)).status, 201);
  });
});

test('admin API: git refusing the folder -> 400 with the safe.directory hint (002 AC5)', async () => {
  // the shape of real git's refusal: the command to run is its last line
  const run = async ({ cwd }) => ({
    code: 128, signal: null, stdout: '', timedOut: false, aborted: false, spawnError: null,
    stderr: `fatal: detected dubious ownership in repository at '${cwd}'\nTo add an exception for this directory, call:\n\n` +
      `\tgit config --global --add safe.directory ${cwd}\n`,
  });
  await withFolderCheckAdmin(async ({ create, clone, registry }) => {
    const dir = clone('theirs');
    const res = await create('web', dir);
    assert.equal(res.status, 400);
    assert.deepEqual(res.body.problems, [
      `workspacePath could not be read by git: fatal: detected dubious ownership in repository at '${dir}'; ` +
        `run: git config --global --add safe.directory ${dir} as the service user`,
    ]);
    assert.deepEqual(registry.ids(), []);
  }, { inspectFolder: (dir, o) => inspectFolder(dir, { ...o, run }) });
});

test('admin API: two concurrent creates on one path -> one 201, one 409 (002 AC6)', async () => {
  await withFolderCheckAdmin(async ({ base, create, clone, registry }) => {
    for (const [dir, ids] of [[path.join(base, 'new'), ['a', 'b']], [clone('shared'), ['c', 'd']]]) {
      const results = await Promise.all(ids.map((id) => create(id, dir)));
      assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
      assert.match(results.find((r) => r.status === 409).body.error, /^workspacePath overlaps project "/);
    }
    assert.equal(registry.ids().length, 2);
  });
});

test('admin API: an origin with credentials -> 400 and the credentials are in no response, log line or audit row (002 AC3, AC7)', async () => {
  await withFolderCheckAdmin(async ({ create, clone, registry, lines }) => {
    const dir = clone('tokened');
    const origin = 'https://x-access-token:ghp_secret@example.invalid/org/repo';
    gitCmd(['remote', 'set-url', 'origin', origin], dir);
    const seen = [];
    for (const url of ['https://example.invalid/org/repo', 'https://example.invalid/org/different']) {
      const res = await create('web', dir, url, 'ghp_routetoken1234');
      assert.equal(res.status, 400);
      assert.deepEqual(res.body.problems, [
        'workspacePath origin contains credentials; remove them with: git remote set-url origin https://example.invalid/org/repo',
      ]);
      seen.push(res.text);
    }
    // an accepted create afterwards, so that the audit log and the log lines are not empty
    assert.equal((await create('other', `${dir}-new`)).status, 201);
    seen.push(JSON.stringify(registry.listAudit()), ...lines);
    assert.ok(lines.some((l) => l.includes('[audit]')));
    assert.ok(!/ghp_secret|x-access-token/.test(seen.join('\n')));
    assert.deepEqual(registry.ids(), ['other']);
  });
});

// ---- custom workspace path: PATCH (custom-workspace-path 004) -------------------------------------------------------

test('admin API: PATCH workspacePath to a clone of another remote -> 400; to a new folder -> 200 (004 AC4)', async () => {
  await withFolderCheckAdmin(async ({ base, create, clone, patch, registry }) => {
    const dir = path.join(base, 'app');
    assert.equal((await create('web', dir)).status, 201);
    const other = clone('other');
    gitCmd(['remote', 'set-url', 'origin', path.join(base, 'elsewhere.git')], other);
    const refused = await patch('web', { workspacePath: other });
    assert.equal(refused.status, 400, refused.text);
    assert.match(refused.body.problems[0], /^workspacePath is a clone of .*elsewhere\.git, not /);
    assert.equal(registry.get('web').workspaceDir, dir);
    const next = path.join(base, 'next');
    const ok = await patch('web', { workspacePath: next });
    assert.equal(ok.status, 200, ok.text);
    assert.deepEqual([ok.body.workspace_path, ok.body.workspace_dir], [next, next]);
    // URL and path in one patch, the new folder already a clone of the new remote: adopted (004 AC3)
    const both = await patch('web', { url: path.join(base, 'elsewhere.git'), workspacePath: other });
    assert.equal(both.status, 200, both.text);
    assert.deepEqual([both.body.url_display, both.body.workspace_dir], [path.join(base, 'elsewhere.git'), other]);
    assert.ok(fs.existsSync(path.join(other, '.git')));
  });
});

test('admin API: PATCH url on a folder holding a clone of the old remote -> 400; after set-url -> 200, folder untouched (004 AC2)', async () => {
  await withFolderCheckAdmin(async ({ fx, base, create, clone, patch, registry }) => {
    const dir = clone('mine');
    fs.writeFileSync(path.join(dir, 'local.txt'), 'keep');
    assert.equal((await create('web', dir)).status, 201);
    const b = path.join(base, 'b.git');
    gitCmd(['clone', '--bare', fx.originUrl, b], base);
    const head = gitCmd(['rev-parse', 'HEAD'], dir);

    const refused = await patch('web', { url: b });
    assert.equal(refused.status, 400, refused.text);
    assert.equal(refused.body.error,
      `url points to a different remote and the folder ${dir} is not a clone of it; the folder is not deleted: ` +
      `run git remote set-url origin ${b} in the folder, or set a new workspacePath in the same edit`);
    assert.equal(registry.get('web').config.url, fx.originUrl);

    gitCmd(['remote', 'set-url', 'origin', b], dir);
    const ok = await patch('web', { url: b });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.body.url_display, b);
    assert.equal(gitCmd(['rev-parse', 'HEAD'], dir), head);
    assert.equal(fs.readFileSync(path.join(dir, 'local.txt'), 'utf8'), 'keep');
  });
});

test('admin: not mounted without adminRouter (ADMIN_PASSWORD unset) -> 404', async () => {
  await withServer(async ({ base }) => {
    for (const p of ['/admin/', '/admin/api/summary']) {
      const res = await get(base, p, AUTH);
      assert.equal(res.status, 404, p);
    }
  });
});

test('admin: Basic auth required; wrong creds / API key alone -> 401 + WWW-Authenticate; security headers', async () => {
  await withAdmin(async ({ base }) => {
    for (const headers of [{}, basic('ops', 'nope'), basic('admin', ADMIN.adminPassword), { 'x-api-key': KEY }, { authorization: 'Basic !!!' }]) {
      const res = await get(base, '/admin/api/summary', headers);
      assert.equal(res.status, 401);
      assert.match(res.headers.get('www-authenticate'), /^Basic realm="cloud-agent admin"/);
    }
    const ok = await get(base, '/admin/api/summary', AUTH);
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get('content-security-policy'), /default-src 'self'/);
    assert.match(ok.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.match(ok.headers.get('content-security-policy'), /style-src 'self' 'unsafe-inline'/); // antd runtime styles
    assert.doesNotMatch(ok.headers.get('content-security-policy'), /script-src[^;]*unsafe/);
    assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(ok.headers.get('cache-control'), 'no-store');
    const page = await get(base, '/admin/', AUTH);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
    assert.match(await page.text(), /cloud-agent/);
    assert.equal((await get(base, '/admin/assets/app.js', AUTH)).status, 200);
    assert.equal((await get(base, '/admin/assets/app.js', {})).status, 401);
    assert.equal((await get(base, '/admin/jobs/job_x', {})).status, 401);
  });
});

test('admin: SPA serving — client routes fall back to index.html, assets cached, unknown files/API 404', async () => {
  await withAdmin(async ({ base }) => {
    for (const p of ['/admin/', '/admin/jobs', '/admin/jobs/job_abc', '/admin/chat', '/admin/repos/web?status=failed']) {
      const res = await get(base, p, AUTH);
      assert.equal(res.status, 200, p);
      assert.match(res.headers.get('content-type'), /text\/html/, p);
      assert.equal(res.headers.get('cache-control'), 'no-cache', p);
      assert.match(await res.text(), /id="root"/, p);
    }
    const asset = await get(base, '/admin/assets/app.js', AUTH);
    assert.match(asset.headers.get('cache-control'), /max-age=31536000.*immutable/);
    assert.equal((await get(base, '/admin/assets/missing.js', AUTH)).status, 404);
    assert.equal((await get(base, '/admin/missing.css', AUTH)).status, 404);
    const api = await get(base, '/admin/api/nope', AUTH);
    assert.equal(api.status, 404);
    assert.deepEqual(await api.json(), { error: 'not found' });
  });
});

test('admin: dashboard not built -> 503 with build hint (API still works)', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-empty-'));
  try {
    await withAdmin(async ({ base }) => {
      const res = await get(base, '/admin/', AUTH);
      assert.equal(res.status, 503);
      assert.match(await res.text(), /npm run build:web/);
      assert.equal((await get(base, '/admin/api/summary', AUTH)).status, 200);
    }, { publicDir: empty });
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

test('admin: summary, repos (health from job history), repo detail, jobs list, job detail', async () => {
  await withAdmin(async ({ base, store }) => {
    const ok = store.create({ prompt: 'p1', branch: 'dev', repoId: 'web' });
    store.transition(ok.id, 'pulling');
    store.update(ok.id, { commit: 'abc1234' });
    store.transition(ok.id, 'running');
    store.appendLog(ok.id, 'hello log');
    store.transition(ok.id, 'succeeded', { result: 'done' });
    const bad = store.create({ prompt: 'p2', branch: 'main', repoId: 'api' });
    store.transition(bad.id, 'pulling');
    store.transition(bad.id, 'failed', { error: 'git fetch failed: no such branch' });

    const sum = await (await get(base, '/admin/api/summary', AUTH)).json();
    assert.equal(sum.max_concurrent, 2);
    assert.equal(sum.long_slots, 1);
    assert.deepEqual(sum.running, [{ job_id: 'j1', repo_id: 'web', long: true }]);
    assert.equal(sum.counts.succeeded, 1);
    assert.equal(sum.counts.failed, 1);
    assert.equal(sum.last_24h.failed, 1);
    assert.equal(sum.persistence, true);
    assert.equal(sum.repos, 2);
    assert.deepEqual(sum.existing_source_roots, ['/srv/projects']);
    assert.equal(sum.workspace_root, ADMIN.workspaceRoot);
    assert.equal(sum.claude_permission_mode, 'acceptEdits');
    assert.equal(sum.live_input_mode, 'interrupt');

    const list = await (await get(base, '/admin/api/repos', AUTH)).json();
    const web = list.find((r) => r.id === 'web');
    const api = list.find((r) => r.id === 'api');
    assert.equal(web.health, 'ok');
    assert.equal(web.last_sync.commit, 'abc1234');
    assert.equal(web.last_sync.ok, true);
    assert.equal(web.cloned, false);
    assert.equal(web.counts.succeeded, 1);
    assert.equal(web.enabled, true);
    assert.deepEqual(web.auth, { kind: 'local', token: null, ssh_key_path: null });
    assert.equal(api.health, 'sync_error');
    assert.equal(api.last_sync.error, 'git fetch failed: no such branch');
    assert.equal(api.last_job.id, bad.id);

    const one = await (await get(base, '/admin/api/repos/web', AUTH)).json();
    assert.deepEqual(one.recent_jobs.map((j) => j.id), [ok.id]);
    assert.equal((await get(base, '/admin/api/repos/nope', AUTH)).status, 404);
    assert.equal((await get(base, '/admin/api/repos/..%2F..', AUTH)).status, 404);

    let jobs = await (await get(base, '/admin/api/jobs', AUTH)).json();
    assert.deepEqual(jobs.jobs.map((j) => j.id), [bad.id, ok.id]);
    jobs = await (await get(base, '/admin/api/jobs?repo=web', AUTH)).json();
    assert.deepEqual(jobs.jobs.map((j) => j.id), [ok.id]);
    jobs = await (await get(base, '/admin/api/jobs?status=failed', AUTH)).json();
    assert.deepEqual(jobs.jobs.map((j) => j.id), [bad.id]);
    const nope = await get(base, '/admin/api/jobs?repo=nope', AUTH); // any valid id (deleted repos' history)
    assert.equal(nope.status, 200);
    assert.deepEqual(await nope.json(), { jobs: [], next: null });
    assert.equal((await get(base, '/admin/api/jobs?repo=Bad_Id', AUTH)).status, 400);
    assert.equal((await get(base, '/admin/api/jobs?limit=999', AUTH)).status, 400);

    const detail = await (await get(base, `/admin/api/jobs/${ok.id}`, AUTH)).json();
    assert.deepEqual(detail.history.map((h) => h.status), ['queued', 'pulling', 'running', 'succeeded']);
    assert.ok(detail.log.includes('hello log'));
    assert.equal(detail.result, 'done');
    assert.equal((await get(base, '/admin/api/jobs/job_nope', AUTH)).status, 404);
  });
});

test('admin: job events SSE replays and closes (any repo, admin auth)', async () => {
  await withAdmin(async ({ base, store }) => {
    const job = store.create({ prompt: 'p', branch: 'main', repoId: 'api' });
    store.transition(job.id, 'pulling');
    store.transition(job.id, 'failed', { error: 'x' });
    assert.equal((await get(base, `/admin/api/jobs/${job.id}/events`, {})).status, 401);
    const res = await get(base, `/admin/api/jobs/${job.id}/events`, AUTH);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/event-stream/);
    const frames = (await readSse(res)).filter((f) => f.event);
    assert.equal(frames.at(-1).event, 'result');
  });
});

test('admin: dashboard never injects raw HTML (untrusted job text is rendered as text)', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const root = new URL('../web/src/', import.meta.url).pathname;
  const files = fs.readdirSync(root, { recursive: true }).map(String).filter((f) => /\.(tsx?|jsx?)$/.test(f));
  assert.ok(files.length > 0, 'web/src has source files');
  for (const f of files) {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    const code = src.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
    assert.ok(!/dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(code), f);
  }
});

// ---- admin write API (/admin/api/repos, /admin/api/audit) ---------------------------------------------------

const W = { 'content-type': 'application/json', 'x-admin-request': '1' };
const send = (base, method, p, body, headers = { ...AUTH, ...W }) =>
  fetch(`${base}${p}`, { method, headers, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) });
const LOCAL = { id: 'loc', url: '/srv/loc.git' };
const HTTPS_TOKEN = 'ghp_server_secret_1234';

const wtmp = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-w-'));
after(() => fs.rmSync(wtmp, { recursive: true, force: true }));

async function withAdminDb(fn, { trustProxy = false, existingSourceRoots = [], withChat = false } = {}) {
  const db = openDb(':memory:');
  migrate(db);
  const repoStore = createRepoStore({ db, keyRing: createKeyRing(crypto.randomBytes(32)) });
  const store = createJobStore();
  const workspaceRoot = fs.mkdtempSync(path.join(wtmp, 'ws-'));
  const registry = createRepoRegistry({
    repoStore, jobs: store, workspaceRoot, gitTimeoutMs: 1000, allowLocal: true, sshKeysDir: wtmp, existingSourceRoots, log: silent,
  });
  let pokes = 0;
  const worker = {
    enqueue() {}, stats: () => ({ maxConcurrent: 1, queued: 0, running: [] }), queueLength: () => 0, poke: () => { pokes++; },
  };
  const chatStore = withChat ? createChatStore({ db }) : undefined;
  const chat = chatStore ? createChatCore({ chatStore, logger: silent }) : undefined;
  const adminRouter = createAdminRouter({ config: { ...ADMIN, trustProxy }, store, worker, repos: registry, publicDir: ADMIN_FIXTURE, chat, chatStore });
  const app = createApp({ config: { apiKey: KEY, trustProxy }, store, worker, repos: registry, logger: silent, adminRouter });
  const server = await startServer(app, 0, '127.0.0.1');
  try {
    await fn({ base: `http://127.0.0.1:${server.address().port}`, store, registry, chatStore, db, workspaceRoot, pokes: () => pokes });
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    closeDb(db);
  }
}

test('admin: a clone repo reports the workspace folder the edit form shows (default workspace 002 AC1)', async () => {
  await withAdminDb(async ({ base, workspaceRoot }) => {
    assert.equal((await send(base, 'POST', '/admin/api/repos', LOCAL)).status, 201);
    const repo = await (await get(base, '/admin/api/repos/loc', AUTH)).json();
    assert.equal(repo.in_place, false);
    assert.equal(repo.workspace_dir, path.join(workspaceRoot, 'loc'));
  });
});

test('admin write: Basic auth before CSRF -> 401 with WWW-Authenticate', async () => {
  await withAdminDb(async ({ base }) => {
    const res = await send(base, 'POST', '/admin/api/repos', LOCAL, W);
    assert.equal(res.status, 401);
    assert.ok(res.headers.get('www-authenticate'));
  });
});

test('admin write: CSRF matrix -> 403 forbidden, nothing written; same-origin and curl-style pass', async () => {
  await withAdminDb(async ({ base, db, registry }) => {
    const noHdr = { ...AUTH, 'content-type': 'application/json' };
    const cases = [
      ['POST', '/admin/api/repos', noHdr],
      ['POST', '/admin/api/repos', { ...noHdr, 'x-admin-request': 'true' }],
      ['POST', '/admin/api/repos', { ...AUTH, ...W, 'content-type': 'text/plain' }],
      ['POST', '/admin/api/repos', { ...AUTH, 'x-admin-request': '1' }],
      ['POST', '/admin/api/repos', { ...AUTH, ...W, 'content-type': 'application/x-www-form-urlencoded' }],
      ['POST', '/admin/api/repos', { ...AUTH, ...W, origin: 'http://evil.example' }],
      ['POST', '/admin/api/repos', { ...AUTH, ...W, origin: 'null' }],
      ['POST', '/admin/api/repos', { ...AUTH, ...W, origin: base.replace('127.0.0.1', 'localhost') }],
      ['POST', '/admin/api/repos', { ...AUTH, ...W, 'sec-fetch-site': 'cross-site' }],
      ['POST', '/admin/api/repos', { ...AUTH, ...W, 'sec-fetch-site': 'same-site' }],
      ['POST', '/admin/api/repos', { ...AUTH, ...W, 'sec-fetch-site': 'none' }],
      ['PATCH', '/admin/api/repos/loc', noHdr],
      ['PUT', '/admin/api/repos/loc/token', noHdr],
      ['DELETE', '/admin/api/repos/loc', noHdr],
      ['POST', '/admin/anything', AUTH],
    ];
    for (const [method, p, headers] of cases) {
      const res = await send(base, method, p, LOCAL, headers);
      assert.equal(res.status, 403, `${method} ${p} ${JSON.stringify(headers)}`);
      assert.match((await res.json()).error, /^forbidden: /);
    }
    assert.equal(db.prepare('SELECT COUNT(*) n FROM audit_log').get().n, 0);
    assert.equal(registry.has('loc'), false);

    let res = await send(base, 'POST', '/admin/api/repos', LOCAL, { ...AUTH, ...W, origin: base, 'sec-fetch-site': 'same-origin' });
    assert.equal(res.status, 201);
    res = await send(base, 'POST', '/admin/api/repos', { id: 'loc2', url: '/srv/loc2.git' });
    assert.equal(res.status, 201);
    assert.equal((await get(base, '/admin/api/repos', AUTH)).status, 200);
  });
});

test('admin write: TRUST_PROXY compares X-Forwarded-Host/-Proto and makes req.ip the client', async () => {
  const proxied = { origin: 'https://agent.example.com', 'x-forwarded-host': 'agent.example.com', 'x-forwarded-proto': 'https' };
  await withAdminDb(async ({ base, db }) => {
    assert.equal((await send(base, 'POST', '/admin/api/repos', LOCAL, { ...AUTH, ...W, ...proxied })).status, 201);
    const bad = { ...AUTH, ...W, ...proxied, 'x-forwarded-proto': 'http' };
    assert.equal((await send(base, 'POST', '/admin/api/repos', { id: 'l2', url: '/srv/l2.git' }, bad)).status, 403);
    const res = await send(base, 'POST', '/admin/api/repos', { id: 'l3', url: '/srv/l3.git' }, { ...AUTH, ...W, 'x-forwarded-for': '203.0.113.9' });
    assert.equal(res.status, 201);
    const row = db.prepare("SELECT ip FROM audit_log WHERE repo_id = 'l3'").get();
    assert.equal(row.ip, '203.0.113.9');
  }, { trustProxy: true });
  await withAdminDb(async ({ base }) => {
    assert.equal((await send(base, 'POST', '/admin/api/repos', LOCAL, { ...AUTH, ...W, ...proxied })).status, 403);
  });
});

test('admin write: POST /admin/api/repos creates repos; validation, duplicate, bad JSON, size limit', async () => {
  await withAdminDb(async ({ base }) => {
    let res = await send(base, 'POST', '/admin/api/repos', LOCAL);
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.id, 'loc');
    assert.equal(body.enabled, true);
    assert.deepEqual(body.auth, { kind: 'local', token: null, ssh_key_path: null });
    assert.equal(body.health, 'never_synced');
    const list = await (await get(base, '/admin/api/repos', AUTH)).json();
    assert.ok(list.some((r) => r.id === 'loc'));
    const pub = await (await get(base, '/repos')).json();
    assert.ok(pub.some((r) => r.id === 'loc' && r.default_branch === 'main'));

    res = await send(base, 'POST', '/admin/api/repos', { id: 'web', url: 'https://github.com/o/web.git' });
    assert.equal(res.status, 400);
    const e1 = await res.json();
    assert.equal(e1.problems, undefined);
    assert.match(e1.error, /token/);

    res = await send(base, 'POST', '/admin/api/repos', { id: 'web', url: 'https://github.com/o/web.git', token: HTTPS_TOKEN });
    assert.equal(res.status, 201);
    const text = await res.text();
    assert.ok(!text.includes(HTTPS_TOKEN));
    assert.equal(JSON.parse(text).auth.token.hint, '1234');

    assert.equal((await send(base, 'POST', '/admin/api/repos', LOCAL)).status, 409);
    res = await send(base, 'POST', '/admin/api/repos', { id: 'Bad!', url: '/srv/x.git' });
    assert.equal(res.status, 400);
    assert.ok(Array.isArray((await res.json()).problems));
    res = await send(base, 'POST', '/admin/api/repos', '{bad');
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: 'invalid JSON body' });
    res = await send(base, 'POST', '/admin/api/repos', JSON.stringify({ ...LOCAL, id: 'big', pad: 'x'.repeat(70_000) }));
    assert.equal(res.status, 413);
    assert.equal((await send(base, 'POST', '/admin/api/repos', [])).status, 400);
  });
});

test('admin write: PUT /admin/api/repos/:id/token is write-only', async () => {
  await withAdminDb(async ({ base }) => {
    await send(base, 'POST', '/admin/api/repos', { id: 'web', url: 'https://github.com/o/web.git', token: HTTPS_TOKEN });
    await send(base, 'POST', '/admin/api/repos', LOCAL);
    const NEW = 'ghp_rotated_value_5678';
    const res = await send(base, 'PUT', '/admin/api/repos/web/token', { token: NEW });
    assert.equal(res.status, 204);
    assert.equal(await res.text(), '');
    const detail = await (await get(base, '/admin/api/repos/web', AUTH)).text();
    assert.equal(JSON.parse(detail).auth.token.hint, '5678');
    assert.ok(!detail.includes(NEW) && !detail.includes(HTTPS_TOKEN));
    const list = await (await get(base, '/admin/api/repos', AUTH)).text();
    assert.ok(!list.includes(NEW));
    const audit = await (await get(base, '/admin/api/audit', AUTH)).text();
    assert.ok(!audit.includes(NEW));
    assert.equal((await send(base, 'PUT', '/admin/api/repos/nope/token', { token: NEW })).status, 404);
    assert.equal((await send(base, 'PUT', '/admin/api/repos/loc/token', { token: NEW })).status, 400);
    assert.equal((await send(base, 'PUT', '/admin/api/repos/web/token', { token: 'a b' })).status, 400);
  });
});

test('admin write: PATCH enable/disable gates POST /<repo>/run-agent; validation; URL change blocked by a running job', async () => {
  await withAdminDb(async ({ base, store, pokes }) => {
    await send(base, 'POST', '/admin/api/repos', LOCAL);
    let res = await send(base, 'PATCH', '/admin/api/repos/loc', { enabled: false });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).enabled, false);
    assert.ok(pokes() >= 1);
    res = await post(base, { prompt: 'x' }, { 'x-api-key': KEY }, 'loc');
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), { error: 'repo disabled' });
    assert.equal((await get(base, '/loc/run-agent')).status, 200);
    assert.equal((await send(base, 'PATCH', '/admin/api/repos/loc', { enabled: true })).status, 200);
    assert.equal((await post(base, { prompt: 'x' }, { 'x-api-key': KEY }, 'loc')).status, 202);

    assert.equal((await send(base, 'PATCH', '/admin/api/repos/loc', { id: 'x' })).status, 400);
    assert.equal((await send(base, 'PATCH', '/admin/api/repos/loc', {})).status, 400);
    assert.equal((await send(base, 'PATCH', '/admin/api/repos/nope', { enabled: false })).status, 404);

    const j = store.create({ prompt: 'p', branch: 'main', repoId: 'loc' });
    store.transition(j.id, 'pulling');
    res = await send(base, 'PATCH', '/admin/api/repos/loc', { url: '/srv/other.git' });
    assert.equal(res.status, 409);
  });
});

test('admin write: DELETE needs no active jobs; history stays filterable', async () => {
  await withAdminDb(async ({ base, store }) => {
    await send(base, 'POST', '/admin/api/repos', LOCAL);
    const j = store.create({ prompt: 'p', branch: 'main', repoId: 'loc' });
    assert.equal((await send(base, 'DELETE', '/admin/api/repos/loc')).status, 409);
    store.transition(j.id, 'failed', { error: 'x' });
    const res = await send(base, 'DELETE', '/admin/api/repos/loc');
    assert.equal(res.status, 204);
    assert.equal((await get(base, '/admin/api/repos/loc', AUTH)).status, 404);
    const gone = await get(base, `/loc/run-agent/${j.id}`);
    assert.equal(gone.status, 404);
    assert.deepEqual(await gone.json(), { error: 'repo not found' });
    const hist = await get(base, '/admin/api/jobs?repo=loc', AUTH);
    assert.equal(hist.status, 200);
    assert.deepEqual((await hist.json()).jobs.map((x) => x.id), [j.id]);
  });
});

test('011 AC6: a successful repo delete removes project:<id> messages; a refused one (409) keeps them', async () => {
  await withAdminDb(async ({ base, store, chatStore }) => {
    await send(base, 'POST', '/admin/api/repos', LOCAL);
    const put = (c) => chatStore.append({ conversationId: c, role: 'system', author: 'notifier', text: 'x' });
    put('project:loc'); put('web'); put('project:other');
    const j = store.create({ prompt: 'p', branch: 'main', repoId: 'loc' });
    assert.equal((await send(base, 'DELETE', '/admin/api/repos/loc')).status, 409);
    assert.equal(chatStore.listAfter('project:loc').length, 1);
    store.transition(j.id, 'failed', { error: 'x' });
    assert.equal((await send(base, 'DELETE', '/admin/api/repos/loc')).status, 204);
    assert.equal(chatStore.listAfter('project:loc').length, 0);
    assert.equal(chatStore.listAfter('web').length, 1);
    assert.equal(chatStore.listAfter('project:other').length, 1);
    assert.equal((await send(base, 'POST', '/admin/api/repos', LOCAL)).status, 201);
    assert.equal(chatStore.listAfter('project:loc').length, 0);
  }, { withChat: true });
});

test('admin write: GET /admin/api/audit lists changes newest first with a cursor, never the token', async () => {
  await withAdminDb(async ({ base }) => {
    await send(base, 'POST', '/admin/api/repos', { id: 'web', url: 'https://github.com/o/web.git', token: 'ghp_first_value_0000' });
    await send(base, 'PUT', '/admin/api/repos/web/token', { token: HTTPS_TOKEN });
    await send(base, 'PATCH', '/admin/api/repos/web', { enabled: false });
    assert.equal((await send(base, 'DELETE', '/admin/api/repos/web')).status, 204);

    const all = await (await get(base, '/admin/api/audit', AUTH)).json();
    assert.deepEqual(all.entries.map((e) => e.action), ['repo.delete', 'repo.disable', 'token.set', 'repo.create']);
    for (const e of all.entries) {
      assert.equal(e.actor, 'ops');
      assert.match(e.ip, /127\.0\.0\.1/);
      assert.equal(e.repo_id, 'web');
    }
    assert.equal(all.next, null);
    const json = JSON.stringify(all.entries);
    assert.ok(!json.includes(HTTPS_TOKEN) && !json.includes('ghp_first_value_0000'));
    assert.match(all.entries.find((e) => e.action === 'token.set').details.token, /set …1234/);

    const p1 = await (await get(base, '/admin/api/audit?limit=2', AUTH)).json();
    assert.equal(p1.entries.length, 2);
    assert.equal(p1.next, p1.entries[1].id);
    const p2 = await (await get(base, `/admin/api/audit?limit=2&before=${p1.next}`, AUTH)).json();
    assert.deepEqual(p2.entries.map((e) => e.action), ['token.set', 'repo.create']);
    assert.equal(p2.next, null);
    assert.deepEqual((await (await get(base, '/admin/api/audit?repo=other', AUTH)).json()).entries, []);
    for (const q of ['limit=0', 'before=abc', 'repo=Bad_Id']) {
      assert.equal((await get(base, `/admin/api/audit?${q}`, AUTH)).status, 400, q);
    }
    assert.equal((await get(base, '/admin/api/audit', {})).status, 401);
  });
});

test('adminConfigFrom passes existingSourceRoots through from the loaded service config (AC5 wiring)', () => {
  const c = adminConfigFrom({ adminUser: 'a', adminPassword: 'p', trustProxy: false, maxConcurrentJobs: 2, existingSourceRoots: ['/srv/projects'], apiKey: 'x' });
  assert.deepEqual(c.existingSourceRoots, ['/srv/projects']);
  assert.equal(c.maxConcurrentJobs, 2);
  assert.equal('apiKey' in c, false);
});

test('adminConfigFrom passes workspaceRoot through, so the summary can report it (default workspace 001 AC1)', () => {
  assert.equal(adminConfigFrom({ workspaceRoot: '/srv/workspaces' }).workspaceRoot, '/srv/workspaces');
});

test('admin write: in-place POST -> 201 with source_path/in_place; bad path -> 400 with problems; list shows in_place for all', async () => {
  const roots = fs.realpathSync(fs.mkdtempSync(path.join(wtmp, 'roots-')));
  const proj = path.join(roots, 'proj');
  fs.mkdirSync(proj);
  await withAdminDb(async ({ base, db }) => {
    const res = await send(base, 'POST', '/admin/api/repos', { id: 'ip', sourcePath: proj });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.source_path, proj);
    assert.equal(body.in_place, true);
    assert.equal(db.prepare("SELECT source_path FROM repos WHERE id='ip'").get().source_path, proj);
    const bad = await send(base, 'POST', '/admin/api/repos', { id: 'ip2', sourcePath: os.tmpdir() });
    assert.equal(bad.status, 400);
    const bb = await bad.json();
    assert.ok(Array.isArray(bb.problems) && bb.problems.some((p) => /outside EXISTING_SOURCE_ROOTS/.test(p)));
    const dup = await send(base, 'POST', '/admin/api/repos', { id: 'ip3', sourcePath: proj });
    assert.equal(dup.status, 409);
    assert.match((await dup.json()).error, /"ip"/);
    await send(base, 'POST', '/admin/api/repos', LOCAL);
    const list = await (await get(base, '/admin/api/repos', AUTH)).json();
    assert.deepEqual(list.map((r) => [r.id, r.in_place]), [['ip', true], ['loc', false]]);
    const one = await (await get(base, '/admin/api/repos/loc', AUTH)).json();
    assert.equal(one.source_path, null);
    assert.equal(one.in_place, false);
  }, { existingSourceRoots: [roots] });
});

test('in-place project: any branch -> 400 and no job queued; no branch -> 202 (AC6)', async () => {
  const IP = [{ id: 'ip', url: '/srv/ip', kind: 'local', defaultBranch: 'main', sshKeyPath: null, sourcePath: '/srv/ip', enabled: true }];
  const reg = createRepoRegistry({
    repoStore: { list: () => IP, getToken: () => null, tokenInfo: () => null }, workspaceRoot: '/tmp/cloud-agent-test-nonexistent', gitTimeoutMs: 1000,
  });
  const store = createJobStore();
  const calls = [];
  const app = createApp({ config: { apiKey: KEY }, store, worker: { enqueue: (id) => calls.push(id) }, repos: reg, logger: silent });
  const server = await startServer(app, 0, '127.0.0.1');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const branch of ['dev', 'main', 'bad branch!']) {
      const res = await post(base, { prompt: 'p', branch }, undefined, 'ip');
      assert.equal(res.status, 400);
      assert.deepEqual(await res.json(), { error: 'branch is not supported for in-place projects' });
    }
    assert.equal(store.list().length, 0);
    assert.equal(calls.length, 0);
    const ok = await post(base, { prompt: 'p' }, undefined, 'ip');
    assert.equal(ok.status, 202);
    assert.equal(calls.length, 1);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

// ---- input requests (task 005 AC3-AC5) ----------------------------------------------------------------------

async function withRequestsAdmin(file, fn) {
  const db = openDb(file);
  migrate(db);
  const repoStore = createRepoStore({ db, keyRing: createKeyRing(crypto.randomBytes(32)) });
  const requests = createRequestStore({ db, insertAudit: repoStore.insertAudit });
  const store = createJobStore(); // fresh and unpersisted, as after a restart without JOBS_FILE
  const worker = { enqueue() {}, stats: () => ({ maxConcurrent: 1, queued: 0, running: [] }), queueLength: () => 0, poke() {} };
  const registry = repos();
  const adminRouter = createAdminRouter({ config: ADMIN, store, worker, repos: registry, requests, logger: silent, publicDir: ADMIN_FIXTURE });
  const app = createApp({ config: { apiKey: KEY }, store, worker, repos: registry, logger: silent, adminRouter });
  const server = await startServer(app, 0, '127.0.0.1');
  try {
    await fn({ base: `http://127.0.0.1:${server.address().port}`, requests, repoStore });
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    closeDb(db);
  }
}
const addRequest = (requests, over) => requests.tx(() => requests.insert({
  repoId: 'web', jobId: 'job_1', sessionId: 's', cwd: '/ws', prompt: 'p', reason: 'asked', question: 'Q?', options: ['a', 'b'], ...over,
}));

test('admin requests: list open|all, repoId filter, newest first, all fields; auth and validation', async () => {
  await withRequestsAdmin(':memory:', async ({ base, requests }) => {
    const old = addRequest(requests);
    const web = addRequest(requests, { jobId: 'job_2' }); // supersedes `old`
    const api = addRequest(requests, { repoId: 'api', jobId: 'job_3', reason: 'failed', question: null, options: [] });
    const list = async (qs) => (await (await get(base, `/admin/api/requests${qs}`, AUTH)).json()).requests;

    const open = await list('?state=open');
    assert.deepEqual(open.map((r) => r.id), [api, web]);
    assert.deepEqual(await list(''), open);
    const { created_at, updated_at, ...rest } = open[1];
    assert.ok(Date.parse(created_at) && Date.parse(updated_at));
    assert.deepEqual(
      [rest.code, rest.repo_id, rest.reason, rest.blocking, rest.question, rest.options, rest.state, rest.job_id],
      [`#${web}`, 'web', 'asked', true, 'Q?', ['a', 'b'], 'open', 'job_2'],
    );
    assert.equal(open[0].blocking, false);
    assert.deepEqual((await list('?state=all')).map((r) => r.id), [api, web, old]);
    assert.deepEqual((await list('?state=all&repoId=web')).map((r) => r.id), [web, old]);
    assert.deepEqual((await list('?state=open&repoId=api')).map((r) => r.id), [api]);

    assert.equal((await get(base, '/admin/api/requests', {})).status, 401);
    assert.equal((await get(base, '/admin/api/requests?state=nope', AUTH)).status, 400);
    assert.equal((await get(base, '/admin/api/requests?repoId=Bad_Id', AUTH)).status, 400);
  });
});

test('admin requests: abandon needs auth + CSRF, is audited, 409 when not open, 404 when unknown', async () => {
  await withRequestsAdmin(':memory:', async ({ base, requests, repoStore }) => {
    const id = addRequest(requests);
    const p = `/admin/api/requests/${id}/abandon`;
    assert.equal((await send(base, 'POST', p, {}, W)).status, 401);
    assert.equal((await send(base, 'POST', p, {}, { ...AUTH, 'content-type': 'application/json' })).status, 403);
    assert.equal(requests.get(id).state, 'open');

    const res = await send(base, 'POST', p, {});
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual([body.state, body.answered_by], ['abandoned', 'ops']);
    const [entry] = repoStore.listAudit().entries;
    assert.deepEqual([entry.action, entry.actor, entry.repo_id, entry.details], ['request.abandon', 'ops', 'web', { request: id }]);

    const again = await send(base, 'POST', p, {});
    assert.equal(again.status, 409);
    assert.deepEqual(await again.json(), { error: `request #${id} is not open` });
    assert.equal(repoStore.listAudit().entries.length, 1);
    for (const bad of ['999', 'abc', '0']) {
      assert.equal((await send(base, 'POST', `/admin/api/requests/${bad}/abandon`, {})).status, 404, bad);
    }
  });
});

test('admin requests: after a restart (new database handle, empty job store) the open request is still listed', async () => {
  const file = path.join(wtmp, 'restart.db');
  let id;
  await withRequestsAdmin(file, async ({ requests }) => { id = addRequest(requests); });
  await withRequestsAdmin(file, async ({ base }) => {
    assert.equal((await get(base, '/admin/api/jobs/job_1', AUTH)).status, 404);
    const { requests } = await (await get(base, '/admin/api/requests?state=open', AUTH)).json();
    assert.deepEqual(requests.map((r) => [r.id, r.job_id, r.question]), [[id, 'job_1', 'Q?']]);
  });
});

// ---- job page data (task 010 AC1, AC2, AC4-AC6) ---------------------------------------------------------------

test('admin jobs: input_request, resumed_by and needs_input follow the request from open to closed', async () => {
  await withRun(async ({ base, store, requests }) => {
    const json = async (p) => (await get(base, `/admin/api${p}`, AUTH)).json();
    const asking = (prompt = 'do it') => {
      const job = store.create({ prompt, branch: 'main', repoId: 'web' });
      store.transition(job.id, 'pulling');
      store.transition(job.id, 'running');
      const id = addRequest(requests, { jobId: job.id, prompt });
      store.transition(job.id, 'succeeded', { request_id: id });
      return { job, id };
    };
    const flags = async () => {
      const list = (await json('/jobs')).jobs;
      assert.deepEqual((await json('/repos/web')).recent_jobs, list);
      return Object.fromEntries(list.map((j) => [j.id, j.needs_input]));
    };

    const a = asking();
    let detail = await json(`/jobs/${a.job.id}`);
    assert.deepEqual(
      [detail.input_request.code, detail.input_request.state, detail.input_request.reason, detail.input_request.question, detail.input_request.options],
      [`#${a.id}`, 'open', 'asked', 'Q?', ['a', 'b']],
    );
    assert.equal(detail.resumed_by, null);
    assert.deepEqual(await flags(), { [a.job.id]: true });

    // answered with a resume job
    const resume = store.create({ prompt: 'a', branch: 'main', repoId: 'web', resumeOf: a.job.id, requestId: a.id });
    requests.markAnswered(a.id, { actor: 'ops', answerJobId: resume.id });
    detail = await json(`/jobs/${a.job.id}`);
    assert.deepEqual([detail.input_request.state, detail.input_request.answered_by, detail.resumed_by], ['answered', 'ops', resume.id]);
    assert.ok(Date.parse(detail.input_request.updated_at));
    const next = await json(`/jobs/${resume.id}`);
    assert.deepEqual([next.resume_of, next.input_request, next.resumed_by], [a.job.id, null, null]); // it only answers
    assert.deepEqual(await flags(), { [a.job.id]: false, [resume.id]: false });

    // answered with a fresh run: a new session, so not "resumed by"
    const b = asking();
    const fresh = store.create({ prompt: 'f', branch: 'main', repoId: 'web', freshRunOf: b.id });
    requests.markAnswered(b.id, { actor: 'ops', answerJobId: fresh.id });
    detail = await json(`/jobs/${b.job.id}`);
    assert.deepEqual([detail.input_request.answer_job_id, detail.resumed_by], [fresh.id, null]);

    // superseded and abandoned requests stay readable and lose the tag
    const c = asking();
    const d = asking();
    assert.equal((await json(`/jobs/${c.job.id}`)).input_request.state, 'superseded');
    assert.equal((await flags())[d.job.id], true);
    assert.equal((await send(base, 'POST', `/admin/api/requests/${d.id}/abandon`, {})).status, 200);
    detail = await json(`/jobs/${d.job.id}`);
    assert.deepEqual([detail.input_request.state, detail.input_request.answered_by], ['abandoned', 'ops']);
    assert.equal((await flags())[d.job.id], false);
  });
});

test('admin jobs: fresh_run_prefix + answer is exactly the prompt the fresh run sends', async () => {
  await withRun(async ({ base, store, requests }) => {
    const job = store.create({ prompt: 'x'.repeat(5000), branch: 'main', repoId: 'web' });
    store.transition(job.id, 'pulling');
    store.transition(job.id, 'running');
    const id = addRequest(requests, { jobId: job.id, prompt: job.prompt });
    store.transition(job.id, 'succeeded', { request_id: id });
    const { input_request: r } = await (await get(base, `/admin/api/jobs/${job.id}`, AUTH)).json();
    const text = 'y'.repeat(8 * 1024);
    const res = await send(base, 'POST', `/admin/api/requests/${id}/fresh-run`, { text });
    assert.equal(res.status, 202);
    assert.equal(store.get((await res.json()).job_id).prompt, r.fresh_run_prefix + text);
  });
});

// ---- admin run + open-request guard (task 006 AC1-AC4) --------------------------------------------------------

async function withRun(fn, { enqueue, insertAudit, interject, messageHandoffWaitMs, workspaceRoot = '/tmp/cloud-agent-test-nonexistent' } = {}) {
  const db = openDb(':memory:');
  migrate(db);
  const repoStore = createRepoStore({ db, keyRing: createKeyRing(crypto.randomBytes(32)) });
  const requests = createRequestStore({ db, insertAudit: insertAudit ?? repoStore.insertAudit });
  const store = createJobStore();
  const calls = [];
  const cancels = [];
  const messages = [];
  const errors = [];
  const logger = { ...silent, error: (m) => errors.push(m) };
  const worker = {
    enqueue: enqueue ?? ((id) => calls.push(id)),
    interject: interject ?? ((id, text, actor) => { messages.push({ id, text, actor }); return { ok: true, via: 'interrupt', next: Promise.resolve('job_next') }; }),
    stats: () => ({ maxConcurrent: 1, queued: 0, running: [] }), queueLength: () => 0, poke() {},
    // like the real worker for a queued job; a pulling/running one only records the request (the kill is async)
    cancel: (id, actor) => {
      const j = store.get(id);
      if (!j || ['succeeded', 'failed', 'timeout', 'cancelled'].includes(j.status)) return false;
      if (j.status !== 'queued' && cancels.some(([cid]) => cid === id)) return 'pending';
      cancels.push([id, actor]);
      if (j.status === 'queued') store.transition(id, 'cancelled', { error: `Cancelled by ${actor}`, cancelled_by: actor });
      return 'cancelled';
    },
  };
  const list = [...REPOS, { ...REPOS[0], id: 'off', enabled: false }, { ...REPOS[0], id: 'prod', projectType: 'deploy' }];
  const registry = createRepoRegistry({
    repoStore: { list: () => list, getToken: () => null, tokenInfo: () => null }, workspaceRoot, gitTimeoutMs: 1000,
  });
  const adminRouter = createAdminRouter({ config: ADMIN, store, worker, repos: registry, requests, logger, publicDir: ADMIN_FIXTURE, messageHandoffWaitMs });
  const app = createApp({ config: { apiKey: KEY }, store, worker, repos: registry, requests, logger, adminRouter, messageHandoffWaitMs });
  const server = await startServer(app, 0, '127.0.0.1');
  const base = `http://127.0.0.1:${server.address().port}`;
  const run = (body, { repo = 'web', headers = { ...AUTH, 'x-admin-request': '1' } } = {}) => fetch(`${base}/admin/api/repos/${repo}/run`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const audit = () => repoStore.listAudit({ limit: 50 }).entries.reverse();
  try {
    await fn({ base, run, store, calls, cancels, messages, errors, requests, audit });
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    closeDb(db);
  }
}

test('admin run: 202 {job_id}, queued on the default branch with the admin user as actor (task 006 AC1)', async () => {
  await withRun(async ({ run, store, calls }) => {
    const res = await run({ prompt: 'do it' });
    assert.equal(res.status, 202);
    const body = await res.json();
    assert.deepEqual(Object.keys(body), ['job_id']);
    assert.deepEqual(calls, [body.job_id]);
    const job = store.get(body.job_id);
    assert.deepEqual([job.repo_id, job.branch, job.prompt, job.actor], ['web', 'dev', 'do it', 'ops']);
  });
});

test('admin run: auth, CSRF, prompt rules, unknown and disabled repo (task 006 AC1)', async () => {
  await withRun(async ({ base, run, calls }) => {
    assert.equal((await run({ prompt: 'p' }, { headers: { 'x-admin-request': '1' } })).status, 401);
    assert.equal((await run({ prompt: 'p' }, { headers: { 'x-api-key': KEY, 'x-admin-request': '1' } })).status, 401);
    assert.equal((await run({ prompt: 'p' }, { headers: AUTH })).status, 403);
    for (const body of [{}, { prompt: '  ' }, { prompt: 5 }, []]) assert.equal((await run(body)).status, 400);
    const long = await run({ prompt: 'x'.repeat(8193) });
    assert.equal(long.status, 400);
    assert.deepEqual(await long.json(), { error: 'prompt exceeds 8192 bytes' });
    assert.equal((await run({ prompt: 'é'.repeat(4097) })).status, 400); // bytes, not characters
    assert.equal(calls.length, 0);
    assert.equal((await run({ prompt: 'x'.repeat(8192) })).status, 202);

    for (const [repo, status] of [['nope', 404], ['off', 409]]) {
      const admin = await run({ prompt: 'p' }, { repo });
      const api = await post(base, { prompt: 'p' }, undefined, repo);
      assert.deepEqual([admin.status, api.status], [status, status], repo);
      assert.deepEqual(await admin.json(), await api.json());
    }
    assert.equal(calls.length, 1);
  });
});

test('open blocking request: 409 with the code for API and admin, nothing created (task 006 AC2)', async () => {
  for (const reason of ['asked', 'max_turns']) {
    await withRun(async ({ base, run, store, calls, requests, audit }) => {
      const id = addRequest(requests, { reason });
      const expected = { error: `project waits for an answer to #${id}`, request: id };
      for (const res of [await run({ prompt: 'p' }), await post(base, { prompt: 'p' }), await post(base, { prompt: 'p', force: false })]) {
        assert.equal(res.status, 409);
        assert.deepEqual(await res.json(), expected);
      }
      assert.deepEqual([store.list(), calls, audit()], [[], [], []]);
      assert.equal(requests.get(id).state, 'open');
      assert.equal((await post(base, { prompt: 'p' }, undefined, 'api')).status, 202); // another project
    });
  }
});

test('open advisory request does not block submission and stays open (task 006 AC2)', async () => {
  for (const reason of ['failed', 'timeout']) {
    await withRun(async ({ base, run, requests }) => {
      const id = addRequest(requests, { reason });
      assert.equal((await post(base, { prompt: 'p' })).status, 202);
      assert.equal((await run({ prompt: 'p', force: true })).status, 202);
      assert.equal(requests.get(id).state, 'open'); // abandoned only when a job starts
    });
  }
});

test('force: abandons with the actor, audits request.abandon forced, then queues (task 006 AC3)', async () => {
  for (const [actor, submit] of [['ops', ({ run }) => run({ prompt: 'p', force: true })], ['api', ({ base }) => post(base, { prompt: 'p', force: true })]]) {
    await withRun(async (ctx) => {
      const id = addRequest(ctx.requests);
      assert.equal((await submit(ctx)).status, 202);
      const r = ctx.requests.get(id);
      assert.deepEqual([r.state, r.answered_by], ['abandoned', actor]);
      assert.equal(ctx.calls.length, 1);
      const [abandon, create] = ctx.audit();
      assert.deepEqual([abandon.action, abandon.actor, abandon.details], ['request.abandon', actor, { request: id, forced: true }]);
      assert.equal(create.action, 'job.create');
    });
  }
});

test('force: the abandon and its audit row are one transaction (task 006 AC3)', async () => {
  await withRun(async ({ run, store, requests }) => {
    const id = addRequest(requests);
    assert.equal((await run({ prompt: 'p', force: true })).status, 500);
    assert.equal(requests.get(id).state, 'open');
    assert.deepEqual(store.list(), []);
  }, { insertAudit: () => { throw new Error('disk full'); } });
});

test('force: a queueing failure is returned and logged; the request stays abandoned (task 006 AC3)', async () => {
  await withRun(async ({ run, store, errors, requests }) => {
    const id = addRequest(requests);
    const res = await run({ prompt: 'p', force: true });
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { error: 'internal error' });
    assert.match(errors[0], /could not queue a job for web/);
    assert.equal(requests.get(id).state, 'abandoned');
    assert.deepEqual(store.list().map((j) => j.status), ['failed']);
  }, { enqueue: () => { throw new Error('queue broken'); } });
});

test('every job creation is audited job.create without the prompt (task 006 AC4)', async () => {
  await withRun(async ({ base, run, audit }) => {
    const a = await (await post(base, { prompt: 'secret words api' })).json();
    const b = await (await run({ prompt: 'secret words admin' }, { repo: 'api' })).json();
    const rows = audit();
    assert.deepEqual(rows.map((e) => [e.action, e.actor, e.repo_id ?? e.repoId, e.details]), [
      ['job.create', 'api', 'web', { job: a.id }],
      ['job.create', 'ops', 'api', { job: b.job_id }],
    ]);
    assert.ok(!JSON.stringify(rows).includes('secret words'));
  });
});

test('force that is not a boolean is a 400 on both routes; nothing is abandoned or queued (task 006 AC2)', async () => {
  await withRun(async ({ base, run, calls, requests }) => {
    const id = addRequest(requests);
    for (const force of ['true', 1]) {
      for (const res of [await run({ prompt: 'p', force }), await post(base, { prompt: 'p', force })]) {
        assert.equal(res.status, 400);
        assert.deepEqual(await res.json(), { error: 'force must be a boolean' });
      }
    }
    assert.deepEqual([requests.get(id).state, calls], ['open', []]);
  });
});

test('long: stored on the job by both routes; a non-boolean is a 400 and nothing is queued (task 025 AC2)', async () => {
  await withRun(async ({ base, run, calls, store }) => {
    const a = await (await post(base, { prompt: 'p', long: true })).json();
    const b = await (await run({ prompt: 'p', long: true })).json();
    const c = await (await post(base, { prompt: 'p' })).json();
    assert.deepEqual([store.get(a.id).long, store.get(b.job_id).long, store.get(c.id).long], [true, true, undefined]);
    const before = calls.length;
    for (const res of [await run({ prompt: 'p', long: 'yes' }), await post(base, { prompt: 'p', long: 1 })]) {
      assert.equal(res.status, 400);
      assert.deepEqual(await res.json(), { error: 'long must be a boolean' });
    }
    assert.equal(calls.length, before);
  });
});

test('admin run ignores a branch in the body and uses the default branch (task 006 AC1)', async () => {
  await withRun(async ({ run, store }) => {
    const { job_id } = await (await run({ prompt: 'p', branch: 'other' })).json();
    assert.equal(store.get(job_id).branch, 'dev');
  });
});

test('a failed job.create audit write is logged and the job stays queued (task 006 AC4)', async () => {
  const insertAudit = (e) => { if (e.action === 'job.create') throw new Error('disk full'); };
  await withRun(async ({ run, store, calls, errors }) => {
    const res = await run({ prompt: 'p' });
    assert.equal(res.status, 202);
    const { job_id } = await res.json();
    assert.equal(store.get(job_id).status, 'queued');
    assert.deepEqual(calls, [job_id]);
    assert.match(errors[0], /could not audit job\.create/);
  }, { insertAudit });
});

// ---- answer a request (task 007 AC1) ---------------------------------------------------------------------------

test('admin answer: auth + CSRF, 202 {job_id}, 400 on a bad option, 404 unknown, 409 on a second answer (task 007 AC1)', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'answer-')));
  try {
    fs.mkdirSync(path.join(dir, 'web'));
    await withRun(async ({ base, store, calls, requests, audit }) => {
      const id = addRequest(requests, { cwd: path.join(dir, 'web') });
      const p = `/admin/api/requests/${id}/answer`;
      assert.equal((await send(base, 'POST', p, { option: 2 }, W)).status, 401);
      assert.equal((await send(base, 'POST', p, { option: 2 }, { ...AUTH, 'content-type': 'application/json' })).status, 403);
      assert.equal((await send(base, 'POST', p, { option: 3 })).status, 400);
      assert.equal((await send(base, 'POST', '/admin/api/requests/999/answer', { option: 1 })).status, 404);
      assert.deepEqual([requests.get(id).state, calls], ['open', []]);

      const res = await send(base, 'POST', p, { option: 2 });
      assert.equal(res.status, 202);
      const body = await res.json();
      assert.deepEqual(body, { job_id: calls[0] });
      assert.deepEqual([store.get(body.job_id).prompt, store.get(body.job_id).actor], ['b', 'ops']);
      assert.deepEqual(audit().map((e) => [e.action, e.actor]), [['job.resume', 'ops']]);

      const again = await send(base, 'POST', p, { text: 'x' });
      assert.equal(again.status, 409);
      assert.deepEqual(await again.json(), { error: 'already answered or abandoned' });
      assert.equal(store.list().length, 1);
    }, { workspaceRoot: dir });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---- public requests API (task 020) ----------------------------------------------------------------------------

const KEYED = { 'x-api-key': KEY };
const sendKey = (base, p, body, headers = KEYED) => fetch(`${base}${p}`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
});
const PUBLIC_KEYS = ['code', 'created_at', 'detail', 'id', 'job_id', 'options', 'question', 'reason', 'resume_after', 'state', 'updated_at'];

test('public requests: list filters by state, is newest first, scoped to the repo, whitelists fields (AC1)', async () => {
  await withRun(async ({ base, requests }) => {
    const a = addRequest(requests, { jobId: 'job_a' });
    const b = addRequest(requests, { jobId: 'job_b' }); // supersedes a
    const other = addRequest(requests, { repoId: 'api', jobId: 'job_c' });
    requests.markAnswered(b, { actor: 'ops', answerJobId: 'job_x' });
    const c = addRequest(requests, { jobId: 'job_d' });
    const list = async (qs = '') => (await (await get(base, `/web/requests${qs}`)).json()).requests;

    assert.deepEqual((await list()).map((r) => r.id), [c, b, a]);
    assert.deepEqual((await list('?state=open')).map((r) => r.id), [c]);
    assert.deepEqual((await list('?state=answered')).map((r) => r.id), [b]);
    assert.deepEqual((await list('?state=superseded')).map((r) => r.id), [a]);
    assert.deepEqual(await list('?state=abandoned'), []);
        assert.deepEqual((await (await get(base, '/api/requests')).json()).requests.map((r) => r.id), [other]);
    assert.equal((await get(base, '/web/requests?state=nope')).status, 400);

    const [first] = await list('?state=open');
    assert.deepEqual(Object.keys(first).sort(), PUBLIC_KEYS);
    assert.equal(first.code, `#${c}`);
    assert.deepEqual(first.options, ['a', 'b']);
    assert.ok(!JSON.stringify(first).includes('/ws'));
  });
});

test('public requests: the list holds at most 100 requests (AC1)', async () => {
  await withRun(async ({ base, requests }) => {
    for (let i = 0; i < 105; i += 1) addRequest(requests, { jobId: `job_${i}` });
    const { requests: list } = await (await get(base, '/web/requests')).json();
    assert.equal(list.length, 100);
    assert.ok(list[0].id > list[99].id);
  });
});

test('public requests: GET one; another repo\'s request and an unknown id are 404 (AC2)', async () => {
  await withRun(async ({ base, requests }) => {
    const id = addRequest(requests);
    const other = addRequest(requests, { repoId: 'api', jobId: 'job_o' });
    const res = await get(base, `/web/requests/${id}`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(Object.keys(body).sort(), PUBLIC_KEYS);
    assert.equal(body.id, id);
    for (const p of [`/web/requests/${other}`, '/web/requests/9999', '/web/requests/abc', '/web/requests/0']) {
      const r = await get(base, p);
      assert.equal(r.status, 404, p);
      assert.deepEqual(await r.json(), { error: 'request not found' });
    }
    assert.equal((await sendKey(base, `/web/requests/${other}/answer`, { option: 1 })).status, 404);
    assert.equal(requests.get(other).state, 'open');
  });
});

test('public requests: answer by option or text -> 202 {id, status}, actor api, audited job.resume (AC3)', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pub-answer-')));
  try {
    fs.mkdirSync(path.join(dir, 'web'));
    await withRun(async ({ base, store, calls, requests, audit }) => {
      const cwd = path.join(dir, 'web');
      const id = addRequest(requests, { cwd });
      const p = `/web/requests/${id}/answer`;
      assert.equal((await sendKey(base, p, { option: 3 })).status, 400);
      assert.deepEqual([requests.get(id).state, calls], ['open', []]);

      const res = await sendKey(base, p, { option: 2 });
      assert.equal(res.status, 202);
      const body = await res.json();
      assert.deepEqual(Object.keys(body), ['id', 'status']);
      assert.deepEqual([body.id, body.status], [calls[0], 'queued']);
      assert.deepEqual([store.get(body.id).prompt, store.get(body.id).actor], ['b', 'api']);
      assert.deepEqual([requests.get(id).state, requests.get(id).answered_by], ['answered', 'api']);
      assert.deepEqual(audit().map((e) => [e.action, e.actor]), [['job.resume', 'api']]);

      const again = await sendKey(base, p, { text: 'x' });
      assert.equal(again.status, 409);
      assert.deepEqual(await again.json(), { error: 'already answered or abandoned' });

      const t = addRequest(requests, { cwd, jobId: 'job_t' });
      const byText = await sendKey(base, `/web/requests/${t}/answer`, { text: 'free text' });
      assert.equal(byText.status, 202);
      assert.equal(store.get((await byText.json()).id).prompt, 'free text');
    }, { workspaceRoot: dir });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('public requests: a workspace that moved answers 409 with fallback fresh-run (AC3)', async () => {
  await withRun(async ({ base, calls, requests }) => {
    const id = addRequest(requests, { cwd: '/gone' });
    const res = await sendKey(base, `/web/requests/${id}/answer`, { option: 1 });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).fallback, 'fresh-run');
    assert.deepEqual([requests.get(id).state, calls], ['open', []]);
  });
});

test('public requests: a deploy project\'s request is answered without a card (AC4)', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pub-deploy-')));
  try {
    fs.mkdirSync(path.join(dir, 'prod'));
    await withRun(async ({ base, calls, requests, audit }) => {
      const id = addRequest(requests, { repoId: 'prod', cwd: path.join(dir, 'prod') });
      const res = await sendKey(base, `/prod/requests/${id}/answer`, { option: 1 });
      assert.equal(res.status, 202);
      assert.deepEqual(calls, [(await res.json()).id]);
      assert.deepEqual([requests.get(id).state, audit().map((e) => e.actor)], ['answered', ['api']]);
    }, { workspaceRoot: dir });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('public requests: 401 without or with a wrong key, 404 for an unknown repo (AC5)', async () => {
  await withRun(async ({ base, calls, requests }) => {
    const id = addRequest(requests);
    for (const headers of [{}, { 'x-api-key': 'wrong' }]) {
      assert.equal((await get(base, '/web/requests', headers)).status, 401);
      assert.equal((await get(base, `/web/requests/${id}`, headers)).status, 401);
      assert.equal((await sendKey(base, `/web/requests/${id}/answer`, { option: 1 }, headers)).status, 401);
    }
    for (const p of ['/nope/requests', '/nope/requests/1']) {
      const r = await get(base, p);
      assert.equal(r.status, 404, p);
      assert.deepEqual(await r.json(), { error: 'repo not found' });
    }
    assert.equal((await sendKey(base, '/nope/requests/1/answer', { option: 1 })).status, 404);
    assert.deepEqual([requests.get(id).state, calls], ['open', []]);
  });
});

// ---- fresh run with context (task 008 AC1) ---------------------------------------------------------------------

test('admin fresh-run: auth + CSRF, 202 {job_id}, 400, 404, 409 on a second call (task 008 AC1)', async () => {
  await withRun(async ({ base, store, calls, requests, audit }) => {
    const id = addRequest(requests, { cwd: '/gone' });
    const p = `/admin/api/requests/${id}/fresh-run`;
    assert.equal((await send(base, 'POST', p, { option: 2 }, W)).status, 401);
    assert.equal((await send(base, 'POST', p, { option: 2 }, { ...AUTH, 'content-type': 'application/json' })).status, 403);
    assert.equal((await send(base, 'POST', p, { option: 3 })).status, 400);
    assert.equal((await send(base, 'POST', '/admin/api/requests/999/fresh-run', { option: 1 })).status, 404);
    assert.deepEqual([requests.get(id).state, calls], ['open', []]);

    const res = await send(base, 'POST', p, { option: 2 });
    assert.equal(res.status, 202);
    const body = await res.json();
    assert.deepEqual(body, { job_id: calls[0] });
    assert.equal(store.get(body.job_id).fresh_run_of, id);
    assert.deepEqual(audit().map((e) => [e.action, e.actor]), [['job.create', 'ops']]);

    assert.equal((await send(base, 'POST', p, { text: 'x' })).status, 409);
    assert.equal(store.list().length, 1);
  });
});

test('admin write: project metadata round-trips over POST/PATCH/GET; violations -> 400 problems (digest 001 AC2, AC3)', async () => {
  await withAdminDb(async ({ base, db }) => {
    let res = await send(base, 'POST', '/admin/api/repos', { ...LOCAL, projectType: 'deploy', description: 'Prod', statusFile: 'STATUS.md' });
    assert.equal(res.status, 201);
    const pick = (b) => [b.project_type, b.description, b.status_file];
    assert.deepEqual(pick(await res.json()), ['deploy', 'Prod', 'STATUS.md']);

    for (const bad of [{ statusFile: '../x' }, { statusFile: '/etc/passwd' }, { description: 'a'.repeat(600) }, { projectType: 'x' }]) {
      res = await send(base, 'PATCH', '/admin/api/repos/loc', bad);
      assert.equal(res.status, 400, JSON.stringify(bad));
      assert.equal((await res.json()).problems.length, 1);
    }
    res = await send(base, 'POST', '/admin/api/repos', { id: 'l2', url: '/srv/l2.git', statusFile: '../x' });
    assert.equal(res.status, 400);

    res = await send(base, 'PATCH', '/admin/api/repos/loc', { description: 'New' });
    assert.equal(res.status, 200);
    assert.deepEqual(pick(await res.json()), ['deploy', 'New', 'STATUS.md']);
    assert.deepEqual(pick(await (await get(base, '/admin/api/repos/loc', AUTH)).json()), ['deploy', 'New', 'STATUS.md']);
    const row = db.prepare("SELECT details FROM audit_log WHERE action = 'repo.update'").get();
    assert.deepEqual(JSON.parse(row.details), { description: { from: 'Prod', to: 'New' } });
  });
});

test('admin write: run limits round-trip over POST/PATCH; violations -> 400 problems; summary exposes the globals (interactive-long-running-jobs 004 AC2)', async () => {
  await withAdminDb(async ({ base }) => {
    let res = await send(base, 'POST', '/admin/api/repos', { ...LOCAL, jobTimeoutSeconds: 3600, idleTimeoutSeconds: 600, maxTurns: 0 });
    assert.equal(res.status, 201);
    const pick = (b) => [b.job_timeout_seconds, b.idle_timeout_seconds, b.max_turns];
    assert.deepEqual(pick(await res.json()), [3600, 600, 0]);
    for (const bad of [{ jobTimeoutSeconds: 0 }, { idleTimeoutSeconds: -5 }, { maxTurns: 10001 }, { maxTurns: 'x' }, { idleTimeoutSeconds: 4000 }]) {
      res = await send(base, 'PATCH', '/admin/api/repos/loc', bad);
      assert.equal(res.status, 400, JSON.stringify(bad));
      assert.equal((await res.json()).problems.length, 1);
    }
    res = await send(base, 'PATCH', '/admin/api/repos/loc', { maxTurns: null });
    assert.equal(res.status, 200);
    assert.deepEqual(pick(await res.json()), [3600, 600, null]);
  });
});

test('adminConfigFrom exposes the global run limits for the form placeholders (interactive-long-running-jobs 004 AC4)', () => {
  assert.deepEqual(adminConfigFrom({ jobTimeoutMs: 21_600_000, jobIdleTimeoutMs: 1_800_000, claudeMaxTurns: 300 }).runLimits,
    { job_timeout_seconds: 21600, idle_timeout_seconds: 1800, max_turns: 300 });
});

test('admin digest: Basic auth required; returns the admin view; ?project filters; unknown project -> 404 (AC6)', async () => {
  const store = createJobStore();
  const worker = { enqueue() {}, stats: () => ({ maxConcurrent: 1, queued: 0, running: [] }), queueLength: () => 0 };
  const registry = repos();
  const done = store.create({ prompt: 'p', branch: 'dev', repoId: 'web' });
  store.transition(done.id, 'pulling');
  store.transition(done.id, 'running');
  store.transition(done.id, 'succeeded', { result: 'see /srv/web' });
  const adminRouter = createAdminRouter({
    config: ADMIN, store, worker, repos: registry, persistence: false, publicDir: ADMIN_FIXTURE,
    listOpenRequests: () => [{ repo_id: 'api', code: '#1', reason: 'asked', blocking: true, question: 'q?', options: [] }],
  });
  const app = createApp({ config: { apiKey: KEY }, store, worker, repos: registry, logger: silent, adminRouter });
  const server = await startServer(app, 0, '127.0.0.1');
  const base = `http://127.0.0.1:${server.address().port}`;
  const auth = { authorization: `Basic ${Buffer.from(`${ADMIN.adminUser}:${ADMIN.adminPassword}`).toString('base64')}` };
  const digest = (query = '', headers = auth) => fetch(`${base}/admin/api/digest${query}`, { headers });
  try {
    assert.equal((await digest('', {})).status, 401);
    assert.equal((await digest('', { 'x-api-key': KEY })).status, 401);

    const res = await digest();
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.view, 'admin');
    assert.equal(body.global.jobs_persisted, false);
    assert.deepEqual(body.projects.map((p) => p.id), ['web', 'api']);
    assert.equal(body.projects[0].last_job.result, 'see /srv/web');
    assert.equal(body.projects[1].open_request.code, '#1');

    const one = await (await digest('?project=api')).json();
    assert.deepEqual(one.projects.map((p) => p.id), ['api']);

    for (const q of ['?project=unknown', '?project=..%2Fx', '?project=web&project=api']) {
      const r = await digest(q);
      assert.equal(r.status, 404, q);
      assert.deepEqual(await r.json(), { error: 'repo not found' });
    }
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

test('admin digest: ?project includes the status file head; the full digest does not (digest 003 AC1, AC3, AC4)', async () => {
  await withAdminDb(async ({ base, registry }) => {
    assert.equal((await send(base, 'POST', '/admin/api/repos', { ...LOCAL, statusFile: 'STATUS.md' })).status, 201);
    const ws = (await (await get(base, '/admin/api/repos/loc', AUTH)).json()).workspace_dir;
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'STATUS.md'), 'feature X: done');
    assert.equal(registry.hasStatusFile('loc'), true);

    const [one] = (await (await get(base, '/admin/api/digest?project=loc', AUTH)).json()).projects;
    assert.deepEqual([one.status_text, one.status_truncated, one.started], ['feature X: done', false, true]);

    const [all] = (await (await get(base, '/admin/api/digest', AUTH)).json()).projects;
    assert.equal(all.started, true);
    assert.ok(!('status_text' in all));
  });
});

// ---- orchestrator-chat 001 AC4: chat messages routes ----
async function withChat(fn) {
  const { createChatStore } = await import('../src/chatStore.js');
  const { createChatCore } = await import('../src/chat/core.js');
  const db = openDb(':memory:');
  migrate(db);
  const store = createJobStore();
  const worker = { enqueue() {}, stats: () => ({ maxConcurrent: 1, queued: 0, running: [] }), queueLength: () => 0, poke() {} };
  const registry = repos();
  const chatStore = createChatStore({ db });
  const chat = createChatCore({ chatStore, logger: silent });
  const actionCalls = [];
  const chatActions = {
    confirm: (id, ctx) => { actionCalls.push(['confirm', id, ctx]); return id === 7 ? { ok: true, status: 200, body: { state: 'confirmed' } } : { ok: false, status: 409, body: { error: 'action is cancelled' } }; },
    cancel: (id, ctx) => { actionCalls.push(['cancel', id, ctx]); return { ok: true, status: 200, body: { state: 'cancelled' } }; },
  };
  const adminRouter = createAdminRouter({ config: ADMIN, store, worker, repos: registry, chat, chatStore, chatActions, publicDir: ADMIN_FIXTURE });
  const app = createApp({ config: { apiKey: KEY }, store, worker, repos: registry, logger: silent, adminRouter });
  const server = await startServer(app, 0, '127.0.0.1');
  try {
    await fn({ base: `http://127.0.0.1:${server.address().port}`, chat, chatStore, actionCalls });
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    closeDb(db);
  }
}

test('chat routes: Basic auth required (401) and CSRF enforced on POST (403), nothing stored (AC4)', async () => {
  await withChat(async ({ base, chatStore }) => {
    assert.equal((await get(base, '/admin/api/chat/messages', {})).status, 401);
    assert.equal((await get(base, '/admin/api/chat/messages', { 'x-api-key': KEY })).status, 401);
    assert.equal((await send(base, 'POST', '/admin/api/chat/messages', { text: 'hi' }, W)).status, 401);
    assert.equal((await send(base, 'POST', '/admin/api/chat/messages', { text: 'hi' }, { ...AUTH, 'content-type': 'application/json' })).status, 403);
    assert.equal((await send(base, 'POST', '/admin/api/chat/messages', { text: 'hi' }, { ...AUTH, ...W, 'sec-fetch-site': 'cross-site' })).status, 403);
    assert.deepEqual(chatStore.listAfter('web'), []);
  });
});

test('chat POST -> 202 {id}; GET returns the user message (author = admin) then the system reply, in order, with meta parsed (AC4, AC6)', async () => {
  await withChat(async ({ base }) => {
    const res = await send(base, 'POST', '/admin/api/chat/messages', { text: '/status' });
    assert.equal(res.status, 202);
    const body = await res.json();
    assert.deepEqual(Object.keys(body), ['id']);
    assert.equal(typeof body.id, 'number');

    const list = await (await get(base, '/admin/api/chat/messages?conversation=web&after=0', AUTH)).json();
    assert.deepEqual(list.messages.map((m) => [m.role, m.author, m.conversation_id]), [['user', 'ops', 'web'], ['system', 'system', 'web']]);
    assert.equal(list.messages[0].id, body.id);
    assert.ok(list.messages[1].id > body.id);
    assert.deepEqual(list.messages[0].meta, { pending: false });
    assert.equal(typeof list.messages[1].meta, 'object');

    const after = await (await get(base, `/admin/api/chat/messages?after=${body.id}`, AUTH)).json();
    assert.deepEqual(after.messages.map((m) => m.role), ['system']);
    const lim = await (await get(base, '/admin/api/chat/messages?limit=1', AUTH)).json();
    assert.equal(lim.messages.length, 1);
  });
});

test('chat GET shows meta.pending = true while an async handler has not replied (AC6)', async () => {
  await withChat(async ({ base, chat }) => {
    let release;
    chat.addHandler(async (ctx) => { await new Promise((r) => { release = r; }); ctx.reply({ text: 'done' }); return true; });
    const { id } = await (await send(base, 'POST', '/admin/api/chat/messages', { text: 'q' })).json();
    const [m] = (await (await get(base, '/admin/api/chat/messages', AUTH)).json()).messages;
    assert.equal(m.id, id);
    assert.equal(m.meta.pending, true);
    release();
    await new Promise((r) => setTimeout(r, 20));
    const msgs = (await (await get(base, '/admin/api/chat/messages', AUTH)).json()).messages;
    assert.deepEqual(msgs.map((x) => x.meta.pending ?? null), [false, null]);
  });
});

test('chat POST validates text: missing, empty, non-string, > 8 kB -> 400 {error}; admin body limit stays 64 kB (AC4)', async () => {
  await withChat(async ({ base, chatStore }) => {
    for (const body of [{}, { text: '' }, { text: '  ' }, { text: 5 }, { text: 'x'.repeat(8 * 1024 + 1) }]) {
      const res = await send(base, 'POST', '/admin/api/chat/messages', body);
      assert.equal(res.status, 400, JSON.stringify(body).slice(0, 40));
      assert.equal(typeof (await res.json()).error, 'string');
    }
    assert.equal((await send(base, 'POST', '/admin/api/chat/messages', { text: 'x'.repeat(70 * 1024) })).status, 413);
    assert.deepEqual(chatStore.listAfter('web'), []);
    assert.equal((await send(base, 'POST', '/admin/api/chat/messages', { text: 'x'.repeat(8 * 1024) })).status, 202);
  });
});

test('chat GET validates conversation, after and limit -> 400 (AC4)', async () => {
  await withChat(async ({ base }) => {
    for (const q of ['?after=-1', '?after=abc', '?limit=0', '?limit=201', '?limit=x', '?conversation=a%20b', '?after=1&after=2']) {
      assert.equal((await get(base, `/admin/api/chat/messages${q}`, AUTH)).status, 400, q);
    }
    assert.equal((await get(base, '/admin/api/chat/messages?limit=200', AUTH)).status, 200);
    assert.deepEqual(await (await get(base, '/admin/api/chat/messages?conversation=other', AUTH)).json(), { messages: [] });
  });
});

// ---- orchestrator-chat 005: action routes need Basic auth and the CSRF header ----
test('chat action routes: 401 without auth, 403 without CSRF headers, otherwise the action result (005 AC3, AC4)', async () => {
  await withChat(async ({ base, actionCalls }) => {
    for (const verb of ['confirm', 'cancel']) {
      const url = `/admin/api/chat/actions/7/${verb}`;
      assert.equal((await send(base, 'POST', url, {}, W)).status, 401);
      assert.equal((await send(base, 'POST', url, {}, { ...AUTH, 'content-type': 'application/json' })).status, 403);
      assert.equal((await send(base, 'POST', url, {}, { ...AUTH, ...W, 'sec-fetch-site': 'cross-site' })).status, 403);
    }
    assert.deepEqual(actionCalls, []);
    const ok = await send(base, 'POST', '/admin/api/chat/actions/7/confirm', {});
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { state: 'confirmed' });
    assert.deepEqual(actionCalls[0].slice(0, 2), ['confirm', 7]);
    assert.equal(actionCalls[0][2].actor, ADMIN.adminUser);
    const conflict = await send(base, 'POST', '/admin/api/chat/actions/8/confirm', {});
    assert.equal(conflict.status, 409);
    assert.equal((await send(base, 'POST', '/admin/api/chat/actions/8/cancel', {})).status, 200);
    assert.equal((await send(base, 'POST', '/admin/api/chat/actions/abc/confirm', {})).status, 404);
    assert.equal((await send(base, 'POST', '/admin/api/chat/actions/0/cancel', {})).status, 404);
  });
});

test('chat routes do not exist without a chat core (AC4)', async () => {
  await withAdmin(async ({ base }) => {
    assert.equal((await get(base, '/admin/api/chat/messages', AUTH)).status, 404);
  });
});

// ---- orchestrator-chat 009 AC1, AC2: project conversations over the admin chat API ----
test('chat POST conversation: web by default, project:<existing> stored under that id, 202 {id} (009 AC1)', async () => {
  await withChat(async ({ base, chatStore }) => {
    const a = await send(base, 'POST', '/admin/api/chat/messages', { text: 'x', conversation: 'project:web' });
    assert.equal(a.status, 202);
    const { id } = await a.json();
    assert.equal(chatStore.get(id).conversation_id, 'project:web');
    const b = await send(base, 'POST', '/admin/api/chat/messages', { text: 'x', conversation: 'web' });
    assert.equal(b.status, 202);
    assert.equal(chatStore.get((await b.json()).id).conversation_id, 'web');
    const c = await send(base, 'POST', '/admin/api/chat/messages', { text: 'x' });
    assert.equal(chatStore.get((await c.json()).id).conversation_id, 'web');
  });
});

test('chat POST conversation: unknown project 404, malformed value 400, nothing stored (009 AC1)', async () => {
  await withChat(async ({ base, chatStore }) => {
    const missing = await send(base, 'POST', '/admin/api/chat/messages', { text: 'x', conversation: 'project:does-not-exist' });
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { error: 'project not found' });
    for (const conversation of ['zalo:x', 'project:Bad!', 'foo', 'project:', 5, null, `project:${'a'.repeat(41)}`]) {
      const res = await send(base, 'POST', '/admin/api/chat/messages', { text: 'x', conversation });
      assert.equal(res.status, 400, String(conversation));
      assert.deepEqual(await res.json(), { error: 'conversation is invalid' });
    }
    for (const c of ['web', 'project:web', 'project:does-not-exist']) assert.deepEqual(chatStore.listAfter(c), []);
  });
});

test('chat GET isolates web, project:web and project:api (009 AC2)', async () => {
  await withChat(async ({ base }) => {
    const post = (conversation, text) => send(base, 'POST', '/admin/api/chat/messages', { text, conversation });
    await post('web', '/help');
    await post('project:web', '/help');
    await post('project:api', '/help');
    await post('project:api', '/help');
    const texts = async (c) => (await (await get(base, `/admin/api/chat/messages?conversation=${c}&after=0`, AUTH)).json()).messages;
    for (const [c, n] of [['web', 2], ['project:web', 2], ['project:api', 4]]) {
      const msgs = await texts(c);
      assert.equal(msgs.length, n, c);
      assert.ok(msgs.every((m) => m.conversation_id === c), c);
    }
    assert.deepEqual(await texts('project:other'), []);
  });
});

// ---- cancel a job (interactive-long-running-jobs task 005 AC4, AC5) ----------------------------------------------

const adminCancel = (base, id, headers = { ...AUTH, ...W }) => fetch(`${base}/admin/api/jobs/${id}/cancel`, { method: 'POST', headers });
const apiCancel = (base, id, repo = 'web', headers = { 'x-api-key': KEY }) => fetch(`${base}/${repo}/run-agent/${id}/cancel`, { method: 'POST', headers });

test('cancel (API): a queued job answers 202 {id, status:"cancelled"}; the job carries the actor and the message (AC4)', async () => {
  await withRun(async ({ base, store }) => {
    const { id } = await (await post(base, { prompt: 'p' })).json();
    const res = await apiCancel(base, id);
    assert.equal(res.status, 202);
    assert.deepEqual(await res.json(), { id, status: 'cancelled' });
    const pub = await (await get(base, `/web/run-agent/${id}`)).json();
    assert.deepEqual([pub.status, pub.error, pub.cancelled_by], ['cancelled', 'Cancelled by api', 'api']);
    assert.equal(store.get(id).status, 'cancelled');
  });
});

test('cancel (API): a running job answers 202 with its current status, again while the kill is in progress (AC4)', async () => {
  await withRun(async ({ base, store, cancels, audit }) => {
    const { id } = await (await post(base, { prompt: 'p' })).json();
    store.transition(id, 'pulling');
    store.transition(id, 'running');
    for (let i = 0; i < 2; i++) {
      const res = await apiCancel(base, id);
      assert.equal(res.status, 202);
      assert.deepEqual(await res.json(), { id, status: 'running' });
    }
    assert.equal(cancels.length, 1);
    assert.equal(audit().filter((e) => e.action === 'job.cancel').length, 1); // the repeat leaves no second audit row
  });
});

test('cancel (API): a finished job is 409 "job already finished" and stays unchanged; unknown job and other repo are 404 (AC4)', async () => {
  await withRun(async ({ base, store, cancels }) => {
    const { id } = await (await post(base, { prompt: 'p' })).json();
    store.transition(id, 'pulling');
    store.transition(id, 'running');
    store.transition(id, 'succeeded', { result: 'ok' });
    const done = await apiCancel(base, id);
    assert.equal(done.status, 409);
    assert.deepEqual(await done.json(), { error: 'job already finished' });
    assert.equal(store.get(id).status, 'succeeded');

    const other = await (await post(base, { prompt: 'q' }, undefined, 'api')).json();
    for (const res of [await apiCancel(base, 'job_missing'), await apiCancel(base, other.id, 'web')]) {
      assert.equal(res.status, 404);
      assert.deepEqual(await res.json(), { error: 'job not found' });
    }
    assert.equal(store.get(other.id).status, 'queued');
    assert.deepEqual(cancels, []);
  });
});

test('cancel (API): needs the API key (AC4)', async () => {
  await withRun(async ({ base, store }) => {
    const { id } = await (await post(base, { prompt: 'p' })).json();
    assert.equal((await apiCancel(base, id, 'web', {})).status, 401);
    assert.equal(store.get(id).status, 'queued');
  });
});

test('cancel (admin): 202 {id, status}, 409 finished, 404 unknown; needs Basic auth and X-Admin-Request (AC4)', async () => {
  await withRun(async ({ base, store, run }) => {
    const { job_id: id } = await (await run({ prompt: 'p' })).json();
    assert.equal((await adminCancel(base, id, { ...AUTH, 'content-type': 'application/json' })).status, 403); // no X-Admin-Request
    assert.equal((await adminCancel(base, id, W)).status, 401);
    assert.equal(store.get(id).status, 'queued');

    const res = await adminCancel(base, id);
    assert.equal(res.status, 202);
    assert.deepEqual(await res.json(), { id, status: 'cancelled' });
    assert.equal(store.get(id).cancelled_by, ADMIN.adminUser);

    const again = await adminCancel(base, id);
    assert.equal(again.status, 409);
    assert.deepEqual(await again.json(), { error: 'job already finished' });
    const missing = await adminCancel(base, 'job_missing');
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { error: 'job not found' });
  });
});

test('cancel: every cancel is audited job.cancel with actor, ip and { job, from } (AC5)', async () => {
  await withRun(async ({ base, store, run, audit }) => {
    const a = await (await post(base, { prompt: 'p' })).json();
    const b = await (await run({ prompt: 'q' })).json();
    store.transition(b.job_id, 'pulling');
    await apiCancel(base, a.id);
    await adminCancel(base, b.job_id);
    await apiCancel(base, 'job_missing'); // not audited
    const rows = audit().filter((e) => e.action === 'job.cancel');
    assert.deepEqual(rows.map((e) => [e.actor, e.repo_id ?? e.repoId, e.details]), [
      ['api', 'web', { job: a.id, from: 'queued' }],
      [ADMIN.adminUser, 'web', { job: b.job_id, from: 'pulling' }],
    ]);
    assert.ok(rows.every((e) => typeof e.ip === 'string' && e.ip.length > 0));
  });
});

test('cancel: a failed audit write is logged and the cancel still answers 202 (AC5)', async () => {
  const insertAudit = (e) => { if (e.action === 'job.cancel') throw new Error('disk full'); };
  await withRun(async ({ base, store, errors }) => {
    const { id } = await (await post(base, { prompt: 'p' })).json();
    assert.equal((await apiCancel(base, id)).status, 202);
    assert.equal(store.get(id).status, 'cancelled');
    assert.match(errors[0], /could not audit job\.cancel/);
  }, { insertAudit });
});

test('list filter accepts status=cancelled (AC1)', async () => {
  await withRun(async ({ base }) => {
    const a = await (await post(base, { prompt: 'p' })).json();
    await post(base, { prompt: 'q' });
    await apiCancel(base, a.id);
    const res = await get(base, '/web/run-agent?status=cancelled');
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).jobs.map((j) => [j.id, j.status, j.cancelled_by]), [[a.id, 'cancelled', 'api']]);
  });
});

// ---- run chains (task 008 AC3) ----

test('GET /run-agent/:id returns the whole chain in run order, with chain_truncated after eviction', async () => {
  const store = createJobStore({ retentionMax: 3 });
  const a = store.create({ prompt: 'a', branch: 'dev', repoId: 'web' });
  const b = store.create({ prompt: 'b', branch: 'dev', repoId: 'web', chainOf: a, continueReason: 'answer' });
  a.continued_by = b.id;
  for (const j of [a, b]) {
    store.transition(j.id, 'pulling');
    store.transition(j.id, 'running');
    store.transition(j.id, 'succeeded', { claude: { session_id: 's', total_cost_usd: 0.25, num_turns: 4, duration_ms: 1, subtype: 'success', is_error: false } });
  }
  const server = await startServer(appFor(store), 0, '127.0.0.1');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const id of [a.id, b.id]) {
      const body = await (await get(base, `/web/run-agent/${id}`)).json();
      assert.deepEqual(body.chain.map((r) => [r.id, r.run_index, r.continue_reason, r.status, r.num_turns, r.cost_usd]), [
        [a.id, 1, null, 'succeeded', 4, 0.25], [b.id, 2, 'answer', 'succeeded', 4, 0.25],
      ]);
      assert.deepEqual(Object.keys(body.chain[0]), ['id', 'status', 'run_index', 'continue_reason', 'started_at', 'finished_at', 'num_turns', 'cost_usd']);
      assert.equal('chain_truncated' in body, false);
    }
    const second = await (await get(base, `/web/run-agent/${b.id}`)).json();
    assert.deepEqual([second.chain_id, second.run_index, second.continue_reason], [a.id, 2, 'answer']);
    // two more finished jobs push the first run out of the retention window (retentionMax 3)
    for (let i = 0; i < 2; i++) {
      const j = store.create({ prompt: 'x', branch: 'dev', repoId: 'web' });
      store.transition(j.id, 'pulling');
      store.transition(j.id, 'failed', { error: 'x' });
    }
    assert.equal(store.get(a.id), undefined);
    const after = await (await get(base, `/web/run-agent/${b.id}`)).json();
    assert.deepEqual(after.chain.map((r) => r.id), [b.id]);
    assert.equal(after.chain_truncated, true);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

test('GET /admin/api/jobs/:id returns chain, also for jobs hydrated from JOBS_FILE, and chain_truncated', async () => {
  await withAdmin(async ({ base, store }) => {
    const rec = (id, extra) => ({ id, repo_id: 'web', status: 'succeeded', prompt: 'p', branch: 'dev', created_at: `2026-01-01T00:00:0${extra.n}Z`, ...extra });
    store.hydrate([
      rec('job_1', { n: 1 }),
      rec('job_2', { n: 2, resume_of: 'job_1' }), // pre-chain snapshot, linked through resume_of
      rec('job_9', { n: 3, chain_id: 'job_gone', run_index: 2, resume_of: 'job_gone', continue_reason: 'resume' }),
    ]);
    const d2 = await (await get(base, '/admin/api/jobs/job_2', AUTH)).json();
    assert.deepEqual(d2.chain.map((r) => [r.id, r.run_index]), [['job_1', 1], ['job_2', 2]]);
    assert.equal('chain_truncated' in d2, false);
    assert.deepEqual([d2.chain_id, d2.continue_reason], ['job_1', 'answer']);
    const d9 = await (await get(base, '/admin/api/jobs/job_9', AUTH)).json();
    assert.deepEqual(d9.chain.map((r) => r.id), ['job_9']);
    assert.equal(d9.chain_truncated, true);
  });
});

// ---- messages to a running job (interactive-long-running-jobs task 019) ------------------------------------------

const apiMessage = (base, id, body, { repo = 'web', headers = { 'x-api-key': KEY, 'content-type': 'application/json' } } = {}) =>
  fetch(`${base}/${repo}/run-agent/${id}/messages`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
const adminMessage = (base, id, body, headers = { ...AUTH, ...W }) =>
  fetch(`${base}/admin/api/jobs/${id}/messages`, { method: 'POST', headers, body: JSON.stringify(body) });

async function runningJob(base, store, repo = 'web') {
  const { id } = await (await post(base, { prompt: 'p' }, undefined, repo)).json();
  store.transition(id, 'pulling');
  store.transition(id, 'running');
  return id;
}

test('messages (API): a running job answers 202 {id,status,delivered_via,next_job_id}, actor api, audited without the text (AC1)', async () => {
  await withRun(async ({ base, store, messages, audit }) => {
    const id = await runningJob(base, store);
    const res = await apiMessage(base, id, { text: 'use tabs' });
    assert.equal(res.status, 202);
    assert.deepEqual(await res.json(), { id, status: 'running', delivered_via: 'interrupt', next_job_id: 'job_next' });
    assert.deepEqual(messages, [{ id, text: 'use tabs', actor: 'api' }]);
    const entry = audit().find((e) => e.action === 'job.message');
    assert.equal(entry.actor, 'api');
    assert.equal(JSON.stringify(entry).includes('use tabs'), false);
  });
});

test('messages (API): next_job_id is null when the handoff is still pending (AC1)', async () => {
  await withRun(async ({ base, store }) => {
    const id = await runningJob(base, store);
    const res = await apiMessage(base, id, { text: 'hi' });
    assert.equal(res.status, 202);
    assert.deepEqual(await res.json(), { id, status: 'running', delivered_via: 'interrupt', next_job_id: null });
  }, { messageHandoffWaitMs: 0, interject: () => ({ ok: true, via: 'interrupt', next: new Promise(() => {}) }) });
});

test('messages (admin): 202 with the admin user as actor (AC2)', async () => {
  await withRun(async ({ base, store, messages }) => {
    const id = await runningJob(base, store);
    const res = await adminMessage(base, id, { text: 'use tabs' });
    assert.equal(res.status, 202);
    assert.deepEqual(await res.json(), { id, status: 'running', delivered_via: 'interrupt', next_job_id: 'job_next' });
    assert.deepEqual(messages, [{ id, text: 'use tabs', actor: ADMIN.adminUser }]);
  });
});

test('messages (admin): 403 without X-Admin-Request, 401 without auth; nothing delivered (AC2, AC3)', async () => {
  await withRun(async ({ base, store, messages }) => {
    const id = await runningJob(base, store);
    assert.equal((await adminMessage(base, id, { text: 'x' }, { ...AUTH, 'content-type': 'application/json' })).status, 403);
    assert.equal((await adminMessage(base, id, { text: 'x' }, { ...W })).status, 401);
    assert.deepEqual(messages, []);
  });
});

test('messages: 400 for missing, empty, non-string and over-8kB text, on both routes (AC3)', async () => {
  await withRun(async ({ base, store, messages }) => {
    const id = await runningJob(base, store);
    for (const body of [{}, { text: '' }, { text: '   ' }, { text: 5 }, { text: 'x'.repeat(8 * 1024 + 1) }]) {
      for (const res of [await apiMessage(base, id, body), await adminMessage(base, id, body)]) {
        assert.equal(res.status, 400);
        assert.equal(typeof (await res.json()).error, 'string');
      }
    }
    assert.equal((await apiMessage(base, id, { text: 'x'.repeat(8 * 1024) })).status, 202);
    assert.equal(messages.length, 1);
  });
});

test('messages: 404 for an unknown job and, on the public route, another repo\'s job (AC3)', async () => {
  await withRun(async ({ base, store, messages }) => {
    const other = await runningJob(base, store, 'api');
    for (const res of [await apiMessage(base, 'job_missing', { text: 'x' }), await apiMessage(base, other, { text: 'x' }, { repo: 'web' }), await adminMessage(base, 'job_missing', { text: 'x' })]) {
      assert.equal(res.status, 404);
      assert.deepEqual(await res.json(), { error: 'job not found' });
    }
    assert.equal((await adminMessage(base, other, { text: 'x' })).status, 202); // admin is not repo-scoped
    assert.equal(messages.length, 1);
  });
});

test('messages: 409 for a queued job, a finished job and a disabled project (AC3)', async () => {
  await withRun(async ({ base, store, messages }) => {
    const queued = (await (await post(base, { prompt: 'p' })).json()).id;
    const r1 = await apiMessage(base, queued, { text: 'x' });
    assert.equal(r1.status, 409);
    assert.match((await r1.json()).error, /not started yet/);

    const done = await runningJob(base, store);
    store.transition(done, 'succeeded', { result: 'ok' });
    const r2 = await adminMessage(base, done, { text: 'x' });
    assert.equal(r2.status, 409);
    assert.equal((await r2.json()).error, 'job is not running');

    const off = store.create({ repoId: 'off', prompt: 'p', branch: 'main' });
    store.transition(off.id, 'pulling');
    store.transition(off.id, 'running');
    const r3 = await adminMessage(base, off.id, { text: 'x' });
    assert.equal(r3.status, 409);
    assert.equal((await r3.json()).error, 'project disabled');
    assert.deepEqual(messages, []);
  });
});

test('messages: the "not running" 409 carries the open request id, and no request key without one (AC3)', async () => {
  await withRun(async ({ base, store, requests }) => {
    const plain = await runningJob(base, store);
    store.transition(plain, 'succeeded', { result: 'ok' });
    const withReq = await runningJob(base, store);
    store.transition(withReq, 'succeeded', { result: 'ok' });
    const reqId = addRequest(requests, { jobId: withReq }); // a request opened after the first job ended (a new run is blocked while one is open)
    for (const send of [(id) => apiMessage(base, id, { text: 'x' }), (id) => adminMessage(base, id, { text: 'x' })]) {
      const a = await send(withReq);
      assert.equal(a.status, 409);
      assert.deepEqual(await a.json(), { error: 'job is not running', request: reqId });
      const b = await send(plain);
      assert.equal(b.status, 409);
      assert.deepEqual(await b.json(), { error: 'job is not running' });
    }
  });
});

test('messages (API): needs the API key (AC3)', async () => {
  await withRun(async ({ base, store, messages }) => {
    const id = await runningJob(base, store);
    assert.equal((await apiMessage(base, id, { text: 'x' }, { headers: { 'content-type': 'application/json' } })).status, 401);
    assert.deepEqual(messages, []);
  });
});
