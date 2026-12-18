// Covers: job record shape (spec §5) and status transitions (spec §6). Supports T2, T3, T9, T10.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createJobStore, STATUS, TERMINAL_STATUSES, TRANSITIONS, IllegalTransitionError, JobNotFoundError } from '../src/jobStore.js';

function clock() {
  let t = Date.parse('2026-11-25T10:00:00.000Z');
  return () => { const d = new Date(t); t += 1000; return d; };
}

test('create -> status queued, id /^job_[0-9a-f]{32}$/, created_at ISO, nullable fields null', () => {
  const store = createJobStore();
  const job = store.create({ prompt: 'p', branch: 'dev' });
  assert.match(job.id, /^job_[0-9a-f]{32}$/);
  assert.equal(job.status, 'queued');
  assert.equal(job.prompt, 'p');
  assert.equal(job.branch, 'dev');
  assert.equal(new Date(job.created_at).toISOString(), job.created_at);
  for (const k of ['commit', 'started_at', 'finished_at', 'result', 'error', 'claude', 'workspace']) assert.equal(job[k], null, k);
  assert.equal(store.get(job.id), job);
  assert.notEqual(store.create({ prompt: 'q', branch: 'main' }).id, job.id);
  assert.equal(store.list().length, 2);
});

test('toPublic returns exactly the spec keys (+ logs_tail, claude) in order', () => {
  const store = createJobStore();
  const pub = store.toPublic(store.create({ prompt: 'p', branch: 'main' }));
  assert.deepEqual(Object.keys(pub),
    ['id', 'status', 'prompt', 'repo_id', 'branch', 'commit', 'created_at', 'started_at', 'finished_at', 'result', 'error', 'logs_tail', 'claude', 'workspace', 'git', 'session_id', 'resume_of', 'fresh_run_of', 'chain_id', 'run_index', 'continued_by', 'continue_reason', 'request_id', 'actor', 'cancelled_by', 'progress', 'attention']);
  assert.equal(pub.logs_tail, '');
  assert.equal(pub.claude, null);
  assert.doesNotThrow(() => JSON.stringify(pub));
});

test('happy path queued->pulling->running->succeeded sets started_at then finished_at (injected now())', () => {
  const store = createJobStore({ now: clock(), genId: () => 'job_fixed' });
  const job = store.create({ prompt: 'p', branch: 'main' });
  assert.equal(job.created_at, '2026-11-25T10:00:00.000Z');
  store.transition(job.id, 'pulling');
  assert.equal(job.started_at, '2026-11-25T10:00:01.000Z');
  assert.equal(job.finished_at, null);
  store.update(job.id, { commit: 'abc1234' });
  store.transition(job.id, 'running');
  const meta = { session_id: 's', total_cost_usd: 0.1, num_turns: 2, duration_ms: 9, subtype: 'success', is_error: false };
  store.transition(job.id, 'succeeded', { result: 'done', error: null, claude: meta });
  assert.equal(job.finished_at, '2026-11-25T10:00:03.000Z'); // every status change reads the clock once
  assert.deepEqual(job.history, [
    { status: 'queued', at: '2026-11-25T10:00:00.000Z' },
    { status: 'pulling', at: '2026-11-25T10:00:01.000Z' },
    { status: 'running', at: '2026-11-25T10:00:02.000Z' },
    { status: 'succeeded', at: '2026-11-25T10:00:03.000Z' },
  ]);
  const pub = store.toPublic(job);
  assert.equal(pub.status, 'succeeded');
  assert.equal(pub.commit, 'abc1234');
  assert.equal(pub.result, 'done');
  assert.deepEqual(pub.claude, meta);
  assert.equal(pub.logs_tail, '[job] queued -> pulling\n[job] pulling -> running\n[job] running -> succeeded');
});

test('pulling->failed and running->timeout allowed; terminal states reject any transition', () => {
  const store = createJobStore();
  const a = store.create({ prompt: 'a', branch: 'main' });
  store.transition(a.id, 'pulling');
  store.transition(a.id, 'failed', { error: 'git clone failed: x' });
  assert.equal(a.error, 'git clone failed: x');
  assert.ok(a.finished_at);

  const b = store.create({ prompt: 'b', branch: 'main' });
  store.transition(b.id, 'pulling');
  store.transition(b.id, 'running');
  store.transition(b.id, 'timeout', { error: 'Timed out' });
  assert.equal(b.status, 'timeout');

  for (const job of [a, b]) {
    for (const to of Object.keys(TRANSITIONS)) {
      assert.throws(() => store.transition(job.id, /** @type {any} */ (to)), IllegalTransitionError);
    }
  }
});

