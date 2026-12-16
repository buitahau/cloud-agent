// Covers task 014 over HTTP: GET /<repo>/events (x-api-key) and GET /admin/api/repos/:id/stream (Basic auth):
// routing/auth/404, hello + retry + ping + headers, per-project isolation, admin-only chat.message, the per-identity
// stream cap (job and project streams together), slow-reader drop and shutdown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp, startServer } from '../src/server.js';
import { createJobStore } from '../src/jobStore.js';
import { createAdminRouter } from '../src/admin.js';
import { createProjectEvents, publishJobTransition, requestOpenedData } from '../src/projectEvents.js';
import { loadConfig } from '../src/config.js';

const KEY = 'test-key';
const silent = { info() {}, warn() {}, error() {} };
const ADMIN = { adminUser: 'ops', adminPassword: 'admin-secret-pw' };
const AUTH = { authorization: `Basic ${Buffer.from(`${ADMIN.adminUser}:${ADMIN.adminPassword}`).toString('base64')}` };
const API = { 'x-api-key': KEY };
const REPO_IDS = new Set(['web', 'api', 'off']);
const repos = {
  has: (id) => REPO_IDS.has(id),
  get: (id) => (REPO_IDS.has(id) ? { id, config: { id, enabled: id !== 'off' } } : undefined),
  list: () => [...REPO_IDS].map((id) => ({ id })),
  ids: () => [...REPO_IDS],
};

async function withApp(fn, extra = {}) {
  const store = createJobStore();
  const events = createProjectEvents({ logger: silent });
  const worker = { enqueue() {}, stats: () => ({ maxConcurrent: 1, queued: 0, running: [] }), queueLength: () => 0 };
  const adminRouter = createAdminRouter({ config: ADMIN, store, worker, repos, logger: silent });
  const app = createApp({ config: { apiKey: KEY }, store, worker, repos, logger: silent, adminRouter, events, ...extra });
  const server = await startServer(app, 0, '127.0.0.1');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn({ base, store, events, app });
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
}

