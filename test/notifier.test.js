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

function setup(fn, { conversations, post, repos, autoContinueMax } = {}) {
  const db = openDb(':memory:');
  try {
    migrate(db);
    const chatStore = createChatStore({ db });
    const chat = createChatCore({ chatStore, logger: quiet });
    if (post) chat.post = post;
    const requests = createRequestStore({ db });
    let store;
    const notifier = createNotifier({ chat, requests, conversations, repos, autoContinueMax, store: { get: (id) => store.get(id), chain: (id) => store.chain(id) }, logger: quiet });
    store = createJobStore({ onTransition: (j, f, t) => notifier.onTransition(j, f, t), logger: quiet });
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

// ---- task 011: results in the project chat ----
const has = { get: (id) => ({ id }) };
const P = 'project:project-a';
const proj = (fn, opts = {}) => setup(fn, { repos: has, ...opts });

test('011 AC1/AC4: a succeeded new run posts its result only to project:P', () => proj(({ store, messages }) => {
  const job = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
  finish(store, job, 'succeeded', { result: 'All done.' });
  assert.equal(messages('web').length, 0);
  const [m, ...rest] = messages(P);
  assert.equal(rest.length, 0);
  assert.equal(m.text, `job ${job.id} succeeded\n\nAll done.`);
  assert.equal(m.author, 'notifier');
  assert.equal(m.role, 'system');
  assert.equal(m.meta.job_id, job.id);
}));

test('011 AC1/AC4: a succeeded resume job posts "#N resolved" with the result to the project, the old text to web', () => proj(({ store, requests, messages }) => {
  const orig = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
  const rid = mkRequest(requests, orig, 'asked', { question: 'q' });
  const resume = store.create({ prompt: 'yes', branch: 'main', repoId: 'project-a', resumeOf: orig.id, requestId: rid });
  finish(store, resume, 'succeeded', { result: 'Deployed.' });
  assert.deepEqual(messages('web').map((m) => m.text), [`#${rid} resolved (job ${resume.id})`]);
  assert.deepEqual(messages(P).map((m) => m.text), [`#${rid} resolved (job ${resume.id})\n\nDeployed.`]);
}));

test('011 AC1: a succeeded job that asks for input posts no "succeeded" message', () => proj(({ store, requests, messages }) => {
  const job = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
  const rid = mkRequest(requests, job, 'asked', { question: 'Which?' });
  finish(store, job, 'succeeded', { attention: { reason: 'asked' }, request_id: rid, result: 'thinking' });
  assert.equal(messages(P).length, 1);
  assert.match(messages(P)[0].text, /needs your answer/);
}));

test('011 AC2: results over 8 kB are cut on a character boundary; null or empty shows (no result text)', () => proj(({ store, messages }) => {
  const long = '€'.repeat(4000); // 12000 bytes, 3 bytes per char
  const a = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
  finish(store, a, 'succeeded', { result: long });
  const body = messages(P)[0].text.split('\n\n').slice(1).join('\n\n');
  const suffix = '… (truncated; open the job for the full result)';
  assert.ok(body.endsWith(suffix));
  const kept = body.slice(0, -suffix.length);
  assert.ok(Buffer.byteLength(kept) <= 8192);
  assert.ok(!kept.includes('\uFFFD'));
  assert.equal(kept, '€'.repeat(kept.length));
  assert.equal(kept.length, Math.floor(8192 / 3));
  const b = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
  finish(store, b, 'succeeded', { result: null });
  const c = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
  finish(store, c, 'succeeded', { result: '' });
  assert.equal(messages(P)[1].text, `job ${b.id} succeeded\n\n(no result text)`);
  assert.equal(messages(P)[2].text, `job ${c.id} succeeded\n\n(no result text)`);
}));

test('011 AC3: request, failed and timeout go to both with identical meta; only the project text has the result', () => proj(({ store, requests, messages }) => {
  const a = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
  const ra = mkRequest(requests, a, 'asked', { question: 'Which env?', options: ['dev', 'prod'] });
  finish(store, a, 'succeeded', { attention: { reason: 'asked' }, request_id: ra, result: 'I looked around.\nNEEDS_INPUT: Which env?\nOPTIONS: dev | prod' });
  const f = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
  finish(store, f, 'failed', { error: 'boom', result: 'partial output' });
  const t = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
  finish(store, t, 'timeout', { error: 'slow', result: '' });
  const w = messages('web'); const p = messages(P);
  assert.equal(w.length, 3);
  assert.equal(p.length, 3);
  for (let i = 0; i < 3; i++) assert.deepEqual(p[i].meta, w[i].meta);
  assert.deepEqual(p[0].meta.options, ['dev', 'prod']);
  assert.equal(p[0].meta.request_id, ra);
  assert.equal(p[0].text, `${w[0].text}\n\nI looked around.`); // NEEDS_INPUT block and OPTIONS line stripped
  assert.equal(p[1].text, `${w[1].text}\n\npartial output`);
  assert.equal(p[2].text, w[2].text); // empty result: no suffix
}));

test('011 AC3: a result that is only the NEEDS_INPUT block adds no suffix; a different question keeps the result', () => proj(({ store, requests, messages }) => {
  const a = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
  const ra = mkRequest(requests, a, 'asked', { question: 'Which env?' });
  finish(store, a, 'succeeded', { attention: { reason: 'asked' }, request_id: ra, result: 'NEEDS_INPUT: Which env?' });
  const b = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
  const rb = mkRequest(requests, b, 'asked', { question: 'Short?' });
  const raw = 'NEEDS_INPUT: Something else?';
  finish(store, b, 'succeeded', { attention: { reason: 'asked' }, request_id: rb, result: raw });
  const p = messages(P);
  assert.equal(p[0].text, messages('web')[0].text);
  assert.equal(p[1].text, `${messages('web')[1].text}\n\n${raw}`);
}));

test('011 AC4: no posts during hydrate, and web never gets a succeeded result', () => {
  const db = openDb(':memory:');
  try {
    migrate(db);
    const chatStore = createChatStore({ db });
    const chat = createChatCore({ chatStore, logger: quiet });
    const requests = createRequestStore({ db });
    let notifier = null;
    const store = createJobStore({ onTransition: (j, f, t) => notifier?.onTransition(j, f, t), logger: quiet });
    store.hydrate([{ id: 'job_old', repo_id: 'project-a', status: 'running', prompt: 'p', branch: 'main', created_at: '2026-12-09T00:00:00.000Z' }]);
    notifier = createNotifier({ chat, requests, repos: has, logger: quiet });
    assert.equal(chatStore.listAfter(P).length, 0);
    assert.equal(chatStore.listAfter('web').length, 0);
  } finally {
    closeDb(db);
  }
});

test('011 AC5: repos.get returning nothing skips the project post but still posts to web', () => setup(({ store, messages }) => {
  const job = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
  finish(store, job, 'failed', { error: 'e', result: 'r' });
  assert.equal(messages('web').length, 1);
  assert.equal(messages(P).length, 0);
  const ok = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
  finish(store, ok, 'succeeded', { result: 'r' });
  assert.equal(messages(P).length, 0);
}, { repos: { get: () => undefined } }));

test('011 AC5: a post that throws for one conversation does not stop the other', () => {
  const logged = []; const calls = [];
  const db = openDb(':memory:');
  try {
    migrate(db);
    const chat = { post: (conv) => { calls.push(conv); if (conv === 'web') throw new Error('db gone'); return 1; } };
    const notifier = createNotifier({ chat, requests: createRequestStore({ db }), repos: has, logger: { error: (m) => logged.push(m) } });
    const store = createJobStore({ onTransition: (j, f, t) => notifier.onTransition(j, f, t), logger: quiet });
    const job = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
    store.transition(job.id, 'pulling');
    assert.doesNotThrow(() => store.transition(job.id, 'failed', { error: 'e' }));
    assert.equal(store.get(job.id).status, 'failed');
    assert.deepEqual(calls, ['web', P]);
    assert.match(logged[0], /could not post to web/);
  } finally {
    closeDb(db);
  }
});

// ---- cancelled (interactive-long-running-jobs task 005 AC5) ----

const REPOS_OF = (...ids) => ({ get: (id) => (ids.includes(id) ? {} : undefined) });

test('task 005 AC5: a cancel posts "job <id> cancelled by <actor>" to the project chat only', () => setup(({ store, messages }) => {
  const job = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
  store.transition(job.id, 'pulling');
  store.transition(job.id, 'cancelled', { error: 'Cancelled by ops', cancelled_by: 'ops' });
  assert.deepEqual(messages('web'), []);
  const [m, ...rest] = messages('project:project-a');
  assert.equal(rest.length, 0);
  assert.equal(m.text, `job ${job.id} cancelled by ops`);
  assert.equal(m.author, 'notifier');
  assert.equal(m.meta.job_id, job.id);
}, { repos: REPOS_OF('project-a') }));

test('task 005 AC5: no line for a cancel without an actor (internal interrupt) or for a deleted project', () => setup(({ store, messages }) => {
  const a = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
  store.transition(a.id, 'cancelled', { error: 'interrupted' });
  const b = store.create({ prompt: 'p', branch: 'main', repoId: 'gone' });
  store.transition(b.id, 'cancelled', { error: 'Cancelled by ops', cancelled_by: 'ops' });
  assert.deepEqual(messages('project:project-a'), []);
  assert.deepEqual(messages('project:gone'), []);
}, { repos: REPOS_OF('project-a') }));

test('task 017 AC3: an interrupted run (cancelled, interrupted_for, no cancelled_by) posts nothing; even one with an actor posts nothing', () => setup(({ store, messages }) => {
  const a = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
  store.transition(a.id, 'pulling');
  store.transition(a.id, 'running');
  store.transition(a.id, 'cancelled', { error: 'Interrupted to deliver a message', interrupted_for: 'message' });
  assert.deepEqual(messages('web'), []);
  assert.deepEqual(messages('project:project-a'), []);
  const b = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
  store.transition(b.id, 'cancelled', { error: 'Interrupted to deliver a message', interrupted_for: 'message', cancelled_by: 'ops' });
  assert.deepEqual(messages('project:project-a'), []);
}, { repos: REPOS_OF('project-a') }));

test('task 009 AC5: an auto-continued turn-limit stop posts only the continuing line in the project chat', () => setup(({ store, messages }) => {
  const a = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
  const next = store.create({ prompt: 'Continue where you stopped.', branch: 'main', repoId: 'project-a', sessionId: a.session_id, resumeOf: a.id, chainOf: a, continueReason: 'auto_continue', handoff: true });
  finish(store, a, 'failed', { error: 'Reached maximum number of turns (50)', continued_by: next.id });
  assert.deepEqual(messages('web'), []);
  const [m, ...rest] = messages('project:project-a');
  assert.equal(rest.length, 0);
  assert.equal(m.text, `job ${a.id} hit the turn limit; continuing as run 2 (auto-continue 1/2)`);
  assert.equal(m.role, 'system');
}, { repos: { get: () => ({}) }, autoContinueMax: 2 }));

test('task 009 AC5: the last stop of a chain (no continued_by) still posts the request card', () => setup(({ store, requests, messages }) => {
  const a = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
  const rid = mkRequest(requests, a, 'max_turns');
  finish(store, a, 'failed', { attention: { reason: 'max_turns' }, request_id: rid });
  assert.match(messages('web')[0].text, /needs your answer: it hit the turn limit/);
}, { repos: { get: () => ({}) }, autoContinueMax: 2 }));

test('task 018 AC4/AC7: a raced run whose request the message answered posts no "needs your answer" line', () => setup(({ store, requests, messages }) => {
  const a = store.create({ prompt: 'p', branch: 'main', repoId: 'web' });
  store.transition(a.id, 'pulling'); store.transition(a.id, 'running');
  const rid = mkRequest(requests, a, 'max_turns');
  store.create({ prompt: 'm', branch: 'main', repoId: 'web', sessionId: a.session_id, resumeOf: a.id, chainOf: a, continueReason: 'answer', requestId: rid });
  const next = store.list().find((j) => j.resume_of === a.id);
  requests.markAnswered(rid, { actor: 'ops', answerJobId: next.id });
  store.transition(a.id, 'failed', { attention: { reason: 'max_turns' }, request_id: rid, continued_by: next.id });
  assert.deepEqual(messages('web'), []);
  assert.deepEqual(messages('project:web'), []);
}, { repos: new Map([['web', {}]]) }));

test('task 018 AC4/AC7: a run that ended by itself and handed over to a message run posts no result line; one that ended without handing over still does', () => setup(({ store, messages }) => {
  const a = store.create({ prompt: 'p', branch: 'main', repoId: 'web' });
  store.transition(a.id, 'pulling'); store.transition(a.id, 'running');
  store.create({ prompt: 'm', branch: 'main', repoId: 'web', sessionId: a.session_id, resumeOf: a.id, chainOf: a, continueReason: 'message' });
  const next = store.list().find((j) => j.resume_of === a.id);
  store.transition(a.id, 'succeeded', { result: 'done', continued_by: next.id });
  assert.deepEqual(messages('project:web'), []);
  const b = store.create({ prompt: 'p', branch: 'main', repoId: 'web' });
  finish(store, b, 'succeeded', { result: 'plain' });
  assert.equal(messages('project:web').length, 1);
}, { repos: new Map([['web', {}]]) }));
// ---- task 023: usage-limit wording ----
import { formatLocalTime } from '../src/notifier.js';

test('task 023 AC5: a usage-limit request tells project and global chat when it resumes (or to answer now)', () => setup(({ store, requests, messages }) => {
  const job = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
  const at = '2026-12-18T15:00:00.000Z';
  const rid = mkRequest(requests, job, 'failed', { detail: 'usage_limit', resumeAfter: at });
  finish(store, job, 'failed', { attention: { reason: 'failed' }, request_id: rid, error: `Usage limit reached; resumes at ${at}`, result: 'Claude usage limit reached.' });
  const text = `#${rid} project-a hit the usage limit; resumes at ${formatLocalTime(at)} (or answer now)`;
  assert.deepEqual(messages().map((m) => m.text), [text]);
  assert.deepEqual(messages('project:project-a').map((m) => m.text), [text]);
  assert.equal(messages()[0].meta.request_id, rid);
}, { repos: { get: () => ({}) } }));

test('task 023 AC4: without a timer the chat says "auto-resume limit reached"', () => setup(({ store, requests, messages }) => {
  const job = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
  const rid = mkRequest(requests, job, 'failed', { detail: 'usage_limit' });
  finish(store, job, 'failed', { attention: { reason: 'failed' }, request_id: rid, error: 'Usage limit reached; auto-resume limit reached' });
  assert.deepEqual(messages().map((m) => m.text), [`#${rid} project-a hit the usage limit; auto-resume limit reached (answer to continue)`]);
}));

test('task 023 edge: announceResumeRefused tells the project chat "could not resume: project is disabled"', () => setup(({ store, requests, messages, notifier }) => {
  const job = store.create({ prompt: 'p', branch: 'main', repoId: 'project-a' });
  const rid = mkRequest(requests, job, 'failed', { detail: 'usage_limit', resumeAfter: '2026-12-18T15:00:00.000Z' });
  notifier.announceResumeRefused(requests.get(rid), 'project is disabled');
  assert.deepEqual(messages('project:project-a').map((m) => m.text), [`#${rid} could not resume: project is disabled`]);
}, { repos: { get: () => ({}) } }));