test('illegal transitions (queued->running, succeeded->running) throw IllegalTransitionError', () => {
  const store = createJobStore();
  const j = store.create({ prompt: 'p', branch: 'main' });
  assert.throws(() => store.transition(j.id, 'running'), IllegalTransitionError);
  assert.equal(j.status, 'queued');
  store.transition(j.id, 'pulling');
  store.transition(j.id, 'running');
  store.transition(j.id, 'succeeded');
  assert.throws(() => store.transition(j.id, 'running'), (err) => {
    assert.ok(err instanceof IllegalTransitionError);
    assert.equal(err.from, 'succeeded');
    assert.equal(err.to, 'running');
    return true;
  });
});

test('unknown id: get -> undefined; transition/update throw JobNotFoundError; appendLog is a no-op', () => {
  const store = createJobStore();
  assert.equal(store.get('nope'), undefined);
  assert.throws(() => store.transition('nope', 'pulling'), JobNotFoundError);
  assert.throws(() => store.update('nope', { commit: 'x' }), JobNotFoundError);
  assert.doesNotThrow(() => store.appendLog('nope', 'line'));
});

test('update rejects `status` and unknown keys', () => {
  const store = createJobStore();
  const j = store.create({ prompt: 'p', branch: 'main' });
  assert.throws(() => store.update(j.id, /** @type {any} */ ({ status: 'succeeded' })));
  assert.throws(() => store.update(j.id, /** @type {any} */ ({ prompt: 'x' })));
  assert.equal(j.status, 'queued');
  assert.equal(j.prompt, 'p');
  store.update(j.id, { commit: 'c', result: 'r' });
  assert.equal(j.commit, 'c');
  assert.equal(j.result, 'r');
});

test('logs_tail returns the last logsTailLines lines', () => {
  const store = createJobStore({ logsTailLines: 3, logCapacity: 10 });
  const j = store.create({ prompt: 'p', branch: 'main' });
  for (let i = 1; i <= 20; i++) store.appendLog(j.id, `line ${i}`);
  assert.equal(store.toPublic(j).logs_tail, 'line 18\nline 19\nline 20');
  assert.equal(j.log.size, 10);
});

test('events: monotonic seq, status + terminal result events, replay via readEvents, bounded ring with dropped count', () => {
  const store = createJobStore({ eventCapacity: 4 });
  const job = store.create({ prompt: 'p', branch: 'b' });
  const seen = [];
  const unsub = store.subscribe(job.id, (e) => seen.push(e.type));
  store.transition(job.id, 'pulling');
  store.appendLog(job.id, 'hello');
  store.appendEvent(job.id, 'assistant_text', { text: 'hi' });
  assert.deepEqual(seen, ['status', 'log', 'assistant_text']);
  unsub();
  store.transition(job.id, 'running');
  assert.equal(seen.length, 3); // unsubscribed

  // capacity 4: 4 events so far (status, log, assistant_text, status) -> add terminal (status+result) evicts 2
  store.transition(job.id, 'succeeded', { result: 'done' });
  const all = store.readEvents(job.id, 0);
  assert.deepEqual(all.events.map((e) => e.seq), [3, 4, 5, 6]);
  assert.equal(all.dropped, 2);
  assert.equal(all.events.at(-1).type, 'result');
  assert.equal(all.events.at(-1).data.result, 'done');
  const later = store.readEvents(job.id, 4);
  assert.deepEqual(later.events.map((e) => e.seq), [5, 6]);
  assert.equal(later.dropped, 0);
  assert.equal(store.readEvents('nope'), null);
  assert.equal(store.subscribe('nope', () => {}), null);
  assert.equal(store.appendEvent('nope', 'x'), null);
  // a throwing subscriber never breaks the store
  const j2 = store.create({ prompt: 'p', branch: 'b' });
  store.subscribe(j2.id, () => { throw new Error('bad subscriber'); });
  assert.doesNotThrow(() => store.appendEvent(j2.id, 'log', {}));
  // events are internal: not in the public shape
  assert.ok(!('events' in store.toPublic(job)));
});

// ---- multi-repo: repo_id, query, summaries, retention, persistence hooks --------------------------------

function finish(store, id, to = 'succeeded', patch = {}) {
  store.transition(id, 'pulling');
  if (to === 'failed' && patch.atPull) { store.transition(id, 'failed', { error: patch.error ?? 'git fetch failed: x' }); return; }
  store.transition(id, 'running');
  store.transition(id, to, to === 'succeeded' ? { result: 'ok' } : { error: 'boom' });
}

