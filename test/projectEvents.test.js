// Covers task 014 (project event bus): publish/subscribe per project, listener isolation, frame size clipping,
// the chain rule for job.finished, and the request/chat store hooks that feed the bus.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProjectEvents, publishJobTransition, isHandoff, fitFrame, chatAppendPublisher, MAX_FRAME_BYTES } from '../src/projectEvents.js';
import { openDb, closeDb } from '../src/db.js';
import { migrate } from '../src/db/migrations.js';
import { createRequestStore } from '../src/requestStore.js';
import { createChatStore } from '../src/chatStore.js';

const silent = { info() {}, warn() {}, error() {} };
const collect = (events, repoId) => {
  const got = [];
  events.subscribe(repoId, (e) => got.push(e));
  return got;
};
const job = (extra = {}) => ({ id: 'job_1', repo_id: 'web', error: null, continued_by: null, ...extra });

test('AC1: publish reaches only the subscribers of that project; unsubscribe stops delivery', () => {
  const events = createProjectEvents({ logger: silent });
  const web = collect(events, 'web');
  const api = collect(events, 'api');
  const off = events.subscribe('web', () => {});
  events.publish('web', 'job.status', { job_id: 'j', status: 'running', from: 'pulling' });
  assert.deepEqual(web, [{ type: 'job.status', data: { job_id: 'j', status: 'running', from: 'pulling' } }]);
  assert.deepEqual(api, []);
  off();
  assert.equal(events.size('web'), 1);
  events.publish('none', 'job.status', {}); // no subscribers: no-op
});

test('AC5: a throwing listener neither breaks publish nor the other listeners', () => {
  const errors = [];
  const events = createProjectEvents({ logger: { error: (m) => errors.push(m) } });
  events.subscribe('web', () => { throw new Error('boom'); });
  const got = collect(events, 'web');
  assert.doesNotThrow(() => events.publish('web', 'job.status', { job_id: 'j' }));
  assert.equal(got.length, 1);
  assert.match(errors[0], /boom/);
});

test('AC5: a throwing listener never breaks a job transition', () => {
  const events = createProjectEvents({ logger: silent });
  events.subscribe('web', () => { throw new Error('boom'); });
  assert.doesNotThrow(() => publishJobTransition(events, job(), 'running', 'succeeded'));
});

test('AC1: job.status on every transition; job.finished (with error_preview) on a terminal one', () => {
  const events = createProjectEvents({ logger: silent });
  const got = collect(events, 'web');
  publishJobTransition(events, job(), 'queued', 'pulling');
  assert.deepEqual(got.map((e) => e.type), ['job.status']);
  assert.deepEqual(got[0].data, { job_id: 'job_1', status: 'pulling', from: 'queued' });
  publishJobTransition(events, job({ error: 'x'.repeat(500) }), 'running', 'failed');
  assert.deepEqual(got.slice(1).map((e) => e.type), ['job.status', 'job.finished']);
  assert.equal(got[2].data.status, 'failed');
  assert.ok(got[2].data.error_preview.length <= 200);
  publishJobTransition(events, job(), 'running', 'succeeded');
  assert.equal(got.at(-1).data.error_preview, null);
});

test('AC1 chain rule: a handoff run publishes job.status with continued_by and no job.finished; the last run finishes', () => {
  assert.equal(isHandoff({ continued_by: 'job_2' }), true);
  assert.equal(isHandoff({ interrupted_for: 'message' }), true);
  assert.equal(isHandoff({ continued_by: null, interrupted_for: null }), false);
  const events = createProjectEvents({ logger: silent });
  const got = collect(events, 'web');
  publishJobTransition(events, job({ continued_by: 'job_2' }), 'running', 'succeeded');
  assert.deepEqual(got.map((e) => e.type), ['job.status']);
  assert.deepEqual(got[0].data, { job_id: 'job_1', status: 'succeeded', from: 'running', continued_by: 'job_2' });
  got.length = 0;
  publishJobTransition(events, job({ interrupted_for: 'message' }), 'running', 'cancelled');
  assert.deepEqual(got.map((e) => e.type), ['job.status']);
  assert.equal(got[0].data.continued_by, null);
  got.length = 0;
  publishJobTransition(events, job({ id: 'job_2' }), 'running', 'succeeded');
  assert.deepEqual(got.map((e) => e.type), ['job.status', 'job.finished']);
  assert.equal('continued_by' in got[0].data, false);
});

test('AC1: a non-terminal transition of a job with continued_by set is a plain job.status', () => {
  const events = createProjectEvents({ logger: silent });
  const got = collect(events, 'web');
  publishJobTransition(events, job({ continued_by: 'job_2' }), 'queued', 'pulling');
  assert.equal('continued_by' in got[0].data, false);
});

