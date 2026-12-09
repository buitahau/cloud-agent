// Covers: src/notifier.js and its wiring to the job store (orchestrator-chat 006 AC1-AC5).
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, closeDb } from '../src/db.js';
import { migrate } from '../src/db/migrations.js';
import { createChatStore } from '../src/chatStore.js';
import { createChatCore } from '../src/chat/core.js';
import { createRequestStore } from '../src/requestStore.js';
import { createJobStore } from '../src/jobStore.js';
import { createNotifier } from '../src/notifier.js';

const quiet = { error() {}, info() {} };

function setup(fn, { conversations, post } = {}) {
  const db = openDb(':memory:');
  try {
    migrate(db);
    const chatStore = createChatStore({ db });
    const chat = createChatCore({ chatStore, logger: quiet });
    if (post) chat.post = post;
    const requests = createRequestStore({ db });
    const notifier = createNotifier({ chat, requests, conversations, logger: quiet });
    const store = createJobStore({ onTransition: (j, f, t) => notifier.onTransition(j, f, t), logger: quiet });
    const messages = (conv = 'web') => chatStore.listAfter(conv);
    return fn({ store, requests, messages, chatStore, notifier });
  } finally {
    closeDb(db);
  }
}

const finish = (store, job, to, patch) => {
  store.transition(job.id, 'pulling');
  store.transition(job.id, 'running');
  store.transition(job.id, to, patch);
};
const mkRequest = (requests, job, reason, extra = {}) =>
  requests.insert({ repoId: job.repo_id, jobId: job.id, sessionId: job.session_id, cwd: '/x', prompt: 'p', reason, ...extra });

test('AC1: a new input request posts a card message with request_id and options', () => setup(({ store, requests, messages }) => {
  const job = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
  const rid = mkRequest(requests, job, 'asked', { question: 'Which env?', options: ['dev', 'prod'] });
  finish(store, job, 'succeeded', { attention: { reason: 'asked' }, request_id: rid });
  const [m, ...rest] = messages();
  assert.equal(rest.length, 0);
  assert.equal(m.text, `#${rid} project-a needs your answer: Which env?`);
  assert.equal(m.role, 'system');
  assert.equal(m.author, 'notifier');
  assert.equal(m.meta.request_id, rid);
  assert.deepEqual(m.meta.options, ['dev', 'prod']);
}));

test('AC2: failed/timeout with an advisory request uses the request wording', () => setup(({ store, requests, messages }) => {
  const a = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
  const ra = mkRequest(requests, a, 'failed');
  finish(store, a, 'failed', { error: 'claude crashed', request_id: ra });
  const b = store.create({ prompt: 'p', branch: 'main', repoId: 'project-b' });
  const rb = mkRequest(requests, b, 'timeout');
  finish(store, b, 'timeout', { error: 'too slow', request_id: rb });
  const texts = messages().map((m) => m.text);
  assert.deepEqual(texts, [
    `#${ra} project-a failed: claude crashed (resume possible)`,
    `#${rb} project-b timed out: too slow (resume possible)`,
  ]);
}));

test('AC2: failure without a request posts the job message with a link, error clipped to 200 chars', () => setup(({ store, messages }) => {
  const job = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
  store.transition(job.id, 'pulling');
  store.transition(job.id, 'failed', { error: 'x'.repeat(500) });
  const [m] = messages();
  assert.equal(m.text, `project-a: job ${job.id} failed: ${'x'.repeat(200)}…`);
  assert.equal(m.meta.job_id, job.id);
  assert.equal(m.meta.request_id, undefined);
  const t = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
  finish(store, t, 'timeout', { error: 'slow' });
  assert.equal(messages()[1].text, `project-a: job ${t.id} timed out: slow`);
}));