test('repo_id: defaults to "default", set from create({repoId}), exposed by toPublic', () => {
  const store = createJobStore();
  assert.equal(store.create({ prompt: 'p', branch: 'main' }).repo_id, 'default');
  const j = store.create({ prompt: 'p', branch: 'main', repoId: 'web' });
  assert.equal(j.repo_id, 'web');
  assert.equal(store.toPublic(j).repo_id, 'web');
});

test('query: newest first, filters by repo and status, cursor paging', () => {
  let n = 0;
  const store = createJobStore({ genId: () => `job_${String(++n).padStart(2, '0')}` });
  for (let i = 0; i < 6; i++) store.create({ prompt: 'p', branch: 'main', repoId: i % 2 ? 'api' : 'web' });
  finish(store, 'job_01');
  finish(store, 'job_03', 'failed');
  assert.deepEqual(store.query().jobs.map((j) => j.id), ['job_06', 'job_05', 'job_04', 'job_03', 'job_02', 'job_01']);
  assert.deepEqual(store.query({ repoId: 'web' }).jobs.map((j) => j.id), ['job_05', 'job_03', 'job_01']);
  assert.deepEqual(store.query({ repoId: 'web', statuses: ['succeeded', 'failed'] }).jobs.map((j) => j.id), ['job_03', 'job_01']);
  const p1 = store.query({ limit: 4 });
  assert.deepEqual(p1.jobs.map((j) => j.id), ['job_06', 'job_05', 'job_04', 'job_03']);
  assert.equal(p1.next, 'job_03');
  const p2 = store.query({ limit: 4, before: p1.next });
  assert.deepEqual(p2.jobs.map((j) => j.id), ['job_02', 'job_01']);
  assert.equal(p2.next, null);
  assert.equal(store.query({ repoId: 'web', limit: 3 }).next, null); // exactly 3 web jobs: no further page
  assert.deepEqual(store.query({ repoId: 'nope' }).jobs, []);
});

test('toSummary: durations from history, previews truncated, claude cost/turns', () => {
  const store = createJobStore({ now: clock() });
  const j = store.create({ prompt: 'x'.repeat(250), branch: 'main', repoId: 'web' });
  store.transition(j.id, 'pulling');
  store.transition(j.id, 'running');
  store.transition(j.id, 'failed', { error: 'e'.repeat(400), claude: { total_cost_usd: 0.5, num_turns: 3 } });
  const s = store.toSummary(j);
  assert.equal(s.queue_ms, 1000);
  assert.equal(s.sync_ms, 1000);
  assert.equal(s.run_ms, 1000);
  assert.equal(s.prompt_preview.length, 201);
  assert.equal(s.error_preview.length, 301);
  assert.equal(s.cost_usd, 0.5);
  assert.equal(s.num_turns, 3);
  const g = store.create({ prompt: 'p', branch: 'main' });
  store.transition(g.id, 'pulling');
  store.transition(g.id, 'failed', { error: 'git fetch failed' });
  const gs = store.toSummary(g);
  assert.equal(gs.sync_ms, 1000); // pulling -> failed counts as sync time
  assert.equal(gs.run_ms, null);
});

test('retention: only finished jobs are dropped, oldest finish first; queued/running stay', () => {
  const store = createJobStore({ retentionMax: 2 });
  const running = store.create({ prompt: 'p', branch: 'main' });
  store.transition(running.id, 'pulling');
  const done = [0, 1, 2].map(() => store.create({ prompt: 'p', branch: 'main' }));
  for (const j of done) finish(store, j.id);
  assert.equal(store.get(done[0].id), undefined);
  assert.equal(store.readEvents(done[0].id), null);
  assert.ok(store.get(done[1].id));
  assert.ok(store.get(done[2].id));
  assert.ok(store.get(running.id));
});

test('event retention: older finished jobs keep only their result event (SSE still replays + closes)', () => {
  const store = createJobStore({ eventRetentionJobs: 1 });
  const a = store.create({ prompt: 'p', branch: 'main' });
  const b = store.create({ prompt: 'p', branch: 'main' });
  finish(store, a.id);
  assert.ok(store.readEvents(a.id).events.length > 1);
  finish(store, b.id);
  const ev = store.readEvents(a.id).events;
  assert.deepEqual(ev.map((e) => e.type), ['result']);
  assert.ok(store.readEvents(b.id).events.length > 1);
});

