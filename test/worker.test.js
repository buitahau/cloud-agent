// Covers: T3 (status progression), T11 (sequential FIFO, one at a time), T9 (failure keeps worker alive),
// T10 (timeout status end-to-end through the worker), T12 (job 2 clean after job 1 junk).
// Also: disabled repos fail their queued jobs at the next pump (poke), entry swaps while a job runs, and a URL
// change through the real registry wipes and re-clones.
// Uses real jobStore + real gitSync (gitFixture) + real claudeRunner pointed at fake-claude; or stubs where noted.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createWorker, processJob } from '../src/worker.js';
import { createJobStore } from '../src/jobStore.js';
import { createGitSync, createNoSync, GitSyncError } from '../src/gitSync.js';
import { createClaudeRunner } from '../src/claudeRunner.js';
import { PROTOCOL } from '../src/protocol.js';
import { createGitFixture, FAKE_CLAUDE, git as gitFx } from '../test-support/gitFixture.js';
import { createRepoRegistry } from '../src/repoRegistry.js';
import { createRepoStore } from '../src/repoStore.js';
import { openDb, closeDb } from '../src/db.js';
import { migrate } from '../src/db/migrations.js';
import { createKeyRing } from '../src/secrets.js';
import { createRequestStore } from '../src/requestStore.js';
import { freshRunFromRequest, createChainRun } from '../src/jobs.js';
import { hydrateWithRestarts } from '../src/interrupted.js';

const silent = { info() {}, warn() {}, error() {} };
const tick = () => new Promise((r) => setImmediate(r));

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const okOutcome = (result = 'done') => ({
  outcome: 'succeeded', result, error: null,
  meta: { session_id: 's', total_cost_usd: 0, num_turns: 1, duration_ms: 1, subtype: 'success', is_error: false },
});

function realDeps(fx, over = {}) {
  const store = createJobStore();
  const gitSync = createGitSync({ repoUrl: fx.originUrl, workspaceDir: fx.workspaceDir, timeoutMs: 30_000 });
  const claudeRunner = createClaudeRunner({
    claudeBin: FAKE_CLAUDE, permissionMode: 'bypassPermissions', maxTurns: 5, timeoutMs: 10_000, killGraceMs: 200, ...over,
  });
  return { store, gitSync, claudeRunner, workspaceDir: fx.workspaceDir, logger: silent };
}

test('T3: statuses observed in order queued -> pulling -> running -> succeeded; result + commit set', async () => {
  const store = createJobStore();
  const gitD = deferred();
  const claudeD = deferred();
  let claudeArgs;
  const deps = {
    store,
    gitSync: { sync: () => gitD.promise },
    claudeRunner: { run: (a) => { claudeArgs = a; return claudeD.promise; } },
    workspaceDir: '/ws',
    logger: silent,
  };
  const worker = createWorker(deps);
  const job = store.create({ prompt: 'say hello', branch: 'dev' });
  worker.enqueue(job.id);
  assert.equal(job.status, 'queued');
  assert.equal(worker.queueLength(), 1);
  await tick(); await tick();
  assert.equal(job.status, 'pulling');
  assert.equal(worker.currentJobId(), job.id);
  assert.ok(job.started_at);
  gitD.resolve({ commit: 'abc1234' });
  await tick(); await tick();
  assert.equal(job.status, 'running');
  assert.equal(job.commit, 'abc1234');
  assert.equal(claudeArgs.prompt, 'say hello');
  assert.equal(claudeArgs.cwd, '/ws');
  assert.equal(claudeArgs.sessionId, job.session_id);
  const out = okOutcome('hello!');
  claudeD.resolve({ ...out, meta: { ...out.meta, session_id: claudeArgs.sessionId } }); // like the real CLI
  await worker.onIdle();
  assert.equal(job.status, 'succeeded');
  assert.equal(job.result, 'hello!');
  assert.equal(job.error, null);
  assert.ok(job.finished_at);
  assert.equal(job.claude.subtype, 'success');
  assert.equal(worker.currentJobId(), null);
  assert.match(store.toPublic(job).logs_tail, /queued -> pulling\n\[job\] pulling -> running\n\[job\] running -> succeeded/);
});

test('T11: 3 jobs enqueued back to back all queued immediately, run strictly one at a time, FIFO order, all succeed', async () => {
  const store = createJobStore();
  let active = 0;
  let maxActive = 0;
  const order = [];
  const deps = {
    store,
    gitSync: { sync: async () => ({ commit: 'c0ffee1' }) },
    claudeRunner: {
      run: async ({ prompt }) => {
        active++; maxActive = Math.max(maxActive, active); order.push(prompt);
        await new Promise((r) => setTimeout(r, 30));
        active--;
        return okOutcome(prompt);
      },
    },
    workspaceDir: '/ws',
    logger: silent,
  };
  const worker = createWorker(deps);
  const jobs = ['one', 'two', 'three'].map((p) => store.create({ prompt: p, branch: 'main' }));
  for (const j of jobs) worker.enqueue(j.id);
  assert.deepEqual(jobs.map((j) => j.status), ['queued', 'queued', 'queued']);
  await worker.onIdle();
  assert.equal(maxActive, 1);
  assert.deepEqual(order, ['one', 'two', 'three']);
  assert.deepEqual(jobs.map((j) => j.status), ['succeeded', 'succeeded', 'succeeded']);
  assert.deepEqual(jobs.map((j) => j.result), ['one', 'two', 'three']);
});

test('T11 (real git + fake claude): 3 sequential jobs against one workspace, no git conflicts', async () => {
  const fx = createGitFixture();
  try {
    const deps = realDeps(fx);
    const worker = createWorker(deps);
    const jobs = ['a', 'b', 'c'].map((p) => deps.store.create({ prompt: `${p} [[fake:junk]]`, branch: p === 'b' ? 'dev' : 'main' }));
    for (const j of jobs) worker.enqueue(j.id);
    await worker.onIdle();
    for (const j of jobs) {
      assert.equal(j.status, 'succeeded', j.error ?? '');
      assert.ok(fx.head(j.branch).startsWith(j.commit));
    }
  } finally { fx.cleanup(); }
});

test('T9: git failure -> job failed with "git clone failed: ..."; next job still runs', async () => {
  const fx = createGitFixture();
  try {
    const deps = realDeps(fx);
    deps.gitSync = createGitSync({ repoUrl: path.join(fx.root, 'missing.git'), workspaceDir: fx.workspaceDir, timeoutMs: 30_000 });
    const worker = createWorker(deps);
    const bad = deps.store.create({ prompt: 'p', branch: 'main' });
    worker.enqueue(bad.id);
    await worker.onIdle();
    assert.equal(bad.status, 'failed');
    assert.match(bad.error, /^git clone failed: /);
    assert.match(deps.store.toPublic(bad).logs_tail, /\[git\] \$ git clone/);
    assert.equal(bad.commit, null);

    // worker still alive; fix the repo URL and the next job succeeds
    deps.gitSync = createGitSync({ repoUrl: fx.originUrl, workspaceDir: fx.workspaceDir, timeoutMs: 30_000 });
    const worker2 = createWorker(deps);
    const good = deps.store.create({ prompt: 'hi', branch: 'main' });
    worker.enqueue(bad.id); // re-enqueue of a terminal job is skipped harmlessly
    worker2.enqueue(good.id);
    await Promise.all([worker.onIdle(), worker2.onIdle()]);
    assert.equal(bad.status, 'failed');
    assert.equal(good.status, 'succeeded');
  } finally { fx.cleanup(); }
});

test('T9: claude failure ([[fake:error]]) -> failed, error + logs_tail populated', async () => {
  const fx = createGitFixture();
  try {
    const deps = realDeps(fx);
    const worker = createWorker(deps);
    const j = deps.store.create({ prompt: 'run tests [[fake:error]]', branch: 'main' });
    const k = deps.store.create({ prompt: 'after', branch: 'main' });
    worker.enqueue(j.id);
    worker.enqueue(k.id);
    await worker.onIdle();
    assert.equal(j.status, 'failed');
    assert.match(j.error, /^claude reported an error \(error_during_execution\): fake failure: e2e tests failed/);
    assert.equal(j.result, 'fake failure: e2e tests failed');
    assert.equal(j.claude.is_error, true);
    const tail = deps.store.toPublic(j).logs_tail;
    assert.match(tail, /\[claude\] exit=1 subtype=error_during_execution/);
    assert.match(tail, /\[job\] running -> failed/);
    assert.equal(k.status, 'succeeded');
  } finally { fx.cleanup(); }
});

test('T9: gitSync throwing a non-GitSyncError / store bug -> job failed "Internal error: ..."; loop continues', async () => {
  const store = createJobStore();
  let n = 0;
  const deps = {
    store,
    gitSync: {
      sync: async () => {
        n++;
        if (n === 1) throw new TypeError('oops not a git error');
        if (n === 2) throw new GitSyncError('fetch', 'remote gone');
        return { commit: 'abc' };
      },
    },
    claudeRunner: {
      run: async ({ prompt }) => {
        if (prompt === 'explode') throw new Error('runner bug');
        return okOutcome();
      },
    },
    workspaceDir: '/ws',
    logger: silent,
  };
  const worker = createWorker(deps);
  const jobs = ['a', 'b', 'explode', 'd'].map((p) => store.create({ prompt: p, branch: 'main' }));
  for (const j of jobs) worker.enqueue(j.id);
  await worker.onIdle();
  assert.equal(jobs[0].status, 'failed');
  assert.equal(jobs[0].error, 'Internal error: oops not a git error');
  assert.equal(jobs[1].error, 'git fetch failed: remote gone');
  assert.equal(jobs[2].status, 'failed');
  assert.equal(jobs[2].error, 'Internal error: runner bug');
  assert.equal(jobs[3].status, 'succeeded');

  // processJob never throws, even for an unknown id
  await processJob(deps, 'job_unknown');
});

test('T10: claude timeout -> job status "timeout", finished_at set, next job runs', async () => {
  const fx = createGitFixture();
  try {
    const deps = realDeps(fx, { timeoutMs: 500 });
    const worker = createWorker(deps);
    const slow = deps.store.create({ prompt: 'long task [[fake:sleep=30]]', branch: 'main' });
    const next = deps.store.create({ prompt: 'quick', branch: 'main' });
    const t0 = Date.now();
    worker.enqueue(slow.id);
    worker.enqueue(next.id);
    await worker.onIdle();
    assert.ok(Date.now() - t0 < 8000);
    assert.equal(slow.status, 'timeout');
    assert.equal(slow.error, 'Timed out after 0.5s; claude process killed');
    assert.ok(slow.finished_at);
    assert.equal(next.status, 'succeeded');
  } finally { fx.cleanup(); }
});

test('T12: job 1 [[fake:junk]] then job 2 [[fake:cat=junk.txt]] -> job 2 failed (file gone); README pristine', async () => {
  const fx = createGitFixture();
  try {
    const deps = realDeps(fx);
    const worker = createWorker(deps);
    const j1 = deps.store.create({ prompt: '[[fake:junk]]', branch: 'main' });
    const j2 = deps.store.create({ prompt: '[[fake:cat=junk.txt]]', branch: 'main' });
    const j3 = deps.store.create({ prompt: '[[fake:cat=README.md]]', branch: 'main' });
    for (const j of [j1, j2, j3]) worker.enqueue(j.id);
    await worker.onIdle();
    assert.equal(j1.status, 'succeeded');
    assert.equal(j2.status, 'failed');
    assert.match(j2.error, /no such file: junk\.txt/);
    assert.equal(j3.status, 'succeeded');
    assert.equal(j3.result, 'main\n');
    assert.equal(fs.existsSync(path.join(fx.workspaceDir, 'junkdir')), false);
    assert.equal(fs.existsSync(path.join(fx.workspaceDir, 'node_modules', 'keep.txt')), true);
  } finally { fx.cleanup(); }
});

