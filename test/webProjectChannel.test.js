import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

// Task interactive-long-running-jobs/015: dashboard follows the project channel (web/src/lib/projectEvents.ts, web/src/lib/chat.ts).
const load = async (p) => import(`data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(fs.readFileSync(new URL(`../web/src/lib/${p}`, import.meta.url), 'utf8')))}`);
const P = await load('projectEvents.ts');
const C = await load('chat.ts');
const read = (p) => fs.readFileSync(new URL(`../web/src/${p}`, import.meta.url), 'utf8');

function fakeSource() {
  const handlers = {};
  return {
    readyState: 0, onopen: null, onerror: null, closed: false,
    addEventListener(t, fn) { (handlers[t] ??= []).push(fn); },
    close() { this.closed = true; this.readyState = 2; },
    emit(t) { for (const fn of handlers[t] ?? []) fn({ data: '{}' }); },
  };
}
function harness(extra = {}) {
  const sources = []; const timers = [];
  const ch = P.createChannels({
    ...extra,
    open: (id) => { const s = fakeSource(); s.repoId = id; sources.push(s); return s; },
    schedule: (fn, ms) => { const t = { fn, ms, cancelled: false }; timers.push(t); return t; },
    cancel: (t) => { t.cancelled = true; },
  });
  return { ch, sources, timers };
}

test('AC1: one source per project, shared by every user and closed when the last releases', () => {
  const { ch, sources } = harness();
  const r1 = ch.acquire('a'); const r2 = ch.acquire('a'); const r3 = ch.acquire('b');
  assert.equal(sources.length, 2);
  assert.equal(ch.openCount(), 2);
  r1(); r1(); // double release is harmless
  assert.equal(sources[0].closed, false);
  r2();
  assert.equal(sources[0].closed, true);
  assert.equal(ch.openCount(), 1);
  r3();
  assert.equal(ch.openCount(), 0);
  ch.acquire('a'); // a later user opens a fresh one
  assert.equal(sources.length, 3);
});

test('AC1/AC4: connected is false until hello, false again on error, true on the next hello; state listeners fire', () => {
  const { ch, sources } = harness();
  ch.acquire('a');
  let n = 0; ch.onState('a', () => n++);
  assert.equal(ch.isConnected('a'), false);
  sources[0].emit('hello');
  assert.equal(ch.isConnected('a'), true);
  sources[0].onerror(); // browser retries by itself (readyState CONNECTING)
  assert.equal(ch.isConnected('a'), false);
  sources[0].emit('hello');
  assert.equal(ch.isConnected('a'), true);
  assert.equal(n, 3);
});

test('AC3: onAnyEvent fires once per event, not once per subscriber', () => {
  const seen = [];
  const { ch, sources } = harness({ onAnyEvent: (id, t) => seen.push([id, t]) });
  ch.acquire('a'); ch.acquire('a');
  ch.onEvent('a', () => {}); ch.onEvent('a', () => {});
  sources[0].emit('job.finished');
  assert.deepEqual(seen, [['a', 'job.finished']]);
});

test('AC3: the hook invalidates through onAnyEvent, not the per-hook listener', () => {
  const src = read('hooks/useProjectEvents.ts');
  assert.match(src, /onAnyEvent:[\s\S]*invalidationKeys/);
  assert.equal((src.match(/invalidationKeys\(/g) ?? []).length, 1);
});

test('AC4: every event, hello included, reaches the listeners', () => {
  const { ch, sources } = harness();
  ch.acquire('a');
  const seen = []; ch.onEvent('a', (t) => seen.push(t));
  sources[0].emit('hello'); sources[0].emit('chat.message'); sources[0].emit('job.status');
  assert.deepEqual(seen, ['hello', 'chat.message', 'job.status']);
});

test('AC5: a refused stream (readyState CLOSED, e.g. 429) is retried every 30 s, never in a loop', () => {
  const { ch, sources, timers } = harness();
  ch.acquire('a');
  sources[0].readyState = 2; sources[0].onerror();
  assert.equal(ch.isConnected('a'), false);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, P.FALLBACK_POLL_MS);
  assert.equal(sources.length, 1);
  timers[0].fn(); // retry opens a new source; refused again -> another 30 s timer
  assert.equal(sources.length, 2);
  sources[1].readyState = 2; sources[1].onerror();
  assert.equal(timers.length, 2);
  timers[1].fn();
  sources[2].emit('hello');
  assert.equal(ch.isConnected('a'), true);
});

test('AC5: releasing while a retry is pending cancels it', () => {
  const { ch, sources, timers } = harness();
  const r = ch.acquire('a');
  sources[0].readyState = 2; sources[0].onerror();
  r();
  assert.equal(timers[0].cancelled, true);
  assert.equal(ch.openCount(), 0);
});

test('AC3: job.status, job.finished, request.opened/closed invalidate the repo, jobs and requests; hello does too; chat.message does not', () => {
  for (const t of ['job.status', 'job.finished', 'request.opened', 'request.closed', 'hello']) {
    assert.deepEqual(P.invalidationKeys(t, 'r1'), [['repo', 'r1'], ['jobs'], ['requests']], t);
  }
  assert.deepEqual(P.invalidationKeys('chat.message', 'r1'), []);
  assert.deepEqual(P.invalidationKeys('unknown', 'r1'), []);
});

test('AC3/AC4: refetchInterval is off while connected, 30 s while not, unchanged without a channel', () => {
  assert.equal(P.liveInterval(true, 5000), false);
  assert.equal(P.liveInterval(false, 5000), 30000);
  assert.equal(P.liveInterval(undefined, 5000), 5000);
});