test('onPersist: called on create and each status change, not on log/event appends; snapshot has the log once finished', () => {
  const snaps = [];
  const store = createJobStore({ onPersist: (s) => snaps.push(s) });
  const j = store.create({ prompt: 'p', branch: 'main', repoId: 'web' });
  store.appendLog(j.id, 'hello');
  store.appendEvent(j.id, 'tool_use', {});
  finish(store, j.id);
  assert.deepEqual(snaps.map((s) => s.status), ['queued', 'pulling', 'running', 'succeeded']);
  assert.equal(snaps[0].log, undefined);
  assert.ok(snaps[3].log.includes('hello'));
  assert.equal(snaps[3].repo_id, 'web');
  assert.doesNotThrow(() => JSON.stringify(snaps));
  const throwing = createJobStore({ onPersist: () => { throw new Error('disk full'); } });
  assert.doesNotThrow(() => finish(throwing, throwing.create({ prompt: 'p', branch: 'main' }).id));
});

test('hydrate: restores finished jobs, fails interrupted ones, result event replayable', () => {
  const src = createJobStore();
  const ok = src.create({ prompt: 'p', branch: 'main', repoId: 'web' });
  src.appendLog(ok.id, 'line 1');
  finish(src, ok.id);
  const mid = src.create({ prompt: 'q', branch: 'dev', repoId: 'api' });
  src.transition(mid.id, 'pulling');
  const records = [src.snapshot(ok), src.snapshot(mid), { bogus: true }];

  const store = createJobStore();
  const r = store.hydrate(records);
  assert.deepEqual(r, { loaded: 2, interrupted: 1 });
  const a = store.get(ok.id);
  assert.equal(a.status, 'succeeded');
  assert.equal(a.repo_id, 'web');
  assert.ok(store.readLog(ok.id).includes('line 1'));
  assert.deepEqual(store.readEvents(ok.id).events.map((e) => e.type), ['result']);
  const b = store.get(mid.id);
  assert.equal(b.status, 'failed');
  assert.equal(b.error, 'Service restarted while job was running');
  assert.equal(store.readEvents(mid.id).events.at(-1).type, 'result');
});

// ---- session id, resume and actor fields (task 003) -----------------------------------------------------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const RUN_FIELDS = ['session_id', 'resume_of', 'request_id', 'actor'];
const runFields = (o) => Object.fromEntries(RUN_FIELDS.map((k) => [k, o[k]]));

test('create: a fresh uuid session_id per job; resume_of/request_id/actor default to null', () => {
  const store = createJobStore();
  const a = store.create({ prompt: 'p', branch: 'main' });
  const b = store.create({ prompt: 'p', branch: 'main' });
  assert.match(a.session_id, UUID);
  assert.notEqual(a.session_id, b.session_id);
  assert.deepEqual([a.resume_of, a.request_id, a.actor], [null, null, null]);
});

test('run fields round-trip through create, snapshot, hydrate, toPublic and toSummary', () => {
  const src = createJobStore();
  const fresh = src.create({ prompt: 'p', branch: 'main', actor: 'api' });
  const resumed = src.create({ prompt: 'q', branch: 'main', actor: 'admin', sessionId: fresh.session_id, resumeOf: fresh.id, requestId: 12 });
  const expected = { session_id: fresh.session_id, resume_of: fresh.id, request_id: 12, actor: 'admin' };
  assert.deepEqual(runFields(resumed), expected);

  const store = createJobStore();
  store.hydrate(JSON.parse(JSON.stringify([src.snapshot(fresh), src.snapshot(resumed)])));
  const back = store.get(resumed.id);
  for (const view of [src.snapshot(resumed), back, store.snapshot(back), store.toPublic(back), store.toSummary(back)]) {
    assert.deepEqual(runFields(view), expected);
  }
  assert.deepEqual(runFields(store.toPublic(store.get(fresh.id))),
    { session_id: fresh.session_id, resume_of: null, request_id: null, actor: 'api' });
});

test('hydrate: records written before these fields existed get null', () => {
  const src = createJobStore();
  const record = src.snapshot(src.create({ prompt: 'p', branch: 'main' }));
  for (const k of RUN_FIELDS) delete record[k];
  const store = createJobStore();
  store.hydrate([record]);
  const job = store.get(record.id);
  assert.deepEqual(runFields(store.toPublic(job)), { session_id: null, resume_of: null, request_id: null, actor: null });
  assert.deepEqual(runFields(store.toSummary(job)), { session_id: null, resume_of: null, request_id: null, actor: null });
});