test('shutdown(): queued jobs failed, running job aborted, onIdle resolves; enqueue after shutdown fails job', async () => {
  const fx = createGitFixture();
  try {
    const deps = realDeps(fx, { timeoutMs: 60_000 });
    const worker = createWorker(deps);
    const running = deps.store.create({ prompt: '[[fake:sleep=30]]', branch: 'main' });
    const queued = deps.store.create({ prompt: 'never runs', branch: 'main' });
    worker.enqueue(running.id);
    worker.enqueue(queued.id);
    const end = Date.now() + 10_000;
    while (running.status !== 'running' && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    assert.equal(running.status, 'running');
    await new Promise((r) => setTimeout(r, 200)); // let the fake spawn its grandchild

    const t0 = Date.now();
    await worker.shutdown('Service shutting down (test)');
    assert.ok(Date.now() - t0 < 4000);
    assert.equal(running.status, 'failed');
    assert.equal(running.error, 'Service restarted while job was running'); // task 007 AC4: not "Aborted: service shutting down"
    assert.equal(queued.status, 'failed');
    assert.equal(queued.error, 'Service restarted while job was running');
    assert.equal(worker.queueLength(), 0);
    assert.equal(worker.currentJobId(), null);
    await worker.onIdle();

    const late = deps.store.create({ prompt: 'late', branch: 'main' });
    worker.enqueue(late.id);
    assert.equal(late.status, 'failed');
    assert.equal(late.error, 'Service restarted while job was running');
  } finally { fx.cleanup(); }
});

test('shutdown while pulling -> job failed "Service restarted while job was running" (task 007 AC4)', async () => {
  const store = createJobStore();
  const deps = {
    store,
    gitSync: {
      sync: (_b, _log, signal) => new Promise((_res, rej) => {
        signal.addEventListener('abort', () => rej(new GitSyncError('fetch', 'aborted')));
      }),
    },
    claudeRunner: { run: async () => okOutcome() },
    workspaceDir: '/ws',
    logger: silent,
  };
  const worker = createWorker(deps);
  const j = store.create({ prompt: 'p', branch: 'main' });
  worker.enqueue(j.id);
  await tick(); await tick();
  assert.equal(j.status, 'pulling');
  await worker.shutdown();
  assert.equal(j.status, 'failed');
  assert.equal(j.error, 'Service restarted while job was running');
});

test('SSE events: a real job through worker + fake claude emits status, claude events and a terminal result', async () => {
  const fx = createGitFixture();
  try {
    const deps = realDeps(fx);
    const worker = createWorker(deps);
    const job = deps.store.create({ prompt: '[[fake:success]] go', branch: fx.branch ?? 'main' });
    worker.enqueue(job.id);
    await tick();
    await worker.onIdle();
    const { events } = deps.store.readEvents(job.id, 0);
    const types = events.map((e) => e.type);
    for (const t of ['status', 'log', 'init', 'thinking', 'assistant_text', 'tool_use', 'tool_result', 'result']) {
      assert.ok(types.includes(t), `missing ${t} in ${types.join(',')}`);
    }
    assert.equal(types.at(-1), 'result');
    assert.equal(events.at(-1).data.status, 'succeeded');
    assert.equal(job.status, 'succeeded');
  } finally {
    fx.cleanup?.();
  }
});

// ---- multi-repo scheduling --------------------------------------------------------------------------------

/** Stub repos whose sync() resolves immediately and a claude runner that waits until released per prompt. */
function multiRepoDeps(repoIds, maxConcurrent) {
  const store = createJobStore();
  const gates = new Map();
  const started = [];
  let active = 0;
  let maxActive = 0;
  const repos = new Map(repoIds.map((id) => [
    id, { config: { enabled: true }, gitSync: { sync: async () => ({ commit: id }) }, workspaceDir: `/ws/${id}` },
  ]));
  const claudeRunner = {
    run: ({ prompt, cwd, signal }) => {
      active++; maxActive = Math.max(maxActive, active);
      started.push({ prompt, cwd });
      const d = deferred();
      gates.set(prompt, d);
      signal?.addEventListener('abort', () => d.resolve({ outcome: 'failed', result: null, error: 'aborted', meta: null }));
      return d.promise.finally(() => { active--; });
    },
  };
  const worker = createWorker({ store, repos, claudeRunner, maxConcurrent, logger: silent });
  const submit = (repoId, prompt) => { const j = store.create({ prompt, branch: 'main', repoId }); worker.enqueue(j.id); return j; };
  const release = (prompt) => gates.get(prompt).resolve(okOutcome(prompt));
  const settle = async () => { for (let i = 0; i < 6; i++) await tick(); };
  return { store, worker, repos, submit, release, settle, started, maxActive: () => maxActive };
}

test('multi-repo: two repos with maxConcurrent=2 run in parallel, each in its own workspace', async () => {
  const m = multiRepoDeps(['web', 'api'], 2);
  const a = m.submit('web', 'a');
  const b = m.submit('api', 'b');
  await m.settle();
  assert.equal(a.status, 'running');
  assert.equal(b.status, 'running');
  assert.deepEqual(m.started.map((s) => s.cwd).sort(), ['/ws/api', '/ws/web']);
  assert.deepEqual(m.worker.stats().running.map((r) => r.repoId).sort(), ['api', 'web']);
  m.release('a'); m.release('b');
  await m.worker.onIdle();
  assert.equal(m.maxActive(), 2);
  assert.equal(a.commit, 'web');
  assert.equal(b.commit, 'api');
});

test('multi-repo: same repo never runs two jobs at once, even with maxConcurrent=2', async () => {
  const m = multiRepoDeps(['web'], 2);
  const a = m.submit('web', 'a');
  const b = m.submit('web', 'b');
  await m.settle();
  assert.equal(a.status, 'running');
  assert.equal(b.status, 'queued');
  assert.equal(m.worker.queueLength('web'), 1);
  m.release('a');
  await m.settle();
  assert.equal(b.status, 'running');
  m.release('b');
  await m.worker.onIdle();
  assert.equal(m.maxActive(), 1);
});

test('multi-repo: A1, A2, B1 with maxConcurrent=2 -> A1 and B1 together, A2 waits for A1 (skip-ahead keeps per-repo FIFO)', async () => {
  const m = multiRepoDeps(['a', 'b'], 2);
  const a1 = m.submit('a', 'a1');
  const a2 = m.submit('a', 'a2');
  const b1 = m.submit('b', 'b1');
  await m.settle();
  assert.deepEqual([a1.status, a2.status, b1.status], ['running', 'queued', 'running']);
  m.release('b1');
  await m.settle();
  assert.equal(a2.status, 'queued'); // repo a still busy
  m.release('a1');
  await m.settle();
  assert.equal(a2.status, 'running');
  m.release('a2');
  await m.worker.onIdle();
  assert.deepEqual(m.started.map((s) => s.prompt), ['a1', 'b1', 'a2']);
});

test('multi-repo: maxConcurrent=1 across repos is strict FIFO, one at a time', async () => {
  const m = multiRepoDeps(['a', 'b'], 1);
  const jobs = [m.submit('a', 'x'), m.submit('b', 'y'), m.submit('a', 'z')];
  for (const p of ['x', 'y', 'z']) {
    await m.settle();
    assert.deepEqual(jobs.map((j) => j.status).filter((s) => s === 'running').length, 1);
    m.release(p);
  }
  await m.worker.onIdle();
  assert.deepEqual(m.started.map((s) => s.prompt), ['x', 'y', 'z']);
  assert.equal(m.maxActive(), 1);
});

test('multi-repo: shutdown aborts every running job and fails queued ones', async () => {
  const m = multiRepoDeps(['a', 'b'], 2);
  const a = m.submit('a', 'a');
  const b = m.submit('b', 'b');
  const q = m.submit('a', 'q');
  await m.settle();
  await m.worker.shutdown('bye');
  assert.equal(a.status, 'failed');
  assert.equal(b.status, 'failed');
  assert.equal(q.status, 'failed');
  assert.equal(q.error, 'Service restarted while job was running');
  assert.deepEqual(m.worker.runningJobIds(), []);
});

test('multi-repo: job for an unknown repo fails without blocking others', async () => {
  const m = multiRepoDeps(['a'], 1);
  const bad = m.submit('ghost', 'g');
  const good = m.submit('a', 'ok');
  await m.settle();
  assert.equal(bad.status, 'failed');
  assert.equal(bad.error, 'unknown repo "ghost"');
  assert.equal(good.status, 'running');
  m.release('ok');
  await m.worker.onIdle();
  assert.equal(good.status, 'succeeded');
});

test('multi-repo (real git + fake claude): each job runs in its own repo workspace', async () => {
  const fa = createGitFixture();
  const fb = createGitFixture();
  try {
    fa.commit('main', 'WHO.txt', 'repo-a\n');
    fb.commit('main', 'WHO.txt', 'repo-b\n');
    const store = createJobStore();
    const claudeRunner = createClaudeRunner({ claudeBin: FAKE_CLAUDE, permissionMode: 'bypassPermissions', maxTurns: 5, timeoutMs: 10_000, killGraceMs: 200 });
    const repos = new Map([
      ['a', { gitSync: createGitSync({ repoUrl: fa.originUrl, workspaceDir: fa.workspaceDir, timeoutMs: 30_000 }), workspaceDir: fa.workspaceDir }],
      ['b', { gitSync: createGitSync({ repoUrl: fb.originUrl, workspaceDir: fb.workspaceDir, timeoutMs: 30_000 }), workspaceDir: fb.workspaceDir }],
    ]);
    const worker = createWorker({ store, repos, claudeRunner, maxConcurrent: 2, logger: silent });
    const ja = store.create({ prompt: '[[fake:cat=WHO.txt]]', branch: 'main', repoId: 'a' });
    const jb = store.create({ prompt: '[[fake:cat=WHO.txt]]', branch: 'main', repoId: 'b' });
    worker.enqueue(ja.id);
    worker.enqueue(jb.id);
    await worker.onIdle();
    assert.equal(ja.status, 'succeeded', ja.error);
    assert.equal(jb.status, 'succeeded', jb.error);
    assert.match(ja.result, /repo-a/);
    assert.match(jb.result, /repo-b/);
  } finally { fa.cleanup(); fb.cleanup(); }
});

test('disabled repo: its queued job fails at the next pump (poke), the running job finishes', async () => {
  const m = multiRepoDeps(['a'], 2);
  const a1 = m.submit('a', 'a1');
  const a2 = m.submit('a', 'a2');
  await m.settle();
  assert.deepEqual([a1.status, a2.status], ['running', 'queued']);
  m.repos.get('a').config.enabled = false;
  m.worker.poke();
  await m.settle();
  assert.equal(a2.status, 'failed');
  assert.equal(a2.error, 'repo disabled');
  assert.equal(a1.status, 'running');
  m.release('a1');
  await m.worker.onIdle();
  assert.equal(a1.status, 'succeeded');
});

test('disabled repo: queued job fails even while every slot is full', async () => {
  const m = multiRepoDeps(['a', 'b'], 1);
  const b1 = m.submit('b', 'b1');
  const a1 = m.submit('a', 'a1');
  await m.settle();
  assert.deepEqual([b1.status, a1.status], ['running', 'queued']);
  m.repos.get('a').config.enabled = false;
  m.worker.poke();
  await m.settle();
  assert.equal(a1.status, 'failed');
  assert.equal(a1.error, 'repo disabled');
  assert.equal(b1.status, 'running');
  m.release('b1');
  await m.worker.onIdle();
});

test('disabled then re-enabled before the pick: the queued job runs', async () => {
  const m = multiRepoDeps(['a'], 1);
  const a1 = m.submit('a', 'a1');
  const a2 = m.submit('a', 'a2');
  await m.settle();
  m.repos.get('a').config.enabled = false;
  m.repos.get('a').config.enabled = true;
  m.worker.poke();
  await m.settle();
  assert.equal(a2.status, 'queued');
  m.release('a1');
  await m.settle();
  assert.equal(a2.status, 'running');
  m.release('a2');
  await m.worker.onIdle();
  assert.deepEqual([a1.status, a2.status], ['succeeded', 'succeeded']);
});

test('entry swapped while a job runs: that job keeps its snapshot, the next job uses the new entry', async () => {
  const m = multiRepoDeps(['a'], 1);
  let calls1 = 0;
  let calls2 = 0;
  m.repos.set('a', { config: { enabled: true }, gitSync: { sync: async () => { calls1++; return { commit: 'c1' }; } }, workspaceDir: '/ws/old' });
  const j1 = m.submit('a', 'j1');
  await m.settle();
  assert.equal(j1.status, 'running');
  m.repos.set('a', { config: { enabled: true }, gitSync: { sync: async () => { calls2++; return { commit: 'c2' }; } }, workspaceDir: '/ws/new' });
  const j2 = m.submit('a', 'j2');
  m.release('j1');
  await m.settle();
  assert.equal(j2.status, 'running');
  assert.deepEqual(m.started.map((s) => s.cwd), ['/ws/old', '/ws/new']);
  assert.equal(calls1, 1);
  assert.equal(calls2, 1);
  assert.equal(j1.commit, 'c1');
  assert.equal(j2.commit, 'c2');
  m.release('j2');
  await m.worker.onIdle();
});

test('registry (real git): a URL change to a different remote wipes and re-clones', async () => {
  const fa = createGitFixture();
  const fb = createGitFixture();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wk-reg-'));
  const db = openDb(':memory:');
  after(() => closeDb(db));
  try {
    fa.commit('main', 'WHO.txt', 'repo-a\n');
    fb.commit('main', 'WHO.txt', 'repo-b\n');
    migrate(db);
    const repoStore = createRepoStore({ db, keyRing: createKeyRing(crypto.randomBytes(32)) });
    const store = createJobStore();
    const reg = createRepoRegistry({ repoStore, jobs: store, workspaceRoot: root, gitTimeoutMs: 30_000, allowLocal: true, log: silent });
    const CTX = { actor: 'ops', ip: null };
    const claudeRunner = createClaudeRunner({ claudeBin: FAKE_CLAUDE, permissionMode: 'bypassPermissions', maxTurns: 5, timeoutMs: 10_000, killGraceMs: 200 });
    const worker = createWorker({ store, repos: reg, claudeRunner, logger: silent });
    const run = async () => {
      const j = store.create({ prompt: '[[fake:cat=WHO.txt]]', branch: 'main', repoId: 'r' });
      worker.enqueue(j.id);
      await worker.onIdle();
      return j;
    };
    reg.create({ id: 'r', url: fa.originUrl }, CTX);
    const j1 = await run();
    assert.equal(j1.status, 'succeeded', j1.error);
    assert.match(j1.result, /repo-a/);
    reg.update('r', { url: fb.originUrl }, CTX);
    const j2 = await run();
    assert.equal(j2.status, 'succeeded', j2.error);
    assert.match(j2.result, /repo-b/);
    const row = db.prepare("SELECT details FROM audit_log WHERE action = 'repo.update'").get();
    assert.equal(JSON.parse(row.details).workspace, 'wiped');
  } finally { fa.cleanup(); fb.cleanup(); fs.rmSync(root, { recursive: true, force: true }); }
});

// ---- in-place jobs (task 004) -----------------------------------------------------------------------------------
import { createWorkingFolder } from '../test-support/gitFixture.js';

function ipWorker(claudeRunner, { gitFolder = true } = {}) {
  const roots = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-ip2-')));
  const wsRoot = path.join(roots, 'ws');
  fs.mkdirSync(wsRoot);
  const f = createWorkingFolder(path.join(roots, 'src'), { git: gitFolder });
  const db = openDb(':memory:');
  migrate(db);
  const repoStore = createRepoStore({ db, keyRing: createKeyRing(crypto.randomBytes(32)) });
  const store = createJobStore();
  const reg = createRepoRegistry({ repoStore, jobs: store, workspaceRoot: wsRoot, gitTimeoutMs: 30_000, existingSourceRoots: [roots], log: silent });
  reg.create({ id: 'ip', sourcePath: f.dir }, { actor: 'ops', ip: null });
  const worker = createWorker({ store, repos: reg, claudeRunner, logger: silent });
  const runJob = async () => {
    const j = store.create({ prompt: 'hi', branch: 'main', repoId: 'ip' });
    worker.enqueue(j.id);
    await worker.onIdle();
    return store.get(j.id);
  };
  return { f, store, wsRoot, runJob, cleanup: () => { closeDb(db); fs.rmSync(roots, { recursive: true, force: true }); } };
}

test('in-place job: claude runs with cwd = realpath, commit = HEAD, workspace counts recorded (AC4, AC5)', async () => {
  let cwd;
  const w = ipWorker({
    run: async (o) => {
      cwd = o.cwd;
      fs.writeFileSync(path.join(o.cwd, 'new.txt'), 'x');
      return okOutcome();
    },
  });
  try {
    fs.writeFileSync(path.join(w.f.dir, 'pre.txt'), 'x');
    const job = await w.runJob();
    assert.equal(job.status, 'succeeded', job.error);
    assert.equal(cwd, w.f.dir);
    assert.ok(w.f.head().startsWith(job.commit));
    assert.deepEqual(job.workspace, { in_place: true, dirty_before: 1, dirty_after: 2 });
    assert.deepEqual(w.store.toPublic(job).workspace, job.workspace);
    assert.deepEqual(w.store.toSummary(job).workspace, job.workspace);
    assert.deepEqual(fs.readdirSync(w.wsRoot), []);
  } finally { w.cleanup(); }
});

test('in-place job: failed and timeout outcomes still record dirty_after (AC5)', async () => {
  for (const outcome of ['failed', 'timeout']) {
    const w = ipWorker({
      run: async (o) => {
        fs.writeFileSync(path.join(o.cwd, 'partial.txt'), 'x');
        return { outcome, result: null, error: outcome, meta: null };
      },
    });
    try {
      const job = await w.runJob();
      assert.equal(job.status, outcome);
      assert.deepEqual(job.workspace, { in_place: true, dirty_before: 0, dirty_after: 1 });
    } finally { w.cleanup(); }
  }
});

test('in-place job: non-git folder -> succeeds with commit null and null counts (AC3, AC5)', async () => {
  const w = ipWorker({ run: async () => okOutcome() }, { gitFolder: false });
  try {
    const job = await w.runJob();
    assert.equal(job.status, 'succeeded', job.error);
    assert.equal(job.commit, null);
    assert.deepEqual(job.workspace, { in_place: true, dirty_before: null, dirty_after: null });
  } finally { w.cleanup(); }
});

test('in-place job: folder replaced by a symlink fails in pulling and claude is not started (AC2)', async () => {
  let ran = 0;
  const w = ipWorker({ run: async () => { ran++; return okOutcome(); } });
  try {
    const moved = `${w.f.dir}-moved`;
    fs.renameSync(w.f.dir, moved);
    fs.symlinkSync(moved, w.f.dir);
    const job = await w.runJob();
    assert.equal(job.status, 'failed');
    assert.match(job.error, /^git validate failed/);
    assert.equal(ran, 0);
    assert.equal(job.history.some((h) => h.status === 'running'), false);
  } finally { w.cleanup(); }
});

test('clone jobs have workspace null', async () => {
  const store = createJobStore();
  const j = store.create({ prompt: 'p', branch: 'main', repoId: 'default' });
  const deps = { store, gitSync: { sync: async () => ({ commit: 'c1' }) }, claudeRunner: { run: async () => okOutcome() }, workspaceDir: '/ws', logger: silent };
  await processJob(deps, j.id);
  assert.equal(store.get(j.id).workspace, null);
});

test('git info (task 005): the worker refreshes the registry cache after an in-place job, not after a clone job', async () => {
  const store = createJobStore();
  const refreshed = [];
  const statuses = [];
  const repos = new Map([
    ['ip', { config: { enabled: true }, gitSync: { inPlace: true, sync: async () => ({ commit: 'x' }) }, workspaceDir: '/ws/ip' }],
    ['cl', { config: { enabled: true }, gitSync: { sync: async () => ({ commit: 'x' }) }, workspaceDir: '/ws/cl' }],
  ]);
  repos.refreshGitInfo = async (id, force) => { refreshed.push(id); statuses.push([store.list().find((j) => j.repo_id === id).status, force]); };
  const claudeRunner = { run: async () => okOutcome('ok') };
  const worker = createWorker({ store, repos, claudeRunner, maxConcurrent: 2, logger: silent });
  for (const repoId of ['ip', 'cl']) worker.enqueue(store.create({ prompt: 'p', branch: 'main', repoId }).id);
  for (let i = 0; i < 10; i++) await tick();
  assert.deepEqual(refreshed, ['ip']);
  assert.deepEqual(statuses, [['succeeded', true]], 'refresh runs after the job is terminal, forced');
});

// ---- pre-assigned session id (task 003) -----------------------------------------------------------------

test('session id: fake claude gets the pre-assigned id with the protocol, and reports it back; resume uses --resume', async () => {
  const fx = createGitFixture();
  try {
    const record = path.join(fx.workspaceDir, '..', 'claude-record.jsonl');
    const warnings = [];
    const deps = {
      ...realDeps(fx, { baseEnv: { ...process.env, FAKE_CLAUDE_RECORD: record } }),
      logger: { ...silent, warn: (m) => warnings.push(m) },
    };
    const worker = createWorker(deps);
    const job = deps.store.create({ prompt: 'p', branch: 'main' });
    const sessionId = job.session_id;
    assert.ok(sessionId, 'visible before claude starts');
    worker.enqueue(job.id);
    await worker.onIdle();
    const resumed = deps.store.create({ prompt: 'q', branch: 'main', sessionId, resumeOf: job.id });
    worker.enqueue(resumed.id);
    await worker.onIdle();

    const [first, second] = fs.readFileSync(record, 'utf8').trim().split('\n').map((l) => JSON.parse(l).argv);
    assert.deepEqual(first.slice(-4), ['--session-id', sessionId, '--append-system-prompt', PROTOCOL]);
    assert.deepEqual(second.slice(-2), ['--resume', sessionId]);
    assert.ok(!second.includes('--append-system-prompt') && !second.includes('--session-id'));
    for (const j of [job, resumed]) {
      assert.equal(j.status, 'succeeded', j.error ?? '');
      assert.equal(j.claude.session_id, sessionId);
    }
    assert.deepEqual(warnings, []);
  } finally { fx.cleanup(); }
});

test('session id mismatch between the job and claude is logged; the job keeps its id and outcome', async () => {
  const store = createJobStore();
  const warnings = [];
  const job = store.create({ prompt: 'p', branch: 'main' });
  const sessionId = job.session_id;
  await processJob({
    store,
    gitSync: { sync: async () => ({ commit: 'c' }) },
    claudeRunner: { run: async () => okOutcome() }, // reports session_id 's'
    workspaceDir: '/ws',
    logger: { ...silent, warn: (m) => warnings.push(m) },
  }, job.id);
  assert.equal(job.status, 'succeeded');
  assert.equal(job.session_id, sessionId);
  assert.deepEqual(warnings, [`[worker] job ${job.id} session id mismatch: expected ${sessionId}, claude reported s`]);
  assert.ok(store.readLog(job.id).includes(`[job] session id mismatch: expected ${sessionId}, claude reported s`));
});

test('attention: a git sync failure ends failed with attention null', async () => {
  const store = createJobStore();
  const gitSync = { sync: async () => { throw new GitSyncError('no such branch'); } };
  const claudeRunner = { run: async () => assert.fail('claude must not run') };
  const job = store.create({ prompt: 'p', branch: 'nope' });
  await processJob({ store, gitSync, claudeRunner, workspaceDir: os.tmpdir(), logger: silent }, job.id);
  assert.equal(job.status, 'failed');
  assert.equal(job.attention, null);
});

test('attention: set from the runner output; a job that asked still succeeds', async () => {
  const gitSync = { sync: async () => ({ commit: 'abc' }) };
  const claudeRunner = createClaudeRunner({
    claudeBin: FAKE_CLAUDE, permissionMode: 'dontAsk', maxTurns: 5, timeoutMs: 30_000,
  });
  const run = async (prompt, runner = claudeRunner) => {
    const store = createJobStore();
    const job = store.create({ prompt, branch: 'main' });
    await processJob({ store, gitSync, claudeRunner: runner, workspaceDir: os.tmpdir(), logger: silent }, job.id);
    return job;
  };
  const asked = await run('[[fake:needs_input]]');
  assert.equal(asked.status, 'succeeded');
  assert.deepEqual(asked.attention, { reason: 'asked', question: 'Use Postgres 16?', options: ['yes', 'no'] });
  assert.equal((await run('[[fake:max_turns]]')).attention.reason, 'max_turns');
  assert.equal((await run('[[fake:error]]')).attention.reason, 'failed');
  assert.equal((await run('hello')).attention, null);
  const noSpawn = createClaudeRunner({
    claudeBin: '/nonexistent/claude', permissionMode: 'dontAsk', maxTurns: 5, timeoutMs: 30_000,
  });
  const spawnFailed = await run('hello', noSpawn);
  assert.equal(spawnFailed.status, 'failed');
  assert.equal(spawnFailed.attention, null);
});

// ---- input requests (task 005 AC2) ----

function withRequests(fn) {
  const db = openDb(':memory:');
  migrate(db);
  const requests = createRequestStore({ db });
  return Promise.resolve(fn(requests)).finally(() => closeDb(db));
}

const askOutcome = (sessionId) => {
  const out = okOutcome('Stuck.\nNEEDS_INPUT: Use Postgres 16?\nOPTIONS: yes | no');
  return { ...out, meta: { ...out.meta, session_id: sessionId } };
};

test('a job with attention stores an open request and gets request_id before processJob resolves', async () => {
  await withRequests(async (requests) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'req-'));
    try {
      const real = path.join(fs.realpathSync(dir), 'real');
      fs.mkdirSync(real);
      const link = path.join(dir, 'link');
      fs.symlinkSync(real, link);
      const persisted = [];
      const store = createJobStore({ onPersist: (s) => persisted.push(s) });
      const deps = {
        store, requests, logger: silent, workspaceDir: link,
        gitSync: { sync: async () => ({ commit: 'c' }) },
        claudeRunner: { run: async ({ sessionId }) => askOutcome(sessionId) },
      };
      const job = store.create({ prompt: 'migrate the db', branch: 'main', repoId: 'web' });
      await processJob(deps, job.id);
      const [r] = requests.listOpen();
      assert.deepEqual(
        [r.repo_id, r.job_id, r.session_id, r.cwd, r.prompt, r.reason, r.question, r.options],
        ['web', job.id, job.session_id, real, 'migrate the db', 'asked', 'Use Postgres 16?', ['yes', 'no']],
      );
      assert.equal(job.request_id, r.id);
      assert.equal(persisted.at(-1).request_id, r.id);

      const second = store.create({ prompt: 'again', branch: 'main', repoId: 'web' });
      await processJob(deps, second.id);
      assert.equal(requests.get(r.id).state, 'superseded');
      assert.deepEqual(requests.listOpen().map((x) => x.job_id), [second.id]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

test('the request exists before the worker starts the next job of the project', async () => {
  await withRequests(async (requests) => {
    const store = createJobStore();
    const seen = [];
    const worker = createWorker({
      store, requests, logger: silent, workspaceDir: '/ws',
      gitSync: { sync: async () => { seen.push(requests.openAny('default')?.job_id ?? null); return { commit: 'c' }; } },
      claudeRunner: { run: async ({ prompt, sessionId }) => (prompt === 'ask' ? askOutcome(sessionId) : okOutcome()) },
    });
    const a = store.create({ prompt: 'ask', branch: 'main' });
    const b = store.create({ prompt: 'next', branch: 'main' });
    worker.enqueue(a.id);
    worker.enqueue(b.id);
    await worker.onIdle();
    assert.deepEqual(seen, [null]); // the next job saw the request and was refused before its sync (task 006 AC5)
    assert.equal(b.error, `project waits for an answer to #${a.request_id}`);
    assert.equal(b.request_id, null);
  });
});

test('timeout stores an advisory request with an empty question; success and sync failure store none', async () => {
  await withRequests(async (requests) => {
    const store = createJobStore();
    let fail = false;
    const deps = {
      store, requests, logger: silent, workspaceDir: '/ws',
      gitSync: { sync: async () => { if (fail) throw new GitSyncError('git fetch failed: x'); return { commit: 'c' }; } },
      claudeRunner: {
        run: async ({ prompt }) => (prompt === 'slow'
          ? { outcome: 'timeout', result: null, error: 'timed out', meta: null }
          : okOutcome()),
      },
    };
    const ok = store.create({ prompt: 'fine', branch: 'main' });
    await processJob(deps, ok.id);
    fail = true;
    const broken = store.create({ prompt: 'p', branch: 'main' });
    await processJob(deps, broken.id);
    assert.deepEqual(requests.list(), []);
    assert.deepEqual([ok.request_id, broken.request_id], [null, null]);
    fail = false;
    const slow = store.create({ prompt: 'slow', branch: 'main' });
    await processJob(deps, slow.id);
    const [r] = requests.list();
    assert.deepEqual([r.job_id, r.reason, r.question, r.blocking, slow.request_id], [slow.id, 'timeout', '', false, r.id]);
  });
});

test('a request that cannot be stored is logged and the job still finishes', async () => {
  const errors = [];
  const store = createJobStore();
  const deps = {
    store, workspaceDir: '/ws', logger: { ...silent, error: (m) => errors.push(m) },
    requests: { tx: () => { throw new Error('disk full'); } },
    gitSync: { sync: async () => ({ commit: 'c' }) },
    claudeRunner: { run: async ({ sessionId }) => askOutcome(sessionId) },
  };
  const job = store.create({ prompt: 'p', branch: 'main' });
  await processJob(deps, job.id);
  assert.equal(job.status, 'succeeded');
  assert.equal(job.request_id, null);
  assert.equal(job.attention.reason, 'asked');
  assert.match(errors[0], /could not store its input request/);
});

// ---- open-request guard (task 006 AC5, AC6) ----

/** Worker over a real request store. Prompts starting with "ask" end NEEDS_INPUT; held prompts wait for release(). */
function guarded(fn, { maxConcurrent = 1, now, broken = {}, logger = silent } = {}) {
  const db = openDb(':memory:');
  migrate(db);
  const repoStore = createRepoStore({ db, keyRing: createKeyRing(crypto.randomBytes(32)) });
  const requests = createRequestStore({ db, insertAudit: repoStore.insertAudit, ...(now ? { now } : {}) });
  const store = createJobStore(now ? { now: () => new Date(now()) } : {});
  const synced = [];
  const ran = [];
  const held = new Map();
  const runtime = (repoId) => ({
    workspaceDir: '/ws',
    gitSync: { sync: async () => { synced.push(repoId); return { commit: 'c' }; } },
  });
  const worker = createWorker({
    store, requests: { ...requests, ...broken }, maxConcurrent, logger,
    repos: new Map([['p', runtime('p')], ['q', runtime('q')]]),
    claudeRunner: {
      run: async ({ prompt, sessionId, resumeSessionId }) => {
        ran.push(prompt);
        await held.get(prompt)?.promise;
        const sid = sessionId ?? resumeSessionId;
        if (prompt.startsWith('ask')) return askOutcome(sid);
        const out = okOutcome();
        return { ...out, meta: { ...out.meta, session_id: sid } };
      },
    },
  });
  const add = (prompt, repoId = 'p', extra = {}) => {
    const job = store.create({ prompt, branch: 'main', repoId, ...extra });
    worker.enqueue(job.id);
    return job;
  };
  const hold = (prompt) => { const d = deferred(); held.set(prompt, d); return () => d.resolve(); };
  const settle = async () => { for (let i = 0; i < 10; i++) await tick(); };
  const open = (reason = 'asked', repoId = 'p') => requests.tx(() => requests.insert({
    repoId, jobId: 'job_a', sessionId: 's', cwd: '/ws', prompt: 'p', reason,
  }));
  /** What task 007/008 will do: queue the answering job and mark the request answered by it. */
  const answer = (requestId, prompt, extra = {}) => {
    const job = add(prompt, 'p', extra);
    assert.equal(requests.markAnswered(requestId, { actor: 'ops', answerJobId: job.id }), true);
    return job;
  };
  const audit = () => repoStore.listAudit({ limit: 50 }).entries;
  const freshRun = (requestId, text) => freshRunFromRequest(
    { store, worker, requests, repos: new Map([['p', { config: { defaultBranch: 'main' } }]]), logger },
    { id: requestId, body: { text }, actor: 'ops' },
  ).job;
  return Promise.resolve(fn({ store, worker, requests, synced, ran, add, hold, settle, open, answer, audit, freshRun }))
    .finally(() => closeDb(db));
}
const refused = (job, id) => assert.deepEqual([job.status, job.error], ['failed', `project waits for an answer to #${id}`]);

test('guard (a): B queued behind A that asks is refused on the next pump: no git, no claude, no request (AC5)', async () => {
  await guarded(async ({ worker, requests, synced, ran, add }) => {
    const a = add('ask A');
    const b = add('B');
    await worker.onIdle();
    refused(b, a.request_id);
    assert.deepEqual([synced, ran], [['p'], ['ask A']]);
    assert.equal(b.request_id, null);
    assert.equal(b.started_at, null);
    assert.equal(requests.list().length, 1);
  });
});

test('guard (a): refused even when queued before the request opened, with every slot full, without a lock (AC5)', async () => {
  await guarded(async ({ worker, add, hold, settle, open, ran }) => {
    const release = hold('other');
    add('other', 'q');
    const b = add('B'); // e.g. submitted with force, before this request existed
    await settle();
    assert.equal(b.status, 'queued');
    const id = open('max_turns');
    worker.poke();
    await settle();
    refused(b, id);
    assert.deepEqual(worker.stats().running.map((r) => r.repoId), ['q']);
    release();
    await worker.onIdle();
    assert.deepEqual(ran, ['other']);
  });
});

for (const reason of ['asked', 'timeout']) {
  test(`guard (b): a job ahead of the resume job of an answered ${reason} request is refused; the resume runs (AC5)`, async () => {
    await guarded(async ({ worker, add, hold, settle, open, answer, synced, ran }) => {
      const release = hold('C');
      add('C', 'q');
      const b = add('B');
      await settle();
      const id = open(reason);
      const r = answer(id, 'R', { resumeOf: 'job_a', sessionId: 's' });
      await settle();
      refused(b, id);
      release();
      await worker.onIdle();
      assert.equal(r.status, 'succeeded');
      assert.deepEqual(ran, ['C', 'R']);
      assert.equal(synced.filter((s) => s === 'p').length, 0); // B was refused and the resume job never syncs
    });
  });
}

test('guard (b): decided by enqueue order, not timestamps; a job created after the answer is not refused (AC5)', async () => {
  const at = '2026-01-01T00:00:00.000Z';
  await guarded(async ({ worker, add, hold, settle, open, answer }) => {
    const release = hold('C');
    add('C', 'q');
    const before = add('before');
    const id = open();
    answer(id, 'R', { resumeOf: 'job_a', sessionId: 's' });
    const later = add('later');
    await settle();
    refused(before, id);
    assert.equal(later.status, 'queued');
    release();
    await worker.onIdle();
    assert.equal(later.status, 'succeeded');
  }, { now: () => at });
});

test('guard: the fresh-run job of a request runs; a job ahead of it is refused until it ends (AC5)', async () => {
  await guarded(async ({ worker, add, hold, settle, open, answer }) => {
    const releaseC = hold('C');
    const releaseFresh = hold('fresh');
    add('C', 'q');
    const b = add('B');
    await settle();
    const id = open();
    const fresh = answer(id, 'fresh'); // not a resume job: answer_job_id = itself
    await settle();
    refused(b, id);
    releaseC();
    await settle();
    assert.equal(fresh.status, 'running');
    releaseFresh();
    await worker.onIdle();
    assert.equal(fresh.status, 'succeeded');
    const after = add('after');
    await worker.onIdle();
    assert.equal(after.status, 'succeeded');
  });
});

test('guard: a fresh-run job is still refused when another blocking request opened (AC5)', async () => {
  await guarded(async ({ worker, add, hold, settle, open, answer }) => {
    const release = hold('C');
    add('C', 'q');
    const first = open();
    const fresh = answer(first, 'fresh');
    const second = open();
    await settle();
    refused(fresh, second);
    release();
    await worker.onIdle();
  });
});

test('fresh run: syncs, starts a new session and is not refused; a job queued ahead of it is (task 008 AC1, AC3)', async () => {
  await guarded(async ({ worker, add, hold, settle, open, freshRun, synced, ran }) => {
    const releaseC = hold('C');
    add('C', 'q');
    const b = add('B');
    await settle();
    const id = open();
    const fresh = freshRun(id, 'green');
    await settle();
    refused(b, id);
    releaseC();
    await worker.onIdle();
    assert.equal(fresh.status, 'succeeded');
    assert.equal(fresh.claude.session_id, fresh.session_id);
    assert.deepEqual(synced, ['q', 'p']);
    assert.equal(ran[1], fresh.prompt);
  });
});

test('a fresh run that asks again opens a new request keeping the original prompt', async () => {
  await guarded(async ({ worker, requests, freshRun }) => {
    const id = requests.tx(() => requests.insert({
      repoId: 'p', jobId: 'job_a', sessionId: 's', cwd: '/ws', prompt: 'ask the original', reason: 'asked',
    }));
    const fresh = freshRun(id, 'green'); // its prompt starts with "ask", so it asks again
    await worker.onIdle();
    assert.notEqual(fresh.request_id, null);
    assert.equal(requests.get(fresh.request_id).prompt, 'ask the original');
  });
});

test('guard: a resume job runs although a blocking request is open (AC5)', async () => {
  await guarded(async ({ worker, requests, add, open }) => {
    const id = open();
    const r = add('R', 'p', { resumeOf: 'job_a', sessionId: 's' });
    await worker.onIdle();
    assert.equal(r.status, 'succeeded');
    assert.equal(requests.get(id).state, 'open');
  });
});

test('advisory request: stays open while the job waits for a slot, abandoned by system when it starts (AC6)', async () => {
  await guarded(async ({ worker, requests, add, hold, settle, open, audit }) => {
    const releaseC = hold('C');
    const releaseB = hold('B');
    add('C', 'q');
    const id = open('timeout');
    const b = add('B');
    await settle();
    assert.equal(b.status, 'queued');
    assert.equal(requests.get(id).state, 'open');
    assert.deepEqual(audit(), []);
    releaseC();
    await settle();
    assert.equal(b.status, 'running');
    assert.deepEqual([requests.get(id).state, requests.get(id).answered_by], ['abandoned', 'system']);
    const [e] = audit();
    assert.deepEqual([e.action, e.actor, e.details], ['request.abandon', 'system', { request: id, auto: 'new run' }]);
    releaseB();
    await worker.onIdle();
  });
});

test('advisory request: abandoned before the sync; left open by a resume job (AC6)', async () => {
  await guarded(async ({ worker, requests, add, open }) => {
    const id = open('failed');
    add('R', 'p', { resumeOf: 'job_a', sessionId: 's' });
    await worker.onIdle();
    assert.equal(requests.get(id).state, 'open');
    add('B');
    assert.equal(requests.get(id).state, 'open');
    await new Promise((r) => setImmediate(r)); // the pump has run, the sync has not
    assert.equal(requests.get(id).state, 'abandoned');
    await worker.onIdle();
  });
});

const unreadable = () => { throw new Error('database is locked'); };

for (const method of ['openBlocking', 'pendingResume']) {
  test(`guard: fails closed when ${method} throws: no sync, no claude, error logged (AC5)`, async () => {
    const errors = [];
    await guarded(async ({ worker, add, synced, ran }) => {
      const job = add('B');
      await worker.onIdle();
      assert.deepEqual([job.status, job.error], ['failed', "could not check the project's input requests"]);
      assert.deepEqual([synced, ran], [[], []]);
      assert.match(errors[0], /could not check input requests/);
    }, { broken: { [method]: unreadable }, logger: { ...silent, error: (m) => errors.push(m) } });
  });
}

test('advisory request: a failed auto-abandon is logged and the job still syncs and runs (AC6)', async () => {
  const errors = [];
  await guarded(async ({ worker, requests, add, open, synced, ran }) => {
    const id = open('timeout');
    const job = add('B');
    await worker.onIdle();
    assert.equal(job.status, 'succeeded');
    assert.deepEqual([synced, ran], [['p'], ['B']]);
    assert.equal(requests.get(id).state, 'open');
    assert.match(errors[0], /could not abandon the advisory request/);
  }, { broken: { openAny: unreadable }, logger: { ...silent, error: (m) => errors.push(m) } });
});

// ---- resume jobs (task 007 AC4, AC5) ----

const RESUME = { resumeOf: 'job_a', sessionId: 'sess-1' };

test('resume job: pulling -> running with zero git calls, --resume and the answer on stdin (task 007 AC5)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-'));
  try {
    const gitCalls = [];
    const claudeCalls = [];
    const run = async (o) => { gitCalls.push(o.args); return { code: 0, stdout: '', stderr: '' }; };
    const claudeRun = async (o) => {
      claudeCalls.push(o);
      return { code: 0, stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 'sess-1' }), stderr: '' };
    };
    const store = createJobStore();
    const deps = {
      store, logger: silent, workspaceDir: dir,
      gitSync: createGitSync({ repoUrl: '/nowhere.git', workspaceDir: dir, timeoutMs: 1000, run }),
      claudeRunner: createClaudeRunner({ claudeBin: 'claude', permissionMode: 'dontAsk', maxTurns: 5, timeoutMs: 1000, run: claudeRun }),
    };
    const job = store.create({ prompt: 'blue', branch: 'main', ...RESUME });
    await processJob(deps, job.id);
    assert.equal(job.status, 'succeeded');
    assert.deepEqual(gitCalls, []);
    assert.deepEqual(job.history.map((h) => h.status), ['queued', 'pulling', 'running', 'succeeded']);
    assert.ok(store.readLog(job.id).includes('resume: workspace left as-is'));
    const [call] = claudeCalls;
    assert.deepEqual(call.args.slice(-2), ['--resume', 'sess-1']);
    assert.ok(!call.args.includes('--append-system-prompt'));
    assert.deepEqual([call.stdin, call.cwd, job.commit], ['blue', dir, null]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('resume job of an in-place project: only the folder check, no git; a changed folder fails it (task 007 AC5)', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'resume-ip-')));
  try {
    const folder = path.join(root, 'project');
    fs.mkdirSync(path.join(folder, '.git'), { recursive: true });
    const gitCalls = [];
    const cwds = [];
    const store = createJobStore();
    const deps = {
      store, logger: silent, workspaceDir: folder,
      gitSync: createNoSync({ workspaceDir: folder, existingRoots: [root], run: async (o) => { gitCalls.push(o.args); return { code: 0, stdout: '', stderr: '' }; } }),
      claudeRunner: { run: async ({ cwd }) => { cwds.push(cwd); return okOutcome(); } },
    };
    const job = store.create({ prompt: 'yes', branch: 'main', ...RESUME });
    await processJob(deps, job.id);
    assert.equal(job.status, 'succeeded');
    assert.deepEqual([gitCalls, cwds], [[], [folder]]);
    assert.deepEqual(job.workspace, { in_place: true, dirty_before: null, dirty_after: null });

    fs.rmSync(folder, { recursive: true });
    const gone = store.create({ prompt: 'yes', branch: 'main', ...RESUME });
    await processJob(deps, gone.id);
    assert.deepEqual([gone.status, gone.error], ['failed', 'git validate failed: project folder is missing or not accessible']);
    assert.deepEqual([gitCalls, cwds.length], [[], 1]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('resume job waits behind a running job of the same project (task 007 AC4)', async () => {
  await guarded(async ({ worker, add, hold, settle, ran, synced }) => {
    const release = hold('running');
    add('running');
    const r = add('R', 'p', RESUME);
    await settle();
    assert.equal(r.status, 'queued');
    release();
    await worker.onIdle();
    assert.equal(r.status, 'succeeded');
    assert.deepEqual([ran, synced], [['running', 'R'], ['p']]);
  }, { maxConcurrent: 2 });
});

test('a resume job that asks again opens a new request keeping the original prompt', async () => {
  await guarded(async ({ worker, requests, add, open }) => {
    const first = open();
    requests.markAnswered(first, { actor: 'ops' });
    const r = add('ask again', 'p', { ...RESUME, requestId: first });
    await worker.onIdle();
    const [next] = requests.listOpen();
    assert.deepEqual([next.job_id, next.prompt, r.request_id], [r.id, 'p', next.id]);
  });
});

// ---- custom workspace path jobs (custom-workspace-path 003) --------------------------------------------------------
import { submitJob } from '../src/jobs.js';
import { execFileSync } from 'node:child_process';
import { runProcess } from '../src/lib/processRunner.js';

/** Worker + real registry + real git + fake claude, with one repo "web" pointing at a custom folder. */
async function withCustomRepo(fn) {
  const fx = createGitFixture();
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wk-cw-')));
  const db = openDb(':memory:');
  try {
    migrate(db);
    const repoStore = createRepoStore({ db, keyRing: createKeyRing(crypto.randomBytes(32)) });
    const store = createJobStore();
    const wsRoot = path.join(base, 'ws');
    fs.mkdirSync(wsRoot);
    const folder = path.join(base, 'srv', 'app');
    fs.mkdirSync(path.dirname(folder));
    const gitCalls = [];
    const claudeCalls = [];
    const reg = createRepoRegistry({
      repoStore, jobs: store, workspaceRoot: wsRoot, gitTimeoutMs: 30_000, allowLocal: true, log: silent,
      protectedPaths: [['WORKSPACE_ROOT', wsRoot]], homeDir: path.join(base, 'home'), homeDenied: [],
      gitSyncFactory: (o) => createGitSync({ ...o, run: (s) => { gitCalls.push(s.args); return runProcess(s); } }),
    });
    reg.create({ id: 'web', url: fx.originUrl, workspacePath: folder }, { actor: 'ops', ip: null });
    const real = createClaudeRunner({ claudeBin: FAKE_CLAUDE, permissionMode: 'bypassPermissions', maxTurns: 5, timeoutMs: 10_000, killGraceMs: 200 });
    const claudeRunner = { run: (a) => { claudeCalls.push(a); return real.run(a); } };
    const worker = createWorker({ store, repos: reg, claudeRunner, logger: silent });
    const done = async (job) => { worker.enqueue(job.id); await worker.onIdle(); return job; };
    await fn({ fx, base, folder, wsRoot, store, reg, worker, done, gitCalls, claudeCalls });
  } finally {
    closeDb(db);
    fx.cleanup();
    fs.rmSync(base, { recursive: true, force: true });
  }
}

test('custom 003 AC1/AC2: jobs clone into the folder, run claude there; later jobs reuse it, default branch when absent', async () => {
  await withCustomRepo(async ({ fx, folder, wsRoot, store, reg, worker, gitCalls, claudeCalls }) => {
    const submit = async (body) => {
      const r = submitJob({ store, worker, logger: silent }, { repo: reg.get('web').config, body, actor: 'api' });
      await worker.onIdle();
      assert.equal(r.job.status, 'succeeded', r.job.error);
      return r.job;
    };
    const first = await submit({ prompt: '[[fake:cat=README.md]]' });
    assert.equal(first.branch, 'main');
    assert.ok(fx.head('main').startsWith(first.commit));
    assert.match(first.result, /main/);
    assert.equal(claudeCalls[0].cwd, folder);
    assert.equal(gitCalls[0][0], 'clone');
    assert.equal(gitCalls[0].at(-1), folder);
    assert.equal(fs.existsSync(path.join(wsRoot, 'web')), false);

    gitCalls.length = 0;
    const second = await submit({ prompt: '[[fake:cat=README.md]]', branch: 'dev' });
    assert.ok(fx.head('dev').startsWith(second.commit));
    assert.match(second.result, /dev/);
    assert.ok(!gitCalls.some((a) => a[0] === 'clone'));
  });
});

/** The only git a resume job of a custom-path repo may run. */
const READ_ONLY_CHECK = [['rev-parse', '--show-toplevel'], ['config', '--get-all', 'remote.origin.url']];

test('custom 003 AC3: a resume job passes the guard, runs only the read-only checks and resumes claude in the folder', async () => {
  await withCustomRepo(async ({ fx, folder, store, done, gitCalls, claudeCalls }) => {
    execFileSync('git', ['clone', '-q', fx.originUrl, folder]);
    fs.writeFileSync(path.join(folder, 'README.md'), 'uncommitted work of the session\n');
    fs.writeFileSync(path.join(folder, 'untracked.txt'), 'mine\n');
    const job = await done(store.create({ prompt: 'blue', branch: 'main', repoId: 'web', ...RESUME }));
    assert.equal(job.status, 'succeeded', job.error);
    // before the run only the read-only checks; after it only the WIP snapshot (task 010), never a sync command
    assert.deepEqual(gitCalls.slice(0, READ_ONLY_CHECK.length), READ_ONLY_CHECK);
    assert.deepEqual(gitCalls.filter((a) => ['clone', 'fetch', 'checkout', 'reset', 'clean', 'push'].includes(a[0])), []);
    assert.equal(fs.readFileSync(path.join(folder, 'README.md'), 'utf8'), 'uncommitted work of the session\n');
    assert.equal(fs.readFileSync(path.join(folder, 'untracked.txt'), 'utf8'), 'mine\n');
    assert.deepEqual([claudeCalls[0].cwd, claudeCalls[0].resumeSessionId], [folder, 'sess-1']);
  });
});

test('custom 003 AC3: new and resume jobs fail in pulling when the folder became a symlink; claude is not started', async () => {
  await withCustomRepo(async ({ base, folder, store, done, gitCalls, claudeCalls }) => {
    const target = path.join(base, 'target');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'precious'), 'x');
    fs.symlinkSync(target, folder);
    for (const extra of [{}, RESUME]) {
      const job = await done(store.create({ prompt: 'p', branch: 'main', repoId: 'web', ...extra }));
      assert.deepEqual([job.status, job.error], ['failed', 'git validate failed: workspacePath now resolves to a different path (symlink changed)']);
      assert.deepEqual(job.history.map((h) => h.status), ['queued', 'pulling', 'failed']);
    }
    assert.deepEqual([gitCalls, claudeCalls], [[], []]);
    assert.deepEqual(fs.readdirSync(target), ['precious']);
  });
});

const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'ignore' });
const NOT_A_CLONE = 'workspace folder is not empty and is not a clone of this repo';
const NO_CLONE = 'a resume job does not clone, so start a new run (in Docker, check the bind mount)';