test('AC3: the project views follow the channel; the global ones keep polling', () => {
  const q = read('api/queries.ts');
  assert.match(q, /useRepo\(id: string\)[\s\S]*useProjectEvents\(id\)[\s\S]*liveInterval\(connected, POLL_MS\)/);
  assert.match(q, /useOpenRequests\(repoId: string\)[\s\S]*useProjectEvents\(repoId\)[\s\S]*liveInterval\(connected, POLL_MS\)/);
  assert.match(q, /useJobsInfinite\(repo: string, statuses: string\[\], follow = false\)/);
  assert.match(read('components/JobsTable.tsx'), /useJobsInfinite\(repo, statuses, Boolean\(fixedRepo\)\)/);
  assert.match(q, /useSummary = \(\) =>[\s\S]*?refetchInterval: POLL_MS/);
  assert.match(q, /useDigest = \(\) =>[\s\S]*?refetchInterval: POLL_MS/);
});

test('AC1: the hook reads the stream from /admin/api/repos/:id/stream', () => {
  assert.match(read('hooks/useProjectEvents.ts'), /\/repos\/\$\{enc\(repoId\)\}\/stream/);
});

// ---- chat poller ----
const msg = (id, role = 'assistant', meta = {}) => ({ id, role, text: String(id), meta, at: '2026-01-01T00:00:00Z' });

function poller(mode, batches) {
  const timers = []; const calls = []; const updates = [];
  const p = C.createChatPoller({
    conversation: 'project:a', mode,
    fetchAfter: async (after) => { calls.push(after); return batches.shift() ?? []; },
    onUpdate: (m) => updates.push(m.map((x) => x.id)), onSuccess: () => {}, onError: () => {},
    schedule: (fn, ms) => { const t = { fn, ms, cancelled: false }; timers.push(t); return t; },
    cancel: (t) => { if (t) t.cancelled = true; },
  });
  return { p, timers, calls, updates };
}
const live = (timers) => timers.filter((t) => !t.cancelled);

test('AC2: in live mode no timer runs; a chat.message poll fetches only new messages (?after=)', async () => {
  const { p, timers, calls, updates } = poller('live', [[msg(1)], [msg(2)]]);
  await p.start();
  assert.equal(live(timers).length, 0);
  await p.poll();
  assert.deepEqual(calls, [0, 1]);
  assert.deepEqual(updates.at(-1), [1, 2]);
  assert.equal(live(timers).length, 0);
});

test('AC2: in live mode a failed poll arms one retry timer and a successful one clears it', async () => {
  const timers = []; let fail = true;
  const p = C.createChatPoller({
    conversation: 'project:a', mode: 'live',
    fetchAfter: async () => { if (fail) throw new Error('boom'); return []; },
    onUpdate: () => {}, onSuccess: () => {}, onError: () => {},
    schedule: (fn, ms) => { const t = { fn, ms, cancelled: false }; timers.push(t); return t; },
    cancel: (t) => { if (t) t.cancelled = true; },
  });
  await p.start();
  assert.equal(live(timers).length, 1);
  fail = false;
  await p.poll();
  assert.equal(live(timers).length, 0);
});

test('AC2: a pending user message does not bring the 1.5 s timer back while live', async () => {
  const { p, timers } = poller('live', [[msg(1, 'user', { pending: true })]]);
  await p.start();
  assert.equal(live(timers).length, 0);
});

test('AC4: fallback mode polls every 30 s; the default mode keeps the 1.5 s / 5 s cadence', async () => {
  const f = poller('fallback', [[msg(1)]]);
  await f.p.start();
  assert.deepEqual(live(f.timers).map((t) => t.ms), [30000]);
  const d = poller(undefined, [[msg(1)], [msg(2, 'user', { pending: true })]]);
  await d.p.start();
  assert.deepEqual(live(d.timers).map((t) => t.ms), [5000]);
  await d.p.poll();
  assert.deepEqual(live(d.timers).map((t) => t.ms), [1500]);
});

test('AC4: switching mode reschedules at once: live drops the timer, fallback arms 30 s, back to live drops it again', async () => {
  const { p, timers } = poller('fallback', [[msg(1)]]);
  await p.start();
  assert.equal(live(timers).length, 1);
  p.setMode('live');
  assert.equal(live(timers).length, 0);
  p.setMode('fallback');
  assert.deepEqual(live(timers).map((t) => t.ms), [30000]);
  p.setMode('fallback'); // no change, no second timer
  assert.equal(live(timers).length, 1);
  p.stop();
  assert.equal(live(timers).length, 0);
  p.setMode('live'); // stopped: ignored
});

test('AC4: setMode before start arms nothing; a poll in flight schedules by the mode it ends in', async () => {
  const a = poller('poll', []);
  a.p.setMode('live');
  assert.equal(a.timers.length, 0);
  const b = poller('fallback', [[msg(1)]]);
  const running = b.p.start();
  b.p.setMode('live'); // while the first poll is in flight
  await running;
  assert.equal(live(b.timers).length, 0);
});

test('AC4: the drawer shows live / reconnecting and passes its repo to the chat hook; the global chat page does not follow a channel', () => {
  const d = read('components/chat/ProjectChatDrawer.tsx');
  assert.match(d, /connected \? 'live' : 'reconnecting…'/);
  assert.match(d, /useChatMessages\(conversation, open, repoId\)/);
  assert.doesNotMatch(read('pages/ChatPage.tsx'), /useProjectEvents|repoId/);
  const h = read('hooks/useChatMessages.ts');
  assert.match(h, /type === 'chat\.message' \|\| type === 'hello'/);
});