test('AC1: frames stay under 2 kB; the question is clipped to 1 kB', () => {
  const events = createProjectEvents({ logger: silent });
  const got = collect(events, 'web');
  events.publish('web', 'request.opened', {
    request_id: 1, code: '#1', job_id: 'j', reason: 'asked', detail: 'd'.repeat(5000), question: 'q'.repeat(5000), options: Array.from({ length: 50 }, () => 'o'.repeat(500)),
  });
  const data = got[0].data;
  assert.ok(Buffer.byteLength(data.question) <= 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(data)) < MAX_FRAME_BYTES);
  // multi-byte text is cut on a character boundary
  const fit = fitFrame({ question: 'é'.repeat(2000), options: [] });
  assert.ok(Buffer.byteLength(fit.question) <= 1024);
  assert.ok(!fit.question.includes('�'));
  assert.ok(Buffer.byteLength(JSON.stringify(fit)) < MAX_FRAME_BYTES);
});

function withDb(fn) {
  const db = openDb(':memory:');
  migrate(db);
  try { fn(db); } finally { closeDb(db); }
}
const newReq = (repoId, jobId, extra = {}) => ({ repoId, jobId, sessionId: 's', cwd: '/x', prompt: 'p', reason: 'asked', question: 'which?', options: ['a', 'b'], ...extra });

test('AC1: request store publishes opened (with fields), superseded/answered/abandoned closed', () => {
  withDb((db) => {
    const events = createProjectEvents({ logger: silent });
    const got = collect(events, 'web');
    const requests = createRequestStore({ db, onEvent: (r, t, d) => events.publish(r, t, d) });
    const first = requests.insert(newReq('web', 'job_a'));
    assert.deepEqual(got[0], { type: 'request.opened', data: { request_id: first, code: `#${first}`, job_id: 'job_a', reason: 'asked', detail: null, question: 'which?', options: ['a', 'b'] } });
    const second = requests.insert(newReq('web', 'job_b'));
    assert.deepEqual(got.slice(1).map((e) => [e.type, e.data.request_id, e.data.state]), [['request.closed', first, 'superseded'], ['request.opened', second, undefined]]);
    got.length = 0;
    assert.equal(requests.markAnswered(second, { actor: 'api', answerJobId: 'job_c' }), true);
    assert.deepEqual(got, [{ type: 'request.closed', data: { request_id: second, state: 'answered' } }]);
    got.length = 0;
    assert.equal(requests.markAnswered(second, { actor: 'api' }), false); // not open: no event
    const third = requests.insert(newReq('web', 'job_d'));
    got.length = 0;
    assert.equal(requests.abandon(third, 'ops'), true);
    assert.deepEqual(got, [{ type: 'request.closed', data: { request_id: third, state: 'abandoned' } }]);
  });
});

test('AC1: request events go to the request project only, and a throwing hook never breaks the write', () => {
  withDb((db) => {
    const events = createProjectEvents({ logger: silent });
    const api = collect(events, 'api');
    const requests = createRequestStore({ db, onEvent: () => { throw new Error('hook'); } });
    assert.doesNotThrow(() => requests.insert(newReq('web', 'job_a')));
    assert.equal(requests.openAny('web')?.job_id, 'job_a');
    assert.deepEqual(api, []);
  });
});

test('AC1: chat store reports every stored message with its conversation id and id', () => {
  withDb((db) => {
    const seen = [];
    const chatStore = createChatStore({ db, onAppend: (m) => seen.push(m) });
    const id = chatStore.append({ conversationId: 'project:web', role: 'user', text: 'hi' });
    assert.deepEqual(seen, [{ conversationId: 'project:web', id }]);
    const throwing = createChatStore({ db, onAppend: () => { throw new Error('hook'); } });
    assert.doesNotThrow(() => throwing.append({ conversationId: 'project:web', role: 'user', text: 'x' }));
  });
});

test('AC1: request events raised in tx() wait for the commit; a rolled-back tx publishes nothing', () => {
  withDb((db) => {
    const events = createProjectEvents({ logger: silent });
    const got = collect(events, 'web');
    const requests = createRequestStore({ db, onEvent: (r, t, d) => events.publish(r, t, d) });
    assert.throws(() => requests.tx(() => {
      requests.insert(newReq('web', 'job_a'));
      throw new Error('audit failed');
    }), /audit failed/);
    assert.deepEqual(got, []);
    assert.equal(requests.openAny('web'), null);
    const id = requests.tx(() => {
      const rid = requests.insert(newReq('web', 'job_b'));
      assert.deepEqual(got, []); // still inside the transaction
      return rid;
    });
    assert.deepEqual(got.map((e) => [e.type, e.data.request_id]), [['request.opened', id]]);
    assert.throws(() => requests.tx(() => requests.tx(() => {})), /nested/); // outer buffer survives the nested error
    requests.tx(() => requests.markAnswered(id, { actor: 'api' }));
    assert.equal(got.at(-1).type, 'request.closed');
  });
});

test('AC1: chatAppendPublisher publishes chat.message for project chats only, on that project', () => {
  withDb((db) => {
    const events = createProjectEvents({ logger: silent });
    const web = collect(events, 'web');
    const api = collect(events, 'api');
    const chatStore = createChatStore({ db, onAppend: chatAppendPublisher(events) });
    const id = chatStore.append({ conversationId: 'project:web', role: 'user', text: 'hi' });
    chatStore.append({ conversationId: 'web', role: 'user', text: 'global chat whose id matches a repo' });
    assert.deepEqual(web, [{ type: 'chat.message', data: { conversation_id: 'project:web', id } }]);
    assert.deepEqual(api, []);
  });
});
