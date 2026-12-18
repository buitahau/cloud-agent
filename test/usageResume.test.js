// Covers: task 023 (interactive-long-running-jobs) src/usageResume.js and the worker's usage-limit request (AC1-AC4, feature AC26).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createUsageResume, STARTUP_FIRE_MS, USAGE_RESUME_PROMPT } from '../src/usageResume.js';
import { createWorker } from '../src/worker.js';
import { createJobStore } from '../src/jobStore.js';
import { createRequestStore } from '../src/requestStore.js';
import { createClaudeRunner } from '../src/claudeRunner.js';
import { answerRequest } from '../src/jobs.js';
import { openDb, closeDb } from '../src/db.js';
import { migrate } from '../src/db/migrations.js';
import { FAKE_CLAUDE } from '../test-support/gitFixture.js';

const silent = { info() {}, warn() {}, error() {} };
const NOW = Date.parse('2026-12-18T10:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();

/** A manual clock and timers: nothing real is waited for. */
function fakeClock(start = NOW) {
  const c = { t: start, timers: [] };
  c.now = () => c.t;
  c.setTimeout = (fn, ms) => { const timer = { fn, at: c.t + ms, ms, cleared: false }; c.timers.push(timer); return timer; };
  c.clearTimeout = (timer) => { timer.cleared = true; };
  c.live = () => c.timers.filter((x) => !x.cleared && !x.fired);
  c.advance = (ms) => {
    c.t += ms;
    for (const timer of c.timers.filter((x) => !x.cleared && !x.fired && x.at <= c.t)) { timer.fired = true; timer.fn(); }
  };
  return c;
}

/** A stub request store holding plain rows. */
function stubRequests(rows) {
  const map = new Map(rows.map((r) => [r.id, { code: `#${r.id}`, repo_id: 'p', detail: 'usage_limit', state: 'open', ...r }]));
  return { map, get: (id) => map.get(id) ?? null, listOpenResumable: () => [...map.values()].filter((r) => r.state === 'open' && r.resume_after),
    clearResumeAfter: (id) => { map.get(id).resume_after = null; } };
}

function resumer(rows, over = {}) {
  const clock = fakeClock();
  const requests = stubRequests(rows);
  const calls = [];
  const refused = [];
  const u = createUsageResume({
    requests, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, logger: silent,
    answer: (input) => { calls.push(input); return over.answer ? over.answer(input) : { ok: true }; },
    onRefused: (r, e) => refused.push([r.id, e]),
  });
  return { u, clock, requests, calls, refused };
}

test('AC2: at resume_after an open request is answered as system with "Continue where you stopped." (job.auto_resume)', () => {
  const { u, clock, calls } = resumer([{ id: 1, resume_after: iso(NOW + 60_000) }]);
  assert.equal(u.arm({ id: 1, state: 'open', detail: 'usage_limit', resume_after: iso(NOW + 60_000) }), true);
  clock.advance(59_999);
  assert.equal(calls.length, 0);
  clock.advance(1);
  assert.deepEqual(calls, [{ id: 1, body: { text: USAGE_RESUME_PROMPT }, actor: 'system', action: 'job.auto_resume' }]);
  assert.equal(USAGE_RESUME_PROMPT, 'Continue where you stopped.');
});

test('AC2: a request answered, abandoned or superseded before the time is left alone', () => {
  for (const state of ['answered', 'abandoned', 'superseded']) {
    const { u, clock, requests, calls } = resumer([{ id: 1, resume_after: iso(NOW + 1000) }]);
    u.arm(requests.get(1));
    requests.map.get(1).state = state;
    clock.advance(1000);
    assert.equal(calls.length, 0, state);
  }
});

test('AC2: cancel(id) stops the timer; a request with another detail or no time is not armed', () => {
  const { u, clock, requests, calls } = resumer([
    { id: 1, resume_after: iso(NOW + 1000) },
    { id: 2, resume_after: iso(NOW + 1000), detail: 'interrupted' },
    { id: 3, resume_after: null },
  ]);
  assert.deepEqual([u.arm(requests.get(1)), u.arm(requests.get(2)), u.arm(requests.get(3))], [true, false, false]);
  assert.equal(u.cancel(1), true);
  assert.equal(u.cancel(1), false);
  clock.advance(5000);
  assert.equal(calls.length, 0);
});

test('AC3: at most one timer per request, however often it is armed', () => {
  const { u, clock, requests, calls } = resumer([{ id: 1, resume_after: iso(NOW + 1000) }]);
  u.arm(requests.get(1)); u.arm(requests.get(1)); u.arm(requests.get(1));
  assert.equal(clock.live().length, 1);
  assert.deepEqual(u.pending(), [1]);
  clock.advance(1000);
  assert.equal(calls.length, 1);
});

test('AC3: armAll re-arms open requests at startup; a time in the past fires within 10 s', () => {
  const { u, clock, calls } = resumer([
    { id: 1, resume_after: iso(NOW - 3_600_000) },
    { id: 2, resume_after: iso(NOW + 600_000) },
    { id: 3, resume_after: iso(NOW + 1000), state: 'answered' },
  ]);
  assert.equal(u.armAll(), 2);
  assert.equal(clock.live().length, 2);
  assert.ok(STARTUP_FIRE_MS <= 10_000);
  clock.advance(10_000);
  assert.deepEqual(calls.map((c) => c.id), [1]);
  clock.advance(600_000);
  assert.deepEqual(calls.map((c) => c.id), [1, 2]);
});

test('edge: a refused answer (project disabled) leaves the request open, is reported, and does not throw', () => {
  const { u, clock, requests, refused } = resumer([{ id: 1, resume_after: iso(NOW + 1000) }], {
    answer: () => ({ ok: false, status: 409, body: { error: 'project is disabled', fallback: 'fresh-run' } }),
  });
  u.arm(requests.get(1));
  clock.advance(1000);
  assert.deepEqual(refused, [[1, 'project is disabled']]);
  assert.equal(requests.get(1).state, 'open');
  assert.equal(requests.get(1).resume_after, null); // no stale time; a restart does not fire it again
  assert.equal(u.armAll(), 0);
});

test('edge: an answer that throws is logged, not raised; losing a race to a human is silent', () => {
  const a = resumer([{ id: 1, resume_after: iso(NOW + 1000) }], { answer: () => { throw new Error('boom'); } });
  a.u.arm(a.requests.get(1));
  assert.doesNotThrow(() => a.clock.advance(1000));
  const b = resumer([{ id: 1, resume_after: iso(NOW + 1000) }], { answer: () => ({ ok: false, status: 409, body: { error: 'already answered or abandoned' } }) });
  b.u.arm(b.requests.get(1));
  b.clock.advance(1000);
  assert.deepEqual(b.refused, []);
});

// ---- the worker opens the request; the timer answers it (real store, request store, answerRequest) ----

const usageOutcome = (resetsAt = null) => ({
  outcome: 'failed', result: 'Claude usage limit reached.', error: 'claude reported an error (success): Claude usage limit reached.',
  meta: { session_id: 's', total_cost_usd: 0, num_turns: 1, duration_ms: 1, subtype: 'success', is_error: true, usage_limit: { resets_at: resetsAt } },
});
const okOutcome = () => ({ outcome: 'succeeded', result: 'done', error: null, meta: { session_id: 's', total_cost_usd: 0, num_turns: 1, duration_ms: 1, subtype: 'success', is_error: false } });

/** Worker + request store (timers armed from request.opened, cancelled on request.closed) + answerRequest, on a manual clock. */
async function wired({ script, max = 5, retry = 60, runner }, fn) {
  const db = openDb(':memory:');
  migrate(db);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ul-'));
  try {
    const clock = fakeClock();
    const audits = [];
    let usage;
    const requests = createRequestStore({
      db, insertAudit: (e) => audits.push(e),
      onEvent: (repoId, type, data) => {
        if (type === 'request.opened' && data.detail === 'usage_limit') usage.arm(requests.get(data.request_id));
        else if (type === 'request.closed') usage.cancel(data.request_id);
      },
    });
    const store = createJobStore();
    const prompts = [];
    const repo = { gitSync: { sync: async () => ({ commit: 'c' }) }, workspaceDir: dir, config: { enabled: true, defaultBranch: 'main' } };
    const repos = new Map([['p', repo]]);
    const claudeRunner = runner ?? { run: (a) => { prompts.push(a.prompt); return script(prompts.length, a); } };
    const worker = createWorker({
      store, requests, claudeRunner, logger: silent, repos, usageLimitMaxAutoResumes: max, usageLimitRetryMinutes: retry, now: clock.now,
    });
    const answer = (input) => answerRequest({ store, worker, requests, repos: { get: (id) => (repos.get(id) ? { config: repo.config, workspaceDir: dir } : null) }, logger: silent }, input);
    usage = createUsageResume({ requests, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, logger: silent, answer });
    const submit = (prompt) => { const j = store.create({ prompt, branch: 'main', repoId: 'p' }); worker.enqueue(j.id); return j; };
    await fn({ store, requests, worker, usage, clock, audits, prompts, submit, dir, answer });
  } finally { closeDb(db); fs.rmSync(dir, { recursive: true, force: true }); }
}

test('AC1: a usage-limit stop ends failed with "resumes at <ISO>" and an open advisory request with resume_after = the reset time', async () => {
  const reset = iso(NOW + 2 * 3_600_000);
  await wired({ script: () => Promise.resolve(usageOutcome(reset)) }, async ({ store, requests, worker, submit }) => {
    const job = submit('long task');
    await worker.onIdle();
    const j = store.get(job.id);
    assert.equal(j.status, 'failed');
    assert.equal(j.error, `Usage limit reached; resumes at ${reset}`);
    const r = requests.getByJob(job.id);
    assert.deepEqual([r.state, r.reason, r.detail, r.resume_after, r.blocking], ['open', 'failed', 'usage_limit', reset, false]);
  });
});

test('AC1: no reset time (or one already past) gives now + USAGE_LIMIT_RETRY_MINUTES; the default is 60', async () => {
  for (const [resets, retry, minutes] of [[null, 60, 60], [iso(NOW - 1000), 60, 60], [null, 15, 15]]) {
    await wired({ retry, script: () => Promise.resolve(usageOutcome(resets)) }, async ({ store, requests, worker, submit }) => {
      const job = submit('t');
      await worker.onIdle();
      assert.equal(requests.getByJob(job.id).resume_after, iso(NOW + minutes * 60_000));
      assert.equal(store.get(job.id).error, `Usage limit reached; resumes at ${iso(NOW + minutes * 60_000)}`);
    });
  }
});

test('AC1: a failure that is not a usage limit opens the plain failed request (no detail, no resume_after)', async () => {
  const plain = { ...usageOutcome(), meta: { ...usageOutcome().meta, usage_limit: undefined } };
  await wired({ script: () => Promise.resolve(plain) }, async ({ requests, worker, submit, store }) => {
    const job = submit('t');
    await worker.onIdle();
    const r = requests.getByJob(job.id);
    assert.deepEqual([r.reason, r.detail, r.resume_after], ['failed', null, null]);
    assert.equal(store.get(job.id).error, plain.error);
  });
});

test('AC2: at resume_after the timer answers the request; a chain run with continue_reason usage_limit continues the session, audited job.auto_resume', async () => {
  const reset = iso(NOW + 600_000);
  await wired({ script: (n) => Promise.resolve(n === 1 ? usageOutcome(reset) : okOutcome()) }, async ({ store, requests, worker, clock, audits, prompts, submit }) => {
    const root = submit('long task');
    await worker.onIdle();
    assert.equal(prompts.length, 1);
    clock.advance(600_000);
    await worker.onIdle();
    assert.deepEqual(prompts, ['long task', 'Continue where you stopped.']);
    const [a, b] = store.chain(root.id);
    assert.deepEqual([b.continue_reason, b.resume_of, b.session_id, b.status, b.actor], ['usage_limit', a.id, a.session_id, 'succeeded', 'system']);
    assert.equal(a.continued_by, b.id);
    const r = requests.getByJob(root.id);
    assert.deepEqual([r.state, r.answered_by, r.answer_job_id], ['answered', 'system', b.id]);
    const audit = audits.find((e) => e.action === 'job.auto_resume');
    assert.deepEqual([audit.actor, audit.repoId, audit.details.request, audit.details.job], ['system', 'p', r.id, b.id]);
    assert.equal(audits.some((e) => e.action === 'job.resume'), false);
  });
});

test('AC2/AC5: answering by hand first (Resume now) cancels the timer: no second run at the reset time', async () => {
  await wired({ script: (n) => Promise.resolve(n === 1 ? usageOutcome(iso(NOW + 600_000)) : okOutcome()) }, async ({ store, requests, worker, usage, clock, prompts, submit, answer }) => {
    const root = submit('long task');
    await worker.onIdle();
    const id = requests.getByJob(root.id).id;
    assert.deepEqual(usage.pending(), [id]);
    const out = answer({ id, body: { text: 'Continue where you stopped.' }, actor: 'admin' });
    assert.equal(out.ok, true);
    assert.equal(store.chain(root.id)[1].continue_reason, 'usage_limit');
    assert.deepEqual(usage.pending(), []);
    await worker.onIdle();
    clock.advance(3_600_000);
    await worker.onIdle();
    assert.equal(prompts.length, 2);
    assert.equal(store.chain(root.id).length, 2);
  });
});

test('AC4: after USAGE_LIMIT_MAX_AUTO_RESUMES usage-limit resumes in one chain the next stop opens the request without a timer', async () => {
  await wired({ max: 2, script: () => Promise.resolve(usageOutcome()) }, async ({ store, requests, worker, usage, clock, prompts, submit }) => {
    const root = submit('long task');
    await worker.onIdle();
    for (let i = 0; i < 2; i++) {
      clock.advance(60 * 60_000);
      await worker.onIdle();
    }
    assert.equal(prompts.length, 3);
    const runs = store.chain(root.id);
    assert.deepEqual(runs.map((j) => j.continue_reason), [null, 'usage_limit', 'usage_limit']);
    const last = runs.at(-1);
    const r = requests.getByJob(last.id);
    assert.deepEqual([r.state, r.detail, r.resume_after], ['open', 'usage_limit', null]);
    assert.match(store.get(last.id).error, /auto-resume limit reached/);
    assert.deepEqual(usage.pending(), []);
    clock.advance(24 * 3_600_000);
    await worker.onIdle();
    assert.equal(prompts.length, 3);
  });
});

test('AC4: a manual Resume now counts toward the cap', async () => {
  await wired({ max: 1, script: () => Promise.resolve(usageOutcome()) }, async ({ store, requests, worker, usage, submit, answer }) => {
    const root = submit('t');
    await worker.onIdle();
    const first = requests.getByJob(root.id);
    assert.equal(answer({ id: first.id, body: { text: 'go' }, actor: 'admin' }).ok, true);
    await worker.onIdle();
    const last = store.chain(root.id).at(-1);
    assert.equal(requests.getByJob(last.id).resume_after, null);
    assert.deepEqual(usage.pending(), []);
  });
});

test('AC4: USAGE_LIMIT_MAX_AUTO_RESUMES=0 never sets a timer', async () => {
  await wired({ max: 0, script: () => Promise.resolve(usageOutcome()) }, async ({ requests, worker, usage, submit }) => {
    const job = submit('t');
    await worker.onIdle();
    assert.equal(requests.getByJob(job.id).resume_after, null);
    assert.deepEqual(usage.pending(), []);
  });
});

test('feature AC26 + AC1 with the real runner: fake claude usage_limit is classified; the resume run\'s env strips the Anthropic/OAuth variables', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ul-env-'));
  const rec = path.join(dir, 'rec.jsonl');
  try {
    const reset = iso(Date.now() + 3_600_000);
    const runner = createClaudeRunner({
      claudeBin: FAKE_CLAUDE, permissionMode: 'bypassPermissions', maxTurns: 5, timeoutMs: 10_000, killGraceMs: 200,
      baseEnv: { ...process.env, FAKE_CLAUDE_RECORD: rec, ANTHROPIC_API_KEY: 'x', ANTHROPIC_AUTH_TOKEN: 'y', CLAUDE_CODE_OAUTH_TOKEN: 'z' },
    });
    await wired({ runner, max: 1 }, async ({ store, requests, worker, clock, submit }) => {
      // the manual clock is at NOW (2026-12-18), the fake reset is relative to the real clock: shift the request's time instead
      const root = submit(`[[fake:usage_limit=${reset}]]`);
      await worker.onIdle();
      const j = store.get(root.id);
      assert.deepEqual([j.status, j.claude.usage_limit], ['failed', { resets_at: reset }]);
      const r = requests.getByJob(root.id);
      assert.equal(r.detail, 'usage_limit');
      clock.advance(Date.parse(r.resume_after) - clock.now());
      await worker.onIdle();
      const entries = fs.readFileSync(rec, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(entries.length, 2);
      assert.equal(entries[1].stdin, 'Continue where you stopped.');
      assert.deepEqual(entries[1].env, { CLAUDE_CODE_OAUTH_TOKEN: null, ANTHROPIC_API_KEY: null, CLAUDECODE: null });
      assert.ok(!entries[1].envKeys.includes('ANTHROPIC_AUTH_TOKEN'));
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
test('edge: the project is disabled at resume_after: answerRequest refuses, the request stays open (nothing queued)', async () => {
  await wired({ script: () => Promise.resolve(usageOutcome(iso(NOW + 1000))) }, async ({ store, requests, worker, usage, clock, prompts, submit, answer }) => {
    const root = submit('t');
    await worker.onIdle();
    const id = requests.getByJob(root.id).id;
    const refused = [];
    const u2 = createUsageResume({
      requests, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, logger: silent,
      answer: (input) => { const out = answer(input); return out; }, onRefused: (r, e) => refused.push(e),
    });
    usage.cancel(id);
    // disable the project: the next answer is refused with 409 "project is disabled"
    const disabled = (input) => answerRequest({ store, worker, requests, repos: { get: () => ({ config: { enabled: false } }) }, logger: silent }, input);
    const u3 = createUsageResume({ requests, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, logger: silent, answer: disabled, onRefused: (r, e) => refused.push(e) });
    u3.arm(requests.get(id));
    clock.advance(1000);
    assert.deepEqual(refused, ['project is disabled']);
    assert.equal(requests.get(id).state, 'open');
    assert.equal(prompts.length, 1);
    assert.equal(u2.pending().length, 0);
  });
});
