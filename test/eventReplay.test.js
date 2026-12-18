// Covers: interactive-long-running-jobs task 012 (SSE replay from the event log, paging), AC1-AC4.
import { test, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { createApp, startServer } from '../src/server.js';
import { createJobStore } from '../src/jobStore.js';
import { createRepoRegistry } from '../src/repoRegistry.js';
import { createAdminRouter } from '../src/admin.js';
import { createEventLog, wireEventLog } from '../src/eventLog.js';

const KEY = 'k';
const silent = { info() {}, warn() {}, error() {} };
const ADMIN = { adminUser: 'ops', adminPassword: 'pw', existingSourceRoots: [], claudePermissionMode: 'acceptEdits', workspaceRoot: '/srv/w' };
const AUTH = { authorization: `Basic ${Buffer.from('ops:pw').toString('base64')}` };
const REPOS = [
  { id: 'web', url: '/srv/web.git', kind: 'local', defaultBranch: 'dev', sshKeyPath: null, enabled: true },
  { id: 'api', url: '/srv/api.git', kind: 'local', defaultBranch: 'main', sshKeyPath: null, enabled: true },
];
const registry = () => createRepoRegistry({
  repoStore: { list: () => REPOS, getToken: () => null, tokenInfo: () => null }, workspaceRoot: '/tmp/nonexistent-ca', gitTimeoutMs: 1000,
});

let root;
let dir;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-')); dir = path.join(root, 'events'); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

async function withApp(fn, { capacity = 5, eventLog = true, logOpts = {}, appOpts = {} } = {}) {
  const log = eventLog ? createEventLog({ dir, ...logOpts }) : null;
  const store = createJobStore({ eventCapacity: capacity, ...(log ? wireEventLog(log) : {}) });
  const repos = registry();
  const worker = { enqueue() {}, stats: () => ({ maxConcurrent: 1, queued: 0, running: [] }), queueLength: () => 0, poke() {} };
  const adminRouter = createAdminRouter({ config: ADMIN, store, worker, repos, publicDir: new URL('../test-support/admin-fixture/', import.meta.url).pathname });
  const app = createApp({ config: { apiKey: KEY }, store, worker, repos, logger: silent, adminRouter, eventLog: log, sseHeartbeatMs: 60_000, ...appOpts });
  const server = await startServer(app, 0, '127.0.0.1');
  try {
    await fn({ base: `http://127.0.0.1:${server.address().port}`, store, log });
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    await log?.close();
  }
}

async function readSse(res) {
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
      const f = {};
      for (const l of raw.split('\n')) {
        if (l.startsWith('id: ')) f.id = Number(l.slice(4));
        else if (l.startsWith('event: ')) f.event = l.slice(7);
        else if (l.startsWith('data: ')) f.data = JSON.parse(l.slice(6));
      }
      if (f.event) frames.push(f);
    }
  }
  return frames;
}
const sse = (base, id, headers = {}, repo = 'web') => fetch(`${base}/${repo}/run-agent/${id}/events`, { headers: { 'x-api-key': KEY, ...headers } });
const json = (base, p, headers = { 'x-api-key': KEY }) => fetch(`${base}${p}`, { headers });

/** A finished job with `n` log events between its first status events and the result. */
function finishedJob(store, n, repoId = 'web') {
  const job = store.create({ prompt: 'p', branch: 'dev', repoId });
  store.transition(job.id, 'pulling');
  store.transition(job.id, 'running');
  for (let i = 0; i < n; i++) store.appendEvent(job.id, 'assistant_text', { text: `t${i}` });
  store.transition(job.id, 'succeeded', { result: 'ok' });
  return job;
}
const seqs = (frames) => frames.filter((f) => f.id !== undefined).map((f) => f.id);

