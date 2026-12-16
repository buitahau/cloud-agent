// Covers: src/chat/actions.js and its wiring in src/chat/commands.js (orchestrator-chat 005 AC1-AC6).
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, closeDb } from '../src/db.js';
import { migrate } from '../src/db/migrations.js';
import { createChatStore } from '../src/chatStore.js';
import { createChatCore } from '../src/chat/core.js';
import { createCommandHandler } from '../src/chat/commands.js';
import { createChatActions, ACTION_TTL_MS } from '../src/chat/actions.js';
import { createRepoStore } from '../src/repoStore.js';

const quiet = { error() {}, info() {} };
const T0 = Date.parse('2026-12-09T12:00:00.000Z');

async function setup({ authorize, requestState = 'open', submitResult, answerResult, abandonResult = true, throwOnSubmit = false } = {}, fn) {
  const db = openDb(':memory:');
  try {
    migrate(db);
    const clock = { ms: T0 };
    const chatStore = createChatStore({ db, now: () => new Date(clock.ms).toISOString() });
    const core = createChatCore({ chatStore, logger: quiet, ...(authorize ? { authorize } : {}) });
    const repoStore = createRepoStore({ db });
    const projects = {
      dev1: { id: 'dev1', enabled: true, projectType: 'dev', defaultBranch: 'main' },
      prod: { id: 'prod', enabled: true, projectType: 'deploy', defaultBranch: 'main' },
    };
    const requestsById = {
      12: { id: 12, repo_id: 'prod', job_id: 'job_9', state: requestState, options: ['yes', 'no'] },
      13: { id: 13, repo_id: 'dev1', job_id: 'job_8', state: 'open', options: [] },
    };
    const calls = [];
    const actions = createChatActions({
      chatStore, chat: core,
      repos: { get: (id) => (projects[id] ? { config: projects[id] } : null) },
      requests: { get: (id) => requestsById[id] ?? null },
      submit: (i) => { calls.push(['submit', i]); if (throwOnSubmit) throw new Error('boom'); return submitResult ?? { ok: true, job: { id: 'job_new' } }; },
      answer: (i) => { calls.push(['answer', i]); return answerResult ?? { ok: true, job: { id: 'job_resume' } }; },
      abandon: (id, c) => { calls.push(['abandon', id, c]); return abandonResult; },
      insertAudit: (e) => repoStore.insertAudit(e),
      now: () => clock.ms,
      logger: quiet,
    });
    core.addHandler(createCommandHandler({
      getDigest: () => ({ projects: [] }),
      requests: { get: (id) => requestsById[id] ?? null },
      answer: (i) => { calls.push(['direct-answer', i]); return { ok: true, job: { id: 'job_direct' } }; },
      abandon: (id) => { calls.push(['direct-abandon', id]); return true; },
      actions,
    }));
    const send = async (text) => {
      const { id, done } = await core.handleInbound({ conversationId: 'web', channel: 'web', author: 'ops', text });
      await done;
      return chatStore.listAfter('web', id).filter((m) => m.role !== 'user');
    };
    const audits = () => repoStore.listAudit({ limit: 50 }).entries;
    await fn({ send, calls, actions, chatStore, clock, audits, requestsById, projects });
  } finally { closeDb(db); }
}

test('/run on a dev project calls submitJob with the author as actor and links the job (AC1)', async () => {
  await setup({}, async ({ send, calls }) => {
    const [r] = await send('/run dev1 fix the bug\nplease');
    assert.equal(r.text, 'started job job_new on dev1');
    assert.equal(r.meta.job_id, 'job_new');
    assert.equal(r.action_state, null);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0][1].body, { prompt: 'fix the bug\nplease' });
    assert.equal(calls[0][1].actor, 'ops');
    assert.equal(calls[0][1].ignoreBranch, true);
  });
});

