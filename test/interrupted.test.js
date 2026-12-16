// Covers: interactive-long-running-jobs task 007 (interrupted jobs become resumable requests): hydrate after a kill
// (AC3, AC3b, AC5, AC6), the clipping and one-click Resume of the pending prompt (AC3, AC5), the chat message (AC6).
// Records are written straight into the store (as a JOBS_FILE would hold them), including the fields of later tasks
// (continue_reason, run_index, handoff, pending_message), which 007 only reads.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, closeDb } from '../src/db.js';
import { migrate } from '../src/db/migrations.js';
import { createChatStore } from '../src/chatStore.js';
import { createChatCore } from '../src/chat/core.js';
import { createRequestStore } from '../src/requestStore.js';
import { createJobStore } from '../src/jobStore.js';
import { createNotifier } from '../src/notifier.js';
import { answerRequest, parseAnswer, MAX_ANSWER_BYTES } from '../src/jobs.js';
import {
  hydrateWithRestarts, interruptJob, INTERRUPTED_ERROR, CONTINUE_OPTION, CLIP_MARKER, clipOption, messageResumePrompt, pendingPrompt,
} from '../src/interrupted.js';

const quiet = { info() {}, warn() {}, error() {} };
const META = { session_id: 'sess-init', total_cost_usd: null, num_turns: null, duration_ms: null, subtype: null, is_error: null };

let n = 0;
/** A persisted snapshot of an unfinished job. */
function rec(over = {}) {
  n++;
  return {
    id: `job_${String(n).padStart(4, '0')}`, repo_id: 'web', status: 'running', prompt: 'do the thing', branch: 'main',
    created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString(), session_id: `sess-${n}`, history: [], ...over,
  };
}

function setup(fn, { records = [], persisted = [] } = {}) {
  const db = openDb(':memory:');
  migrate(db);
  try {
    const requests = createRequestStore({ db, insertAudit() {} });
    const store = createJobStore({ onPersist: (s) => persisted.push(s), logger: quiet });
    const out = hydrateWithRestarts({ store, requests, logger: quiet }, records);
    return fn({ store, requests, db, persisted, ...out });
  } finally { closeDb(db); }
}

const openOf = (requests, repo = 'web') => requests.openAny(repo);

test('AC3: running job with a session (init seen) fails and gets an open interrupted request with session and cwd', () => {
  const r = rec({ claude: META, cwd: '/ws/web' });
  setup(({ store, requests, interrupted }) => {
    assert.equal(interrupted, 1);
    const job = store.get(r.id);
    assert.equal(job.status, 'failed');
    assert.equal(job.error, INTERRUPTED_ERROR);
    const req = openOf(requests);
    assert.deepEqual(
      [req.job_id, req.reason, req.detail, req.session_id, req.cwd, req.state, req.blocking, req.options],
      [r.id, 'failed', 'interrupted', 'sess-init', '/ws/web', 'open', false, [CONTINUE_OPTION]],
    );
    assert.equal(job.request_id, req.id);
    assert.match(req.question, /^Interrupted by a service restart/);
  }, { records: [r] });
});

test('AC3: a new job that never reached init gets no request (queued, pulling, running)', () => {
  const records = ['queued', 'pulling', 'running'].map((status) => rec({ status }));
  setup(({ store, requests }) => {
    for (const r of records) {
      assert.equal(store.get(r.id).status, 'failed');
      assert.equal(store.get(r.id).error, INTERRUPTED_ERROR);
      assert.equal(store.get(r.id).request_id, null);
    }
    assert.deepEqual(requests.list(), []);
  }, { records });
});

test('AC3: a queued resume run (resume_of set) gets a request whose question holds the answer and whose option 1 is the answer', () => {
  const asked = rec({ status: 'succeeded', claude: META, cwd: '/ws/web', session_id: 'sess-chain' });
  const resume = rec({ status: 'queued', prompt: 'Use Postgres 16', resume_of: asked.id, session_id: 'sess-chain', continue_reason: 'answer', chain_id: asked.id, run_index: 2 });
  setup(({ store, requests }) => {
    const job = store.get(resume.id);
    assert.deepEqual([job.status, job.error], ['failed', INTERRUPTED_ERROR]);
    const req = openOf(requests);
    assert.deepEqual([req.detail, req.session_id, req.cwd], ['interrupted', 'sess-chain', '/ws/web']); // cwd: the chain's last known one
    assert.match(req.question, /Use Postgres 16/);
    assert.deepEqual(req.options, ['Use Postgres 16', CONTINUE_OPTION]);
  }, { records: [asked, resume] });
});