test('attention: patched with the terminal status, in public JSON and snapshot, survives hydrate', () => {
  const saved = [];
  const store = createJobStore({ onPersist: (s) => saved.push(s) });
  const job = store.create({ prompt: 'p', branch: 'main' });
  assert.equal(store.toPublic(job).attention, null);
  store.transition(job.id, 'pulling');
  store.transition(job.id, 'running');
  const attention = { reason: 'asked', question: 'q', options: ['a'] };
  store.transition(job.id, 'succeeded', { attention });
  assert.deepEqual(store.toPublic(job).attention, attention);
  assert.deepEqual(saved.at(-1).attention, attention);
  assert.equal(saved.at(-1).status, 'succeeded');

  const restored = createJobStore();
  restored.hydrate(JSON.parse(JSON.stringify([saved.at(-1)])));
  assert.deepEqual(restored.toPublic(restored.get(job.id)).attention, attention);
  const old = createJobStore();
  old.hydrate([{ id: 'job_old', status: 'succeeded', created_at: '2026-01-01T00:00:00.000Z' }]);
  assert.equal(old.get('job_old').attention, null);
});

test('onTransition(job, from, to) runs after each successful transition only', () => {
  const calls = [];
  const store = createJobStore({ onTransition: (job, from, to) => calls.push([job.status, from, to, job.attention?.reason]) });
  const job = store.create({ prompt: 'p', branch: 'main' });
  assert.equal(calls.length, 0);
  assert.throws(() => store.transition(job.id, 'running'), IllegalTransitionError);
  store.update(job.id, { commit: 'c' });
  assert.equal(calls.length, 0);
  store.transition(job.id, 'pulling');
  store.transition(job.id, 'running');
  store.transition(job.id, 'timeout', { attention: { reason: 'timeout', question: null, options: [] } });
  assert.deepEqual(calls, [
    ['pulling', 'queued', 'pulling', undefined],
    ['running', 'pulling', 'running', undefined],
    ['timeout', 'running', 'timeout', 'timeout'],
  ]);
});

test('a throwing or rejecting onTransition listener is logged and does not break the transition', async () => {
  const logged = [];
  const logger = { error: (...args) => logged.push(args) };
  const saved = [];
  for (const onTransition of [() => { throw new Error('boom'); }, async () => { throw new Error('boom'); }]) {
    const store = createJobStore({ onTransition, logger, onPersist: (s) => saved.push(s.status) });
    const job = store.create({ prompt: 'p', branch: 'main' });
    assert.equal(store.transition(job.id, 'pulling').status, 'pulling');
    assert.equal(saved.at(-1), 'pulling');
  }
  await new Promise((r) => setImmediate(r));
  assert.equal(logged.length, 2);
  assert.match(logged[0][0], /onTransition listener failed/);
});

// ---- cancelled (interactive-long-running-jobs task 005 AC1) ----------------------------------------------------

test('cancelled is terminal and reachable from queued, pulling and running only', () => {
  assert.equal(STATUS.CANCELLED, 'cancelled');
  assert.ok(TERMINAL_STATUSES.has('cancelled'));
  assert.deepEqual(TRANSITIONS.cancelled, []);
  for (const path of [[], ['pulling'], ['pulling', 'running']]) {
    const store = createJobStore();
    const job = store.create({ prompt: 'p', branch: 'main' });
    for (const s of path) store.transition(job.id, s);
    store.transition(job.id, 'cancelled', { error: 'Cancelled by ops', cancelled_by: 'ops' });
    assert.deepEqual([job.status, job.error, job.cancelled_by], ['cancelled', 'Cancelled by ops', 'ops']);
    assert.ok(job.finished_at);
    assert.throws(() => store.transition(job.id, 'failed'), /illegal transition/);
  }
  const store = createJobStore();
  const done = store.create({ prompt: 'p', branch: 'main' });
  for (const s of ['pulling', 'running', 'succeeded']) store.transition(done.id, s);
  assert.throws(() => store.transition(done.id, 'cancelled'), /illegal transition/);
});

test('cancelled_by is null by default, public, in the summary and survives snapshot + hydrate as a finished job', () => {
  const src = createJobStore();
  const plain = src.create({ prompt: 'p', branch: 'main' });
  assert.equal(plain.cancelled_by, null);
  const job = src.create({ prompt: 'q', branch: 'main', repoId: 'web' });
  src.transition(job.id, 'pulling');
  src.appendLog(job.id, 'line');
  src.transition(job.id, 'cancelled', { error: 'Cancelled by ops', cancelled_by: 'ops' });
  assert.equal(src.toPublic(job).cancelled_by, 'ops');
  assert.equal(src.toSummary(job).cancelled_by, 'ops');

  const store = createJobStore();
  const r = store.hydrate(JSON.parse(JSON.stringify([src.snapshot(job)])));
  assert.deepEqual(r, { loaded: 1, interrupted: 0 });
  const back = store.get(job.id);
  assert.deepEqual([back.status, back.cancelled_by, back.error], ['cancelled', 'ops', 'Cancelled by ops']);
  assert.deepEqual(store.readEvents(job.id).events.map((e) => [e.type, e.data.status]), [['result', 'cancelled']]);
  assert.ok(store.readLog(job.id).includes('line'));
  assert.equal(store.query({ statuses: ['cancelled'] }).jobs.length, 1);
});