test('AC1: a client older than the ring gets the missing events from the log (gz), in order, no gap, no duplicate', async () => {
  await withApp(async ({ base, store, log }) => {
    const job = finishedJob(store, 20); // 24 events, ring keeps 5
    await log.finish(job.id);
    assert.ok(fs.existsSync(path.join(dir, `${job.id}.ndjson.gz`)));
    const frames = await readSse(await sse(base, job.id));
    assert.equal(frames.some((f) => f.event === 'gap'), false);
    assert.deepEqual(seqs(frames), Array.from({ length: 24 }, (_, i) => i + 1));
    assert.equal(frames.at(-1).event, 'result');
    const resumed = await readSse(await sse(base, job.id, { 'last-event-id': '10' }));
    assert.deepEqual(seqs(resumed), Array.from({ length: 14 }, (_, i) => i + 11));
    const viaQuery = await readSse(await fetch(`${base}/web/run-agent/${job.id}/events?since=22`, { headers: { 'x-api-key': KEY } }));
    assert.deepEqual(seqs(viaQuery), [23, 24]);
  });
});

test('AC1: the plain (running) log is replayed, then live events follow without duplicates', async () => {
  await withApp(async ({ base, store }) => {
    const job = store.create({ prompt: 'p', branch: 'dev', repoId: 'web' });
    store.transition(job.id, 'pulling');
    store.transition(job.id, 'running');
    for (let i = 0; i < 30; i++) store.appendEvent(job.id, 'assistant_text', { text: `t${i}` });
    const res = await sse(base, job.id);
    const frames = readSse(res);
    // events produced while the replay is running
    for (let i = 0; i < 10; i++) store.appendEvent(job.id, 'assistant_text', { text: `live${i}` });
    store.transition(job.id, 'succeeded', { result: 'ok' });
    const got = await frames;
    assert.equal(got.some((f) => f.event === 'gap'), false);
    const s = seqs(got);
    assert.deepEqual(s, Array.from({ length: s.length }, (_, i) => i + 1));
    assert.equal(got.at(-1).event, 'result');
    assert.equal(s.at(-1), 2 + 30 + 10 + 2); // queued, pulling, running, 40 texts, succeeded, result
  });
});

test('AC1: gap is sent only when the log lacks the events (no log file / log disabled / truncated)', async () => {
  await withApp(async ({ base, store, log }) => {
    const job = finishedJob(store, 20);
    await log.finish(job.id);
    fs.rmSync(path.join(dir, `${job.id}.ndjson.gz`));
    const frames = await readSse(await sse(base, job.id));
    assert.deepEqual(frames[0], { event: 'gap', data: { dropped: 19 } }); // 24 events, ring keeps the last 5
    assert.deepEqual(seqs(frames), [20, 21, 22, 23, 24]);
  });
  await withApp(async ({ base, store }) => {
    const job = finishedJob(store, 20);
    const frames = await readSse(await sse(base, job.id));
    assert.equal(frames[0].event, 'gap');
    assert.equal(frames[0].data.dropped, 19);
  }, { eventLog: false });
});

test('AC1: a log cut short in the middle yields a gap exactly where events are missing', async () => {
  await withApp(async ({ base, store, log }) => {
    const job = finishedJob(store, 20);
    await log.finish(job.id);
    // rewrite the gz without seq 3..6
    const zlib = await import('node:zlib');
    const gz = path.join(dir, `${job.id}.ndjson.gz`);
    const lines = zlib.gunzipSync(fs.readFileSync(gz)).toString().trim().split('\n').filter((l) => ![3, 4, 5, 6].includes(JSON.parse(l).seq));
    fs.writeFileSync(gz, zlib.gzipSync(`${lines.join('\n')}\n`));
    const frames = await readSse(await sse(base, job.id));
    const gap = frames.findIndex((f) => f.event === 'gap');
    assert.equal(frames[gap].data.dropped, 4);
    assert.equal(frames[gap - 1].id, 2);
    assert.equal(frames[gap + 1].id, 7);
  });
});