for (const [name, prepare, error, argv] of [
  ['an origin with credentials', ({ folder }) => git(folder, 'remote', 'set-url', 'origin', 'https://x:secret@example.invalid/o/r.git'),
    () => 'workspace origin contains credentials; remove them with: git remote set-url origin https://example.invalid/o/r.git', READ_ONLY_CHECK],
  ['another remote', ({ folder }) => git(folder, 'remote', 'set-url', 'origin', '/somewhere/else.git'),
    ({ fx }) => `workspace is a clone of /somewhere/else.git, not ${fx.originUrl}; use that URL as the repo URL, or change the folder's origin with: git remote set-url origin ${fx.originUrl}`, READ_ONLY_CHECK],
  ['no origin', ({ folder }) => git(folder, 'remote', 'remove', 'origin'),
    () => 'workspace is a git repo without an origin remote', READ_ONLY_CHECK],
  ['files but no .git', ({ folder }) => fs.rmSync(path.join(folder, '.git'), { recursive: true }),
    () => NOT_A_CLONE, []],
  ['a .git git cannot read', ({ folder }) => { fs.rmSync(path.join(folder, '.git'), { recursive: true }); fs.writeFileSync(path.join(folder, '.git'), 'garbage\n'); },
    () => /^git validate failed: workspace could not be read by git: /, [READ_ONLY_CHECK[0]]],
  ['an empty folder', ({ folder }) => { fs.rmSync(folder, { recursive: true }); fs.mkdirSync(folder); },
    () => `workspace folder is empty; ${NO_CLONE}`, []],
  ['a missing folder', ({ folder }) => fs.rmSync(folder, { recursive: true }),
    () => `workspace folder does not exist; ${NO_CLONE}`, []],
]) {
  test(`custom 003 AC3: a resume job on a folder with ${name} fails in pulling; claude is not started`, async () => {
    await withCustomRepo(async (f) => {
      git(f.base, 'clone', '-q', f.fx.originUrl, f.folder);
      prepare(f);
      const job = await f.done(f.store.create({ prompt: 'p', branch: 'main', repoId: 'web', ...RESUME }));
      const expected = error(f);
      assert.equal(job.status, 'failed');
      if (expected instanceof RegExp) assert.match(job.error, expected);
      else assert.equal(job.error, `git validate failed: ${expected}`);
      assert.deepEqual(job.history.map((h) => h.status), ['queued', 'pulling', 'failed']);
      assert.deepEqual([f.gitCalls, f.claudeCalls], [argv, []]);
      assert.ok(!`${job.error}\n${f.store.readLog(job.id).join('\n')}`.includes('secret'));
    });
  });
}