test('AC3: a queued chain run carrying continue_reason message (no init) gets the request; auto_continue has no pending prompt', () => {
  const root = rec({ status: 'cancelled', claude: META, cwd: '/ws/web', session_id: 'sess-chain' });
  const msg = rec({
    status: 'queued', prompt: 'Message from ops while you were working:\nuse tabs\n\nTake this into account and continue the task.',
    resume_of: root.id, session_id: 'sess-chain', continue_reason: 'message', chain_id: root.id, run_index: 2,
  });
  setup(({ requests }) => {
    const req = openOf(requests);
    assert.equal(req.options[0], msg.prompt);
    assert.match(req.question, /use tabs/);
  }, { records: [root, msg] });
  const auto = rec({ status: 'queued', prompt: 'continue', resume_of: root.id, session_id: 'sess-chain', continue_reason: 'auto_continue', chain_id: root.id, run_index: 2, handoff: true });
  setup(({ requests }) => assert.deepEqual(openOf(requests).options, [CONTINUE_OPTION]), { records: [root, auto] });
});

test('AC3: a resume run whose chain has no known cwd uses the answered request\'s cwd', () => {
  const db = openDb(':memory:');
  migrate(db);
  try {
    const requests = createRequestStore({ db });
    const old = requests.tx(() => requests.insert({ repoId: 'web', jobId: 'job_old', sessionId: 'sess-chain', cwd: '/ws/old', prompt: 'orig', reason: 'asked' }));
    requests.markAnswered(old, { actor: 'ops' });
    const store = createJobStore({ logger: quiet });
    const resume = rec({ status: 'queued', prompt: 'yes', resume_of: 'job_gone', session_id: 'sess-chain', request_id: old });
    hydrateWithRestarts({ store, requests, logger: quiet }, [resume]);
    const req = requests.openAny('web');
    assert.deepEqual([req.cwd, req.prompt, req.options], ['/ws/old', 'orig', ['yes', CONTINUE_OPTION]]);
  } finally { closeDb(db); }
});

test('AC3: a running job that accepted a message (pending_message) gets it, formatted, as option 1', () => {
  const r = rec({ claude: META, cwd: '/ws/web', pending_message: { actor: 'ops', texts: ['please use tabs'] } });
  setup(({ requests }) => {
    const req = openOf(requests);
    assert.equal(req.options[0], 'Message from ops while you were working:\nplease use tabs\n\nTake this into account and continue the task.');
    assert.equal(req.options[1], CONTINUE_OPTION);
    assert.match(req.question, /please use tabs/);
  }, { records: [r] });
});

test('AC3: a pending prompt over MAX_ANSWER_BYTES is clipped with the marker inside the limit; the question keeps the full text', () => {
  const long = `${'é'.repeat(MAX_ANSWER_BYTES)}END`; // 2 bytes per character: clipping must not split one
  const r = rec({ claude: META, cwd: '/ws/web', pending_message: { actor: 'ops', texts: [long] } });
  setup(({ requests }) => {
    const req = openOf(requests);
    const [first] = req.options;
    assert.ok(first.endsWith(CLIP_MARKER));
    assert.ok(Buffer.byteLength(first) <= MAX_ANSWER_BYTES);
    assert.ok(!first.includes('�'));
    assert.ok(req.question.includes('END'));
    assert.equal(parseAnswer({ option: 1 }, req.options).ok, true); // still accepted
  }, { records: [r] });
  assert.deepEqual(clipOption('short'), { text: 'short', clipped: false });
  assert.equal(clipOption('x'.repeat(MAX_ANSWER_BYTES + 1)).clipped, true);
});

test('AC5: with several interrupted jobs of one project only the newest keeps an open request', () => {
  const a = rec({ claude: META, cwd: '/ws/web' });
  const b = rec({ claude: META, cwd: '/ws/web' });
  const other = rec({ repo_id: 'api', claude: META, cwd: '/ws/api' });
  setup(({ requests, interruptedJobs }) => {
    assert.deepEqual(requests.listOpen().map((r) => r.job_id).sort(), [b.id, other.id].sort());
    assert.equal(requests.getByJob(a.id).state, 'superseded');
    assert.equal(interruptedJobs.length, 3);
  }, { records: [a, b, other] });
});

test('AC2/AC3b: a finished job with a leftover pending_message and no open request gets a new interrupted request; the field is cleared and persisted', () => {
  const r = rec({ status: 'cancelled', claude: META, cwd: '/ws/web', pending_message: { actor: 'ops', texts: ['hello'] } });
  const persisted = [];
  setup(({ store, requests }) => {
    const req = openOf(requests);
    assert.deepEqual([req.job_id, req.detail, req.reason], [r.id, 'interrupted', 'failed']);
    assert.deepEqual(req.options, [messageResumePrompt({ actor: 'ops', texts: ['hello'] }), CONTINUE_OPTION]);
    assert.equal(store.get(r.id).pending_message, null);
    assert.equal(persisted.findLast((s) => s.id === r.id).pending_message, null);
  }, { records: [r], persisted });
});