test('AC2: after a restart (hydrated job) the whole history is replayed from the log', async () => {
  await withApp(async ({ base, store, log }) => {
    const job = finishedJob(store, 20);
    await log.finish(job.id);
    const snap = store.snapshot(store.get(job.id));
    // a "restarted" service: new store, same log directory
    const store2 = createJobStore({ eventCapacity: 5, ...wireEventLog(log) });
    store2.hydrate([JSON.parse(JSON.stringify(snap))]);
    const repos = registry();
    const worker = { enqueue() {} };
    const app = createApp({ config: { apiKey: KEY }, store: store2, worker, repos, logger: silent, eventLog: log });
    const server = await startServer(app, 0, '127.0.0.1');
    try {
      const b2 = `http://127.0.0.1:${server.address().port}`;
      const frames = await readSse(await sse(b2, job.id));
      assert.equal(frames.some((f) => f.event === 'gap'), false);
      assert.deepEqual(seqs(frames), Array.from({ length: 24 }, (_, i) => i + 1));
      assert.equal(frames.at(-1).event, 'result');
      assert.equal(frames.at(-1).data.status, 'succeeded');
      // a client that already has the logged result gets nothing more: no second, id-less result
      const resumed = await readSse(await sse(b2, job.id, { 'last-event-id': '24' }));
      assert.deepEqual(resumed, []);
      // without the log it still ends with the (synthetic) result
      fs.rmSync(path.join(dir, `${job.id}.ndjson.gz`));
      const bare = await readSse(await sse(b2, job.id));
      assert.deepEqual(bare.map((f) => f.event), ['result']);
      // dashboard flow without a log: page returns the synthetic result at seq 1, then the stream resumes at 1: no duplicate
      const pg = await (await json(b2, `/web/run-agent/${job.id}/events/page`)).json();
      assert.deepEqual(pg.events.map((e) => [e.seq, e.type]), [[1, 'result']]);
      assert.deepEqual(await readSse(await sse(b2, job.id, { 'last-event-id': '1' })), []);
    } finally {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    }
  });
});