// ---- run chains (task 008) -------------------------------------------------------------------------------

test('chain fields: a new run is the root of its own chain (AC1)', () => {
  const store = createJobStore();
  const j = store.create({ prompt: 'p', branch: 'main' });
  assert.deepEqual([j.chain_id, j.run_index, j.continued_by, j.continue_reason], [j.id, 1, null, null]);
  const pub = store.toPublic(j);
  assert.deepEqual([pub.chain_id, pub.run_index, pub.continued_by, pub.continue_reason], [j.id, 1, null, null]);
  const sum = store.toSummary(j);
  assert.deepEqual([sum.chain_id, sum.run_index], [j.id, 1]);
});

test('chain fields: create({chainOf}) takes chain_id and run_index from the previous run, not by counting (AC1)', () => {
  const store = createJobStore();
  const a = store.create({ prompt: 'a', branch: 'main' });
  const b = store.create({ prompt: 'b', branch: 'main', chainOf: a, continueReason: 'answer' });
  const c = store.create({ prompt: 'c', branch: 'main', chainOf: b, continueReason: 'resume' });
  assert.deepEqual([b.chain_id, b.run_index, b.continue_reason], [a.id, 2, 'answer']);
  assert.deepEqual([c.chain_id, c.run_index, c.continue_reason], [a.id, 3, 'resume']);
  // run_index comes from the previous run: with the middle run gone, the next one is still 3.
  assert.equal(store.create({ prompt: 'd', branch: 'main', chainOf: { chain_id: a.id, run_index: 2 } }).run_index, 3);
});

test('setContinuedBy persists the previous run; null undoes it; unknown id is ignored (AC1)', () => {
  const snaps = [];
  const store = createJobStore({ onPersist: (s) => snaps.push(s) });
  const a = store.create({ prompt: 'a', branch: 'main' });
  snaps.length = 0;
  store.setContinuedBy(a.id, 'job_next');
  assert.equal(a.continued_by, 'job_next');
  assert.equal(snaps.at(-1).continued_by, 'job_next');
  store.setContinuedBy(a.id, null);
  assert.equal(a.continued_by, null);
  assert.doesNotThrow(() => store.setContinuedBy('job_nope', 'x'));
});

test('transition can carry continued_by in the terminal patch (AC5)', () => {
  const snaps = [];
  const store = createJobStore({ onPersist: (s) => snaps.push(s) });
  const a = store.create({ prompt: 'a', branch: 'main' });
  store.transition(a.id, 'pulling');
  store.transition(a.id, 'running');
  store.transition(a.id, 'succeeded', { result: 'ok', continued_by: 'job_next' });
  assert.equal(snaps.at(-1).status, 'succeeded');
  assert.equal(snaps.at(-1).continued_by, 'job_next');
});

test('chain(): runs in run order; unknown id gives []; chainView lists the fields (AC3)', () => {
  const store = createJobStore();
  const other = store.create({ prompt: 'x', branch: 'main' });
  const a = store.create({ prompt: 'a', branch: 'main' });
  const b = store.create({ prompt: 'b', branch: 'main', chainOf: a, continueReason: 'answer' });
  a.continued_by = b.id;
  store.transition(b.id, 'pulling');
  store.transition(b.id, 'running');
  store.transition(b.id, 'succeeded', { claude: { session_id: 's', total_cost_usd: 0.5, num_turns: 3, duration_ms: 1, subtype: 'success', is_error: false } });
  assert.deepEqual(store.chain(b.id).map((j) => j.id), [a.id, b.id]);
  assert.deepEqual(store.chain(other.id).map((j) => j.id), [other.id]);
  assert.deepEqual(store.chain('job_nope'), []);
  const view = store.chainView(a);
  assert.deepEqual(view, store.chainView(b));
  assert.equal('chain_truncated' in view, false);
  assert.deepEqual(view.chain[0], { id: a.id, status: 'queued', run_index: 1, continue_reason: null, started_at: null, finished_at: null, num_turns: null, cost_usd: null });
  assert.deepEqual(
    [view.chain[1].id, view.chain[1].status, view.chain[1].run_index, view.chain[1].continue_reason, view.chain[1].num_turns, view.chain[1].cost_usd],
    [b.id, 'succeeded', 2, 'answer', 3, 0.5],
  );
});