test('AC3: a resume job that succeeds without a new request posts "resolved"', () => setup(({ store, requests, messages }) => {
  const orig = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
  const rid = mkRequest(requests, orig, 'asked', { question: 'q' });
  const resume = store.create({ prompt: 'yes', branch: 'main', repoId: 'project-a', resumeOf: orig.id, requestId: rid });
  finish(store, resume, 'succeeded');
  assert.deepEqual(messages().map((m) => m.text), [`#${rid} resolved (job ${resume.id})`]);
}));

test('AC3: a resume job that asks again posts the new request, not "resolved"', () => setup(({ store, requests, messages }) => {
  const orig = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
  const rid = mkRequest(requests, orig, 'asked', { question: 'q' });
  const resume = store.create({ prompt: 'yes', branch: 'main', repoId: 'project-a', resumeOf: orig.id, requestId: rid });
  const rid2 = mkRequest(requests, resume, 'asked', { question: 'and then?' });
  finish(store, resume, 'succeeded', { attention: { reason: 'asked' }, request_id: rid2 });
  assert.deepEqual(messages().map((m) => m.text), [`#${rid2} project-a needs your answer: and then?`]);
}));

test('a succeeded non-resume job and non-terminal transitions post nothing', () => setup(({ store, messages }) => {
  const job = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
  finish(store, job, 'succeeded');
  assert.equal(messages().length, 0);
}));

test('AC4: every configured conversation gets the message; one failing post is logged and isolated', () => {
  setup(({ store, messages }) => {
    const job = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
    store.transition(job.id, 'pulling');
    store.transition(job.id, 'failed', { error: 'e' });
    assert.equal(messages('web').length, 1);
    assert.equal(messages('zalo:g').length, 1);
  }, { conversations: ['web', 'zalo:g'] });

  const logged = [];
  const calls = [];
  const db = openDb(':memory:');
  try {
    migrate(db);
    const chat = { post: (conv, msg) => { calls.push(conv); if (conv === 'web') throw new Error('db gone'); return 1; } };
    const notifier = createNotifier({ chat, requests: createRequestStore({ db }), conversations: ['web', 'other'], logger: { error: (m) => logged.push(m) } });
    const store = createJobStore({ onTransition: (j, f, t) => notifier.onTransition(j, f, t), logger: quiet });
    const job = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
    store.transition(job.id, 'pulling');
    assert.doesNotThrow(() => store.transition(job.id, 'failed', { error: 'e' }));
    assert.equal(store.get(job.id).status, 'failed');
    assert.deepEqual(calls, ['web', 'other']);
    assert.match(logged[0], /could not post to web: db gone/);
  } finally {
    closeDb(db);
  }
});

test('AC5: one message per event; hydrate() before the notifier is attached posts nothing', () => {
  const db = openDb(':memory:');
  try {
    migrate(db);
    const chatStore = createChatStore({ db });
    const chat = createChatCore({ chatStore, logger: quiet });
    const requests = createRequestStore({ db });
    let notifier = null; // attached after hydrate, as in src/index.js
    const store = createJobStore({ onTransition: (j, f, t) => notifier?.onTransition(j, f, t), logger: quiet });
    store.hydrate([{ id: 'job_old', repo_id: 'project-a', status: 'running', prompt: 'p', branch: 'main', created_at: '2026-12-09T00:00:00.000Z' }]);
    notifier = createNotifier({ chat, requests, logger: quiet });
    assert.equal(store.get('job_old').status, 'failed');
    assert.equal(chatStore.listAfter('web').length, 0);
    const job = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
    store.transition(job.id, 'pulling');
    store.transition(job.id, 'failed', { error: 'e' });
    assert.equal(chatStore.listAfter('web').length, 1);
  } finally {
    closeDb(db);
  }
});

test('requestStore.getByJob returns the request a job created, or null', () => setup(({ store, requests }) => {
  const job = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
  assert.equal(requests.getByJob(job.id), null);
  const rid = mkRequest(requests, job, 'asked', { question: 'q' });
  assert.equal(requests.getByJob(job.id).id, rid);
}));