test('AC3: the page routes return {events, next_before}, newest page first, bounds and cursor (API and admin)', async () => {
  await withApp(async ({ base, store, log }) => {
    const job = finishedJob(store, 20); // 24 events
    await log.finish(job.id);
    const page = async (q, p = `/web/run-agent/${job.id}/events/page`, h) => (await json(base, `${p}${q}`, h));
    let r = await page('?limit=10');
    assert.equal(r.status, 200);
    let body = await r.json();
    assert.deepEqual(body.events.map((e) => e.seq), [15, 16, 17, 18, 19, 20, 21, 22, 23, 24]);
    assert.deepEqual(Object.keys(body.events[0]).sort(), ['at', 'data', 'seq', 'type']);
    assert.equal(body.next_before, 15);
    body = await (await page('?limit=10&before=15')).json();
    assert.deepEqual(body.events.map((e) => e.seq), [5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
    assert.equal(body.next_before, 5);
    body = await (await page('?limit=10&before=5')).json();
    assert.deepEqual(body.events.map((e) => e.seq), [1, 2, 3, 4]);
    assert.equal(body.next_before, null);
    body = await (await page('')).json(); // default limit 500
    assert.equal(body.events.length, 24);
    assert.equal(body.next_before, null);
    // the admin route serves the same page for any repo
    body = await (await page('?limit=3', `/admin/api/jobs/${job.id}/events/page`, AUTH)).json();
    assert.deepEqual(body.events.map((e) => e.seq), [22, 23, 24]);
    assert.equal(body.next_before, 22);
    assert.equal((await page('?limit=3', `/admin/api/jobs/${job.id}/events/page`, {})).status, 401);
    // bounds
    for (const q of ['?limit=0', '?limit=1001', '?limit=x', '?before=0', '?before=-1', '?before=abc']) assert.equal((await page(q)).status, 400, q);
    assert.equal((await page('?limit=1000')).status, 200);
    assert.equal((await page('?limit=1')).status, 200);
  });
});

test('AC3: page from the ring when there is no log; 404 for an unknown job or another repo\'s job; auth required', async () => {
  await withApp(async ({ base, store }) => {
    const job = finishedJob(store, 20);
    const body = await (await json(base, `/web/run-agent/${job.id}/events/page?limit=100`)).json();
    assert.deepEqual(body.events.map((e) => e.seq), [20, 21, 22, 23, 24]);
    assert.equal(body.next_before, 20);
    assert.equal((await json(base, '/web/run-agent/job_nope/events/page')).status, 404);
    assert.equal((await json(base, `/api/run-agent/${job.id}/events/page`)).status, 404); // job belongs to web
    assert.equal((await json(base, `/web/run-agent/${job.id}/events/page`, {})).status, 401);
    assert.equal((await json(base, '/admin/api/jobs/job_nope/events/page', AUTH)).status, 404);
  }, { eventLog: false });
});

test('AC3: a running job pages across the log and the ring without duplicates', async () => {
  await withApp(async ({ base, store }) => {
    const job = store.create({ prompt: 'p', branch: 'dev', repoId: 'web' });
    store.transition(job.id, 'pulling');
    store.transition(job.id, 'running');
    for (let i = 0; i < 17; i++) store.appendEvent(job.id, 'assistant_text', { text: `t${i}` });
    const body = await (await json(base, `/web/run-agent/${job.id}/events/page?limit=1000`)).json();
    assert.deepEqual(body.events.map((e) => e.seq), Array.from({ length: 19 }, (_, i) => i + 1)); // pulling, running and 17 texts
    assert.equal(body.next_before, null);
  });
});

test('AC4: log.read streams in bounds, plain and gz, and yields to the event loop (a 100 000 event replay does not block)', async () => {
  const log = createEventLog({ dir });
  const N = 100_000;
  for (let i = 1; i <= N; i++) log.append('big', { seq: i, type: 'log', at: 't', data: { line: `line ${i}` } });
  await log.close();
  assert.equal(log.has('big'), true);
  const ids = async (opts) => { const out = []; for await (const e of log.read('big', opts)) out.push(e.seq); return out; };
  assert.deepEqual(await ids({ afterSeq: 5, beforeSeq: 9 }), [6, 7, 8]);
  assert.deepEqual(await ids({ afterSeq: N - 2 }), [N - 1, N]);
  assert.deepEqual(await ids({ limit: 3 }), [1, 2, 3]);
  assert.deepEqual(await ids({ afterSeq: N }), []);
  assert.deepEqual(await ids({ limit: 0 }), []);

  // while it reads, a timer keeps ticking: the longest stall stays small
  let worst = 0;
  let last = Date.now();
  const timer = setInterval(() => { const now = Date.now(); worst = Math.max(worst, now - last); last = now; }, 1);
  let count = 0;
  for await (const e of log.read('big')) { count++; void e; }
  clearInterval(timer);
  assert.equal(count, N);
  assert.ok(worst < 250, `event loop stalled ${worst} ms`); // generous bound for slow CI; the yield interval itself is 10 ms

  await log.finish('big');
  assert.equal(fs.existsSync(path.join(dir, 'big.ndjson')), false);
  assert.deepEqual(await ids({ afterSeq: 99_998 }), [99_999, 100_000]); // gz
});

test('AC4: log.read of a missing job, corrupt lines and a broken gz never throws', async () => {
  const log = createEventLog({ dir });
  const all = async (id) => { const o = []; for await (const e of log.read(id)) o.push(e.seq); return o; };
  assert.deepEqual(await all('nope'), []);
  assert.equal(log.has('nope'), false);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'bad.ndjson'), '{"seq":1,"type":"log","at":"t","data":{}}\nnot json\n{"seq":2,"type":"log","at":"t","data":{}}\n{"seq":3,"ty');
  assert.deepEqual(await all('bad'), [1, 2]);
  fs.writeFileSync(path.join(dir, 'broken.ndjson.gz'), 'this is not gzip');
  assert.deepEqual(await all('broken'), []);
});