test('chainView: an evicted run is left out and chain_truncated is true (AC3)', () => {
  const store = createJobStore({ retentionMax: 1 });
  const a = store.create({ prompt: 'a', branch: 'main' });
  const b = store.create({ prompt: 'b', branch: 'main', chainOf: a, continueReason: 'answer' });
  a.continued_by = b.id;
  finish(store, a.id);
  finish(store, b.id); // retentionMax 1: a is evicted
  assert.equal(store.get(a.id), undefined);
  const view = store.chainView(b);
  assert.deepEqual(view.chain.map((r) => r.id), [b.id]);
  assert.equal(view.chain_truncated, true);
  // evicting the tail instead
  const s2 = createJobStore({ retentionMax: 1 });
  const x = s2.create({ prompt: 'x', branch: 'main' });
  const y = s2.create({ prompt: 'y', branch: 'main', chainOf: x, continueReason: 'answer' });
  x.continued_by = y.id;
  finish(s2, y.id);
  finish(s2, x.id);
  assert.equal(s2.get(y.id), undefined);
  assert.equal(s2.chainView(x).chain_truncated, true);
});

test('hydrate: stored chain fields round-trip through snapshot (AC3)', () => {
  const store = createJobStore();
  const a = store.create({ prompt: 'a', branch: 'main' });
  const b = store.create({ prompt: 'b', branch: 'main', chainOf: a, continueReason: 'resume' });
  a.continued_by = b.id;
  finish(store, a.id);
  finish(store, b.id);
  const fresh = createJobStore();
  fresh.hydrate([store.snapshot(a), store.snapshot(b)]);
  const view = fresh.chainView(fresh.get(b.id));
  assert.deepEqual(view.chain.map((r) => [r.id, r.run_index, r.continue_reason]), [[a.id, 1, null], [b.id, 2, 'resume']]);
  assert.equal(fresh.get(a.id).continued_by, b.id);
  assert.equal('chain_truncated' in view, false);
});

test('hydrate: snapshots from before run chains get chain_id = id, run_index 1; resume_of links a known parent (AC4)', () => {
  const store = createJobStore();
  const strip = (s) => { const { chain_id, run_index, continued_by, continue_reason, ...old } = s; return old; };
  const mk = (id, extra = {}) => ({ id, repo_id: 'web', status: 'succeeded', prompt: 'p', branch: 'main', created_at: `2026-01-0${id.length}T00:00:00Z`, ...extra });
  store.hydrate([
    strip(mk('j1')),
    strip(mk('j22', { resume_of: 'j1', request_id: 4 })),
    strip(mk('j333', { resume_of: 'j22' })),
    strip(mk('j4444', { resume_of: 'job_evicted' })),
  ]);
  const j1 = store.get('j1');
  assert.deepEqual([j1.chain_id, j1.run_index, j1.continued_by, j1.continue_reason], ['j1', 1, 'j22', null]);
  assert.deepEqual([store.get('j22').chain_id, store.get('j22').run_index, store.get('j22').continue_reason], ['j1', 2, 'answer']);
  assert.deepEqual([store.get('j333').chain_id, store.get('j333').run_index], ['j1', 3]);
  assert.deepEqual([store.get('j4444').chain_id, store.get('j4444').run_index], ['j4444', 1]);
  assert.deepEqual(store.chain('j333').map((j) => j.id), ['j1', 'j22', 'j333']);
});

test('create({handoff}) marks the run internal and keeps it out of the snapshot (AC5)', () => {
  const store = createJobStore();
  const a = store.create({ prompt: 'a', branch: 'main' });
  const h = store.create({ prompt: 'h', branch: 'main', chainOf: a, handoff: true });
  assert.equal(h.handoff, true);
  assert.equal(a.handoff, undefined);
  assert.equal('handoff' in store.snapshot(h), false);
});

// ---- onEvent / onEvict hooks (interactive-long-running-jobs task 011) ----