// ---- orphan sweep on every run end (interactive-long-running-jobs task 002 AC6) ----

const procState = (pid) => {
  try { return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1][0]; } catch { return null; }
};
const gone = (pid) => procState(pid) === null || procState(pid) === 'Z';

/** Run `first` then a plain job on the same repo; returns the sleeper pid, both jobs and the worker's job logs. */
async function sweepScenario(prompt, { over = {} } = {}) {
  const fx = createGitFixture();
  const pidfile = path.join(fx.workspaceDir, '..', `sleeper-${crypto.randomUUID()}.pid`);
  process.env.FAKE_CLAUDE_PIDFILE = pidfile;
  const deps = realDeps(fx, over);
  // record whether the sleeper is already gone at the moment the second job's run starts (lock handed off)
  let goneAtNextRun = null;
  const realRun = deps.claudeRunner.run.bind(deps.claudeRunner);
  let calls = 0;
  const claudeRunner = {
    ...deps.claudeRunner,
    run: async (args) => {
      if (++calls === 2) { try { goneAtNextRun = gone(Number(fs.readFileSync(pidfile, 'utf8'))); } catch { goneAtNextRun = null; } }
      return realRun(args);
    },
  };
  const worker = createWorker({ ...deps, claudeRunner, killGraceMs: 200 });
  try {
    const first = deps.store.create({ prompt, branch: 'main' });
    const next = deps.store.create({ prompt: 'next', branch: 'main' });
    worker.enqueue(first.id);
    worker.enqueue(next.id);
    await worker.onIdle();
    const pid = Number(fs.readFileSync(pidfile, 'utf8'));
    return { first, next, pid, goneAtNextRun, log: deps.store.readLog(first.id).join('\n') };
  } finally {
    delete process.env.FAKE_CLAUDE_PIDFILE;
    try { const pid = Number(fs.readFileSync(pidfile, 'utf8')); process.kill(-pid, 'SIGKILL'); } catch { /* gone */ }
    fx.cleanup();
  }
}

for (const mode of ['open', 'open-orphan']) {
  test(`AC6/AC3: background=${mode} -> failed, the sleeper is gone before the next job runs, the log names the kill`, async () => {
    const { first, next, pid, goneAtNextRun, log } = await sweepScenario(`[[fake:background=${mode}]]`);
    assert.equal(goneAtNextRun, true, 'sleeper was still alive when the next job started');
    assert.equal(first.status, 'failed');
    assert.equal(first.error, 'Run ended while a background task was still running');
    assert.ok(gone(pid), 'sleeper still alive');
    assert.match(log, /\[sweep\] killing leftover process group \d+ \(pid \d+: sleep\)/);
    assert.equal(next.status, 'succeeded');
  });
}

test('AC6: a success with an agent-started detached process (no task tracked) is swept too', async () => {
  const { first, pid, log } = await sweepScenario('[[fake:background=orphan]]');
  assert.equal(first.status, 'succeeded', first.error ?? '');
  assert.ok(gone(pid));
  assert.match(log, /\[sweep\] killing/);
});

test('AC6: a hard timeout sweeps the re-parented sleeper', async () => {
  const { first, pid, log } = await sweepScenario('[[fake:background=orphan-hang]]', { over: { timeoutMs: 1500 } });
  assert.equal(first.status, 'timeout');
  assert.ok(gone(pid));
  assert.match(log, /\[sweep\] killing/);
});

test('AC6: a failed result (error mode) with a marked leftover is swept', async () => {
  const fx = createGitFixture();
  const deps = realDeps(fx);
  const claudeRunner = {
    async run({ runId, log }) {
      // an agent-started detached process, then a failed result
      const sh = spawn('sh', ['-c', 'setsid sleep 600 & echo $! > "$PF"; exit'], { stdio: 'ignore', env: { ...process.env, CLOUD_AGENT_RUN_ID: runId, PF: path.join(fx.workspaceDir, '..', 'failed.pid') } });
      await new Promise((r) => sh.on('exit', r));
      await new Promise((r) => setTimeout(r, 100));
      return { outcome: 'failed', result: null, error: 'boom', meta: null };
    },
  };
  const worker = createWorker({ ...deps, claudeRunner, killGraceMs: 200 });
  try {
    const job = deps.store.create({ prompt: 'x', branch: 'main' });
    worker.enqueue(job.id);
    await worker.onIdle();
    assert.equal(job.status, 'failed');
    assert.ok(gone(Number(fs.readFileSync(path.join(fx.workspaceDir, '..', 'failed.pid'), 'utf8'))));
    assert.ok(deps.store.readLog(job.id).some((l) => l.startsWith('[sweep]')));
  } finally { fx.cleanup(); }
});

test('AC6: a run that ends asked (NEEDS_INPUT) with a marked leftover is swept', async () => {
  const fx = createGitFixture();
  const deps = realDeps(fx);
  const pidf = path.join(fx.workspaceDir, '..', 'asked.pid');
  const claudeRunner = {
    async run({ runId }) {
      const sh = spawn('sh', ['-c', 'setsid sleep 600 & echo $! > "$PF"; exit'], { stdio: 'ignore', env: { ...process.env, CLOUD_AGENT_RUN_ID: runId, PF: pidf } });
      await new Promise((r) => sh.on('exit', r));
      await new Promise((r) => setTimeout(r, 100));
      return { outcome: 'succeeded', result: 'NEEDS_INPUT: ok?', error: null, meta: null };
    },
  };
  const worker = createWorker({ ...deps, claudeRunner, killGraceMs: 200 });
  try {
    const job = deps.store.create({ prompt: 'x', branch: 'main' });
    worker.enqueue(job.id);
    await worker.onIdle();
    assert.equal(job.attention?.reason, 'asked');
    assert.ok(gone(Number(fs.readFileSync(pidf, 'utf8'))));
    assert.ok(deps.store.readLog(job.id).some((l) => l.startsWith('[sweep]')));
  } finally { fx.cleanup(); }
});

test('AC6: worker.shutdown() aborting a running job sweeps its leftovers before it resolves', async () => {
  const fx = createGitFixture();
  const pidf = path.join(fx.workspaceDir, '..', 'shutdown.pid');
  const started = deferred();
  const deps = realDeps(fx);
  const claudeRunner = {
    async run({ runId, signal }) {
      const sh = spawn('sh', ['-c', 'setsid sleep 600 & echo $! > "$PF"; exit'], { stdio: 'ignore', env: { ...process.env, CLOUD_AGENT_RUN_ID: runId, PF: pidf } });
      await new Promise((r) => sh.on('exit', r));
      started.resolve();
      await new Promise((r) => signal.addEventListener('abort', r, { once: true }));
      return { outcome: 'failed', result: null, error: 'Aborted: service shutting down', meta: null };
    },
  };
  const worker = createWorker({ ...deps, claudeRunner, killGraceMs: 200 });
  try {
    const job = deps.store.create({ prompt: 'x', branch: 'main' });
    worker.enqueue(job.id);
    await started.promise;
    await worker.shutdown();
    assert.ok(gone(Number(fs.readFileSync(pidf, 'utf8'))));
    assert.equal(job.status, 'failed');
  } finally { fx.cleanup(); }
});

// ---- cancel (interactive-long-running-jobs task 005 AC1-AC3) ----

const waitFor = async (cond, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  assert.ok(cond(), 'condition not met in time');
};

test('cancel: a queued job leaves the FIFO and is cancelled at once; it never starts (AC2)', async () => {
  const store = createJobStore();
  const first = deferred();
  const started = [];
  const worker = createWorker({
    store, gitSync: { sync: () => Promise.resolve({ commit: 'abc' }) }, workspaceDir: '/ws', logger: silent,
    claudeRunner: { run: ({ prompt }) => { started.push(prompt); return prompt === 'a' ? first.promise : Promise.resolve(okOutcome()); } },
  });
  const a = store.create({ prompt: 'a', branch: 'main' });
  const b = store.create({ prompt: 'b', branch: 'main' });
  worker.enqueue(a.id);
  worker.enqueue(b.id);
  await tick(); await tick();
  assert.equal(worker.queueLength(), 1);
  assert.equal(worker.cancel(b.id, 'ops'), 'cancelled');
  assert.deepEqual([b.status, b.error, b.cancelled_by], ['cancelled', 'Cancelled by ops', 'ops']);
  assert.equal(worker.queueLength(), 0);
  assert.equal(worker.cancel(b.id, 'ops'), false); // finished now
  first.resolve(okOutcome());
  await worker.onIdle();
  assert.deepEqual(started, ['a']);
  assert.equal(a.status, 'succeeded');
});

test('cancel: unknown and finished jobs are not cancellable (AC2)', async () => {
  const store = createJobStore();
  const worker = createWorker({
    store, gitSync: { sync: async () => ({ commit: 'abc' }) }, workspaceDir: '/ws', logger: silent,
    claudeRunner: { run: async () => okOutcome() },
  });
  const job = store.create({ prompt: 'p', branch: 'main' });
  worker.enqueue(job.id);
  await worker.onIdle();
  assert.equal(worker.cancel(job.id, 'ops'), false);
  assert.equal(worker.cancel('job_missing', 'ops'), false);
  assert.equal(job.status, 'succeeded');
});

test('cancel: a running job (fake sleep=30) is killed, ends cancelled (not failed), and the next job of the project starts (AC2, AC3)', async () => {
  const fx = createGitFixture();
  const pidfile = path.join(fx.workspaceDir, '..', `cancel-${crypto.randomUUID()}.pid`);
  process.env.FAKE_CLAUDE_PIDFILE = pidfile;
  try {
    const deps = realDeps(fx, { timeoutMs: 60_000 });
    const requests = undefined;
    const worker = createWorker({ ...deps, requests, killGraceMs: 200 });
    const running = deps.store.create({ prompt: '[[fake:sleep=30]]', branch: 'main' });
    const next = deps.store.create({ prompt: 'next', branch: 'main' });
    worker.enqueue(running.id);
    worker.enqueue(next.id);
    await waitFor(() => running.status === 'running' && fs.existsSync(pidfile));
    const [, sleeperPid] = fs.readFileSync(pidfile, 'utf8').trim().split(' ').map(Number);
    assert.ok(!gone(sleeperPid));

    const t0 = Date.now();
    assert.equal(worker.cancel(running.id, 'ops'), 'cancelled');
    assert.equal(worker.cancel(running.id, 'someone-else'), 'pending'); // idempotent while the kill is in progress
    await waitFor(() => running.status !== 'running');
    assert.ok(Date.now() - t0 < 5000);
    assert.deepEqual([running.status, running.error, running.cancelled_by], ['cancelled', 'Cancelled by ops', 'ops']);
    assert.ok(gone(sleeperPid), 'the sleeper survived the cancel');
    await worker.onIdle();
    assert.equal(next.status, 'succeeded'); // the repo lock was released
  } finally {
    delete process.env.FAKE_CLAUDE_PIDFILE;
    fx.cleanup();
  }
});

test('cancel: a cancel landing after claude exited keeps the run result and cost (review)', async () => {
  const store = createJobStore();
  let cancelNow;
  const gitSync = { sync: async () => ({ commit: 'abc' }), inPlace: true, checkFolder: () => '/ws', dirtyCount: async () => { cancelNow(); return 0; } };
  const meta = { session_id: 's', total_cost_usd: 0.42, num_turns: 3 };
  const worker = createWorker({ store, gitSync, workspaceDir: '/ws', logger: silent,
    claudeRunner: { run: async () => ({ outcome: 'succeeded', result: 'done', error: null, meta }) } });
  const job = store.create({ prompt: 'p', branch: 'main' });
  cancelNow = () => worker.cancel(job.id, 'ops');
  worker.enqueue(job.id);
  await worker.onIdle();
  assert.deepEqual([job.status, job.cancelled_by, job.result, job.claude?.total_cost_usd], ['cancelled', 'ops', 'done', 0.42]);
});

test('cancel: while pulling, the git step is aborted and the job ends cancelled (AC2)', async () => {
  const store = createJobStore();
  let claudeStarted = false;
  const gitSync = { sync: (_branch, _log, signal) => new Promise((_res, rej) => signal.addEventListener('abort', () => rej(new GitSyncError('fetch', 'aborted')))) };
  const worker = createWorker({ store, gitSync, workspaceDir: '/ws', logger: silent, claudeRunner: { run: async () => { claudeStarted = true; return okOutcome(); } } });
  const job = store.create({ prompt: 'p', branch: 'main' });
  worker.enqueue(job.id);
  await waitFor(() => job.status === 'pulling');
  worker.cancel(job.id, 'api');
  await worker.onIdle();
  assert.deepEqual([job.status, job.error, job.cancelled_by, claudeStarted], ['cancelled', 'Cancelled by api', 'api', false]);
});

test('cancel: a cancel that lands right after the git step still stops before claude starts (AC2)', async () => {
  const store = createJobStore();
  let claudeStarted = false;
  let cancelNow;
  const gitSync = { sync: async () => { cancelNow(); return { commit: 'abc' }; } };
  const worker = createWorker({ store, gitSync, workspaceDir: '/ws', logger: silent, claudeRunner: { run: async () => { claudeStarted = true; return okOutcome(); } } });
  const job = store.create({ prompt: 'p', branch: 'main' });
  cancelNow = () => worker.cancel(job.id, 'ops');
  worker.enqueue(job.id);
  await worker.onIdle();
  assert.deepEqual([job.status, job.commit, claudeStarted], ['cancelled', 'abc', false]);
});

test('cancel: with background=open-orphan the re-parented sleeper is gone before the next same-project job starts (AC2)', async () => {
  const fx = createGitFixture();
  const pidfile = path.join(fx.workspaceDir, '..', `cancel-orphan-${crypto.randomUUID()}.pid`);
  process.env.FAKE_CLAUDE_PIDFILE = pidfile;
  const deps = realDeps(fx, { timeoutMs: 60_000 });
  let goneAtNextRun = null;
  const realRun = deps.claudeRunner.run.bind(deps.claudeRunner);
  let calls = 0;
  const claudeRunner = {
    ...deps.claudeRunner,
    run: async (args) => {
      if (++calls === 2) { try { goneAtNextRun = gone(Number(fs.readFileSync(pidfile, 'utf8'))); } catch { goneAtNextRun = null; } }
      return realRun(args);
    },
  };
  const worker = createWorker({ ...deps, claudeRunner, killGraceMs: 200 });
  try {
    // hang after the orphan is started, so the run is still going when the cancel arrives
    const first = deps.store.create({ prompt: '[[fake:background=orphan-hang]]', branch: 'main' });
    const next = deps.store.create({ prompt: 'next', branch: 'main' });
    worker.enqueue(first.id);
    worker.enqueue(next.id);
    await waitFor(() => first.status === 'running' && fs.existsSync(pidfile) && fs.readFileSync(pidfile, 'utf8').trim() !== '');
    await new Promise((r) => setTimeout(r, 300));
    worker.cancel(first.id, 'ops');
    await worker.onIdle();
    const pid = Number(fs.readFileSync(pidfile, 'utf8'));
    assert.equal(first.status, 'cancelled');
    assert.equal(goneAtNextRun, true, 'sleeper was alive when the next job started');
    assert.ok(gone(pid));
    assert.equal(next.status, 'succeeded');
  } finally {
    delete process.env.FAKE_CLAUDE_PIDFILE;
    try { process.kill(-Number(fs.readFileSync(pidfile, 'utf8')), 'SIGKILL'); } catch { /* gone */ }
    fx.cleanup();
  }
});

test('cancel: a cancelled run creates no input request, even when claude reported a session; an open request stays (AC3)', async () => {
  const db = openDb(':memory:');
  try {
    migrate(db);
    const requests = createRequestStore({ db });
    const store = createJobStore();
    const other = store.create({ prompt: 'old', branch: 'main', repoId: 'other' });
    const openId = requests.insert({ repoId: 'other', jobId: other.id, sessionId: other.session_id, cwd: '/x', prompt: 'old', reason: 'failed' });
    const run = deferred();
    const worker = createWorker({
      store, requests, gitSync: { sync: async () => ({ commit: 'abc' }) }, workspaceDir: '/ws', logger: silent,
      repos: new Map([['web', { gitSync: { sync: async () => ({ commit: 'abc' }) }, workspaceDir: '/ws' }]]),
      claudeRunner: { run: () => run.promise },
    });
    const job = store.create({ prompt: 'p', branch: 'main', repoId: 'web' });
    worker.enqueue(job.id);
    await waitFor(() => job.status === 'running');
    worker.cancel(job.id, 'ops');
    // the run ends with a timeout-like outcome that would normally open a request
    run.resolve({ outcome: 'timeout', result: null, error: 'Timed out', meta: { session_id: job.session_id, total_cost_usd: 0, num_turns: 1, duration_ms: 1, subtype: null, is_error: null } });
    await worker.onIdle();
    assert.equal(job.status, 'cancelled');
    assert.equal(job.request_id, null);
    assert.equal(job.attention, null);
    assert.equal(requests.getByJob(job.id), null);
    assert.equal(requests.get(openId).state, 'open');
  } finally { closeDb(db); }
});

test('cancel: during shutdown a cancelled job is still cancelled, not failed (AC2)', async () => {
  const store = createJobStore();
  const worker = createWorker({
    store, gitSync: { sync: async () => ({ commit: 'abc' }) }, workspaceDir: '/ws', logger: silent,
    claudeRunner: { run: ({ signal }) => new Promise((res) => signal.addEventListener('abort', () => res({ outcome: 'failed', result: null, error: 'Aborted: service shutting down', meta: null }))) },
  });
  const job = store.create({ prompt: 'p', branch: 'main' });
  worker.enqueue(job.id);
  await waitFor(() => job.status === 'running');
  worker.cancel(job.id, 'ops');
  await worker.shutdown();
  assert.deepEqual([job.status, job.error], ['cancelled', 'Cancelled by ops']);
});

test('a shutdown abort without a cancel still fails the job (no regression)', async () => {
  const store = createJobStore();
  const worker = createWorker({
    store, gitSync: { sync: async () => ({ commit: 'abc' }) }, workspaceDir: '/ws', logger: silent,
    claudeRunner: { run: ({ signal }) => new Promise((res) => signal.addEventListener('abort', () => res({ outcome: 'failed', result: null, error: 'Aborted: service shutting down', meta: null }))) },
  });
  const job = store.create({ prompt: 'p', branch: 'main' });
  worker.enqueue(job.id);
  await waitFor(() => job.status === 'running');
  await worker.shutdown();
  assert.deepEqual([job.status, job.cancelled_by], ['failed', null]);
});

test('chain: pump() leaves a handoff run queued; a normal chain run still starts (task 008 AC5)', async () => {
  const store = createJobStore();
  const ran = [];
  const worker = createWorker({
    store,
    gitSync: { sync: async () => ({ commit: 'c0ffee1' }) },
    claudeRunner: { run: async ({ prompt }) => { ran.push(prompt); return okOutcome(prompt); } },
    workspaceDir: '/ws',
    logger: silent,
  });
  const root = store.create({ prompt: 'root', branch: 'main' });
  const handoff = store.create({ prompt: 'handoff', branch: 'main', chainOf: root, continueReason: 'auto_continue', handoff: true });
  const normal = store.create({ prompt: 'normal', branch: 'main', chainOf: root, continueReason: 'message' });
  for (const j of [root, handoff, normal]) worker.enqueue(j.id);
  for (let i = 0; i < 50 && normal.status !== 'succeeded'; i++) await tick(); // onIdle() would wait for the handoff run too
  assert.deepEqual(ran, ['root', 'normal']);
  assert.equal(handoff.status, 'queued');
});