test('AC1: a reader that stops reading during a replay is dropped after the stall timeout and frees its stream slot', async () => {
  await withApp(async ({ base, store, log }) => {
    const job = store.create({ prompt: 'p', branch: 'dev', repoId: 'web' });
    store.transition(job.id, 'pulling');
    store.transition(job.id, 'running');
    const text = 'x'.repeat(60_000);
    for (let i = 0; i < 400; i++) store.appendEvent(job.id, 'assistant_text', { text }); // ~24 MB of history, ring keeps 5
    await log.flush?.(job.id);
    const port = Number(new URL(base).port);
    const sock = net.connect(port, '127.0.0.1');
    sock.pause(); // never read
    sock.write(`GET /web/run-agent/${job.id}/events HTTP/1.1\r\nHost: x\r\nx-api-key: ${KEY}\r\n\r\n`);
    // the only slot (sseMaxStreams: 1) is freed once the stalled replay is dropped
    let status = 0;
    for (let i = 0; i < 50 && status !== 200; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const res = await sse(base, job.id, { 'last-event-id': '100000' });
      status = res.status;
      await res.body?.cancel();
    }
    sock.destroy();
    assert.equal(status, 200, 'the stalled stream was never released');
  }, { appOpts: { sseMaxStreams: 1, sseReplayStallMs: 200 } });
});

test('AC1/AC3: the log size-cap marker is never shown to clients and the ring wins over it', async () => {
  await withApp(async ({ base, store }) => {
    const job = store.create({ prompt: 'p', branch: 'dev', repoId: 'web' });
    store.transition(job.id, 'pulling');
    store.transition(job.id, 'running');
    for (let i = 0; i < 20; i++) store.appendEvent(job.id, 'assistant_text', { text: 'y'.repeat(100) });
    const body = await (await json(base, `/web/run-agent/${job.id}/events/page?limit=1000`)).json();
    assert.equal(body.events.some((e) => e.type === 'truncated'), false);
    assert.deepEqual(body.events.slice(-5).map((e) => e.type), Array(5).fill('assistant_text')); // the ring's real events
    const frames = await readSse(await (async () => {
      store.transition(job.id, 'succeeded', { result: 'ok' });
      return sse(base, job.id);
    })());
    assert.equal(frames.some((f) => f.event === 'truncated'), false);
    assert.equal(frames.at(-1).event, 'result');
  }, { logOpts: { maxBytes: 1500 } });
});

test('AC2: a hydrated job whose log lost its result line still ends the stream with a result frame', async () => {
  await withApp(async ({ base, store, log }) => {
    const job = finishedJob(store, 20);
    await log.finish(job.id);
    const gz = path.join(dir, `${job.id}.ndjson.gz`);
    const zlib = await import('node:zlib');
    const lines = zlib.gunzipSync(fs.readFileSync(gz)).toString().trim().split('\n').filter((l) => JSON.parse(l).type !== 'result');
    fs.writeFileSync(gz, zlib.gzipSync(lines.join('\n') + '\n'));
    const snap = store.snapshot(store.get(job.id));
    const store2 = createJobStore({ eventCapacity: 5, ...wireEventLog(log) });
    store2.hydrate([JSON.parse(JSON.stringify(snap))]);
    const app = createApp({ config: { apiKey: KEY }, store: store2, worker: { enqueue() {} }, repos: registry(), logger: silent, eventLog: log });
    const server = await startServer(app, 0, '127.0.0.1');
    try {
      const frames = await readSse(await sse(`http://127.0.0.1:${server.address().port}`, job.id));
      assert.equal(frames.at(-1).event, 'result');
      assert.equal(frames.at(-1).id, undefined);
    } finally {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    }
  });
});

test('AC2: a hydrated job with the event log disabled does not get a duplicate result when resumed at seq 1', async () => {
  await withApp(async ({ store }) => {
    const job = finishedJob(store, 3);
    const snap = JSON.parse(JSON.stringify(store.snapshot(store.get(job.id))));
    const store2 = createJobStore({ eventCapacity: 5 });
    store2.hydrate([snap]);
    const app = createApp({ config: { apiKey: KEY }, store: store2, worker: { enqueue() {} }, repos: registry(), logger: silent, eventLog: null });
    const server = await startServer(app, 0, '127.0.0.1');
    try {
      const b2 = `http://127.0.0.1:${server.address().port}`;
      assert.deepEqual((await readSse(await sse(b2, job.id))).map((f) => f.event), ['result']);
      assert.deepEqual(await readSse(await sse(b2, job.id, { 'last-event-id': '1' })), []);
    } finally {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    }
  });
});