/** Incremental SSE reader: next() resolves with the next frame (raw text), or null when the stream ends. */
function reader(res) {
  const r = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  return {
    async next() {
      for (;;) {
        const i = buf.indexOf('\n\n');
        if (i >= 0) {
          const raw = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const event = /^event: (.*)$/m.exec(raw)?.[1];
          const data = /^data: (.*)$/m.exec(raw)?.[1];
          return { raw, event, data: data ? JSON.parse(data) : undefined };
        }
        const { value, done } = await r.read();
        if (done) return null;
        buf += dec.decode(value, { stream: true });
      }
    },
    cancel: () => r.cancel().catch(() => {}),
  };
}
const open = async (base, p, headers) => {
  const res = await fetch(`${base}${p}`, { headers });
  if (res.status !== 200) return { res };
  const rd = reader(res);
  assert.equal((await rd.next()).raw, 'retry: 3000');
  return { res, rd, hello: await rd.next() };
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const STREAMS = [
  ['api', '/web/events', API],
  ['admin', '/admin/api/repos/web/stream', AUTH],
];

for (const [name, p, headers] of STREAMS) {
  test(`AC2 (${name}): retry, hello { at }, SSE headers, then ping comments`, async () => {
    await withApp(async ({ base }) => {
      const { res, rd, hello } = await open(base, p, headers);
      assert.match(res.headers.get('content-type'), /^text\/event-stream/);
      assert.equal(res.headers.get('cache-control'), 'no-cache, no-transform');
      assert.equal(res.headers.get('x-accel-buffering'), 'no');
      assert.equal(hello.event, 'hello');
      assert.ok(!Number.isNaN(Date.parse(hello.data.at)));
      assert.equal((await rd.next()).raw, ': ping');
      await rd.cancel();
    }, { sseHeartbeatMs: 20 });
  });

  test(`AC1 (${name}): events of that project arrive, other projects' do not`, async () => {
    await withApp(async ({ base, events }) => {
      const { rd } = await open(base, p, headers);
      events.publish('api', 'job.status', { job_id: 'other', status: 'running', from: 'queued' });
      events.publish('web', 'job.status', { job_id: 'mine', status: 'running', from: 'queued' });
      events.publish('web', 'request.closed', { request_id: 3, state: 'answered' });
      const a = await rd.next();
      assert.equal(a.event, 'job.status');
      assert.equal(a.data.job_id, 'mine');
      assert.deepEqual((await rd.next()).data, { request_id: 3, state: 'answered' });
      await rd.cancel();
    });
  });

  test(`AC1 (${name}): job transitions, request.opened and message.delivered frames are small and complete`, async () => {
    await withApp(async ({ base, events }) => {
      const { rd } = await open(base, p, headers);
      publishJobTransition(events, { id: 'j1', repo_id: 'web', error: 'boom', continued_by: null }, 'running', 'failed');
      events.publish('web', 'request.opened', { request_id: 1, code: '#1', job_id: 'j1', reason: 'asked', detail: null, question: 'q'.repeat(4000), options: ['a'] });
      events.publish('web', 'message.delivered', { job_id: 'j1', next_job_id: 'j2' });
      const frames = [await rd.next(), await rd.next(), await rd.next(), await rd.next()];
      assert.deepEqual(frames.map((f) => f.event), ['job.status', 'job.finished', 'request.opened', 'message.delivered']);
      assert.deepEqual(frames[1].data, { job_id: 'j1', status: 'failed', error_preview: 'boom' });
      assert.ok(Buffer.byteLength(frames[2].data.question) <= 1024);
      for (const f of frames) assert.ok(Buffer.byteLength(f.raw) < 2048);
      await rd.cancel();
    });
  });
}

test('AC1: chat.message reaches the admin stream only', async () => {
  await withApp(async ({ base, events }) => {
    const api = await open(base, '/web/events', API);
    const admin = await open(base, '/admin/api/repos/web/stream', AUTH);
    events.publish('web', 'chat.message', { conversation_id: 'project:web', id: 7 });
    events.publish('web', 'job.status', { job_id: 'j', status: 'running', from: 'queued' });
    assert.deepEqual((await admin.rd.next()).data, { conversation_id: 'project:web', id: 7 });
    assert.equal((await api.rd.next()).event, 'job.status'); // chat.message skipped
    await api.rd.cancel();
    await admin.rd.cancel();
  });
});

test('AC3: unknown project -> 404; missing or wrong credentials -> 401; a disabled project still streams', async () => {
  await withApp(async ({ base }) => {
    assert.equal((await fetch(`${base}/nope/events`, { headers: API })).status, 404);
    assert.equal((await fetch(`${base}/admin/api/repos/nope/stream`, { headers: AUTH })).status, 404);
    assert.equal((await fetch(`${base}/web/events`)).status, 401);
    assert.equal((await fetch(`${base}/web/events`, { headers: { 'x-api-key': 'wrong' } })).status, 401);
    assert.equal((await fetch(`${base}/admin/api/repos/web/stream`)).status, 401);
    assert.equal((await fetch(`${base}/admin/api/repos/web/stream`, { headers: { authorization: 'Basic ' + Buffer.from('ops:bad').toString('base64') } })).status, 401);
    assert.equal((await fetch(`${base}/admin/api/repos/web/stream`, { headers: API })).status, 401); // the API key is not an admin login
    const a = await open(base, '/off/events', API);
    assert.equal(a.res.status, 200);
    const b = await open(base, '/admin/api/repos/off/stream', AUTH);
    assert.equal(b.res.status, 200);
    await a.rd.cancel();
    await b.rd.cancel();
  });
});

test('AC4: the SSE_MAX_STREAMS+1st stream gets 429; closing one frees a place', async () => {
  await withApp(async ({ base, store }) => {
    const a = await open(base, '/web/events', API);
    const b = await open(base, '/api/events', API);
    const over = await fetch(`${base}/web/events`, { headers: API });
    assert.equal(over.status, 429);
    assert.deepEqual(await over.json(), { error: 'too many open streams' });
    // job streams count too
    const job = store.create({ prompt: 'p', branch: 'b', repoId: 'web' });
    store.transition(job.id, 'pulling');
    assert.equal((await fetch(`${base}/web/run-agent/${job.id}/events`, { headers: API })).status, 429);
    // the admin identity has its own budget
    const admin = await open(base, '/admin/api/repos/web/stream', AUTH);
    assert.equal(admin.res.status, 200);
    await a.rd.cancel();
    let again;
    for (let i = 0; i < 50 && !again; i++) { // the server notices the close asynchronously
      const r = await fetch(`${base}/web/events`, { headers: API });
      if (r.status === 200) again = r; else await wait(20);
    }
    assert.ok(again, 'a place was freed after a stream closed');
    again.body.cancel().catch(() => {});
    await b.rd.cancel();
    await admin.rd.cancel();
  }, { sseMaxStreams: 2 });
});

test('AC4: the cap defaults to config.sseMaxStreams (SSE_MAX_STREAMS, default 20, bounded)', () => {
  const BASE = { API_KEY: 'k', MASTER_KEY: Buffer.alloc(32, 1).toString('base64') };
  assert.equal(loadConfig(BASE, { cwd: '/tmp' }).sseMaxStreams, 20);
  assert.equal(loadConfig({ ...BASE, SSE_MAX_STREAMS: '3' }, { cwd: '/tmp' }).sseMaxStreams, 3);
  assert.throws(() => loadConfig({ ...BASE, SSE_MAX_STREAMS: '0' }, { cwd: '/tmp' }), /SSE_MAX_STREAMS/);
});

test('AC5: a slow reader (buffer over the limit) is dropped and its place freed; others keep receiving', async () => {
  await withApp(async ({ base, events }) => {
    const slow = await fetch(`${base}/web/events`, { headers: API }); // never read: its buffer fills up
    const fast = await open(base, '/api/events', API);
    const big = 'x'.repeat(1900);
    for (let i = 0; i < 400; i++) events.publish('web', 'request.opened', { request_id: i, code: `#${i}`, job_id: 'j', reason: 'asked', detail: null, question: big, options: [] });
    assert.equal(events.size('web'), 0, 'the slow stream was unsubscribed');
    events.publish('api', 'job.status', { job_id: 'j', status: 'running', from: 'queued' });
    assert.equal((await fast.rd.next()).event, 'job.status');
    slow.body.cancel().catch(() => {});
    await fast.rd.cancel();
  }, { sseMaxBufferedBytes: 4096 });
});

test('AC2: closeStreams() ends open project streams (shutdown)', async () => {
  await withApp(async ({ base, app }) => {
    const a = await open(base, '/web/events', API);
    const b = await open(base, '/admin/api/repos/web/stream', AUTH);
    await app.closeStreams();
    assert.equal(await a.rd.next(), null);
    assert.equal(await b.rd.next(), null);
  });
});

test('AC1: real request store and job store hooks deliver frames to an open /web/events stream', async () => {
  const { openDb, closeDb } = await import('../src/db.js');
  const { migrate } = await import('../src/db/migrations.js');
  const { createRequestStore } = await import('../src/requestStore.js');
  const db = openDb(':memory:');
  migrate(db);
  try {
    const events = createProjectEvents({ logger: silent });
    const requests = createRequestStore({ db, onEvent: (r, t, d) => events.publish(r, t, d) });
    const store = createJobStore({ onTransition: (job, from, to) => publishJobTransition(events, job, from, to) });
    await withApp(async ({ base }) => {
      const { rd } = await open(base, '/web/events', API);
      const rid = requests.tx(() => requests.insert({ repoId: 'web', jobId: 'job_x', sessionId: 's', cwd: '/x', prompt: 'p', reason: 'asked', question: 'which?', options: ['a'] }));
      const job = store.create({ prompt: 'p', branch: 'main', repoId: 'web' });
      store.transition(job.id, 'pulling');
      const opened = await rd.next();
      assert.equal(opened.event, 'request.opened');
      assert.deepEqual(opened.data, requestOpenedData(requests.get(rid)));
      const status = await rd.next();
      assert.equal(status.event, 'job.status');
      assert.deepEqual(status.data, { job_id: job.id, status: 'pulling', from: 'queued' });
      await rd.cancel();
    }, { events });
  } finally { closeDb(db); }
});