test('idle-timeout run ends timeout with the idle error and an advisory request (AC2)', async () => {
  await withRequests(async (requests) => {
    const fx = createGitFixture();
    try {
      const deps = { ...realDeps(fx, { idleTimeoutMs: 800 }), requests };
      const worker = createWorker(deps);
      const job = deps.store.create({ prompt: 'quiet [[fake:idle=30]]', branch: 'main' });
      worker.enqueue(job.id);
      await worker.onIdle();
      assert.equal(job.status, 'timeout');
      assert.equal(job.error, 'No output for 0.8s; claude process killed');
      const [r] = requests.list();
      assert.deepEqual([r.job_id, r.reason, r.blocking], [job.id, 'timeout', false]);
    } finally { fx.cleanup(); }
  });
});

// ---- interactive-long-running-jobs task 007: interrupted jobs become resumable requests ----

/** claude stub that reports init, then waits for the shutdown abort like the real runner. */
const initThenAbort = (sessionId = 'sess-init') => ({
  run: ({ onEvent, signal }) => new Promise((res) => {
    onEvent('init', { session_id: sessionId, model: 'm', tools: [] });
    signal.addEventListener('abort', () => res({ outcome: 'failed', result: null, error: 'Aborted: service shutting down', meta: null }));
  }),
});