test('onEvent fires for every emitted event in seq order; a throwing hook is ignored', () => {
  const seen = [];
  const errors = [];
  const store = createJobStore({ onEvent: (id, e) => { seen.push([id, e.seq, e.type]); throw new Error('boom'); }, logger: { error: (...a) => errors.push(a) } });
  const job = store.create({ prompt: 'p', branch: 'main' });
  store.appendEvent(job.id, 'init', {});
  store.appendLog(job.id, 'hi');
  store.transition(job.id, 'pulling');
  assert.deepEqual(seen.map((s) => s[2]), ['init', 'log', 'status']);
  assert.ok(seen.every((s, i) => s[1] === i + 1));
  assert.equal(errors.length, 3);
});

test('onEvent also sees the terminal status and result events', () => {
  const types = [];
  const store = createJobStore({ onEvent: (_id, e) => types.push(e.type === 'status' ? `status:${e.data.status}` : e.type) });
  const job = store.create({ prompt: 'p', branch: 'main' });
  store.transition(job.id, 'failed', { error: 'x' });
  assert.deepEqual(types.filter((t) => t !== 'log'), ['status:failed', 'result']);
});

test('onEvict is called with the id of a finished job dropped by retention, never for a running one', () => {
  const evicted = [];
  const store = createJobStore({ retentionMax: 1, onEvict: (id) => evicted.push(id) });
  const running = store.create({ prompt: 'r', branch: 'main' });
  const a = store.create({ prompt: 'a', branch: 'main' });
  const b = store.create({ prompt: 'b', branch: 'main' });
  store.transition(a.id, 'failed', { error: 'x' });
  assert.deepEqual(evicted, []);
  store.transition(b.id, 'failed', { error: 'x' });
  assert.deepEqual(evicted, [a.id]);
  assert.equal(store.get(running.id).status, 'queued');
});

test('hydrate does not call onEvent for the result event restored for a finished job', () => {
  const seen = [];
  const src = createJobStore();
  const j = src.create({ prompt: 'p', branch: 'main' });
  src.transition(j.id, 'failed', { error: 'x' });
  const store = createJobStore({ onEvent: (id, e) => seen.push(e.type) });
  store.hydrate([src.snapshot(j)]);
  assert.deepEqual(seen, []);
  assert.equal(store.readEvents(j.id).events.length, 1);
});

test('task 017: interrupted_for is set with the cancelled transition, persisted, restored by hydrate and shown by toPublic/toSummary; absent otherwise', () => {
  const src = createJobStore();
  const job = src.create({ prompt: 'p', branch: 'main' });
  src.transition(job.id, 'pulling');
  src.transition(job.id, 'running');
  assert.equal('interrupted_for' in src.snapshot(job), false);
  assert.equal('interrupted_for' in src.toPublic(job), false);
  src.transition(job.id, 'cancelled', { error: 'Interrupted to deliver a message', interrupted_for: 'message' });
  assert.equal(job.cancelled_by, null);

  const store = createJobStore();
  store.hydrate(JSON.parse(JSON.stringify([src.snapshot(job)])));
  const back = store.get(job.id);
  for (const view of [src.snapshot(job), back, store.snapshot(back), store.toPublic(back), store.toSummary(back)]) {
    assert.equal(view.interrupted_for, 'message');
    assert.equal(view.cancelled_by, null);
  }
});

test('task 018: amendPrompt changes the prompt of a queued or pulling job, persists it, and refuses a started one', () => {
  const persisted = [];
  const store = createJobStore({ onPersist: (s) => persisted.push(s) });
  const j = store.create({ prompt: 'a', branch: 'main' });
  store.amendPrompt(j.id, 'b');
  assert.equal(j.prompt, 'b');
  assert.equal(persisted.at(-1).prompt, 'b');
  store.transition(j.id, 'pulling');
  store.amendPrompt(j.id, 'c');
  store.transition(j.id, 'running');
  assert.throws(() => store.amendPrompt(j.id, 'd'), /prompt cannot change/);
  assert.equal(j.prompt, 'c');
});

test('task 013: progress events reach subscribers but are not kept in the ring, the log hook or the silence clock', () => {
  const seen = [];
  const hooked = [];
  const store = createJobStore({ onEvent: (id, e) => hooked.push(e.type) });
  const job = store.create({ prompt: 'p', branch: 'dev' });
  store.appendLog(job.id, 'a');
  const before = store.lastEventAt(job.id);
  store.subscribe(job.id, (e) => seen.push(e.type));
  store.appendEvent(job.id, 'progress', { elapsed_ms: 1 });
  assert.deepEqual(seen, ['progress']);
  assert.equal(store.lastEventAt(job.id), before);
  assert.ok(!store.readEvents(job.id).events.some((e) => e.type === 'progress'));
  assert.ok(!hooked.includes('progress'));
});