test('AC3b: with an open request the message is prepended to its options; the field is cleared and persisted', () => {
  const db = openDb(':memory:');
  migrate(db);
  try {
    const requests = createRequestStore({ db });
    const r = rec({ status: 'succeeded', claude: META, cwd: '/ws/web', pending_message: { actor: 'ops', texts: ['hello'] } });
    const id = requests.tx(() => requests.insert({ repoId: 'web', jobId: r.id, sessionId: 's', cwd: '/ws/web', prompt: 'p', reason: 'asked', question: 'Q?', options: ['yes', 'no'] }));
    const persisted = [];
    const store = createJobStore({ onPersist: (s) => persisted.push(s), logger: quiet });
    hydrateWithRestarts({ store, requests, logger: quiet }, [r]);
    const msg = messageResumePrompt({ actor: 'ops', texts: ['hello'] });
    assert.deepEqual(requests.get(id).options, [msg, 'yes', 'no']);
    assert.equal(requests.get(id).state, 'open');
    assert.equal(requests.get(id).reason, 'asked');
    assert.equal(store.get(r.id).pending_message, null);
    assert.equal(persisted.findLast((s) => s.id === r.id).pending_message, null);
  } finally { closeDb(db); }
});

test('AC1: the interrupted request is exposed with detail and resume_after', () => {
  setup(({ requests }) => {
    const req = openOf(requests);
    assert.equal(req.detail, 'interrupted');
    assert.equal(req.resume_after, null);
    assert.equal(req.reminder_count, 0);
  }, { records: [rec({ claude: META, cwd: '/ws/web' })] });
});

test('pendingPrompt: only an undelivered resume run or a pending_message counts', () => {
  assert.equal(pendingPrompt({ status: 'queued', resume_of: 'j', prompt: 'x', continue_reason: 'answer' }), 'x');
  assert.equal(pendingPrompt({ status: 'queued', resume_of: 'j', prompt: 'x' }), 'x');
  assert.equal(pendingPrompt({ status: 'queued', prompt: 'x' }), null);
  assert.equal(pendingPrompt({ status: 'running', resume_of: 'j', prompt: 'x', cwd: '/ws' }), null);
  assert.equal(pendingPrompt({ status: 'queued', resume_of: 'j', prompt: 'x', continue_reason: 'usage_limit' }), null);
});