test('/run answers an open-request 409 with the request code and a hint (AC1)', async () => {
  await setup({ submitResult: { ok: false, status: 409, body: { error: 'project waits for an answer to #13', request: 13 } } }, async ({ send }) => {
    const [r] = await send('/run dev1 go');
    assert.match(r.text, /#13/);
    assert.match(r.text, /answer it/);
    assert.match(r.text, /\/abandon 13/);
    assert.equal(r.meta.request_id, 13);
  });
});

test('/run usage, unknown project, other refusals and authorize deny (AC1)', async () => {
  await setup({ submitResult: { ok: false, status: 409, body: { error: 'repo disabled' } } }, async ({ send, calls }) => {
    assert.equal((await send('/run'))[0].text, 'usage: /run <project> <prompt>');
    assert.equal((await send('/run dev1'))[0].text, 'usage: /run <project> <prompt>');
    assert.equal((await send('/run nope hi'))[0].text, 'unknown project nope');
    assert.equal((await send('/run dev1 hi'))[0].text, 'dev1: repo disabled');
    assert.equal(calls.length, 1);
  });
  await setup({ authorize: (_c, _a, cap) => cap !== 'run' }, async ({ send, calls }) => {
    assert.equal((await send('/run dev1 hi'))[0].text, 'not allowed to run projects');
    assert.equal((await send('/run prod hi'))[0].text, 'not allowed to run projects');
    assert.equal(calls.length, 0);
  });
});

test('/run on a deploy project stores a pending card and queues nothing (AC2)', async () => {
  await setup({}, async ({ send, calls, chatStore }) => {
    const [r] = await send('/run prod ship it');
    assert.equal(r.action_state, 'pending');
    assert.equal(r.meta.action.type, 'run');
    assert.equal(r.meta.action.project, 'prod');
    assert.equal(r.meta.action.text, 'ship it');
    assert.equal(r.meta.action.deploy, true);
    assert.equal(r.text, 'Proposed: run on prod');
    assert.deepEqual(r.meta.proposed_for, { message_id: chatStore.listAfter('web', 0)[0].id, author: 'ops' });
    assert.equal(calls.length, 0);
  });
});

test('confirm executes once, posts the result and audits with proposed_for; a second confirm is 409 (AC3)', async () => {
  await setup({}, async ({ send, calls, actions, chatStore, audits }) => {
    const [card] = await send('/run prod ship it');
    const out = actions.confirm(card.id, { actor: 'admin' });
    assert.equal(out.status, 200);
    assert.deepEqual(out.body, { state: 'confirmed', job_id: 'job_new' });
    assert.equal(chatStore.get(card.id).action_state, 'confirmed');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0][1].body, { prompt: 'ship it' });
    assert.equal(calls[0][1].actor, 'admin');
    const posted = chatStore.listAfter('web', card.id).at(-1);
    assert.equal(posted.meta.job_id, 'job_new');
    assert.equal(posted.meta.action_id, card.id);
    const [a] = audits();
    assert.equal(a.action, 'chat.confirm');
    assert.equal(a.actor, 'admin');
    assert.equal(a.repo_id, 'prod');
    assert.equal(a.details.type, 'run');
    assert.equal(a.details.message_id, card.id);
    assert.deepEqual(a.details.proposed_for, card.meta.proposed_for);
    const again = actions.confirm(card.id, { actor: 'admin' });
    assert.equal(again.status, 409);
    assert.equal(calls.length, 1, 'not executed twice');
    assert.equal(actions.confirm(9999, { actor: 'admin' }).status, 404);
    assert.equal(actions.confirm(chatStore.listAfter('web', 0)[0].id, { actor: 'admin' }).status, 404, 'a plain message is not an action');
  });
});

test('confirm re-validates: missing/disabled project and oversized text fail the action (AC3)', async () => {
  await setup({}, async ({ send, calls, actions, chatStore }) => {
    const [c1] = await send('/run prod a');
    const [c2] = await send('/run prod b');
    const [c3] = await send('/run prod c');
    // the project was deleted, or the text was tampered with after the card was stored
    chatStore.mergeMeta(c3.id, { action: { ...c3.meta.action, text: 'x'.repeat(8 * 1024 + 1) } });
    const big = actions.confirm(c3.id, { actor: 'admin' });
    assert.equal(big.status, 409);
    assert.match(big.body.error, /exceeds/);
    assert.equal(chatStore.get(c3.id).action_state, 'failed');
    chatStore.mergeMeta(c2.id, { action: { ...c2.meta.action, project: 'gone' } });
    const gone = actions.confirm(c2.id, { actor: 'admin' });
    assert.equal(gone.body.error, 'project not found');
    assert.equal(chatStore.get(c2.id).action_state, 'failed');
    assert.equal(calls.length, 0);
    assert.equal(chatStore.get(c1.id).action_state, 'pending');
  });
});

