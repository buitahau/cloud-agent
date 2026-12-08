// answerRequest (task 007 AC1-AC4): validation, the one-transaction answer + audit, and the 409 cases.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { answerRequest } from '../src/jobs.js';
import { createJobStore } from '../src/jobStore.js';
import { createRequestStore } from '../src/requestStore.js';
import { createRepoStore } from '../src/repoStore.js';
import { openDb, closeDb } from '../src/db.js';
import { migrate } from '../src/db/migrations.js';
import { createKeyRing } from '../src/secrets.js';

const silent = { info() {}, warn() {}, error() {} };

function setup(fn, { options = ['red', 'blue'], broken = {} } = {}) {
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
    const stuck = store.create({ prompt: 'pick a colour', branch: 'dev', repoId: 'web' });
    const id = requests.tx(() => requests.insert({
      repoId: 'web', jobId: stuck.id, sessionId: stuck.session_id, cwd: dir, prompt: stuck.prompt, reason: 'asked', question: 'Q?', options,
    }));
    const answer = (body, requestId = id) => answerRequest(deps, { id: requestId, body, actor: 'ops', ip: '10.0.0.1' });
    const audit = () => repoStore.listAudit({ limit: 50 }).entries;
    const resumeJobs = () => store.list().filter((j) => j.resume_of);
    fn({ dir, store, requests, queued, repos, entry, stuck, id, answer, audit, resumeJobs });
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