test('AC5: answerRequest on an interrupted request resumes the session; option 1 queues a resume whose prompt equals the pending text', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'intr-')));
  const asked = rec({ status: 'succeeded', claude: META, cwd: dir, session_id: 'sess-chain' });
  const resume = rec({ status: 'queued', prompt: 'Use Postgres 16', resume_of: asked.id, session_id: 'sess-chain', continue_reason: 'answer', chain_id: asked.id, run_index: 2 });
  try {
    setup(({ store, requests }) => {
      const req = openOf(requests);
      const queued = [];
      const deps = {
        store, requests, logger: quiet, worker: { enqueue: (id) => queued.push(id) },
        repos: { get: () => ({ config: { enabled: true, defaultBranch: 'main' }, workspaceDir: dir }) },
      };
      const res = answerRequest(deps, { id: req.id, body: { option: 1 }, actor: 'ops' });
      assert.equal(res.ok, true);
      assert.equal(res.job.prompt, 'Use Postgres 16');
      assert.equal(res.job.session_id, 'sess-chain');
      assert.equal(res.job.resume_of, resume.id);
      assert.deepEqual(queued, [res.job.id]);
      assert.equal(requests.get(req.id).state, 'answered');
    }, { records: [asked, resume] });
    // typed text still works
    setup(({ store, requests }) => {
      const req = openOf(requests);
      const deps = { store, requests, logger: quiet, worker: { enqueue() {} }, repos: { get: () => ({ config: { enabled: true, defaultBranch: 'main' }, workspaceDir: dir }) } };
      const res = answerRequest(deps, { id: req.id, body: { text: 'try again' }, actor: 'ops' });
      assert.deepEqual([res.ok, res.job.prompt, res.job.continue_reason], [true, 'try again', 'resume']);
    }, { records: [rec({ claude: META, cwd: dir })] });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('AC6: after startup the project chat gets one message per project with an interrupted job; superseded jobs say nothing', () => {
  const db = openDb(':memory:');
  migrate(db);
  try {
    const requests = createRequestStore({ db });
    const chatStore = createChatStore({ db });
    const chat = createChatCore({ chatStore, logger: quiet });
    const notifier = createNotifier({ chat, requests, repos: { get: () => ({}) }, logger: quiet });
    const store = createJobStore({ logger: quiet }); // the notifier is attached after hydrate, as in index.js
    const a = rec({ claude: META, cwd: '/ws/web' });
    const b = rec({ claude: META, cwd: '/ws/web' });
    const fresh = rec({ repo_id: 'api' }); // new job, no init
    const { interruptedJobs } = hydrateWithRestarts({ store, requests, logger: quiet }, [a, b, fresh]);
    for (const job of interruptedJobs) notifier.announceInterrupted(job);
    const web = chatStore.listAfter('project:web');
    assert.equal(web.length, 1);
    assert.equal(web[0].text, `#${requests.getByJob(b.id).id} job ${b.id} was interrupted by a service restart (resume possible)`);
    assert.equal(web[0].meta.request_id, requests.getByJob(b.id).id);
    assert.deepEqual(web[0].meta.options, [CONTINUE_OPTION]);
    assert.deepEqual(chatStore.listAfter('project:api'), []);
    assert.equal(chatStore.listAfter('web').length, 1);
  } finally { closeDb(db); }
});

test('web CLIP_MARKER equals the server marker (the dashboard detects clipping by it)', () => {
  const src = fs.readFileSync(new URL('../web/src/lib/attention.ts', import.meta.url), 'utf8');
  const m = /CLIP_MARKER = '(.*)';/.exec(src);
  assert.equal(m[1].replaceAll('\\n', '\n'), CLIP_MARKER);
});

test('AC6: a job that ends interrupted while the service is up posts nothing through onTransition; announceInterrupted posts it once', () => {
  const db = openDb(':memory:');
  migrate(db);
  try {
    const requests = createRequestStore({ db });
    const chatStore = createChatStore({ db });
    const chat = createChatCore({ chatStore, logger: quiet });
    const notifier = createNotifier({ chat, requests, repos: { get: () => ({}) }, logger: quiet });
    const store = createJobStore({ onTransition: (j, f, t) => notifier.onTransition(j, f, t), logger: quiet });
    const job = store.create({ prompt: 'p', branch: 'main', repoId: 'web' });
    store.transition(job.id, 'pulling');
    store.transition(job.id, 'running');
    store.update(job.id, { cwd: '/ws', claude: META });
    interruptJob({ store, requests, logger: quiet }, store.get(job.id));
    assert.equal(chatStore.listAfter('project:web').length, 0);
    assert.equal(notifier.announceInterrupted(store.get(job.id)), true);
    const [m] = chatStore.listAfter('project:web');
    assert.equal(m.text, `#1 job ${job.id} was interrupted by a service restart (resume possible)`);
  } finally { closeDb(db); }
});

test('review: an answer resume that was pulling or running before init keeps its answer as option 1; a running one with init does not', () => {
  const mk = (over) => ({ status: 'pulling', resume_of: 'job_x', continue_reason: null, prompt: 'use Postgres 16', cwd: null, ...over });
  assert.equal(pendingPrompt(mk({})), 'use Postgres 16');
  assert.equal(pendingPrompt(mk({ status: 'running' })), 'use Postgres 16');
  assert.equal(pendingPrompt(mk({ status: 'running', cwd: '/ws' })), null);
  assert.equal(pendingPrompt(mk({ status: 'pulling', continue_reason: 'auto_continue' })), null);
});

test('review: a pending_message job older than an interrupted job of the same project does not take the open request', () => {
  const old = rec({ status: 'cancelled', claude: META, cwd: '/ws/web', pending_message: { actor: 'ops', texts: ['hello'] } });
  const newer = rec({ claude: META, cwd: '/ws/web' });
  setup(({ requests }) => {
    assert.equal(openOf(requests).job_id, newer.id);
    assert.equal(requests.getByJob(old.id).state, 'superseded');
  }, { records: [old, newer] });
});

test('review: prepending a message to an open request also updates job.attention.options', () => {
  const db = openDb(':memory:');
  migrate(db);
  try {
    const requests = createRequestStore({ db });
    const r = rec({ status: 'failed', claude: META, cwd: '/ws/web', attention: { reason: 'asked', question: 'Q?', options: ['yes'] }, pending_message: { actor: 'ops', texts: ['hi'] } });
    requests.tx(() => requests.insert({ repoId: 'web', jobId: r.id, sessionId: 's', cwd: '/ws/web', prompt: 'p', reason: 'asked', question: 'Q?', options: ['yes'] }));
    const store = createJobStore({ logger: quiet });
    hydrateWithRestarts({ store, requests, logger: quiet }, [r]);
    assert.deepEqual(store.get(r.id).attention.options, [messageResumePrompt({ actor: 'ops', texts: ['hi'] }), 'yes']);
  } finally { closeDb(db); }
});
