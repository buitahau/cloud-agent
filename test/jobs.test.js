// answerRequest (task 007 AC1-AC4): validation, the one-transaction answer + audit, and the 409 cases.
// freshRunFromRequest (task 008 AC1-AC5).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { answerRequest, freshRunFromRequest } from '../src/jobs.js';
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
