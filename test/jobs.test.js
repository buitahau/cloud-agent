// answerRequest (task 007 AC1-AC4): validation, the one-transaction answer + audit, and the 409 cases.
// freshRunFromRequest (task 008 AC1-AC5).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { answerRequest, freshRunFromRequest, createChainRun, sendToJob, cancelJob } from '../src/jobs.js';
import { createJobStore } from '../src/jobStore.js';
import { createRequestStore } from '../src/requestStore.js';
import { createRepoStore } from '../src/repoStore.js';
import { openDb, closeDb } from '../src/db.js';
import { migrate } from '../src/db/migrations.js';
import { createKeyRing } from '../src/secrets.js';

const silent = { info() {}, warn() {}, error() {} };

function setup(fn, { options = ['red', 'blue'], broken = {}, reason = 'asked', question = 'Q?', prompt = 'pick a colour' } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-')));
  const db = openDb(':memory:');
  try {
    migrate(db);
    const repoStore = createRepoStore({ db, keyRing: createKeyRing(crypto.randomBytes(32)) });
    const requests = createRequestStore({ db, insertAudit: repoStore.insertAudit });
    const store = createJobStore();
    const queued = [];
    const entry = { workspaceDir: dir, config: { id: 'web', enabled: true, defaultBranch: 'main' } };
    const repos = new Map([['web', entry]]);
    const deps = { store, requests: { ...requests, ...broken }, repos, worker: { enqueue: (id) => queued.push(id) }, logger: silent };
    const stuck = store.create({ prompt, branch: 'dev', repoId: 'web' });
    store.transition(stuck.id, 'pulling'); // the asking job is finished when its request is answered
    store.transition(stuck.id, 'running');
    store.transition(stuck.id, 'succeeded');
    const id = requests.tx(() => requests.insert({
      repoId: 'web', jobId: stuck.id, sessionId: stuck.session_id, cwd: dir, prompt: stuck.prompt, reason, question, options,
    }));
    const answer = (body, requestId = id) => answerRequest(deps, { id: requestId, body, actor: 'ops', ip: '10.0.0.1' });
    const audit = () => repoStore.listAudit({ limit: 50 }).entries;
    const resumeJobs = () => store.list().filter((j) => j.resume_of);
    const fresh = (body, requestId = id) => freshRunFromRequest(deps, { id: requestId, body, actor: 'ops', ip: '10.0.0.1' });
    const freshJobs = () => store.list().filter((j) => j.fresh_run_of !== null);
    fn({ dir, store, requests, queued, repos, entry, stuck, id, answer, audit, resumeJobs, fresh, freshJobs });
  } finally {
    closeDb(db);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('answer: queues a resume job, marks the request answered and audits job.resume (AC1, AC2, AC4)', () => {
  setup(({ requests, queued, stuck, id, answer, audit }) => {
    const out = answer({ text: '  use green\n' });
    assert.equal(out.ok, true);
    const job = out.job;
    assert.deepEqual(
      [job.status, job.prompt, job.repo_id, job.branch, job.resume_of, job.request_id, job.session_id, job.actor],
      ['queued', '  use green\n', 'web', 'dev', stuck.id, id, stuck.session_id, 'ops'],
    );
    assert.ok(job.enqueue_seq > stuck.enqueue_seq);
    assert.deepEqual(queued, [job.id]);
    const r = requests.get(id);
    assert.deepEqual([r.state, r.answered_by, r.answer_job_id], ['answered', 'ops', job.id]);
    assert.deepEqual(audit().map((e) => [e.action, e.actor, e.repo_id, e.details]), [['job.resume', 'ops', 'web', { request: id, job: job.id }]]);
  });
});

test('answer: option n is the 1-based option; text is allowed up to 8 kB (AC1)', () => {
  setup(({ answer }) => { assert.equal(answer({ option: 2 }).job.prompt, 'blue'); });
  setup(({ answer }) => { assert.equal(answer({ option: 1 }).job.prompt, 'red'); });
  setup(({ answer }) => { assert.equal(answer({ option: 1, text: null }).job.prompt, 'red'); });
  setup(({ answer }) => { assert.equal(answer({ text: 'a', option: null }).job.prompt, 'a'); });
  setup(({ answer }) => { assert.equal(answer({ text: 'x'.repeat(8192) }).ok, true); });
});

test('answer: invalid input -> 400, nothing created, request stays open (AC1)', () => {
  setup(({ requests, queued, id, answer, audit, resumeJobs }) => {
    const bad = [
      undefined, {}, [], { text: '' }, { text: '  \n' }, { text: 5 }, { text: null }, { text: 'x'.repeat(8193) }, { text: 'é'.repeat(4097) },
      { option: 0 }, { option: 3 }, { option: -1 }, { option: 1.5 }, { option: '1' }, { text: 'a', option: 1 }, { text: null, option: null },
    ];
    for (const body of bad) {
      const out = answer(body);
      assert.deepEqual([out.ok, out.status], [false, 400], JSON.stringify(body)?.slice(0, 40));
    }
    assert.deepEqual([requests.get(id).state, queued, resumeJobs(), audit()], ['open', [], [], []]);
  });
  setup(({ answer }) => { assert.equal(answer({ option: 1 }).body.error, 'this request has no options'); }, { options: [] });
});

test('answer: unknown request -> 404 (AC1)', () => {
  setup(({ answer, resumeJobs }) => {
    for (const bad of [999, null]) assert.equal(answer({ text: 'a' }, bad).status, 404);
    assert.deepEqual(resumeJobs(), []);
  });
});

const notOpen = { ok: false, status: 409, body: { error: 'already answered or abandoned' } };

test('double answer: one accepted, one 409, exactly one resume job (AC2)', () => {
  setup(({ answer, queued, audit, resumeJobs }) => {
    assert.equal(answer({ option: 1 }).ok, true);
    assert.deepEqual(answer({ option: 2 }), notOpen);
    assert.deepEqual([resumeJobs().length, queued.length, audit().length], [1, 1, 1]);
  });
});

test('abandoned request -> 409 and no job (AC2)', () => {
  setup(({ requests, id, answer, resumeJobs }) => {
    requests.abandon(id, 'ops');
    assert.deepEqual(answer({ text: 'a' }), notOpen);
    assert.deepEqual(resumeJobs(), []);
  });
});

test('transaction updates 0 rows -> 409, job failed "request no longer open", never queued, no audit (AC2)', () => {
  setup(({ answer, queued, audit, resumeJobs }) => {
    assert.deepEqual(answer({ option: 1 }), notOpen);
    const [job] = resumeJobs();
    assert.deepEqual([job.status, job.error], ['failed', 'request no longer open']);
    assert.deepEqual([resumeJobs().length, queued, audit()], [1, [], []]);
  }, { broken: { markAnswered: () => false } });
});

test('audit write fails -> the answer rolls back and the job is failed (AC2)', () => {
  setup(({ requests, id, answer, queued, resumeJobs }) => {
    assert.throws(() => answer({ option: 1 }), /disk full/);
    assert.equal(requests.get(id).state, 'open');
    assert.deepEqual([resumeJobs().map((j) => j.status), queued], [['failed'], []]);
  }, { broken: { insertAudit: () => { throw new Error('disk full'); } } });
});

test('deleted or disabled project, or a different workspace -> 409 fresh-run, request stays open (AC3)', () => {
  const cases = [
    ({ repos }) => repos.delete('web'),
    ({ entry }) => { entry.config.enabled = false; },
    ({ entry, dir }) => { fs.mkdirSync(path.join(dir, 'other')); entry.workspaceDir = path.join(dir, 'other'); },
    ({ entry, dir }) => { entry.workspaceDir = path.join(dir, 'missing'); },
  ];
  for (const change of cases) {
    setup((ctx) => {
      change(ctx);
      const out = ctx.answer({ option: 1 });
      assert.deepEqual([out.ok, out.status, out.body.fallback, typeof out.body.error], [false, 409, 'fresh-run', 'string']);
      assert.deepEqual([ctx.requests.get(ctx.id).state, ctx.queued, ctx.resumeJobs(), ctx.audit()], ['open', [], [], []]);
    });
  }
});

test('a workspace reached through a symlink matches by realpath (AC3)', () => {
  setup(({ entry, dir, answer }) => {
    fs.symlinkSync(dir, path.join(dir, 'link'));
    entry.workspaceDir = path.join(dir, 'link');
    assert.equal(answer({ option: 1 }).ok, true);
  });
});

// ---- fresh run with context (task 008) ----

test('fresh run: a new non-resume job with its own session, linked to the request (AC1, AC3)', () => {
  setup(({ requests, queued, stuck, id, fresh, audit }) => {
    const { ok, job } = fresh({ text: 'use green' });
    assert.equal(ok, true);
    assert.deepEqual(
      [job.status, job.repo_id, job.branch, job.resume_of, job.fresh_run_of, job.request_id, job.actor],
      ['queued', 'web', 'dev', null, id, null, 'ops'],
    );
    assert.ok(job.session_id);
    assert.notEqual(job.session_id, stuck.session_id);
    assert.deepEqual(queued, [job.id]);
    const r = requests.get(id);
    assert.deepEqual([r.state, r.answered_by, r.answer_job_id], ['answered', 'ops', job.id]);
    assert.deepEqual(audit().map((e) => [e.action, e.actor, e.repo_id, e.details]), [['job.create', 'ops', 'web', { fresh_run_of: id, job: job.id }]]);
  });
});

test('fresh run: the prompt is original prompt, separator, question and answer or option (AC2)', () => {
  setup(({ fresh }) => {
    assert.equal(fresh({ option: 2 }).job.prompt, 'pick a colour\n\n---\n\nThe previous run stopped with: Q?\nAnswer: blue');
  });
  setup(({ fresh }) => {
    assert.match(fresh({ text: 'go on' }).job.prompt, /stopped with: timeout\nAnswer: go on$/);
  }, { reason: 'timeout', question: '' });
});

test('fresh run: original prompt clipped to 4 kB and the total to 16 kB, keeping the answer (AC2)', () => {
  const answer = 'a'.repeat(8192);
  setup(({ fresh }) => {
    const { prompt } = fresh({ text: answer }).job;
    assert.equal(prompt.split('\n\n---\n\n')[0], 'p'.repeat(4096));
    assert.equal(Buffer.byteLength(prompt), 16 * 1024);
    assert.ok(prompt.endsWith(`\nAnswer: ${answer}`));
  }, { prompt: 'p'.repeat(9000), question: 'q'.repeat(20_000) });
});

test('fresh run: invalid input -> 400 and unknown request -> 404, nothing created (AC1)', () => {
  setup(({ requests, id, fresh, freshJobs, audit }) => {
    for (const body of [undefined, {}, { text: ' ' }, { text: 'x'.repeat(8193) }, { option: 3 }, { text: 'a', option: 1 }]) {
      assert.equal(fresh(body).status, 400);
    }
    for (const bad of [999, null]) assert.equal(fresh({ text: 'a' }, bad).status, 404);
    assert.deepEqual([requests.get(id).state, freshJobs(), audit()], ['open', [], []]);
  });
});

test('fresh run twice, or after an answer: one accepted, then 409 and no second job (AC3)', () => {
  setup(({ fresh, freshJobs, queued }) => {
    assert.equal(fresh({ option: 1 }).ok, true);
    assert.deepEqual(fresh({ option: 1 }), notOpen);
    assert.deepEqual([freshJobs().length, queued.length], [1, 1]);
  });
  setup(({ answer, fresh, freshJobs }) => {
    assert.equal(answer({ option: 1 }).ok, true);
    assert.deepEqual(fresh({ option: 1 }), notOpen);
    assert.deepEqual(freshJobs(), []);
  });
});

test('fresh run on an abandoned or superseded request -> 409 and no job (AC3)', () => {
  setup(({ requests, id, fresh, freshJobs }) => {
    requests.abandon(id, 'ops');
    assert.deepEqual(fresh({ text: 'a' }), notOpen);
    assert.deepEqual(freshJobs(), []);
  });
  setup(({ requests, dir, fresh, freshJobs }) => {
    requests.tx(() => requests.insert({ repoId: 'web', jobId: 'j', sessionId: 's', cwd: dir, prompt: 'p', reason: 'asked' }));
    assert.deepEqual(fresh({ text: 'a' }), notOpen);
    assert.deepEqual(freshJobs(), []);
  });
});

test('fresh run: transaction updates 0 rows -> 409, job failed "request no longer open", no audit (AC3)', () => {
  setup(({ fresh, queued, audit, freshJobs }) => {
    assert.deepEqual(fresh({ option: 1 }), notOpen);
    assert.deepEqual(freshJobs().map((j) => [j.status, j.error]), [['failed', 'request no longer open']]);
    assert.deepEqual([queued, audit()], [[], []]);
  }, { broken: { markAnswered: () => false } });
});

test('fresh run works after the cases where resume returns 409: re-enabled project, changed workspace (AC4)', () => {
  setup(({ entry, answer, fresh, freshJobs }) => {
    entry.config.enabled = false;
    assert.equal(answer({ option: 1 }).body.fallback, 'fresh-run');
    assert.deepEqual(fresh({ option: 1 }), { ok: false, status: 409, body: { error: 'repo disabled' } });
    assert.deepEqual(freshJobs(), []);
    entry.config.enabled = true;
    assert.equal(fresh({ option: 1 }).ok, true);
  });
  setup(({ entry, dir, answer, fresh }) => {
    entry.workspaceDir = path.join(dir, 'missing');
    assert.equal(answer({ option: 1 }).status, 409);
    assert.equal(fresh({ option: 1 }).ok, true);
  });
  setup(({ repos, fresh, freshJobs }) => {
    repos.delete('web');
    assert.equal(fresh({ option: 1 }).status, 409);
    assert.deepEqual(freshJobs(), []);
  });
});

test('fresh run of an in-place project uses its default branch (AC1)', () => {
  setup(({ entry, fresh }) => {
    entry.config.sourcePath = '/srv/app';
    assert.equal(fresh({ option: 1 }).job.branch, 'main');
  });
});

test('fresh run is accepted when the answer job failed before claude started, and repoints the request (AC5)', () => {
  for (const first of ['answer', 'fresh']) {
    setup((ctx) => {
      const { store, requests, id, fresh, audit, queued } = ctx;
      const failed = ctx[first]({ option: 1 }).job;
      store.transition(failed.id, 'failed', { error: 'Service restarted while job was queued' });
      const out = fresh({ option: 2 });
      assert.equal(out.ok, true);
      assert.deepEqual([requests.get(id).state, requests.get(id).answer_job_id], ['answered', out.job.id]);
      assert.deepEqual(audit()[0].details, { fresh_run_of: id, job: out.job.id });
      assert.equal(queued.at(-1), out.job.id);
      assert.deepEqual(fresh({ option: 2 }), notOpen); // the new job is not terminal
    });
  }
});

test('fresh run -> 409 while the answer job is queued, running, succeeded, timed out or failed after claude started (AC5)', () => {
  const meta = { claude: { session_id: 's' } };
  const paths = [
    [],
    [['pulling'], ['running']],
    [['pulling'], ['running'], ['succeeded', meta]],
    [['pulling'], ['running'], ['timeout']],
    [['pulling'], ['running'], ['failed', meta]],
  ];
  for (const steps of paths) {
    setup(({ store, answer, fresh, freshJobs }) => {
      const { job } = answer({ option: 1 });
      for (const [to, patch] of steps) store.transition(job.id, to, patch);
      assert.deepEqual(fresh({ option: 1 }), notOpen);
      assert.deepEqual(freshJobs(), []);
    });
  }
});

test('fresh run retry: refused while another request blocks; a lost claim fails the job (AC5)', () => {
  setup(({ store, requests, dir, id, answer, fresh, freshJobs }) => {
    store.transition(answer({ option: 1 }).job.id, 'failed');
    const other = requests.tx(() => requests.insert({ repoId: 'web', jobId: 'j', sessionId: 's', cwd: dir, prompt: 'p', reason: 'asked' }));
    assert.deepEqual(fresh({ option: 1 }), {
      ok: false, status: 409, body: { error: `project waits for an answer to #${other}`, request: other },
    });
    assert.deepEqual([freshJobs(), requests.get(id).state], [[], 'answered']);
  });
  setup(({ store, answer, fresh, freshJobs, audit }) => {
    store.transition(answer({ option: 1 }).job.id, 'failed');
    assert.deepEqual(fresh({ option: 1 }), notOpen);
    assert.deepEqual(freshJobs().map((j) => j.error), ['request no longer open']);
    assert.deepEqual(audit().map((e) => e.action), ['job.resume']);
  }, { broken: { reanswer: () => false } });
});

// ---- run chains (task 008) -------------------------------------------------------------------------------

test('chain: a new run is a root; the answer of an asked request continues the chain with reason answer (AC1)', () => {
  setup(({ store, stuck, answer }) => {
    assert.deepEqual([stuck.chain_id, stuck.run_index, stuck.continue_reason, stuck.continued_by], [stuck.id, 1, null, null]);
    const { job } = answer({ text: 'go' });
    assert.deepEqual([job.chain_id, job.run_index, job.continue_reason, job.resume_of], [stuck.id, 2, 'answer', stuck.id]);
    assert.equal(store.get(stuck.id).continued_by, job.id);
  });
});

test('chain: a resume of a resume keeps the root chain_id; run_index comes from the previous run (AC1)', () => {
  setup(({ store, stuck, answer }) => {
    const { job: second } = answer({ text: 'go' });
    const { next: third } = createChainRun(store, second, { prompt: 'again', reason: 'answer', actor: 'ops' });
    assert.deepEqual([third.chain_id, third.run_index], [stuck.id, 3]);
  });
});

for (const reason of ['failed', 'timeout']) { // 'interrupted' joins with task 007
  test(`chain: the answer of an advisory ${reason} request continues with reason resume (AC1)`, () => {
    setup(({ stuck, answer }) => {
      const { job } = answer({ text: 'retry' });
      assert.equal(job.continue_reason, 'resume');
      assert.equal(job.run_index, 2);
      assert.equal(job.chain_id, stuck.id);
    }, { reason, question: '', options: [] });
  });
}

test('chain: continued_by is persisted on the asking job (AC1)', () => {
  const snaps = [];
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-chain-')));
  const db = openDb(':memory:');
  try {
    migrate(db);
    const repoStore = createRepoStore({ db, keyRing: createKeyRing(crypto.randomBytes(32)) });
    const requests = createRequestStore({ db, insertAudit: repoStore.insertAudit });
    const store = createJobStore({ onPersist: (s) => snaps.push(s) });
    const repos = new Map([['web', { workspaceDir: dir, config: { id: 'web', enabled: true, defaultBranch: 'main' } }]]);
    const stuck = store.create({ prompt: 'p', branch: 'dev', repoId: 'web' });
    store.transition(stuck.id, 'pulling');
    store.transition(stuck.id, 'failed', { error: 'x' });
    const id = requests.tx(() => requests.insert({ repoId: 'web', jobId: stuck.id, sessionId: stuck.session_id, cwd: dir, prompt: 'p', reason: 'asked', question: 'Q?', options: [] }));
    const out = answerRequest({ store, requests, repos, worker: { enqueue() {} }, logger: silent }, { id, body: { text: 'x' }, actor: 'ops' });
    const last = snaps.filter((x) => x.id === stuck.id).at(-1);
    assert.equal(last.continued_by, out.job.id);
    assert.equal(snaps.filter((x) => x.id === out.job.id).at(-1).chain_id, stuck.id);
  } finally {
    closeDb(db);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('chain: a second answer is refused because the request is already answered; one continued_by (AC1)', () => {
  setup(({ store, stuck, answer }) => {
    const first = answer({ text: 'go' });
    assert.equal(answer({ text: 'again' }).status, 409);
    assert.equal(store.list().filter((j) => j.resume_of === stuck.id).length, 1);
    assert.equal(store.get(stuck.id).continued_by, first.job.id);
  });
});

test('chain: markAnswered returning false fails the job, keeps the other link and lists no duplicate (AC1)', () => {
  setup(({ store, stuck, answer, requests, id, dir, repos }) => {
    const first = answer({ text: 'go' });
    // reopen the request view for the second attempt by stubbing the claim to lose
    const deps = { store, requests: { ...requests, get: (rid) => ({ ...requests.get(rid), state: 'open' }), markAnswered: () => false, tx: (f) => f() }, repos, worker: { enqueue() {} }, logger: silent };
    const out = answerRequest(deps, { id, body: { text: 'again' }, actor: 'ops' });
    assert.equal(out.status, 409);
    assert.equal(store.get(stuck.id).continued_by, first.job.id);
    assert.deepEqual(store.chain(stuck.id).map((j) => j.id), [stuck.id, first.job.id]);
  });
});

test('chain: worker.enqueue throwing rolls back its own continued_by (AC1)', () => {
  setup(({ store, stuck, requests, id, repos }) => {
    const deps = { store, requests, repos, worker: { enqueue() { throw new Error('boom'); } }, logger: silent };
    assert.throws(() => answerRequest(deps, { id, body: { text: 'go' }, actor: 'ops' }), /boom/);
    assert.equal(store.get(stuck.id).continued_by, null);
  });
});

test('chain: the answer of a request whose asking job was evicted starts the chain at the asking run (AC1)', () => {
  setup(({ dir, requests, store, answer }) => {
    const gone = requests.tx(() => requests.insert({
      repoId: 'web', jobId: 'job_gone', sessionId: 'sess-1', cwd: dir, prompt: 'p', reason: 'asked', question: 'Q?', options: [],
    }));
    const { job } = answer({ text: 'go' }, gone);
    assert.deepEqual([job.chain_id, job.run_index, job.continue_reason, job.resume_of, job.session_id], ['job_gone', 2, 'answer', 'job_gone', 'sess-1']);
    assert.equal(store.get('job_gone'), undefined);
  });
});

test('chain: a fresh run with context starts a new chain and keeps fresh_run_of (AC2)', () => {
  setup(({ store, stuck, id, fresh }) => {
    const { job } = fresh({ text: 'start over' });
    assert.deepEqual([job.chain_id, job.run_index, job.continue_reason, job.resume_of, job.fresh_run_of], [job.id, 1, null, null, id]);
    assert.notEqual(job.session_id, stuck.session_id);
    assert.equal(store.get(stuck.id).continued_by, null);
    assert.deepEqual(store.chain(job.id).map((j) => j.id), [job.id]);
  });
});

test('createChainRun: a running previous run is not touched; prevPatch is returned (AC5)', () => {
  const store = createJobStore();
  const prev = store.create({ prompt: 'p', branch: 'dev', repoId: 'web' });
  store.transition(prev.id, 'pulling');
  store.transition(prev.id, 'running');
  const { next, prevPatch } = createChainRun(store, prev, { prompt: 'more', reason: 'auto_continue', actor: 'worker', handoff: true });
  assert.deepEqual(prevPatch, { continued_by: next.id });
  assert.equal(prev.continued_by, null);
  assert.deepEqual(
    [next.chain_id, next.run_index, next.continue_reason, next.resume_of, next.session_id, next.repo_id, next.branch, next.actor, next.handoff, next.status],
    [prev.id, 2, 'auto_continue', prev.id, prev.session_id, 'web', 'dev', 'worker', true, 'queued'],
  );
  // the caller puts the patch into the final transition
  store.transition(prev.id, 'succeeded', { result: 'ok', ...prevPatch });
  assert.equal(prev.continued_by, next.id);
});

test('createChainRun: an already terminal previous run gets continued_by persisted (AC5)', () => {
  const snaps = [];
  const store = createJobStore({ onPersist: (x) => snaps.push(x) });
  const prev = store.create({ prompt: 'p', branch: 'dev', repoId: 'web' });
  store.transition(prev.id, 'pulling');
  store.transition(prev.id, 'failed', { error: 'x' });
  const { next, prevPatch } = createChainRun(store, prev, { prompt: 'm', reason: 'message', actor: 'ops' });
  assert.equal(prev.continued_by, next.id);
  assert.equal(prevPatch.continued_by, next.id);
  assert.equal(snaps.filter((x) => x.id === prev.id).at(-1).continued_by, next.id);
  assert.equal(next.handoff, undefined);
  assert.equal(snaps.filter((x) => x.id === next.id).length, 1); // persisted on create
});

test('createChainRun: an unknown reason is refused (AC5)', () => {
  const store = createJobStore();
  const prev = store.create({ prompt: 'p', branch: 'dev' });
  assert.throws(() => createChainRun(store, prev, { prompt: 'm', reason: 'bogus', actor: 'x' }), /unknown continue reason/);
});

// ---- sendToJob (interactive-long-running-jobs task 018) ----

async function messageDeps(fn, { worker, enabled = true } = {}) {
  const db = openDb(':memory:');
  try {
    migrate(db);
    const repoStore = createRepoStore({ db, keyRing: createKeyRing(crypto.randomBytes(32)) });
    const requests = createRequestStore({ db, insertAudit: repoStore.insertAudit });
    const store = createJobStore();
    const repos = new Map([['web', { workspaceDir: '/ws', config: { id: 'web', enabled, defaultBranch: 'main' } }]]);
    const calls = [];
    const w = worker ?? { interject: (id, text, actor) => { calls.push({ id, text, actor }); return { ok: true, via: 'interrupt', next: Promise.resolve('job_next') }; } };
    const deps = { store, requests, repos, worker: w, logger: silent, messageHandoffWaitMs: 50 };
    const running = () => {
      const j = store.create({ prompt: 'p', branch: 'main', repoId: 'web' });
      store.transition(j.id, 'pulling');
      store.transition(j.id, 'running');
      return j;
    };
    return await fn({ deps, store, requests, calls, running, audit: () => repoStore.listAudit({ limit: 50 }).entries });
  } finally { closeDb(db); }
}

test('task 018 AC1/AC5: sendToJob returns { id, status, delivered_via, next_job_id } and audits job.message without the text', async () => {
  await messageDeps(async ({ deps, running, calls, audit }) => {
    const job = running();
    const res = await sendToJob(deps, { id: job.id, body: { text: 'secret text 123' }, actor: 'ops', ip: '10.0.0.1' });
    assert.deepEqual(res, { ok: true, id: job.id, status: 'running', delivered_via: 'interrupt', next_job_id: 'job_next' });
    assert.deepEqual(calls, [{ id: job.id, text: 'secret text 123', actor: 'ops' }]);
    const rows = audit();
    assert.deepEqual(rows.map((e) => [e.action, e.actor, e.repo_id, e.details]), [['job.message', 'ops', 'web', { job: job.id, next_job: 'job_next', bytes: 15 }]]);
    assert.ok(!JSON.stringify(rows).includes('secret text'));
  });
});

test('task 018 AC1: next_job_id is null when the handoff has not finished within the wait (injected 0)', async () => {
  const never = { interject: () => ({ ok: true, via: 'interrupt', next: new Promise(() => {}) }) };
  await messageDeps(async ({ deps, running, audit }) => {
    const job = running();
    const res = await sendToJob({ ...deps, messageHandoffWaitMs: 0 }, { id: job.id, body: { text: 'hi' }, actor: 'ops' });
    assert.deepEqual([res.ok, res.id, res.next_job_id, res.delivered_via], [true, job.id, null, 'interrupt']);
    assert.equal(audit()[0].details.next_job, null);
  }, { worker: never });
});

test('task 018 AC6: refusals: 404, 400 (empty, blank, over 8 kB, not a string), 409 queued/pulling/terminal/disabled, nothing delivered', async () => {
  await messageDeps(async ({ deps, store, requests, calls, running, audit }) => {
    const send = (id, body) => sendToJob(deps, { id, body, actor: 'ops' });
    assert.deepEqual(await send('nope', { text: 'x' }), { ok: false, status: 404, body: { error: 'job not found' } });
    assert.equal((await sendToJob(deps, { id: running().id, repoId: 'other', body: { text: 'x' }, actor: 'ops' })).status, 404);
    const job = running();
    for (const body of [{ text: '' }, { text: '  \n' }, { text: 5 }, {}, null]) assert.equal((await send(job.id, body)).status, 400, JSON.stringify(body));
    assert.deepEqual(await send(job.id, { text: 'é'.repeat(4097) }), { ok: false, status: 400, body: { error: 'text exceeds 8192 bytes' } });
    assert.equal((await send(job.id, { text: 'a'.repeat(8192) })).ok, true); // exactly 8 kB is allowed

    const queued = store.create({ prompt: 'p', branch: 'main', repoId: 'web' });
    const notStarted = { ok: false, status: 409, body: { error: 'job has not started yet; send it when it runs or cancel it' } };
    assert.deepEqual(await send(queued.id, { text: 'x' }), notStarted);
    store.transition(queued.id, 'pulling');
    assert.deepEqual(await send(queued.id, { text: 'x' }), notStarted);

    const done = running();
    store.transition(done.id, 'succeeded');
    assert.deepEqual(await send(done.id, { text: 'x' }), { ok: false, status: 409, body: { error: 'job is not running' } });
    const asking = running();
    const rid = requests.tx(() => requests.insert({ repoId: 'web', jobId: asking.id, sessionId: asking.session_id, cwd: '/ws', prompt: 'p', reason: 'asked', question: 'Q?', options: [] }));
    store.transition(asking.id, 'succeeded');
    assert.deepEqual(await send(asking.id, { text: 'x' }), { ok: false, status: 409, body: { error: 'job is not running', request: rid } });
    assert.equal(calls.length, 1); // only the 8 kB message reached the worker
    assert.deepEqual(audit().map((e) => e.action), ['job.message']);
  });
  await messageDeps(async ({ deps, running, calls }) => {
    const res = await sendToJob(deps, { id: running().id, body: { text: 'x' }, actor: 'ops' });
    assert.deepEqual(res, { ok: false, status: 409, body: { error: 'project disabled' } });
    assert.deepEqual(calls, []);
  }, { enabled: false });
});

test('task 018 AC6: a worker refusal becomes a 409 with its reason; "claude has not started" gets the not-started text', async () => {
  const refusing = (reason) => ({ interject: () => ({ ok: false, reason }) });
  await messageDeps(async ({ deps, running }) => {
    const res = await sendToJob(deps, { id: running().id, body: { text: 'x' }, actor: 'ops' });
    assert.deepEqual(res, { ok: false, status: 409, body: { error: 'job is being cancelled' } });
  }, { worker: refusing('job is being cancelled') });
  await messageDeps(async ({ deps, running }) => {
    const res = await sendToJob(deps, { id: running().id, body: { text: 'x' }, actor: 'ops' });
    assert.equal(res.body.error, 'job has not started yet; send it when it runs or cancel it');
  }, { worker: refusing('claude has not started yet') });
});

test('task 018 AC3: a message run that has not reached claude is accepted (merged), a plain queued job is refused', async () => {
  await messageDeps(async ({ deps, store, running, calls }) => {
    const prev = running();
    const { next } = createChainRun(store, prev, { prompt: 'm', reason: 'message', actor: 'ops', handoff: true });
    const res = await sendToJob(deps, { id: next.id, body: { text: 'more' }, actor: 'ops' });
    assert.equal(res.ok, true);
    assert.deepEqual(calls.map((c) => c.id), [next.id]);
  });
});

test('task 018 AC1b: cancelJob tells that a pending message was dropped', async () => {
  await messageDeps(async ({ deps, running }) => {
    const job = running();
    job.pending_message = { actor: 'ops', texts: ['x'] };
    const out = cancelJob({ ...deps, worker: { cancel: () => 'cancelled' } }, { id: job.id, actor: 'boss' });
    assert.equal(out.dropped_pending_message, true);
    const plain = running();
    assert.equal(cancelJob({ ...deps, worker: { cancel: () => 'cancelled' } }, { id: plain.id, actor: 'boss' }).dropped_pending_message, undefined);
  });
});

test('task 027 AC2: sendToJob answers delivered_via stream with no next job and audits job.message', async () => {
  const stream = { interject: () => ({ ok: true, via: 'stream', next: Promise.resolve(null) }) };
  await messageDeps(async ({ deps, running, audit }) => {
    const job = running();
    const res = await sendToJob(deps, { id: job.id, body: { text: 'hey' }, actor: 'ops' });
    assert.deepEqual(res, { ok: true, id: job.id, status: 'running', delivered_via: 'stream', next_job_id: null });
    assert.deepEqual(audit().map((e) => [e.action, e.details]), [['job.message', { job: job.id, next_job: null, bytes: 3 }]]);
  }, { worker: stream });
});