test('task 007 AC2: the init event stores cwd (realpath) and claude.session_id on the job and writes it to JOBS_FILE at once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'init-'));
  try {
    const real = path.join(fs.realpathSync(dir), 'real');
    fs.mkdirSync(real);
    const link = path.join(dir, 'link');
    fs.symlinkSync(real, link);
    const persisted = [];
    const store = createJobStore({ onPersist: (s) => persisted.push(s) });
    const proceed = deferred();
    let seen;
    const deps = {
      store, logger: silent, workspaceDir: link,
      gitSync: { sync: async () => ({ commit: 'c' }) },
      claudeRunner: {
        run: async ({ onEvent }) => {
          onEvent('init', { session_id: 'sess-reported', model: 'm', tools: [] });
          seen = { cwd: store.get(job.id).cwd, claude: store.get(job.id).claude, status: store.get(job.id).status, last: persisted.at(-1) };
          await proceed.promise;
          return okOutcome();
        },
      },
    };
    const job = store.create({ prompt: 'p', branch: 'main' });
    const done = processJob(deps, job.id);
    for (let i = 0; i < 50 && !seen; i++) await tick();
    assert.equal(seen.status, 'running');
    assert.equal(seen.cwd, real);
    assert.equal(seen.claude.session_id, 'sess-reported');
    assert.equal(seen.last.status, 'running'); // persisted before the run ends
    assert.deepEqual([seen.last.cwd, seen.last.claude.session_id], [real, 'sess-reported']);
    proceed.resolve();
    await done;
    assert.equal(job.status, 'succeeded');
    assert.equal(job.cwd, real);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('task 007 AC4: shutdown aborts a running job that reported init: failed "Service restarted ...", open interrupted request', async () => {
  await withRequests(async (requests) => {
    const store = createJobStore();
    const worker = createWorker({ store, requests, logger: silent, workspaceDir: '/ws', gitSync: { sync: async () => ({ commit: 'c' }) }, claudeRunner: initThenAbort('sess-live') });
    const job = store.create({ prompt: 'long task', branch: 'main', repoId: 'default' });
    worker.enqueue(job.id);
    for (let i = 0; i < 50 && !store.get(job.id).claude; i++) await tick();
    await worker.shutdown('Service shutting down (SIGTERM)');
    assert.deepEqual([job.status, job.error], ['failed', 'Service restarted while job was running']);
    const [r] = requests.listOpen();
    assert.deepEqual([r.job_id, r.reason, r.detail, r.session_id, r.cwd, r.prompt, r.options], [job.id, 'failed', 'interrupted', 'sess-live', '/ws', 'long task', ['Continue where you stopped.']]);
    assert.equal(job.request_id, r.id);
  });
});

test('task 007 AC4: a running job that never reported init ends failed with no request', async () => {
  await withRequests(async (requests) => {
    const store = createJobStore();
    const worker = createWorker({ store, requests, logger: silent, workspaceDir: '/ws', gitSync: { sync: async () => ({ commit: 'c' }) },
      claudeRunner: { run: ({ signal }) => new Promise((res) => signal.addEventListener('abort', () => res({ outcome: 'failed', result: null, error: 'Aborted: service shutting down', meta: null }))) } });
    const job = store.create({ prompt: 'p', branch: 'main' });
    worker.enqueue(job.id);
    for (let i = 0; i < 50 && job.status !== 'running'; i++) await tick();
    await worker.shutdown();
    assert.deepEqual([job.status, job.error], ['failed', 'Service restarted while job was running']);
    assert.deepEqual(requests.list(), []);
  });
});

/** A worker with one blocking running job of 'web' and the queued jobs `makeQueued(store, root)` creates behind it. */
async function shutdownWithQueued(makeQueued, fn) {
  await withRequests(async (requests) => {
    const store = createJobStore();
    const repos = new Map([['web', { gitSync: { sync: async () => ({ commit: 'c' }) }, workspaceDir: '/ws' }]]);
    const worker = createWorker({ store, requests, repos, logger: silent, claudeRunner: initThenAbort('sess-block') });
    const root = store.create({ prompt: 'original task', branch: 'main', repoId: 'web' });
    store.update(root.id, { cwd: '/ws', claude: { session_id: root.session_id, total_cost_usd: null, num_turns: null, duration_ms: null, subtype: null, is_error: null } });
    const blocker = store.create({ prompt: 'blocker', branch: 'main', repoId: 'web' });
    const queued = makeQueued(store, root);
    worker.enqueue(blocker.id);
    for (const q of queued) worker.enqueue(q.id);
    for (let i = 0; i < 50 && blocker.status !== 'running'; i++) await tick();
    await worker.shutdown('Service shutting down (SIGTERM)');
    await fn({ store, requests, root, blocker, queued });
  });
}

test('task 007 AC4: shutdown with a queued answer resume (resume_of set): failed, open interrupted request, option 1 is the answer', async () => {
  await shutdownWithQueued(
    (store, root) => [store.create({ prompt: 'Use Postgres 16', branch: 'main', repoId: 'web', sessionId: root.session_id, resumeOf: root.id, chainOf: root, continueReason: 'answer' })],
    ({ requests, queued: [resume], blocker }) => {
      assert.deepEqual([resume.status, resume.error], ['failed', 'Service restarted while job was running']);
      const open = requests.openAny('web');
      assert.equal(open.job_id, resume.id); // newer than the blocker's: the newest keeps the open request
      assert.equal(requests.getByJob(blocker.id).state, 'superseded'); // the blocker reported init, so it has one too: the older one
      assert.deepEqual([open.detail, open.options, open.session_id], ['interrupted', ['Use Postgres 16', 'Continue where you stopped.'], resume.session_id]);
      assert.match(open.question, /Use Postgres 16/);
    },
  );
});

test('task 007 AC4 (review): shutdown while an answer resume is pulling keeps the answer as option 1', async () => {
  await withRequests(async (requests) => {
    const store = createJobStore();
    const gitSync = { checkWorkspace: (_log, signal) => new Promise((_res, rej) => signal.addEventListener('abort', () => rej(new GitSyncError('fetch', 'aborted')))) };
    const repos = new Map([['web', { gitSync, workspaceDir: '/ws' }]]);
    const worker = createWorker({ store, requests, repos, logger: silent, claudeRunner: { run: async () => okOutcome() } });
    const root = store.create({ prompt: 'original task', branch: 'main', repoId: 'web' });
    store.update(root.id, { cwd: '/ws', claude: { session_id: root.session_id, total_cost_usd: null, num_turns: null, duration_ms: null, subtype: null, is_error: null } });
    const resume = store.create({ prompt: 'Use Postgres 16', branch: 'main', repoId: 'web', sessionId: root.session_id, resumeOf: root.id, chainOf: root, continueReason: 'answer' });
    worker.enqueue(resume.id);
    for (let i = 0; i < 50 && resume.status !== 'pulling'; i++) await tick();
    assert.equal(resume.status, 'pulling');
    await worker.shutdown('Service shutting down (SIGTERM)');
    assert.deepEqual([resume.status, resume.error], ['failed', 'Service restarted while job was running']);
    const open = requests.openAny('web');
    assert.deepEqual([open.job_id, open.options], [resume.id, ['Use Postgres 16', 'Continue where you stopped.']]);
  });
});

test('task 007 AC4: the same for a queued continue_reason=message run and a queued handoff chain run', async () => {
  await shutdownWithQueued(
    (store, root) => [store.create({ prompt: 'Message from ops while you were working:\nuse tabs\n\nTake this into account and continue the task.', branch: 'main', repoId: 'web', sessionId: root.session_id, resumeOf: root.id, chainOf: root, continueReason: 'message', handoff: true })],
    ({ requests, queued: [msg] }) => {
      assert.equal(msg.status, 'failed');
      const open = requests.openAny('web');
      assert.deepEqual([open.job_id, open.detail, open.options[0]], [msg.id, 'interrupted', msg.prompt]);
    },
  );
  await shutdownWithQueued(
    (store, root) => [store.create({ prompt: 'keep going', branch: 'main', repoId: 'web', sessionId: root.session_id, resumeOf: root.id, chainOf: root, continueReason: 'auto_continue', handoff: true })],
    ({ requests, queued: [auto] }) => {
      assert.equal(auto.status, 'failed');
      const open = requests.openAny('web');
      assert.deepEqual([open.job_id, open.detail, open.options], [auto.id, 'interrupted', ['Continue where you stopped.']]); // a system prompt is not pending text
    },
  );
});

test('task 007 AC4: a new, non-resume queued job gets failed "Service restarted while job was running" and no request', async () => {
  await shutdownWithQueued(
    (store) => [store.create({ prompt: 'brand new', branch: 'main', repoId: 'web' })],
    ({ requests, queued: [fresh] }) => {
      assert.deepEqual([fresh.status, fresh.error], ['failed', 'Service restarted while job was running']);
      assert.equal(requests.getByJob(fresh.id), null);
    },
  );
});

test('task 007 AC4: the requests exist before shutdown() resolves and are the same after a late enqueue of an answer resume', async () => {
  await withRequests(async (requests) => {
    const store = createJobStore();
    const worker = createWorker({ store, requests, logger: silent, workspaceDir: '/ws', gitSync: { sync: async () => ({ commit: 'c' }) }, claudeRunner: initThenAbort() });
    await worker.shutdown();
    const root = store.create({ prompt: 'orig', branch: 'main', repoId: 'web' });
    store.update(root.id, { cwd: '/ws' });
    const late = store.create({ prompt: 'late answer', branch: 'main', repoId: 'web', sessionId: root.session_id, resumeOf: root.id, chainOf: root, continueReason: 'answer' });
    worker.enqueue(late.id);
    assert.equal(late.status, 'failed');
    assert.equal(requests.openAny('web').options[0], 'late answer');
  });
});

// ---- interactive-long-running-jobs task 009: auto-continue when a run hits the turn limit ----

const maxTurnsOutcome = () => ({
  outcome: 'failed', result: null, error: 'Reached maximum number of turns (50)',
  meta: { session_id: 's', total_cost_usd: 0, num_turns: 50, duration_ms: 1, subtype: 'error_max_turns', is_error: true },
});

/** A worker whose claude stub is `script(call)`; records prompts, git syncs, audit rows and every terminal transition. */
async function autoContinueSetup({ limit, script, repos }, fn) {
  const db = openDb(':memory:');
  migrate(db);
  try {
    const audits = [];
    const requests = createRequestStore({ db, insertAudit: (e) => audits.push(e) });
    const transitions = [];
    const store = createJobStore({ onTransition: (j, _f, to) => transitions.push({ id: j.id, to, continued_by: j.continued_by }) });
    const prompts = [];
    const syncs = [];
    const claudeRunner = { run: (a) => { prompts.push(a.prompt); return script(prompts.length, a); } };
    const worker = createWorker({
      store, requests, claudeRunner, logger: silent, autoContinueOnMaxTurns: limit,
      repos: repos ?? new Map([['p', { gitSync: { sync: async (b) => { syncs.push(b); return { commit: 'c' }; } }, workspaceDir: '/ws' }]]),
    });
    const submit = (prompt) => { const j = store.create({ prompt, branch: 'main', repoId: 'p' }); worker.enqueue(j.id); return j; };
    await fn({ store, requests, worker, transitions, prompts, syncs, audits, submit });
  } finally { closeDb(db); }
}

test('task 009 AC1: a turn-limit stop starts a chain run on the same session, no request, no sync, audited by system', async () => {
  await autoContinueSetup({ limit: 2, script: (n) => Promise.resolve(n === 1 ? maxTurnsOutcome() : okOutcome('finished')) }, async ({ store, requests, worker, prompts, syncs, audits, submit }) => {
    const root = submit('big task');
    await worker.onIdle();
    const [a, b] = store.chain(root.id);
    assert.deepEqual(prompts, ['big task', 'Continue where you stopped.']);
    assert.deepEqual(syncs, ['main']); // only the first run synced
    assert.equal(a.status, 'failed');
    assert.equal(a.continued_by, b.id);
    assert.equal(a.attention, null);
    assert.deepEqual([b.continue_reason, b.resume_of, b.session_id, b.run_index, b.status, b.commit], ['auto_continue', a.id, a.session_id, 2, 'succeeded', null]);
    assert.deepEqual(requests.list(), []);
    assert.equal(audits.length, 1);
    assert.deepEqual([audits[0].actor, audits[0].action, audits[0].repoId], ['system', 'job.auto_continue', 'p']);
    assert.deepEqual(audits[0].details, { job: a.id, next: b.id, run: 2, auto_continue: '1/2' });
  });
});

test('task 009 AC1/AC4: the repo lock is kept across the handoff; a queued job of the project waits for the chain run', async () => {
  const gate = deferred();
  await autoContinueSetup({ limit: 2, script: (n) => (n === 1 ? Promise.resolve(maxTurnsOutcome()) : n === 2 ? gate.promise.then(() => okOutcome()) : Promise.resolve(okOutcome())) }, async ({ store, worker, prompts, submit }) => {
    const a = submit('A');
    const b = submit('B');
    for (let i = 0; i < 30 && prompts.length < 2; i++) await tick();
    assert.deepEqual(prompts, ['A', 'Continue where you stopped.']);
    for (let i = 0; i < 10; i++) await tick();
    worker.poke();
    for (let i = 0; i < 10; i++) await tick();
    assert.equal(b.status, 'queued'); // the lock is still held
    assert.equal(worker.stats().running.length, 1); // no extra slot
    assert.deepEqual(worker.runningJobIds(), [a.continued_by]);
    gate.resolve();
    await worker.onIdle();
    assert.deepEqual(prompts, ['A', 'Continue where you stopped.', 'B']);
    assert.equal(b.status, 'succeeded');
    assert.equal(store.get(a.continued_by).status, 'succeeded');
  });
});

test('task 009 AC4: pump() while the handoff run is queued does not start it twice', async () => {
  await withRequests(async (requests) => {
    const store = createJobStore();
    const worker = createWorker({ store, requests, logger: silent, autoContinueOnMaxTurns: 1, workspaceDir: '/ws', gitSync: { sync: async () => ({ commit: 'c' }) },
      claudeRunner: { run: async () => okOutcome() } });
    const root = store.create({ prompt: 'p', branch: 'main' });
    const { next } = createChainRun(store, root, { prompt: 'x', reason: 'auto_continue', actor: 'system', handoff: true });
    worker.enqueue(next.id); // as if it sat in the FIFO
    worker.poke();
    for (let i = 0; i < 10; i++) await tick();
    assert.equal(next.status, 'queued');
    assert.deepEqual(worker.runningJobIds(), []);
  });
});

test('task 009 AC2: after the allowed auto-continues the next turn-limit stop opens the blocking request', async () => {
  await autoContinueSetup({ limit: 2, script: () => Promise.resolve(maxTurnsOutcome()) }, async ({ store, requests, worker, prompts, audits, submit }) => {
    const root = submit('big');
    await worker.onIdle();
    const runs = store.chain(root.id);
    assert.equal(runs.length, 3);
    assert.deepEqual(runs.map((r) => r.continue_reason), [null, 'auto_continue', 'auto_continue']);
    assert.deepEqual(prompts, ['big', 'Continue where you stopped.', 'Continue where you stopped.']);
    assert.equal(audits.length, 2);
    const last = runs[2];
    assert.equal(last.continued_by, null);
    assert.equal(last.attention.reason, 'max_turns');
    const open = requests.openBlocking('p');
    assert.deepEqual([open.job_id, open.reason], [last.id, 'max_turns']);
    assert.equal(runs[0].request_id ?? null, null);
  });
});

test('task 009: a repo disabled during the run does not auto-continue; the blocking request opens', async () => {
  const repo = { config: { enabled: true }, gitSync: { sync: async () => ({ commit: 'c' }) }, workspaceDir: '/ws' };
  await autoContinueSetup({ limit: 2, repos: new Map([['p', repo]]), script: () => { repo.config.enabled = false; return Promise.resolve(maxTurnsOutcome()); } }, async ({ store, requests, worker, prompts, audits, submit }) => {
    const root = submit('big');
    await worker.onIdle();
    assert.deepEqual(prompts, ['big']);
    assert.equal(store.chain(root.id).length, 1);
    assert.equal(root.continued_by, null);
    assert.equal(requests.openBlocking('p').job_id, root.id);
    assert.deepEqual(audits, []);
  });
});

test('task 009 AC4: a shutdown between the handoff transition and the chain start interrupts the chain run', async () => {
  let worker;
  const db = openDb(':memory:');
  migrate(db);
  try {
    const requests = createRequestStore({ db, insertAudit: () => {} });
    const store = createJobStore({ onTransition: (j, _f, to) => { if (to === 'failed' && j.continued_by) worker.shutdown(); } });
    worker = createWorker({ store, requests, logger: silent, autoContinueOnMaxTurns: 1, workspaceDir: os.tmpdir(), gitSync: { sync: async () => ({ commit: 'c' }) },
      claudeRunner: { run: async ({ onEvent }) => { onEvent('init', { session_id: 's', model: 'm', tools: [] }); return maxTurnsOutcome(); } } });
    const root = store.create({ prompt: 'p', branch: 'main' });
    worker.enqueue(root.id);
    await worker.onIdle();
    const [, next] = store.chain(root.id);
    assert.equal(next.status, 'failed');
    assert.match(next.error, /Service restarted while job was running/);
    const open = requests.openAny('default');
    assert.deepEqual([open.job_id, open.detail, open.options], [next.id, 'interrupted', ['Continue where you stopped.']]);
    assert.deepEqual(worker.runningJobIds(), []);
  } finally { closeDb(db); }
});

test('task 009 AC3: AUTO_CONTINUE_ON_MAX_TURNS=0 keeps the blocking request and starts no chain run', async () => {
  await autoContinueSetup({ limit: 0, script: () => Promise.resolve(maxTurnsOutcome()) }, async ({ store, requests, worker, prompts, audits, submit }) => {
    const root = submit('big');
    await worker.onIdle();
    assert.deepEqual(prompts, ['big']);
    assert.equal(store.chain(root.id).length, 1);
    assert.equal(root.continued_by, null);
    assert.equal(root.attention.reason, 'max_turns');
    assert.equal(requests.openBlocking('p').job_id, root.id);
    assert.deepEqual(audits, []);
  });
});

test('task 009 AC5: continued_by is in the stopped run\'s terminal transition, never added later', async () => {
  await autoContinueSetup({ limit: 1, script: (n) => Promise.resolve(n === 1 ? maxTurnsOutcome() : okOutcome()) }, async ({ store, worker, transitions, submit }) => {
    const root = submit('p');
    await worker.onIdle();
    const next = store.get(root.continued_by);
    const terminal = transitions.filter((t) => t.id === root.id && t.to === 'failed');
    assert.equal(terminal.length, 1);
    assert.equal(terminal[0].continued_by, next.id);
  });
});

test('task 009 AC4: a cancel of the chain run works like for any run', async () => {
  const gate = deferred();
  await autoContinueSetup({
    limit: 2,
    script: (n, a) => (n === 1 ? Promise.resolve(maxTurnsOutcome())
      : new Promise((res) => { a.signal.addEventListener('abort', () => res({ outcome: 'failed', result: null, error: 'Aborted', meta: null })); gate.promise.then(() => res(okOutcome())); })),
  }, async ({ store, worker, prompts, submit }) => {
    const root = submit('p');
    for (let i = 0; i < 30 && prompts.length < 2; i++) await tick();
    for (let i = 0; i < 5; i++) await tick();
    assert.equal(worker.cancel(root.continued_by, 'admin'), 'cancelled');
    await worker.onIdle();
    const next = store.get(root.continued_by);
    assert.deepEqual([next.status, next.cancelled_by], ['cancelled', 'admin']);
    gate.resolve();
  });
});

test('task 009 AC4: a shutdown during the handoff run ends it failed "Service restarted ..." with an interrupted request', async () => {
  await autoContinueSetup({
    limit: 2,
    script: (n, a) => (n === 1 ? Promise.resolve(maxTurnsOutcome()) : initThenAbort('sess-chain').run(a)),
  }, async ({ store, requests, worker, prompts, submit }) => {
    const root = submit('p');
    for (let i = 0; i < 30 && prompts.length < 2; i++) await tick();
    for (let i = 0; i < 5; i++) await tick();
    await worker.shutdown('Service shutting down (SIGTERM)');
    const next = store.get(root.continued_by);
    assert.deepEqual([next.status, next.error], ['failed', 'Service restarted while job was running']);
    const open = requests.openAny('p');
    assert.deepEqual([open.job_id, open.detail, open.options], [next.id, 'interrupted', ['Continue where you stopped.']]);
  });
});

test('task 009 feature AC26: the auto-continue run\'s env strips the Anthropic/OAuth variables', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-env-'));
  const rec = path.join(dir, 'rec.jsonl');
  try {
    const store = createJobStore();
    const claudeRunner = createClaudeRunner({
      claudeBin: FAKE_CLAUDE, permissionMode: 'bypassPermissions', maxTurns: 5, timeoutMs: 10_000, killGraceMs: 200,
      baseEnv: { ...process.env, FAKE_CLAUDE_RECORD: rec, ANTHROPIC_API_KEY: 'x', ANTHROPIC_AUTH_TOKEN: 'y', CLAUDE_CODE_OAUTH_TOKEN: 'z' },
    });
    const worker = createWorker({ store, claudeRunner, logger: silent, autoContinueOnMaxTurns: 1, workspaceDir: dir, gitSync: { sync: async () => ({ commit: 'c' }) } });
    const root = store.create({ prompt: '[[fake:max_turns]]', branch: 'main' });
    worker.enqueue(root.id);
    await worker.onIdle();
    const next = store.get(root.continued_by);
    assert.equal(next.status, 'succeeded');
    const entries = fs.readFileSync(rec, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(entries.length, 2);
    assert.equal(entries[1].stdin, 'Continue where you stopped.');
    assert.deepEqual(entries[1].env, { CLAUDE_CODE_OAUTH_TOKEN: null, ANTHROPIC_API_KEY: null, CLAUDECODE: null });
    assert.ok(!entries[1].envKeys.includes('ANTHROPIC_AUTH_TOKEN'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---- interrupt a running claude run (interactive-long-running-jobs task 017) ----

/** A claudeRunner stub: reports init, hands out a handle, and ends when `end(outcome)` is called or the signal aborts. */
function stubInterruptRunner({ init = true, handleInterrupt = () => true, onAbort = null } = {}) {
  const d = deferred();
  const calls = { interrupts: 0 };
  const runner = {
    run: async ({ onEvent, onHandle, signal }) => {
      onHandle({ interrupt: () => { calls.interrupts++; return handleInterrupt(); } });
      if (init) onEvent('init', { session_id: 'sess-1' });
      signal?.addEventListener('abort', () => { if (onAbort) d.resolve(onAbort); });
      return d.promise;
    },
  };
  return { runner, calls, end: (o) => d.resolve(o) };
}
const interruptedOut = () => ({ outcome: 'interrupted', result: null, error: 'Interrupted', meta: { session_id: 'sess-1', total_cost_usd: null, num_turns: null, duration_ms: null, subtype: null, is_error: null } });

function interruptSetup(runner, over = {}) {
  const audits = [];
  const db = openDb(':memory:');
  migrate(db);
  const requests = createRequestStore({ db, insertAudit: (e) => audits.push(e) });
  const store = createJobStore();
  const infos = [];
  const worker = createWorker({
    store, requests, claudeRunner: runner, gitSync: { sync: async () => ({ commit: 'abc' }) }, workspaceDir: '/ws',
    logger: { info: (m) => infos.push(m), warn() {}, error() {} }, ...over,
  });
  return { db, requests, store, worker, audits, infos };
}

test('task 017 AC3: interrupt() on a running fake long run ends it cancelled "Interrupted to deliver a message", no request, no audit, cancelled_by null', async () => {
  const fx = createGitFixture();
  const db = openDb(':memory:');
  try {
    migrate(db);
    const audits = [];
    const requests = createRequestStore({ db, insertAudit: (e) => audits.push(e) });
    const deps = realDeps(fx, { timeoutMs: 60_000, interruptGraceMs: 5000 });
    const worker = createWorker({ ...deps, requests, killGraceMs: 200 });
    const job = deps.store.create({ prompt: '[[fake:long=200]]', branch: 'main' });
    const next = deps.store.create({ prompt: 'next', branch: 'main' });
    worker.enqueue(job.id);
    worker.enqueue(next.id);
    await waitFor(() => deps.store.get(job.id).claude?.session_id);
    const res = await worker.interrupt(job.id, { reason: 'message' });
    assert.deepEqual(res, { ok: true, raced: false, outcome: 'cancelled' });
    assert.equal(job.status, 'cancelled');
    assert.equal(job.error, 'Interrupted to deliver a message');
    assert.equal(job.cancelled_by, null);
    assert.equal(job.interrupted_for, 'message');
    assert.equal(job.request_id, null);
    assert.equal(job.attention, null);
    assert.equal(requests.getByJob(job.id), null);
    assert.deepEqual(audits, []);
    assert.equal(job.claude.session_id, job.session_id); // resumable
    assert.ok(job.cwd);
    await worker.onIdle();
    assert.equal(next.status, 'succeeded'); // the repo lock was released
  } finally { closeDb(db); fx.cleanup(); }
});

test('task 017 AC3: with background=open-orphan-hang the sleeper is gone before interrupt() resolves (task 002 AC6 sweep)', async () => {
  const fx = createGitFixture();
  const pidfile = path.join(fx.workspaceDir, '..', `interrupt-orphan-${crypto.randomUUID()}.pid`);
  process.env.FAKE_CLAUDE_PIDFILE = pidfile;
  try {
    const deps = realDeps(fx, { timeoutMs: 60_000, interruptGraceMs: 5000 });
    const worker = createWorker({ ...deps, killGraceMs: 200 });
    const job = deps.store.create({ prompt: '[[fake:background=open-orphan-hang]]', branch: 'main' });
    worker.enqueue(job.id);
    await waitFor(() => fs.existsSync(pidfile) && fs.readFileSync(pidfile, 'utf8').trim() !== '' && deps.store.get(job.id).claude?.session_id);
    const pid = Number(fs.readFileSync(pidfile, 'utf8'));
    assert.ok(!gone(pid), 'the sleeper should be running');
    const res = await worker.interrupt(job.id);
    assert.equal(res.ok, true);
    assert.ok(gone(pid), 'the sleeper outlived the interrupt');
    assert.equal(job.status, 'cancelled');
    assert.equal(job.error, 'Interrupted to deliver a message');
    assert.match(deps.store.readLog(job.id).join('\n'), /\[sweep\] killing/);
  } finally {
    delete process.env.FAKE_CLAUDE_PIDFILE;
    try { process.kill(-Number(fs.readFileSync(pidfile, 'utf8')), 'SIGKILL'); } catch { /* gone */ }
    fx.cleanup();
  }
});

test('task 017 AC3: an interrupted job leaves the end-of-run workspace info in place (in-place project)', async () => {
  const stub = stubInterruptRunner();
  const seen = [];
  const { db, store, worker } = interruptSetup(stub.runner, {
    gitSync: { inPlace: true, checkFolder: () => '/ws', sync: async () => ({ commit: 'abc', cwd: '/ws', dirty: 2 }), dirtyCount: async () => { seen.push('dirty'); return 5; } },
  });
  try {
    const job = store.create({ prompt: 'p', branch: 'main' });
    worker.enqueue(job.id);
    await waitFor(() => job.status === 'running' && job.claude?.session_id);
    const p = worker.interrupt(job.id);
    stub.end(interruptedOut());
    assert.equal((await p).ok, true);
    assert.deepEqual(job.workspace, { in_place: true, dirty_before: 2, dirty_after: 5 });
    assert.equal(job.status, 'cancelled');
  } finally { closeDb(db); }
});

test('task 017 AC4: refusals signal nothing: unknown, queued, pulling, running without init, unknown reason', async () => {
  const gate = deferred();
  const stub = stubInterruptRunner({ init: false });
  const { db, store, worker } = interruptSetup(stub.runner, { gitSync: { sync: () => gate.promise } });
  try {
    assert.deepEqual(await worker.interrupt('nope'), { ok: false, reason: 'job is not running' });
    const job = store.create({ prompt: 'p', branch: 'main' });
    assert.equal((await worker.interrupt(job.id)).ok, false); // not enqueued yet: queued
    worker.enqueue(job.id);
    await tick(); await tick();
    assert.equal(job.status, 'pulling');
    assert.deepEqual(await worker.interrupt(job.id), { ok: false, reason: 'job is not running' });
    gate.resolve({ commit: 'abc' });
    await waitFor(() => job.status === 'running');
    // running, but claude has not reported init
    assert.deepEqual(await worker.interrupt(job.id), { ok: false, reason: 'claude has not started yet' });
    assert.equal((await worker.interrupt(job.id, { reason: 'other' })).ok, false);
    assert.equal(stub.calls.interrupts, 0);
    assert.equal(job.status, 'running');
    stub.end(okOutcome());
    await worker.onIdle();
    assert.equal(job.status, 'succeeded');
    assert.deepEqual(await worker.interrupt(job.id), { ok: false, reason: 'job is not running' }); // finished
  } finally { closeDb(db); }
});

test('task 017 AC4: the run ends by itself before the signal takes effect: the natural outcome is kept and interrupt resolves raced', async () => {
  const stub = stubInterruptRunner({ handleInterrupt: () => false }); // the process had just exited
  const { db, store, worker, requests } = interruptSetup(stub.runner);
  try {
    const job = store.create({ prompt: 'p', branch: 'main' });
    worker.enqueue(job.id);
    await waitFor(() => job.claude?.session_id);
    const p = worker.interrupt(job.id);
    stub.end({ ...okOutcome('done'), meta: { ...okOutcome().meta, session_id: job.session_id } });
    assert.deepEqual(await p, { ok: true, raced: true, outcome: 'succeeded' });
    assert.equal(job.status, 'succeeded');
    assert.equal(job.result, 'done');
    assert.equal(job.interrupted_for, undefined);
    assert.equal(requests.getByJob(job.id), null);
  } finally { closeDb(db); }
});

test('task 017 AC4: a natural failure that wins keeps its outcome and request (raced)', async () => {
  const stub = stubInterruptRunner({ handleInterrupt: () => false });
  const { db, store, worker, requests } = interruptSetup(stub.runner);
  try {
    const job = store.create({ prompt: 'p', branch: 'main' });
    worker.enqueue(job.id);
    await waitFor(() => job.claude?.session_id);
    const p = worker.interrupt(job.id);
    stub.end({ outcome: 'failed', result: null, error: 'boom', meta: { ...okOutcome().meta, session_id: 'sess-1' } });
    assert.deepEqual(await p, { ok: true, raced: true, outcome: 'failed' });
    assert.equal(requests.getByJob(job.id).reason, 'failed');
  } finally { closeDb(db); }
});

test('task 017: a repeat interrupt() while one is in progress returns the same promise and signals once', async () => {
  const stub = stubInterruptRunner();
  const { db, store, worker } = interruptSetup(stub.runner);
  try {
    const job = store.create({ prompt: 'p', branch: 'main' });
    worker.enqueue(job.id);
    await waitFor(() => job.claude?.session_id);
    const a = worker.interrupt(job.id);
    const b = worker.interrupt(job.id);
    assert.equal(a, b);
    stub.end(interruptedOut());
    assert.deepEqual(await a, { ok: true, raced: false, outcome: 'cancelled' });
    assert.equal(stub.calls.interrupts, 1);
  } finally { closeDb(db); }
});

test('task 017: a cancel during an interrupt wins: cancelled by the user, with cancelled_by; interrupt resolves raced', async () => {
  const stub = stubInterruptRunner({ handleInterrupt: () => true, onAbort: interruptedOut() });
  const { db, store, worker } = interruptSetup(stub.runner);
  try {
    const job = store.create({ prompt: 'p', branch: 'main' });
    worker.enqueue(job.id);
    await waitFor(() => job.claude?.session_id);
    const p = worker.interrupt(job.id); // the signal is out, the process is still going
    assert.equal(worker.cancel(job.id, 'ops'), 'cancelled');
    assert.deepEqual(await p, { ok: true, raced: true, outcome: 'cancelled' });
    assert.deepEqual([job.status, job.error, job.cancelled_by, job.interrupted_for], ['cancelled', 'Cancelled by ops', 'ops', undefined]);
  } finally { closeDb(db); }
});

test('task 017: interrupt() of a job that is already being cancelled is refused', async () => {
  const stub = stubInterruptRunner({ onAbort: interruptedOut() });
  const { db, store, worker } = interruptSetup(stub.runner);
  try {
    const job = store.create({ prompt: 'p', branch: 'main' });
    worker.enqueue(job.id);
    await waitFor(() => job.claude?.session_id);
    worker.cancel(job.id, 'ops');
    assert.deepEqual(await worker.interrupt(job.id), { ok: false, reason: 'job is being cancelled' });
    assert.equal(stub.calls.interrupts, 0);
    await worker.onIdle();
    assert.equal(job.cancelled_by, 'ops');
  } finally { closeDb(db); }
});

test('task 017: no [audit] log line is written for an interrupt', async () => {
  const stub = stubInterruptRunner();
  const { db, store, worker, infos, audits } = interruptSetup(stub.runner);
  try {
    const job = store.create({ prompt: 'p', branch: 'main' });
    worker.enqueue(job.id);
    await waitFor(() => job.claude?.session_id);
    const p = worker.interrupt(job.id);
    stub.end(interruptedOut());
    await p;
    assert.deepEqual(infos.filter((m) => String(m).includes('[audit]')), []);
    assert.deepEqual(audits, []);
  } finally { closeDb(db); }
});

test('task 017 AC6: an interrupted worker run still strips the Anthropic and OAuth variables from the env', async () => {
  const fx = createGitFixture();
  const rec = path.join(fx.workspaceDir, '..', `rec-${crypto.randomUUID()}.jsonl`);
  try {
    const deps = realDeps(fx, {
      timeoutMs: 60_000,
      baseEnv: { ...process.env, FAKE_CLAUDE_RECORD: rec, ANTHROPIC_API_KEY: 'x', ANTHROPIC_AUTH_TOKEN: 'y', CLAUDE_CODE_OAUTH_TOKEN: 'z' },
    });
    const worker = createWorker({ ...deps, killGraceMs: 200 });
    const job = deps.store.create({ prompt: '[[fake:long=200]]', branch: 'main' });
    worker.enqueue(job.id);
    await waitFor(() => deps.store.get(job.id).claude?.session_id);
    assert.equal((await worker.interrupt(job.id)).ok, true);
    const [entry] = fs.readFileSync(rec, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(entry.env, { CLAUDE_CODE_OAUTH_TOKEN: null, ANTHROPIC_API_KEY: null, CLAUDECODE: null });
    assert.ok(!entry.envKeys.includes('ANTHROPIC_AUTH_TOKEN'));
  } finally { fx.cleanup(); }
});

// ---- deliver a message to a running job as a resume run (interactive-long-running-jobs task 018) ----

/**
 * A claudeRunner stub for several runs in a row. Every run reports init (session "sess-1"), hands out a handle and waits
 * until the test ends it. `handle.interrupt()` ends the current run `interrupted` unless `survive` is set (the process
 * "had just exited": the natural end that the test supplies stands).
 */
function stubChainRunner({ survive = false, runs = [] } = {}) {
  const calls = [];
  const runner = {
    run: async ({ prompt, onEvent, onHandle, signal, resumeSessionId, sessionId }) => {
      const d = deferred();
      const call = { prompt, resumeSessionId, sessionId, end: (o) => d.resolve(o), interrupts: 0 };
      calls.push(call);
      onHandle({ interrupt: () => { call.interrupts++; if (survive) return false; d.resolve(interruptedOut()); return true; } });
      onEvent('init', { session_id: 'sess-1' });
      signal?.addEventListener('abort', () => d.resolve(interruptedOut()));
      const out = await d.promise;
      runs.push(call);
      return out;
    },
  };
  return { runner, calls };
}
const sessionOk = (result = 'done') => ({ ...okOutcome(result), meta: { ...okOutcome().meta, session_id: 'sess-1' } });

function messageSetup(runner, over = {}) {
  const snapshots = [];
  const transitions = [];
  const db = openDb(':memory:');
  migrate(db);
  const audits = [];
  const requests = createRequestStore({ db, insertAudit: (e) => audits.push(e) });
  const store = createJobStore({
    onPersist: (s) => snapshots.push(JSON.parse(JSON.stringify(s))),
    onTransition: (job, from, to) => transitions.push({ id: job.id, to, continued_by: job.continued_by, interrupted_for: job.interrupted_for, pending_message: job.pending_message }),
  });
  const events = [];
  const syncs = [];
  const worker = createWorker({
    store, requests, claudeRunner: runner, workspaceDir: '/ws', events: { publish: (repo, type, data) => events.push({ repo, type, data }) },
    gitSync: { sync: async () => { syncs.push(1); return { commit: 'abc' }; }, checkWorkspace: async () => {} },
    logger: silent, ...over,
  });
  return { db, requests, store, worker, snapshots, transitions, events, syncs, audits };
}
const startedJob = async (store, worker, prompt = 'long task', repoId = 'default') => {
  const job = store.create({ prompt, branch: 'main', repoId });
  worker.enqueue(job.id);
  await waitFor(() => job.claude?.session_id);
  return job;
};
const eventsOf = (store, id, type) => store.readEvents(id).events.filter((e) => e.type === type);

test('task 018 AC1/AC2/AC5/AC7: interject ends the run cancelled with continued_by, starts the resume run at once, no sync, one slot, lock kept', async () => {
  const stub = stubChainRunner();
  const { db, store, worker, transitions, syncs, events } = messageSetup(stub.runner);
  try {
    const job = await startedJob(store, worker);
    const other = store.create({ prompt: 'other job', branch: 'main' });
    worker.enqueue(other.id); // the same project: must wait for the whole chain
    const res = worker.interject(job.id, 'use tabs', 'ops');
    assert.equal(res.ok, true);
    const nextId = await res.next;
    assert.equal(job.status, 'cancelled');
    assert.equal(job.continued_by, nextId);
    assert.equal(job.interrupted_for, 'message');
    assert.equal(job.cancelled_by, null);
    assert.equal(job.pending_message, null);
    const next = store.get(nextId);
    assert.deepEqual([next.continue_reason, next.resume_of, next.session_id, next.run_index, next.chain_id], ['message', job.id, job.session_id, 2, job.chain_id]);
    assert.equal(next.prompt, 'Message from ops while you were working:\nuse tabs\n\nTake this into account and continue the task.');
    await waitFor(() => stub.calls.length === 2);
    assert.equal(stub.calls[1].resumeSessionId, job.session_id); // same session, resumed
    assert.equal(stub.calls[1].prompt, next.prompt);
    assert.equal(syncs.length, 1); // no git sync for the resume run
    assert.equal(worker.stats().running.length, 1); // no new slot
    assert.deepEqual(worker.stats().running.map((r) => r.jobId), [nextId]);
    assert.equal(other.status, 'queued'); // the repo lock was never released
    // the interrupted run's final transition carries everything at once (AC1, AC7)
    assert.deepEqual(transitions.find((t) => t.id === job.id && t.to === 'cancelled'), { id: job.id, to: 'cancelled', continued_by: nextId, interrupted_for: 'message', pending_message: null });
    // user_message in both runs (AC5)
    assert.deepEqual(eventsOf(store, job.id, 'user_message').map((e) => e.data), [{ actor: 'ops', text: 'use tabs', truncated: false }]);
    assert.deepEqual(eventsOf(store, nextId, 'user_message').map((e) => e.data), [{ actor: 'ops', text: 'use tabs', truncated: false }]);
    assert.deepEqual(events, [{ repo: 'default', type: 'message.delivered', data: { job_id: job.id, next_job_id: nextId, delivered_via: 'interrupt' } }]);
    stub.calls[1].end(sessionOk('finished'));
    await waitFor(() => other.status === 'running' || other.status === 'pulling');
    assert.equal(next.status, 'succeeded');
    stub.calls[2].end(sessionOk('other done'));
    await worker.onIdle();
    assert.equal(other.status, 'succeeded');
  } finally { closeDb(db); }
});

test('task 018 AC1b: the message is on the running job and in JOBS_FILE before the handoff; cleared by the handoff transition', async () => {
  const stub = stubChainRunner({ survive: true }); // the interrupt does not take effect until the test ends the run
  const { db, store, worker, snapshots } = messageSetup(stub.runner);
  try {
    const job = await startedJob(store, worker);
    const res = worker.interject(job.id, 'first', 'ops');
    assert.equal(res.ok, true);
    worker.interject(job.id, 'second', 'ops');
    assert.deepEqual(job.pending_message, { actor: 'ops', texts: ['first', 'second'] });
    const persisted = snapshots.findLast((s) => s.id === job.id);
    assert.deepEqual(persisted.pending_message, { actor: 'ops', texts: ['first', 'second'] });
    assert.equal(persisted.status, 'running');
    stub.calls[0].end(interruptedOut());
    const nextId = await res.next;
    assert.equal(store.get(nextId).prompt, 'Message from ops while you were working:\nfirst\n\nsecond\n\nTake this into account and continue the task.');
    assert.equal(snapshots.findLast((s) => s.id === job.id).pending_message, null);
    assert.equal(snapshots.findLast((s) => s.id === job.id).continued_by, nextId);
    stub.calls[1].end(sessionOk());
    await worker.onIdle();
  } finally { closeDb(db); }
});

test('task 018 AC1b: a kill after the 202 and before the handoff leaves an interrupted request whose option 1 is the message', async () => {
  const stub = stubChainRunner({ survive: true });
  const { db, store, worker, snapshots, requests } = messageSetup(stub.runner);
  try {
    const job = await startedJob(store, worker);
    worker.interject(job.id, 'please use tabs', 'ops');
    const records = snapshots.filter((s) => s.id === job.id).slice(-1); // what JOBS_FILE holds at the "kill"
    const store2 = createJobStore();
    hydrateWithRestarts({ store: store2, requests, logger: silent }, records);
    const open = requests.getByJob(job.id);
    assert.equal(open.detail, 'interrupted');
    assert.equal(open.options[0], 'Message from ops while you were working:\nplease use tabs\n\nTake this into account and continue the task.');
    assert.equal(store2.get(job.id).status, 'failed');
    stub.calls[0].end(interruptedOut());
    await waitFor(() => stub.calls.length === 2);
    stub.calls[1].end(sessionOk());
    await worker.onIdle();
  } finally { closeDb(db); }
});

test('task 018 AC3: a second message before the resume run reached claude joins the same prompt; after it started, it interrupts that run', async () => {
  const gate = deferred();
  const stub = stubChainRunner();
  const { db, store, worker } = messageSetup(stub.runner, {
    gitSync: { sync: async () => ({ commit: 'abc' }), checkWorkspace: () => gate.promise },
  });
  try {
    const job = await startedJob(store, worker);
    const first = worker.interject(job.id, 'one', 'ops');
    const nextId = await first.next;
    await waitFor(() => store.get(nextId).status === 'pulling');
    const second = worker.interject(nextId, 'two', 'alice');
    assert.equal(second.ok, true);
    assert.equal(await second.next, nextId);
    gate.resolve();
    await waitFor(() => stub.calls.length === 2);
    const expected = 'Message from ops while you were working:\none\n\nMessage from alice:\ntwo\n\nTake this into account and continue the task.';
    assert.equal(stub.calls[1].prompt, expected);
    assert.equal(store.get(nextId).prompt, expected);
    assert.deepEqual(eventsOf(store, nextId, 'user_message').map((e) => e.data), [{ actor: 'ops', text: 'one', truncated: false }, { actor: 'alice', text: 'two', truncated: false }]);
    assert.equal(store.list().filter((j) => j.continue_reason === 'message').length, 1); // one resume run for both
    // now claude runs: a third message interrupts the resume run in turn
    await waitFor(() => store.get(nextId).claude?.session_id);
    const third = worker.interject(nextId, 'three', 'ops');
    const thirdId = await third.next;
    assert.equal(store.get(nextId).status, 'cancelled');
    assert.equal(store.get(nextId).continued_by, thirdId);
    assert.equal(store.get(thirdId).run_index, 3);
    await waitFor(() => stub.calls.length === 3);
    stub.calls[2].end(sessionOk());
    await worker.onIdle();
  } finally { closeDb(db); }
});

test('task 018 AC4: a run that ends by itself keeps its outcome and the message still starts a message run', async () => {
  const stub = stubChainRunner({ survive: true });
  const { db, store, worker, transitions, events } = messageSetup(stub.runner);
  try {
    const job = await startedJob(store, worker);
    const res = worker.interject(job.id, 'late news', 'ops');
    stub.calls[0].end(sessionOk('all done'));
    const nextId = await res.next;
    assert.equal(job.status, 'succeeded');
    assert.equal(job.result, 'all done');
    assert.equal(job.interrupted_for, undefined);
    assert.equal(job.continued_by, nextId);
    assert.equal(job.pending_message, null);
    assert.equal(store.get(nextId).continue_reason, 'message');
    assert.match(store.get(nextId).prompt, /Message from ops while you were working:\nlate news/);
    assert.equal(transitions.find((t) => t.id === job.id && t.to === 'succeeded').continued_by, nextId);
    assert.equal(events[0].type, 'message.delivered');
    await waitFor(() => stub.calls.length === 2);
    stub.calls[1].end(sessionOk());
    await worker.onIdle();
  } finally { closeDb(db); }
});

test('task 018 AC4/AC1b: a run that opened a request answers it with the message; a kill right after the terminal transition keeps it', async () => {
  const stub = stubChainRunner({ survive: true });
  const { db, store, worker, requests, snapshots, audits } = messageSetup(stub.runner);
  try {
    const job = await startedJob(store, worker);
    const res = worker.interject(job.id, 'use postgres', 'ops');
    stub.calls[0].end({ ...sessionOk('hmm\nNEEDS_INPUT: Which database?\nOPTIONS: pg | mysql') });
    const nextId = await res.next;
    assert.equal(job.status, 'succeeded');
    const request = requests.getByJob(job.id);
    assert.deepEqual([request.state, request.answer_job_id, request.answered_by], ['answered', nextId, 'ops']);
    const next = store.get(nextId);
    assert.deepEqual([next.continue_reason, next.request_id], ['answer', request.id]);
    assert.match(next.prompt, /^Message from ops while you were working:\nuse postgres/);
    assert.equal(job.continued_by, nextId);
    assert.equal(job.pending_message, null);
    assert.ok(audits.some((a) => a.action === 'job.resume' && a.details.job === nextId));
    // "kill" now: JOBS_FILE holds the asking run terminal without pending_message, and the queued answer run
    const records = [snapshots.findLast((s) => s.id === job.id), snapshots.find((s) => s.id === nextId)]; // the answer run as persisted when it was created
    assert.equal(records[0].pending_message, null);
    assert.equal(records[0].continued_by, nextId);
    assert.equal(records[1].status, 'queued');
    const store2 = createJobStore();
    hydrateWithRestarts({ store: store2, requests, logger: silent }, records);
    const open = requests.getByJob(nextId);
    assert.equal(open.detail, 'interrupted');
    assert.equal(open.options[0], next.prompt);
    assert.equal(store2.get(job.id).pending_message, null);
    await waitFor(() => stub.calls.length === 2);
    stub.calls[1].end(sessionOk());
    await worker.onIdle();
  } finally { closeDb(db); }
});

test('task 018 AC1b: a cancel while a message is pending cancels the job and drops the message', async () => {
  const stub = stubChainRunner({ survive: true });
  const { db, store, worker, snapshots } = messageSetup(stub.runner);
  try {
    const job = await startedJob(store, worker);
    const res = worker.interject(job.id, 'never delivered', 'ops');
    assert.equal(worker.cancel(job.id, 'boss'), 'cancelled');
    assert.equal(await res.next, null);
    await worker.onIdle();
    assert.deepEqual([job.status, job.cancelled_by, job.continued_by, job.pending_message, job.interrupted_for], ['cancelled', 'boss', null, null, undefined]);
    assert.equal(snapshots.findLast((s) => s.id === job.id).pending_message, null);
    assert.equal(store.list().length, 1);
    assert.equal(stub.calls.length, 1);
  } finally { closeDb(db); }
});

test('task 018 AC1b: a graceful shutdown while the message run is queued gives an interrupted request with the message as option 1', async () => {
  const gate = deferred();
  const stub = stubChainRunner();
  const { db, store, worker, requests } = messageSetup(stub.runner, { gitSync: { sync: async () => ({ commit: 'abc' }), checkWorkspace: () => gate.promise } });
  try {
    const job = await startedJob(store, worker);
    const nextId = await worker.interject(job.id, 'keep me', 'ops').next;
    await waitFor(() => store.get(nextId).status === 'pulling');
    const down = worker.shutdown();
    gate.resolve();
    await down;
    const open = requests.getByJob(nextId);
    assert.equal(open.detail, 'interrupted');
    assert.equal(open.options[0], store.get(nextId).prompt);
    assert.match(open.options[0], /keep me/);
  } finally { closeDb(db); }
});

test('task 018 AC6: interject refuses unknown, queued, pulling, not-started and finished jobs without storing anything', async () => {
  const gate = deferred();
  const stub = stubChainRunner();
  const { db, store, worker } = messageSetup(stub.runner, { gitSync: { sync: () => gate.promise } });
  try {
    assert.deepEqual(worker.interject('nope', 'x', 'ops'), { ok: false, reason: 'job not found' });
    const job = store.create({ prompt: 'p', branch: 'main' });
    assert.deepEqual(worker.interject(job.id, 'x', 'ops'), { ok: false, reason: 'job is not running' });
    worker.enqueue(job.id);
    await tick(); await tick();
    assert.equal(job.status, 'pulling');
    assert.equal(worker.interject(job.id, 'x', 'ops').ok, false);
    assert.equal(job.pending_message, undefined);
    gate.resolve({ commit: 'abc' });
    await waitFor(() => job.claude?.session_id);
    stub.calls[0].end(sessionOk());
    await worker.onIdle();
    assert.deepEqual(worker.interject(job.id, 'x', 'ops'), { ok: false, reason: 'job is not running' });
  } finally { closeDb(db); }
});

test('task 018 AC3/AC6: a message sent while the run is running but claude has not reported init is accepted and interrupts once it has', async () => {
  const initGate = deferred();
  const calls = [];
  const runner = {
    run: async ({ prompt, onEvent, onHandle, signal }) => {
      const d = deferred();
      const call = { prompt, interrupts: 0, end: (o) => d.resolve(o) };
      calls.push(call);
      onHandle({ interrupt: () => { call.interrupts++; d.resolve(interruptedOut()); return true; } });
      if (calls.length === 1) await initGate.promise;
      onEvent('init', { session_id: 'sess-1' });
      signal?.addEventListener('abort', () => d.resolve(interruptedOut()));
      return d.promise;
    },
  };
  const { db, store, worker } = messageSetup(runner);
  try {
    const job = store.create({ prompt: 'long task', branch: 'main', repoId: 'default' });
    worker.enqueue(job.id);
    await waitFor(() => calls.length === 1 && job.status === 'running');
    const res = worker.interject(job.id, 'early', 'ops');
    assert.equal(res.ok, true);
    assert.ok(JSON.stringify(store.get(job.id).pending_message).includes('early'));
    assert.equal(calls[0].interrupts, 0); // claude is not up yet
    initGate.resolve();
    const nextId = await res.next;
    assert.ok(nextId);
    assert.equal(calls[0].interrupts, 1);
    assert.equal(store.get(job.id).continued_by, nextId);
    await waitFor(() => calls.length === 2);
    assert.match(calls[1].prompt, /early/);
    calls[1].end(sessionOk());
    await worker.onIdle();
  } finally { closeDb(db); }
});

test('task 018 AC3: claude never reports init and the run fails: no message run is built, the message stays recoverable', async () => {
  const initGate = deferred();
  const calls = [];
  const runner = {
    run: async ({ prompt, onHandle }) => {
      calls.push({ prompt });
      onHandle({ interrupt: () => true });
      await initGate.promise;
      return { outcome: 'failed', result: null, error: 'claude exited before init', meta: null };
    },
  };
  const { db, store, worker } = messageSetup(runner);
  try {
    const job = store.create({ prompt: 'long task', branch: 'main', repoId: 'default' });
    worker.enqueue(job.id);
    await waitFor(() => calls.length === 1 && job.status === 'running');
    const res = worker.interject(job.id, 'early', 'ops');
    assert.equal(res.ok, true);
    initGate.resolve();
    await res.next;
    await worker.onIdle();
    assert.equal(calls.length, 1, 'no message run was started');
    const ended = store.get(job.id);
    assert.equal(ended.status, 'failed');
    assert.equal(ended.continued_by ?? null, null);
    assert.equal(store.list().length, 1, 'no chain run was created');
    assert.deepEqual(ended.pending_message.texts, ['early'], 'the message is kept on the job, not dropped');
  } finally { closeDb(db); }
});

test('task 018 AC8: a background task is stopped before the handoff, named in a warning event and at the end of the resume prompt', async () => {
  const fx = createGitFixture();
  const pidfile = path.join(fx.workspaceDir, '..', `message-orphan-${crypto.randomUUID()}.pid`);
  const rec = path.join(fx.workspaceDir, '..', `message-rec-${crypto.randomUUID()}.jsonl`);
  process.env.FAKE_CLAUDE_PIDFILE = pidfile;
  try {
    const deps = realDeps(fx, { timeoutMs: 60_000, baseEnv: { ...process.env, FAKE_CLAUDE_RECORD: rec, ANTHROPIC_API_KEY: 'x', ANTHROPIC_AUTH_TOKEN: 'y', CLAUDE_CODE_OAUTH_TOKEN: 'z' } });
    const worker = createWorker({ ...deps, killGraceMs: 200 });
    const job = deps.store.create({ prompt: '[[fake:background=open-orphan-hang]]', branch: 'main' });
    worker.enqueue(job.id);
    await waitFor(() => fs.existsSync(pidfile) && fs.readFileSync(pidfile, 'utf8').trim() !== '' && deps.store.get(job.id).claude?.session_id);
    const pid = Number(fs.readFileSync(pidfile, 'utf8'));
    assert.ok(!gone(pid));
    const res = worker.interject(job.id, 'change of plan', 'ops');
    const nextId = await res.next;
    assert.ok(gone(pid), 'a background process of run 1 is alive when run 2 starts');
    assert.equal(job.status, 'cancelled');
    const warnings = eventsOf(deps.store, job.id, 'warning').map((e) => e.data);
    assert.deepEqual(warnings, [{ message: 'background task fake workflow was stopped to deliver your message' }]);
    const next = deps.store.get(nextId);
    assert.ok(next.prompt.endsWith('Your background task fake workflow was stopped; restart it if still needed.'));
    await worker.onIdle();
    assert.equal(next.status, 'succeeded');
    // the resume run ran `--resume` on the same session with the prompt on stdin, and without the API-key variables (feature AC26)
    const entries = fs.readFileSync(rec, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const resume = entries.at(-1);
    assert.ok(resume.argv.includes('--resume'));
    assert.equal(resume.argv[resume.argv.indexOf('--resume') + 1], job.session_id);
    assert.equal(resume.stdin, next.prompt);
    assert.deepEqual(resume.env, { CLAUDE_CODE_OAUTH_TOKEN: null, ANTHROPIC_API_KEY: null, CLAUDECODE: null });
    assert.ok(!resume.envKeys.includes('ANTHROPIC_AUTH_TOKEN'));
  } finally {
    delete process.env.FAKE_CLAUDE_PIDFILE;
    try { process.kill(-Number(fs.readFileSync(pidfile, 'utf8')), 'SIGKILL'); } catch { /* gone */ }
    fx.cleanup();
  }
});

// ---- task 010: auto-commit WIP, head_after / dirty_after ----
const wipRef = (fx, chain) => { try { return gitFx(['rev-parse', '--verify', '-q', `refs/heads/cloud-agent/${chain}`], fx.workspaceDir); } catch { return null; } };

test('AC5/AC1: clone job records git.head_after/dirty_after and logs the WIP branch; the next job saves nothing twice (AC3)', async () => {
  const fx = createGitFixture();
  try {
    const deps = realDeps(fx);
    const worker = createWorker(deps);
    const j1 = deps.store.create({ prompt: '[[fake:junk]]', branch: 'main' });
    worker.enqueue(j1.id);
    await worker.onIdle();
    assert.equal(j1.status, 'succeeded');
    assert.match(j1.git.head_after, /^[0-9a-f]{4,40}$/);
    assert.ok(j1.git.dirty_after >= 2);
    assert.equal(deps.store.toPublic(j1).git.dirty_after, j1.git.dirty_after);
    assert.match(deps.store.toPublic(j1).logs_tail, new RegExp(`saved work to cloud-agent/${j1.chain_id}`));
    const wip = wipRef(fx, j1.chain_id);
    assert.ok(wip);

    const j2 = deps.store.create({ prompt: 'hi', branch: 'main' });
    worker.enqueue(j2.id);
    await worker.onIdle();
    assert.equal(j2.status, 'succeeded');
    assert.doesNotMatch(deps.store.toPublic(j2).logs_tail, /saved work of/);
    assert.equal(wipRef(fx, j1.chain_id), wip);
    assert.equal(j2.git.dirty_after, 1); // node_modules survives clean
  } finally { fx.cleanup(); }
});

test('AC3: work left without an end-of-run snapshot is saved before the next sync resets it', async () => {
  const fx = createGitFixture();
  try {
    const deps = realDeps(fx);
    // job 1 ran with the end-of-run snapshot off (as a killed run would), so only the pre-sync snapshot can save its work
    const worker1 = createWorker({ ...deps, autoCommitWip: false });
    const j1 = deps.store.create({ prompt: '[[fake:junk]]', branch: 'main' });
    worker1.enqueue(j1.id);
    await worker1.onIdle();
    assert.equal(wipRef(fx, j1.chain_id), null);
    const worker2 = createWorker(deps);
    const j2 = deps.store.create({ prompt: 'hi', branch: 'main' });
    worker2.enqueue(j2.id);
    await worker2.onIdle();
    assert.match(deps.store.toPublic(j2).logs_tail, new RegExp(`saved work of ${j1.id} to cloud-agent/${j1.chain_id}`));
    assert.ok(wipRef(fx, j1.chain_id));
    assert.equal(gitFx(['status', '--porcelain'], fx.workspaceDir), '?? node_modules/'); // junk.txt is gone, node_modules survives clean
    assert.match(gitFx(['show', `refs/heads/cloud-agent/${j1.chain_id}:junk.txt`], fx.workspaceDir), /junk/);
  } finally { fx.cleanup(); }
});

test('AC3: a snapshot failure is only a warning; the job still runs', async () => {
  const store = createJobStore();
  let synced = false;
  const snapCalls = [];
  const deps = {
    store, workspaceDir: '/ws', logger: silent,
    gitSync: {
      snapshotWip: async (opts) => { snapCalls.push(opts); throw new GitSyncError('snapshot', 'boom'); },
      headInfo: async () => ({ head: 'abc1234', dirty: 0 }),
      sync: async () => { synced = true; return { commit: 'c1' }; },
    },
    claudeRunner: { run: async () => okOutcome() },
  };
  const prev = store.create({ prompt: 'p', branch: 'main' });
  store.transition(prev.id, 'pulling'); store.transition(prev.id, 'running');
  store.transition(prev.id, 'succeeded', { result: 'r', claude: { session_id: 's' } }); // its run reached the workspace
  const j = store.create({ prompt: 'p', branch: 'main' });
  await processJob(deps, j.id);
  assert.equal(synced, true);
  assert.equal(j.status, 'succeeded');
  // the pre-sync snapshot (for the earlier job's chain) failed as a warning, and so did the end-of-run one
  assert.ok(snapCalls.some((c) => c.unlessSameAsChain === prev.chain_id), 'pre-sync snapshot was attempted');
  assert.match(store.toPublic(j).logs_tail, /warning: could not save the work left in the workspace: .*boom/);
  assert.deepEqual(j.git, { head_after: 'abc1234', dirty_after: 0 });
});

test('AC3: a job that failed during its sync is not taken for the last job that used the workspace', async () => {
  const fx = createGitFixture();
  try {
    const deps = realDeps(fx);
    const worker = createWorker(deps);
    const a = deps.store.create({ prompt: '[[fake:junk]]', branch: 'main' });
    worker.enqueue(a.id);
    await worker.onIdle();
    const aRef = wipRef(fx, a.chain_id);
    assert.ok(aRef);
    // F starts (started_at set) but its sync fails once, so it never touches the workspace
    let failOnce = true;
    const realSync = deps.gitSync.sync;
    const flaky = { ...deps, gitSync: { ...deps.gitSync, sync: async (...args) => {
      if (failOnce) { failOnce = false; throw new GitSyncError('fetch', 'network down'); }
      return realSync(...args);
    } } };
    const workerF = createWorker(flaky);
    const f = deps.store.create({ prompt: 'fails', branch: 'main' });
    workerF.enqueue(f.id);
    await workerF.onIdle();
    assert.equal(deps.store.get(f.id).status, 'failed');
    const b = deps.store.create({ prompt: 'hi', branch: 'main' });
    workerF.enqueue(b.id);
    await workerF.onIdle();
    assert.doesNotMatch(deps.store.toPublic(b).logs_tail, new RegExp(`saved work of ${f.id}`));
    assert.equal(wipRef(fx, f.chain_id), null);
    assert.equal(wipRef(fx, a.chain_id), aRef);
  } finally { fx.cleanup(); }
});

test('AC4: autoCommitWip=false and in-place projects never snapshot', async () => {
  let calls = 0;
  const mk = (extra) => ({
    store: createJobStore(), workspaceDir: '/ws', logger: silent,
    gitSync: { snapshotWip: async () => { calls++; return { written: false }; }, sync: async () => ({ commit: 'c' }), ...extra },
    claudeRunner: { run: async () => okOutcome() },
  });
  const off = { ...mk({}), autoCommitWip: false };
  await processJob(off, off.store.create({ prompt: 'p', branch: 'main' }).id);
  const inPlace = mk({ inPlace: true, dirtyCount: async () => 0 });
  await processJob(inPlace, inPlace.store.create({ prompt: 'p', branch: 'main' }).id);
  assert.equal(calls, 0);
  assert.equal(inPlace.store.list()[0].git, null);
});

test('AC3: a job cancelled while queued is not taken for the last job that used the workspace', async () => {
  const fx = createGitFixture();
  try {
    const deps = realDeps(fx);
    const worker = createWorker(deps);
    const a = deps.store.create({ prompt: '[[fake:junk]]', branch: 'main' });
    worker.enqueue(a.id);
    await worker.onIdle();
    const aRef = wipRef(fx, a.chain_id);
    assert.ok(aRef);
    const x = deps.store.create({ prompt: 'never runs', branch: 'main' });
    deps.store.transition(x.id, 'cancelled', {});
    const b = deps.store.create({ prompt: 'hi', branch: 'main' });
    worker.enqueue(b.id);
    await worker.onIdle();
    assert.doesNotMatch(deps.store.toPublic(b).logs_tail, /saved work of/);
    assert.equal(wipRef(fx, x.chain_id), null);
    assert.equal(wipRef(fx, a.chain_id), aRef);
  } finally { fx.cleanup(); }
});

test('AC3: the last job is found in a store re-hydrated from persisted snapshots (after a restart)', async () => {
  const fx = createGitFixture();
  try {
    const deps = realDeps(fx);
    const worker1 = createWorker({ ...deps, autoCommitWip: false });
    const j1 = deps.store.create({ prompt: '[[fake:junk]]', branch: 'main' });
    worker1.enqueue(j1.id);
    await worker1.onIdle();
    const store2 = createJobStore();
    store2.hydrate([deps.store.snapshot(j1)]);
    const deps2 = { ...deps, store: store2 };
    const worker2 = createWorker(deps2);
    const j2 = store2.create({ prompt: 'hi', branch: 'main' });
    worker2.enqueue(j2.id);
    await worker2.onIdle();
    assert.match(store2.toPublic(j2).logs_tail, new RegExp(`saved work of ${j1.id} to cloud-agent/${j1.chain_id}`));
    assert.ok(wipRef(fx, j1.chain_id));
  } finally { fx.cleanup(); }
});

// ---- per-project run limits (interactive-long-running-jobs 004 AC3) ----------------------------------------------

test('004 AC3: per-project limits reach the runner for new and resume runs; null falls back; a change applies to later runs only', async () => {
  const store = createJobStore();
  const calls = [];
  const cfg = { enabled: true, jobTimeoutSeconds: 7200, idleTimeoutSeconds: 0, maxTurns: 0 };
  const entries = new Map([
    ['p', { config: cfg, workspaceDir: '/ws', gitSync: { sync: async () => ({ commit: 'c' }) } }],
    ['q', { config: { enabled: true, jobTimeoutSeconds: null, idleTimeoutSeconds: null, maxTurns: null }, workspaceDir: '/ws', gitSync: { sync: async () => ({ commit: 'c' }) } }],
  ]);
  const worker = createWorker({
    store, repos: entries, logger: silent,
    claudeRunner: { run: async (a) => { calls.push({ prompt: a.prompt, timeoutMs: a.timeoutMs, idleTimeoutMs: a.idleTimeoutMs, maxTurns: a.maxTurns }); return okOutcome(); } },
  });
  const run = async (repoId, prompt, extra = {}) => {
    const j = store.create({ prompt, branch: 'main', repoId, ...extra });
    worker.enqueue(j.id);
    await worker.onIdle();
    return j;
  };
  const first = await run('p', 'new');
  await run('p', 'resume', { sessionId: first.session_id, resumeOf: first.id });
  await run('q', 'global');
  entries.set('p', { ...entries.get('p'), config: { ...cfg, jobTimeoutSeconds: 60, idleTimeoutSeconds: null, maxTurns: 3 } });
  await run('p', 'after-edit');
  assert.deepEqual(calls, [
    { prompt: 'new', timeoutMs: 7_200_000, idleTimeoutMs: 0, maxTurns: 0 },
    { prompt: 'resume', timeoutMs: 7_200_000, idleTimeoutMs: 0, maxTurns: 0 },
    { prompt: 'global', timeoutMs: undefined, idleTimeoutMs: undefined, maxTurns: undefined },
    { prompt: 'after-edit', timeoutMs: 60_000, idleTimeoutMs: undefined, maxTurns: 3 },
  ]);
});

test('004 AC3: a chain run (interjected message) re-reads the repo, so it gets the limits as edited in between', async () => {
  const stub = stubChainRunner();
  const limits = [];
  const runner = { run: (a) => { limits.push({ timeoutMs: a.timeoutMs, maxTurns: a.maxTurns }); return stub.runner.run(a); } };
  const cfg = { enabled: true, jobTimeoutSeconds: 7200, idleTimeoutSeconds: null, maxTurns: 10 };
  const repos = new Map([['p', { config: cfg, workspaceDir: '/ws', gitSync: { sync: async () => ({ commit: 'c' }), checkWorkspace: async () => {} } }]]);
  const { worker, store } = messageSetup(runner, { repos });
  const job = await startedJob(store, worker, 'long task', 'p');
  repos.set('p', { ...repos.get('p'), config: { ...cfg, jobTimeoutSeconds: 90, maxTurns: 4 } });
  const res = worker.interject(job.id, 'use tabs', 'ops');
  assert.equal(res.ok, true);
  await res.next;
  await waitFor(() => limits.length === 2);
  assert.deepEqual(limits, [{ timeoutMs: 7_200_000, maxTurns: 10 }, { timeoutMs: 90_000, maxTurns: 4 }]);
  worker.shutdown?.();
});

test('task 013 AC2: the last progress event is stored on the job and returned by toPublic', async () => {
  const store = createJobStore();
  const gate = deferred();
  const snap = (turns) => ({ elapsed_ms: 30_000 * turns, turns, input_tokens: 10, output_tokens: 5, last_tool: 'Bash', silent_ms: 1200 });
  const deps = {
    store,
    gitSync: { sync: async () => ({ commit: 'abc1234' }) },
    claudeRunner: {
      run: async ({ onEvent }) => {
        onEvent('progress', snap(1));
        onEvent('progress', snap(2));
        await gate.promise;
        return okOutcome();
      },
    },
    workspaceDir: '/ws',
    logger: silent,
  };
  const worker = createWorker(deps);
  const job = store.create({ prompt: 'p', branch: 'dev' });
  assert.equal(store.toPublic(job).progress, null);
  worker.enqueue(job.id);
  await tick(); await tick(); await tick();
  assert.equal(job.status, 'running');
  assert.deepEqual(store.toPublic(job).progress, snap(2)); // a page opened mid-run sees it at once
  assert.equal(store.snapshot(job).progress.turns, 2);
  gate.resolve();
  await worker.onIdle();
  assert.deepEqual(store.toPublic(job).progress, snap(2));
  const restored = createJobStore();
  restored.hydrate([JSON.parse(JSON.stringify(store.snapshot(job)))]);
  assert.deepEqual(restored.toPublic(restored.get(job.id)).progress, snap(2));
});


// ---- task 025: long-job lane -------------------------------------------------------------------------------

/** Like multiRepoDeps, with a fake clock shared by the store and the worker and the lane settings. */
function laneDeps(repoIds, { maxConcurrent = 3, longJobSlots = 1, longJobAfterSeconds = 900, autoContinueOnMaxTurns = 0, script } = {}) {
  let clock = Date.parse('2026-01-01T00:00:00Z');
  const now = () => clock;
  const store = createJobStore({ now: () => new Date(clock) });
  const gates = new Map();
  const started = [];
  const repos = new Map(repoIds.map((id) => [id, { config: { enabled: true }, gitSync: { sync: async () => ({ commit: id }) }, workspaceDir: `/ws/${id}` }]));
  const claudeRunner = {
    run: ({ prompt, signal, onHandle, onEvent }) => {
      started.push(prompt);
      if (script) return script(started.length);
      const d = deferred();
      gates.set(prompt, d);
      onHandle?.({ interrupt: () => { d.resolve(interruptedOut()); return true; } });
      onEvent?.('init', { session_id: `sess-${started.length}` });
      signal?.addEventListener('abort', () => d.resolve({ outcome: 'failed', result: null, error: 'aborted', meta: null }));
      return d.promise;
    },
  };
  const worker = createWorker({ store, repos, claudeRunner, maxConcurrent, longJobSlots, longJobAfterSeconds, autoContinueOnMaxTurns, now, logger: silent });
  const submit = (repoId, prompt, { long = false } = {}) => { const j = store.create({ prompt, branch: 'main', repoId, long }); worker.enqueue(j.id); return j; };
  const release = (prompt) => gates.get(prompt).resolve(okOutcome(prompt));
  const settle = async () => { for (let i = 0; i < 8; i++) await tick(); };
  const advance = (ms) => { clock += ms; };
  const longOf = (id) => worker.stats().running.find((r) => r.jobId === id)?.long;
  return { store, worker, submit, release, settle, advance, started, longOf };
}

test('task 025 AC3: a queued long job waits in the full lane while a later short job of another project starts', async () => {
  const m = laneDeps(['a', 'b', 'c'], { maxConcurrent: 3, longJobSlots: 1 });
  const A = m.submit('a', 'A', { long: true });
  await m.settle();
  const C = m.submit('c', 'C', { long: true });
  const B = m.submit('b', 'B');
  await m.settle();
  assert.deepEqual([A.status, B.status, C.status], ['running', 'running', 'queued']);
  assert.deepEqual(m.worker.stats().running.map((r) => [r.jobId, r.long]), [[A.id, true], [B.id, false]]);
  assert.equal(m.worker.stats().longSlots, 1);
  m.release('A');
  await m.settle();
  assert.equal(C.status, 'running'); // lane free again, FIFO place kept
  m.release('B'); m.release('C');
  await m.worker.onIdle();
});

test('task 025 AC4: a chain run of a long root is long; run_index > 1 alone is not (AC6: the short answer-resume starts at once)', async () => {
  const m = laneDeps(['a', 'b', 'c'], { maxConcurrent: 3, longJobSlots: 1 });
  const A = m.submit('a', 'A', { long: true });
  const Broot = m.submit('b', 'B1');
  await m.settle();
  m.release('B1');
  await m.settle();
  assert.equal(Broot.status, 'succeeded');
  // a short chain's resume: not long, so it runs although A fills the lane
  const bRun = createChainRun(m.store, Broot, { prompt: 'B2', reason: 'answer', actor: 'ops' }).next;
  m.worker.enqueue(bRun.id);
  await m.settle();
  assert.equal(bRun.run_index, 2);
  assert.equal(bRun.status, 'running');
  assert.equal(m.longOf(bRun.id), false);
  // a long root's chain run is long and waits while A holds the lane
  m.release('A');
  await m.settle();
  const L = m.submit('c', 'L1', { long: true });
  await m.settle();
  m.release('L1');
  await m.settle();
  const A2 = m.submit('a', 'A2', { long: true });
  await m.settle();
  const lRun = createChainRun(m.store, L, { prompt: 'L2', reason: 'answer', actor: 'ops' }).next;
  assert.equal(lRun.long, true);
  m.worker.enqueue(lRun.id);
  await m.settle();
  assert.equal(A2.status, 'running');
  assert.equal(lRun.status, 'queued');
  m.release('A2'); m.release('B2');
  await m.settle();
  assert.equal(lRun.status, 'running');
  m.release('L2');
  await m.worker.onIdle();
});

test('task 025 AC4: a chain whose summed run time passes LONG_JOB_AFTER_SECONDS becomes long', async () => {
  const m = laneDeps(['a', 'b'], { maxConcurrent: 3, longJobSlots: 1, longJobAfterSeconds: 900 });
  const A = m.submit('a', 'A', { long: true });
  const B1 = m.submit('b', 'B1');
  await m.settle();
  m.advance(10 * 60_000);
  m.release('B1');
  await m.settle();
  // 10 min used: still short
  const b2 = createChainRun(m.store, B1, { prompt: 'B2', reason: 'answer', actor: 'ops' }).next;
  m.worker.enqueue(b2.id);
  await m.settle();
  assert.equal(b2.status, 'running');
  assert.equal(m.longOf(b2.id), false);
  m.advance(6 * 60_000); // 16 min summed (10 finished + 6 current): counted as long from now on
  assert.equal(m.worker.stats().running.find((r) => r.jobId === b2.id).long, true);
  m.release('B2');
  await m.settle();
  // a third run starts with 16 min behind it: long, waits while A holds the lane
  const b3 = createChainRun(m.store, b2, { prompt: 'B3', reason: 'answer', actor: 'ops' }).next;
  m.worker.enqueue(b3.id);
  await m.settle();
  assert.equal(b3.status, 'queued');
  m.release('A');
  await m.settle();
  assert.equal(b3.status, 'running');
  m.release('B3');
  await m.worker.onIdle();
});

test('task 025 AC4: running jobs are never preempted; the lane only holds queued long jobs back', async () => {
  const m = laneDeps(['a', 'b', 'c', 'd'], { maxConcurrent: 3, longJobSlots: 1, longJobAfterSeconds: 900 });
  const A = m.submit('a', 'A');
  const B = m.submit('b', 'B');
  await m.settle();
  m.advance(16 * 60_000); // both short jobs cross the threshold: 2 long running with 1 slot
  const L = m.submit('c', 'L', { long: true });
  const S = m.submit('d', 'S');
  await m.settle();
  assert.deepEqual([A.status, B.status], ['running', 'running']); // not stopped
  assert.equal(L.status, 'queued'); // the lane is over its cap
  assert.equal(S.status, 'running'); // a short job still starts in the free slot
  m.release('A');
  await m.settle();
  assert.equal(L.status, 'queued'); // 1 long job still runs: not below the cap
  m.release('B');
  await m.settle();
  assert.equal(L.status, 'running');
  m.release('S'); m.release('L');
  await m.worker.onIdle();
});

test('task 025 AC4: an interrupt (message) handoff keeps its slot and is not refused by a full lane', async () => {
  const m = laneDeps(['a', 'b'], { maxConcurrent: 2, longJobSlots: 1 });
  const A = m.submit('a', 'A', { long: true });
  await m.settle();
  const B = m.submit('b', 'B', { long: true }); // queued: the lane is full
  await m.settle();
  assert.equal(B.status, 'queued');
  const res = m.worker.interject(A.id, 'msg', 'ops');
  assert.equal(res.ok, true);
  const nextId = await res.next;
  await m.settle();
  const next = m.store.get(nextId);
  assert.deepEqual([next.continue_reason, next.long, next.status], ['message', true, 'running']);
  assert.equal(B.status, 'queued');
});

test('task 025 AC4: an auto-continue handoff keeps its slot and is not refused by a full lane', async () => {
  const m = laneDeps(['a'], { maxConcurrent: 1, longJobSlots: 1, autoContinueOnMaxTurns: 1, script: (n) => Promise.resolve(n === 1 ? maxTurnsOutcome() : okOutcome('finished')) });
  const A = m.submit('a', 'A', { long: true });
  await m.worker.onIdle();
  const [a1, a2] = m.store.chain(A.id);
  assert.equal(a1.status, 'failed');
  assert.deepEqual([a2.status, a2.continue_reason, a2.long], ['succeeded', 'auto_continue', true]);
});

// ---- task 026: drift warning before a resume run ----
async function driftSetup({ inPlace = false, resume = true, drift }, fn) {
  const store = createJobStore();
  const calls = [];
  const gitSync = {
    ...(inPlace ? { inPlace: true, checkFolder: () => '/ws', dirtyCount: async () => 0 } : { checkWorkspace: async () => {} }),
    sync: async () => ({ commit: 'abc1234' }),
    checkDrift: async (...a) => { calls.push(a.slice(0, 2)); return drift; },
  };
  const worker = createWorker({ store, repos: new Map([['p', { gitSync, workspaceDir: '/ws' }]]), logger: silent, claudeRunner: { run: async () => okOutcome() } });
  const root = store.create({ prompt: 'task', branch: 'dev', repoId: 'p' });
  store.update(root.id, { commit: 'abc1234' });
  const job = resume ? store.create({ prompt: 'go on', branch: 'dev', repoId: 'p', sessionId: root.session_id, resumeOf: root.id, chainOf: root, continueReason: 'answer' }) : root;
  if (resume) { worker.enqueue(root.id); await worker.onIdle(); }
  const first = calls.length;
  if (resume) worker.enqueue(job.id); else worker.enqueue(job.id);
  await worker.onIdle();
  await fn({ store, job, calls: calls.slice(resume ? first : 0), all: calls });
}

test('task 026 AC1/AC3: a clone resume run checks drift against the chain root commit and emits a drift warning event', async () => {
  await driftSetup({ drift: { moved: true, from: 'abc1234', to: 'def5678', commits: 3 } }, ({ store, job, calls }) => {
    assert.deepEqual(calls, [['dev', 'abc1234']]);
    const [w] = store.readEvents(job.id).events.filter((e) => e.type === 'warning');
    assert.deepEqual([w.data.kind, w.data.from, w.data.to, w.data.commits], ['drift', 'abc1234', 'def5678', 3]);
    assert.equal(job.status, 'succeeded');
  });
});

test('task 026 AC3: no warning event when the branch did not move or the check failed; the resume still runs', async () => {
  for (const drift of [{ moved: false }, { moved: false, error: 'boom' }]) {
    await driftSetup({ drift }, ({ store, job }) => {
      assert.equal(store.readEvents(job.id).events.filter((e) => e.type === 'warning').length, 0);
      assert.equal(job.status, 'succeeded');
    });
  }
});

test('task 026 AC3: in-place resume runs and new (non-resume) runs do no drift check', async () => {
  await driftSetup({ inPlace: true, drift: { moved: true } }, ({ job, all }) => { assert.equal(job.status, 'succeeded'); assert.deepEqual(all, []); });
  await driftSetup({ resume: false, drift: { moved: true } }, ({ job, all }) => { assert.equal(job.status, 'succeeded'); assert.deepEqual(all, []); });
});

// ---- stream input mode (interactive-long-running-jobs task 027 AC2, AC3) ----

/** Like stubChainRunner, but the handle has write()/end() like a stream-mode run; `closed` makes write() say false (stdin ended). */
function stubStreamRunner() {
  const calls = [];
  const runner = {
    run: async ({ prompt, onEvent, onHandle, resumeSessionId }) => {
      const d = deferred();
      const call = { prompt, resumeSessionId, end: (o) => d.resolve(o), interrupts: 0, lines: [], closed: false };
      calls.push(call);
      onHandle({
        interrupt: () => { call.interrupts++; d.resolve(interruptedOut()); return true; },
        write: (l) => { if (call.closed) return false; call.lines.push(l); return true; },
        end: () => { call.closed = true; },
      });
      onEvent('init', { session_id: 'sess-1' });
      return d.promise;
    },
  };
  return { runner, calls };
}

test('task 027 AC2: interject on a running stream job writes a user line, emits user_message + message.delivered, no new run, job stays running', async () => {
  const stub = stubStreamRunner();
  const { db, store, worker, events, transitions } = messageSetup(stub.runner);
  try {
    const job = await startedJob(store, worker);
    const res = worker.interject(job.id, 'use tabs', 'ops');
    assert.equal(res.ok, true);
    assert.equal(res.via, 'stream');
    assert.equal(await res.next, null);
    assert.equal(job.status, 'running');
    assert.equal(stub.calls.length, 1);
    assert.equal(stub.calls[0].interrupts, 0);
    assert.deepEqual(JSON.parse(stub.calls[0].lines[0]), { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Message from ops:\nuse tabs' }] } });
    assert.deepEqual(eventsOf(store, job.id, 'user_message').map((e) => [e.data.actor, e.data.text]), [['ops', 'use tabs']]);
    assert.deepEqual(events.map((e) => [e.type, e.data]), [['message.delivered', { job_id: job.id, next_job_id: null, delivered_via: 'stream' }]]);
    assert.equal(job.pending_message ?? null, null);
    stub.calls[0].end(sessionOk());
    await worker.onIdle();
    assert.equal(job.status, 'succeeded');
    assert.equal(job.continued_by ?? null, null);
    assert.ok(!transitions.some((t) => t.id !== job.id));
  } finally { closeDb(db); }
});

test('task 027 AC3: stdin already closed (result line seen) -> the interrupt/resume path takes the message (continue_reason message)', async () => {
  const stub = stubStreamRunner();
  const { db, store, worker } = messageSetup(stub.runner);
  try {
    const job = await startedJob(store, worker);
    stub.calls[0].closed = true;
    const res = worker.interject(job.id, 'late news', 'ops');
    assert.equal(res.via, 'interrupt');
    const nextId = await res.next;
    assert.equal(stub.calls[0].lines.length, 0);
    assert.equal(stub.calls[0].interrupts, 1);
    assert.equal(store.get(nextId).continue_reason, 'message');
    assert.match(store.get(nextId).prompt, /Message from ops while you were working:\nlate news/);
    await waitFor(() => stub.calls.length === 2);
    stub.calls[1].end(sessionOk());
    await worker.onIdle();
  } finally { closeDb(db); }
});