test('a disabled project fails the confirm and /run refuses it (AC3)', async () => {
  await setup({}, async ({ send, calls, actions, chatStore, projects }) => {
    const [card] = await send('/run prod x');
    projects.prod.enabled = false;
    assert.equal((await send('/run prod y'))[0].text, 'prod is disabled');
    const out = actions.confirm(card.id, { actor: 'admin' });
    assert.equal(out.body.error, 'project is disabled');
    assert.equal(chatStore.get(card.id).action_state, 'failed');
    assert.equal(calls.length, 0);
  });
});

test('an execution failure sets failed and posts a system message; thrown errors too (AC3)', async () => {
  await setup({ submitResult: { ok: false, status: 409, body: { error: 'project waits for an answer to #13', request: 13 } } }, async ({ send, actions, chatStore, audits }) => {
    const [card] = await send('/run prod x');
    const out = actions.confirm(card.id, { actor: 'admin' });
    assert.equal(out.status, 409);
    assert.equal(out.body.state, 'failed');
    assert.equal(chatStore.get(card.id).action_state, 'failed');
    const posted = chatStore.listAfter('web', card.id).at(-1);
    assert.equal(posted.role, 'system');
    assert.match(posted.text, /run on prod failed: project waits for an answer to #13/);
    assert.equal(audits()[0].details.result, 'failed');
  });
  await setup({ throwOnSubmit: true }, async ({ send, actions, chatStore }) => {
    const [card] = await send('/run prod x');
    assert.equal(actions.confirm(card.id, { actor: 'admin' }).body.state, 'failed');
    assert.equal(chatStore.get(card.id).action_state, 'failed');
  });
});

test('cancel sets cancelled only from pending (AC4)', async () => {
  await setup({}, async ({ send, calls, actions, chatStore, audits }) => {
    const [card] = await send('/run prod x');
    const out = actions.cancel(card.id, { actor: 'admin' });
    assert.equal(out.status, 200);
    assert.equal(chatStore.get(card.id).action_state, 'cancelled');
    assert.equal(actions.cancel(card.id, { actor: 'admin' }).status, 409);
    assert.equal(actions.confirm(card.id, { actor: 'admin' }).status, 409);
    assert.equal(calls.length, 0);
    assert.equal(audits()[0].action, 'chat.cancel');
    const [done] = await send('/run prod y');
    actions.confirm(done.id, { actor: 'admin' });
    assert.equal(actions.cancel(done.id, { actor: 'admin' }).status, 409);
  });
});

test('a pending action older than 24 h expires on confirm (fake clock) (AC4)', async () => {
  await setup({}, async ({ send, calls, actions, chatStore, clock, audits }) => {
    const [fresh] = await send('/run prod fresh');
    const [old] = await send('/run prod old');
    clock.ms = T0 + ACTION_TTL_MS; // exactly 24 h is still valid
    assert.equal(actions.confirm(fresh.id, { actor: 'admin' }).status, 200);
    clock.ms = T0 + ACTION_TTL_MS + 1;
    const out = actions.confirm(old.id, { actor: 'admin' });
    assert.equal(out.status, 409);
    assert.equal(out.body.state, 'expired');
    assert.equal(chatStore.get(old.id).action_state, 'expired');
    assert.ok(audits().some((e) => e.details.result === 'expired' && e.details.message_id === old.id), 'expiry audited');
    assert.equal(calls.length, 1);
  });
});

test('an answer or abandon card expires when its request is no longer open (AC4)', async () => {
  await setup({}, async ({ send, calls, actions, chatStore, requestsById }) => {
    const [ans] = await send('#12 use blue');
    const [ab] = await send('/abandon 12');
    requestsById[12].state = 'answered';
    for (const card of [ans, ab]) {
      const out = actions.confirm(card.id, { actor: 'admin' });
      assert.equal(out.status, 409);
      assert.equal(out.body.state, 'expired');
      assert.equal(chatStore.get(card.id).action_state, 'expired');
    }
    assert.equal(calls.length, 0);
  });
});

test('answers and abandons of a deploy project make cards and run only on confirm (AC5)', async () => {
  await setup({}, async ({ send, calls, actions, chatStore, audits }) => {
    const [a1] = await send('#12 use blue');
    const [a2] = await send('/answer 12 use red');
    const [a3] = await send('#12 2'); // option 2 -> its text
    const [ab] = await send('/abandon 12');
    assert.equal(calls.length, 0, 'nothing executed');
    assert.deepEqual([a1, a2, a3].map((m) => m.meta.action.text), ['use blue', 'use red', 'no']);
    for (const m of [a1, a2, a3]) {
      assert.equal(m.action_state, 'pending');
      assert.equal(m.meta.action.type, 'answer');
      assert.equal(m.meta.action.project, 'prod');
      assert.equal(m.meta.action.request_id, 12);
    }
    assert.equal(ab.meta.action.type, 'abandon');
    assert.equal(ab.action_state, 'pending');

    const out = actions.confirm(a1.id, { actor: 'admin' });
    assert.deepEqual(out.body, { state: 'confirmed', job_id: 'job_resume' });
    assert.deepEqual(calls[0], ['answer', { id: 12, body: { text: 'use blue' }, actor: 'admin' }]);
    assert.equal(actions.confirm(ab.id, { actor: 'admin' }).status, 200);
    assert.equal(calls[1][0], 'abandon');
    assert.equal(calls[1][1], 12);
    assert.equal(chatStore.get(ab.id).action_state, 'confirmed');
    assert.deepEqual(audits().map((e) => e.details.type).sort(), ['abandon', 'answer']);
    assert.equal(audits()[0].details.request, 12);
  });
});

test('a bad option number or a closed request on a deploy project makes no card (AC5)', async () => {
  await setup({}, async ({ send, calls, requestsById }) => {
    assert.match((await send('#12 9'))[0].text, /option must be an integer between 1 and 2/);
    assert.equal((await send('#12 9'))[0].action_state, null);
    requestsById[12].state = 'abandoned';
    assert.equal((await send('#12 x'))[0].text, '#12: already answered or abandoned');
    assert.equal((await send('/abandon 12'))[0].text, '#12: already answered or abandoned');
    assert.equal(calls.length, 0);
  });
});

test('answers on a dev project still execute directly (AC5)', async () => {
  await setup({}, async ({ send, calls }) => {
    const [r] = await send('#13 go ahead');
    assert.match(r.text, /^#13 answered/);
    assert.equal(r.action_state, null);
    await send('/abandon 13');
    assert.deepEqual(calls.map((c) => c[0]), ['direct-answer', 'direct-abandon']);
  });
});

test('confirm checks authorize(confirm) and, for deploy projects, confirm_deploy (AC6)', async () => {
  const caps = [];
  const deny = new Set();
  await setup({ authorize: (c, a, cap) => { caps.push(cap); return !deny.has(cap); } }, async ({ send, calls, actions, chatStore }) => {
    const [card] = await send('/run prod x');
    deny.add('confirm_deploy');
    const out = actions.confirm(card.id, { actor: 'admin' });
    assert.equal(out.status, 403);
    assert.equal(chatStore.get(card.id).action_state, 'pending', 'a denied confirm changes nothing');
    assert.ok(caps.includes('confirm_deploy'));
    deny.clear();
    deny.add('confirm');
    assert.equal(actions.confirm(card.id, { actor: 'admin' }).status, 403);
    assert.equal(calls.length, 0);
    deny.clear();
    assert.equal(actions.confirm(card.id, { actor: 'admin' }).status, 200);
  });
});

test('a deploy answer card uses the same validation as answerRequest (review 2)', async () => {
  await setup({}, async ({ send, calls }) => {
    const [bad] = await send('#12 9');
    assert.match(bad.text, /option must be an integer between 1 and/);
    assert.equal(bad.meta.action, undefined);
    assert.equal(calls.length, 0);
  });
});

// ---- cancel cards (interactive-long-running-jobs 006 AC4) ----

test('a cancel card on a deploy project cancels the job only on Confirm, as the confirming admin', async () => {
  const db = openDb(':memory:');
  try {
    migrate(db);
    const chatStore = createChatStore({ db });
    const core = createChatCore({ chatStore, logger: quiet });
    const repoStore = createRepoStore({ db });
    const cancels = [];
    const actions = createChatActions({
      chatStore, chat: core,
      repos: { get: (id) => (id === 'prod' ? { config: { id: 'prod', enabled: true, projectType: 'deploy' } } : null) },
      requests: { get: () => null },
      submit: () => { throw new Error('no'); }, answer: () => { throw new Error('no'); }, abandon: () => false,
      cancel: (i) => { cancels.push(i); return { ok: true, job: { id: i.id } }; },
      insertAudit: (e) => repoStore.insertAudit(e),
      logger: quiet,
    });
    core.addHandler(createCommandHandler({
      getDigest: () => ({ projects: [] }),
      jobs: { get: (id) => (id === 'job_1' ? { id, repo_id: 'prod', status: 'running' } : null), list: () => [] },
      cancel: () => { throw new Error('direct cancel must not run for deploy'); },
      actions,
    }));
    const { id, done } = await core.handleInbound({ conversationId: 'web', channel: 'web', author: 'ops', text: '/cancel job_1' });
    await done;
    const [card] = chatStore.listAfter('web', id).filter((m) => m.role !== 'user');
    assert.equal(card.action_state, 'pending');
    assert.equal(card.meta.action.type, 'cancel');
    assert.equal(cancels.length, 0);

    const out = actions.confirm(card.id, { actor: 'admin' });
    assert.equal(out.ok, true);
    assert.deepEqual(cancels, [{ id: 'job_1', actor: 'admin' }]);
    assert.equal(chatStore.get(card.id).action_state, 'confirmed');
    const reply = chatStore.listAfter('web', card.id).at(-1);
    assert.equal(reply.text, 'cancelled job job_1');
    assert.equal(reply.meta.job_id, 'job_1');
    assert.equal(actions.validateProposal({ type: 'cancel', project: 'prod', job_id: 'job_1' }).ok, false);
  } finally { closeDb(db); }
});

test('cancelling a cancel card leaves the job running; a refused cancel marks the card failed', async () => {
  const db = openDb(':memory:');
  try {
    migrate(db);
    const chatStore = createChatStore({ db });
    const core = createChatCore({ chatStore, logger: quiet });
    let result = { ok: false, status: 409, body: { error: 'job already finished' } };
    const cancels = [];
    const actions = createChatActions({
      chatStore, chat: core,
      repos: { get: () => ({ config: { id: 'prod', enabled: true, projectType: 'deploy' } }) },
      requests: { get: () => null }, submit: () => {}, answer: () => {}, abandon: () => false,
      cancel: (i) => { cancels.push(i); return result; },
      logger: quiet,
    });
    const mk = () => ({ id: chatStore.append({ conversationId: 'web', role: 'assistant', author: 'commands', text: 'Proposed: cancel on prod', meta: { action: { type: 'cancel', project: 'prod', job_id: 'j', text: 'cancel job j', deploy: true } }, actionState: 'pending' }) });
    const a = mk();
    assert.equal(actions.cancel(a.id, { actor: 'admin' }).ok, true);
    assert.equal(cancels.length, 0);
    const b = mk();
    const out = actions.confirm(b.id, { actor: 'admin' });
    assert.equal(out.ok, false);
    assert.equal(chatStore.get(b.id).action_state, 'failed');
  } finally { closeDb(db); }
});

test('a cancel card on a disabled deploy project can still be confirmed', async () => {
  const db = openDb(':memory:');
  try {
    migrate(db);
    const chatStore = createChatStore({ db });
    const core = createChatCore({ chatStore, logger: quiet });
    const cancels = [];
    const actions = createChatActions({
      chatStore, chat: core,
      repos: { get: () => ({ config: { id: 'prod', enabled: false, projectType: 'deploy' } }) },
      requests: { get: () => null }, submit: () => {}, answer: () => {}, abandon: () => false,
      cancel: (i) => { cancels.push(i); return { ok: true, job: { id: i.id } }; },
      logger: quiet,
    });
    const id = chatStore.append({ conversationId: 'web', role: 'assistant', author: 'commands', text: 'Proposed: cancel on prod', meta: { action: { type: 'cancel', project: 'prod', job_id: 'j', text: 'cancel job j', deploy: true } }, actionState: 'pending' });
    const out = actions.confirm(id, { actor: 'admin' });
    assert.equal(out.ok, true);
    assert.deepEqual(cancels, [{ id: 'j', actor: 'admin' }]);
  } finally { closeDb(db); }
});
