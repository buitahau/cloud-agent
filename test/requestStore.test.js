// Covers: task 005 AC2 (insert, supersede in one tx, one open per project, prompt clip) and AC4 (optimistic abandon,
// actor, audit), plus the lookups the later guards use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { openDb, closeDb } from '../src/db.js';
import { migrate } from '../src/db/migrations.js';
import { createRepoStore } from '../src/repoStore.js';
import { createKeyRing } from '../src/secrets.js';
import { createRequestStore, abandonRequest, isBlocking } from '../src/requestStore.js';

const silent = { info() {} };
const base = { repoId: 'web', jobId: 'job_1', sessionId: 's1', cwd: '/ws/web', prompt: 'do it', reason: 'asked', question: 'Q?', options: ['a', 'b'] };

function withStore(fn) {
  const db = openDb(':memory:');
  migrate(db);
  const repoStore = createRepoStore({ db, keyRing: createKeyRing(crypto.randomBytes(32)) });
  let tick = 0;
  const requests = createRequestStore({
    db, insertAudit: repoStore.insertAudit, now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString(),
  });
  const add = (over) => requests.tx(() => requests.insert({ ...base, ...over }));
  try {
    fn({ requests, repoStore, db, add });
  } finally { closeDb(db); }
}

test('insert -> get returns the open request with code, blocking flag and options', () => {
  withStore(({ requests, add }) => {
    const id = add();
    assert.deepEqual(requests.get(id), {
      id, code: `#${id}`, repo_id: 'web', job_id: 'job_1', session_id: 's1', cwd: '/ws/web', prompt: 'do it',
      reason: 'asked', blocking: true, question: 'Q?', options: ['a', 'b'], state: 'open',
      answered_by: null, answer_job_id: null,
      created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z',
      detail: null, resume_after: null, reminded_at: null, reminder_count: 0,
    });
    assert.equal(requests.get(999), null);
  });
});

test('insert stores "" for a null question and clips the prompt to 4 kB without splitting a character', () => {
  withStore(({ requests, add }) => {
    const r = requests.get(add({ reason: 'timeout', question: null, options: [], prompt: `${'x'.repeat(4095)}é tail` }));
    assert.equal(r.question, '');
    assert.deepEqual(r.options, []);
    assert.equal(r.prompt, 'x'.repeat(4095));
  });
});

test('a newer request supersedes the open one of the same project only; ids are never reused', () => {
  withStore(({ requests, db, add }) => {
    const first = add();
    const other = add({ repoId: 'api' });
    const second = add({ jobId: 'job_2' });
    assert.equal(requests.get(first).state, 'superseded');
    assert.equal(requests.get(other).state, 'open');
    assert.deepEqual(requests.listOpen().map((r) => r.id), [second, other]);
    assert.deepEqual(requests.listOpen({ repoId: 'web' }).map((r) => r.id), [second]);
    assert.deepEqual(requests.list().map((r) => r.id), [second, other, first]);
    db.prepare('DELETE FROM input_requests WHERE id = ?').run(second);
    assert.ok(add() > second);
  });
});

test('supersede and insert are one transaction: a failing insert keeps the old request open', () => {
  withStore(({ requests, add }) => {
    const first = add();
    assert.throws(() => add({ reason: 'bogus' }), /CHECK constraint failed/);
    assert.equal(requests.get(first).state, 'open');
  });
});

test('abandonRequest: only an open request; records the actor and audits request.abandon once', () => {
  withStore(({ requests, repoStore, add }) => {
    const id = add();
    const lines = [];
    assert.equal(abandonRequest(requests, id, { actor: 'ops', ip: '1.2.3.4', log: { info: (m) => lines.push(m) } }), true);
    assert.equal(requests.get(id).state, 'abandoned');
    assert.equal(requests.get(id).answered_by, 'ops');
    assert.equal(abandonRequest(requests, id, { actor: 'other', log: silent }), false);
    assert.equal(abandonRequest(requests, 999, { actor: 'other', log: silent }), false);
    assert.equal(requests.get(id).answered_by, 'ops');
    const { entries } = repoStore.listAudit();
    assert.equal(entries.length, 1);
    assert.deepEqual(
      { actor: entries[0].actor, ip: entries[0].ip, action: entries[0].action, repo_id: entries[0].repo_id, details: entries[0].details },
      { actor: 'ops', ip: '1.2.3.4', action: 'request.abandon', repo_id: 'web', details: { request: id } },
    );
    assert.deepEqual(lines, [`[audit] ops (1.2.3.4) request.abandon web {"request":${id}}`]);
  });
});

test('markAnswered is optimistic; pendingResume returns answered requests updated at or after the time', () => {
  withStore(({ requests, add }) => {
    const id = add();
    assert.equal(requests.markAnswered(id, { actor: 'ops', answerJobId: 'job_r' }), true);
    assert.equal(requests.markAnswered(id, { actor: 'x', answerJobId: 'job_x' }), false);
    assert.equal(requests.abandon(id, 'x'), false);
    const { state, answered_by, updated_at } = requests.get(id);
    assert.deepEqual([state, answered_by], ['answered', 'ops']);
    assert.deepEqual(requests.pendingResume('web', updated_at), [{ id, answer_job_id: 'job_r' }]);
    assert.deepEqual(requests.pendingResume('web', '2027-01-01T00:00:00.000Z'), []);
    assert.deepEqual(requests.pendingResume('api', updated_at), []);
  });
});

test('isBlocking / openBlocking / openAny', () => {
  assert.deepEqual(['asked', 'max_turns', 'failed', 'timeout'].map(isBlocking), [true, true, false, false]);
  withStore(({ requests, add }) => {
    assert.equal(requests.openAny('web'), null);
    assert.equal(requests.openBlocking('web'), null);
    const advisory = add({ reason: 'failed', question: null });
    assert.equal(requests.openAny('web').id, advisory);
    assert.equal(requests.openBlocking('web'), null);
    const blocking = add({ reason: 'max_turns', question: null });
    assert.equal(requests.openBlocking('web').id, blocking);
  });
});
test('task 023: insert stores resume_after; listOpenResumable returns open requests with a time, oldest first', () => {
  withStore(({ requests, add }) => {
    const a = add({ repoId: 'a', reason: 'failed', detail: 'usage_limit', resumeAfter: '2026-12-18T15:00:00.000Z' });
    add({ repoId: 'b', reason: 'failed' });
    const c = add({ repoId: 'c', reason: 'failed', detail: 'usage_limit', resumeAfter: '2026-12-18T16:00:00.000Z' });
    const d = add({ repoId: 'd', reason: 'failed', detail: 'usage_limit', resumeAfter: '2026-12-18T17:00:00.000Z' });
    requests.tx(() => requests.markAnswered(d, { actor: 'x' }));
    assert.deepEqual(requests.get(a).resume_after, '2026-12-18T15:00:00.000Z');
    assert.deepEqual(requests.listOpenResumable().map((r) => [r.id, r.detail, r.resume_after]), [
      [a, 'usage_limit', '2026-12-18T15:00:00.000Z'], [c, 'usage_limit', '2026-12-18T16:00:00.000Z'],
    ]);
  });
});
