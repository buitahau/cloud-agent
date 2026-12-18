// Covers: interactive-long-running-jobs task 021 (project chat routes plain text to the running job), AC1-AC5.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { openDb, closeDb } from '../src/db.js';
import { migrate } from '../src/db/migrations.js';
import { createChatStore } from '../src/chatStore.js';
import { createChatCore } from '../src/chat/core.js';
import { createCommandHandler, PROJECT_PLAIN_TEXT_RULE } from '../src/chat/commands.js';
import { createChatActions } from '../src/chat/actions.js';
import { createProjectAgentHandler, activeJobOf } from '../src/chat/projectAgent.js';
import { sendToJobNow } from '../src/jobs.js';

const quiet = { error() {}, info() {} };
const cfg = {
  alpha: { id: 'alpha', projectType: 'dev', enabled: true },
  gamma: { id: 'gamma', projectType: 'deploy', enabled: true },
};
const mkReq = (o) => ({ id: 7, code: '#7', repo_id: 'alpha', job_id: 'j7', state: 'open', reason: 'asked', blocking: true, options: [], ...o });

/** `jobs`: the store's job list; `message`: fake of sendToJobNow. */
async function setup(fn, { jobs = [], reqs = {}, message } = {}) {
  const db = openDb(':memory:');
  try {
    migrate(db);
    const chatStore = createChatStore({ db });
    const core = createChatCore({ chatStore, logger: quiet });
    const calls = { submit: [], answer: [], message: [] };
    const requests = { get: (id) => Object.values(reqs).find((r) => r.id === id) ?? null, openAny: (repo) => reqs[repo] ?? null };
    const repos = { get: (id) => (cfg[id] ? { config: cfg[id] } : null) };
    const sendMessage = (input) => {
      calls.message.push(input);
      return message ? message(input) : { ok: true, id: input.id, status: 'running', delivered_via: 'interrupt', next_job_id: null };
    };
    const answer = (input) => { calls.answer.push(input); return { ok: true, job: { id: 'job_ans' } }; };
    const actions = createChatActions({
      chatStore, chat: core, repos, requests, answer, abandon: () => true, message: sendMessage, logger: quiet,
      submit: (input) => { calls.submit.push(input); return { ok: true, job: { id: 'job_new' } }; },
    });
    core.addHandler(createCommandHandler({ getDigest: () => ({ projects: [] }), requests, answer, abandon: () => true, actions, ask: () => true }));
    core.addHandler(createProjectAgentHandler({ requests, answer, actions, repos, sendMessage, getActiveJob: (id) => activeJobOf(jobs, id), getQueueInfo: () => 0 }));
    core.addHandler((ctx) => { ctx.reply({ text: 'orchestrator' }); return true; });
    const sendTo = (conversationId) => async (text) => {
      const { id, done } = await core.handleInbound({ conversationId, channel: 'web', author: 'ops', text });
      await done;
      return chatStore.listAfter(conversationId, id).filter((m) => m.role !== 'user');
    };
    await fn({ send: sendTo('project:alpha'), sendTo, calls, chatStore, actions });
  } finally { closeDb(db); }
}

const job = (o) => ({ id: 'j1', repo_id: 'alpha', status: 'running', ...o });

test('AC1: plain text and repo slash commands go to the running job; reply names it; no new job', async () => {
  await setup(async ({ send, calls }) => {
    for (const text of ['use the blue one', '/implement-ticket docs/tasks/x.md']) {
      const [r] = await send(text);
      assert.equal(r.text, 'sent to job j1; the agent continues with your message');
      assert.equal(r.meta.job_id, 'j1');
    }
    assert.deepEqual(calls.message[0], { id: 'j1', body: { text: 'use the blue one' }, actor: 'ops', repoId: 'alpha' });
    assert.equal(calls.message.length, 2);
    assert.equal(calls.submit.length, 0);
    assert.equal(calls.answer.length, 0);
  }, { jobs: [job()] });
});

test('AC1: a refusal of sendToJob is reported with the job id, nothing else runs', async () => {
  await setup(async ({ send, calls }) => {
    const [r] = await send('hello');
    assert.equal(r.text, 'job j1: job is being cancelled');
    assert.equal(calls.submit.length, 0);
  }, { jobs: [job()], message: () => ({ ok: false, status: 409, body: { error: 'job is being cancelled' } }) });
});

test('AC1: a running job of another project is not a target', async () => {
  await setup(async ({ send, calls }) => {
    const [r] = await send('hello');
    assert.equal(r.text, 'started job job_new on alpha');
    assert.equal(calls.message.length, 0);
  }, { jobs: [job({ repo_id: 'gamma' })] });
});

test('AC2: a queued or pulling job only: "has not started yet", nothing is created or sent', async () => {
  for (const status of ['queued', 'pulling']) {
    await setup(async ({ send, calls }) => {
      const [r] = await send('hello');
      assert.equal(r.text, 'job j1 has not started yet; send it when it runs, or /cancel it');
      assert.equal(r.meta.job_id, 'j1');
      assert.equal(calls.submit.length + calls.message.length + calls.answer.length, 0);
    }, { jobs: [job({ status })] });
  }
});

test('AC2: a queued message hand-off run still takes the message', async () => {
  await setup(async ({ send, calls }) => {
    const [r] = await send('and also this');
    assert.match(r.text, /^sent to job j2;/);
    assert.equal(calls.message[0].id, 'j2');
  }, { jobs: [job({ id: 'j2', status: 'queued', continue_reason: 'message', handoff: { x: 1 } })] });
});

test('AC2: no unfinished job: existing paths (answer the open request, else a new run)', async () => {
  await setup(async ({ send, calls }) => {
    assert.equal((await send('yes'))[0].text, '#7 answered; resume job job_ans queued');
    assert.equal(calls.message.length, 0);
  }, { jobs: [job({ status: 'succeeded' })], reqs: { alpha: mkReq() } });
  await setup(async ({ send, calls }) => {
    assert.equal((await send('build it'))[0].text, 'started job job_new on alpha');
    assert.equal(calls.message.length, 0);
  }, { jobs: [job({ status: 'failed' })] });
});

test('AC2: activeJobOf prefers running over pulling over queued', () => {
  const list = [job({ id: 'q', status: 'queued' }), job({ id: 'r', status: 'running' }), job({ id: 'p', status: 'pulling' })];
  assert.equal(activeJobOf(list, 'alpha').id, 'r');
  assert.equal(activeJobOf(list.filter((j) => j.id !== 'r'), 'alpha').id, 'p');
  assert.equal(activeJobOf(list, 'other'), null);
});

test('AC3: a deploy project stores a pending message card with the exact text; nothing is sent until Confirm', async () => {
  await setup(async ({ sendTo, calls, chatStore, actions }) => {
    const [card] = await sendTo('project:gamma')('  deploy it now\nplease ');
    assert.equal(card.action_state, 'pending');
    assert.deepEqual(card.meta.action, { type: 'message', project: 'gamma', job_id: 'j9', text: 'deploy it now\nplease', deploy: true });
    assert.equal(calls.message.length, 0);
    const out = actions.confirm(card.id, { actor: 'boss' });
    assert.equal(out.ok, true);
    assert.deepEqual(calls.message, [{ id: 'j9', body: { text: 'deploy it now\nplease' }, actor: 'boss', repoId: 'gamma' }]);
    assert.equal(chatStore.get(card.id).action_state, 'confirmed');
    const last = chatStore.listAfter(card.conversation_id, card.id).at(-1);
    assert.equal(last.text, 'sent to job j9; the agent continues with your message');
  }, { jobs: [job({ id: 'j9', repo_id: 'gamma' })] });
});

test('AC3: Confirm after the job ended fails the card with "job is not running" (real sendToJobNow)', async () => {
  const finished = { id: 'j9', repo_id: 'gamma', status: 'running' };
  const store = { get: () => finished };
  const worker = { interject: () => { throw new Error('must not be called'); } };
  await setup(async ({ sendTo, actions, chatStore }) => {
    const [card] = await sendTo('project:gamma')('go');
    finished.status = 'succeeded';
    const out = actions.confirm(card.id, { actor: 'boss' });
    assert.equal(out.ok, false);
    assert.equal(out.body.error, 'job is not running');
    assert.equal(chatStore.get(card.id).action_state, 'failed');
  }, { jobs: [finished], message: (input) => sendToJobNow({ store, worker }, input) });
});

test('AC3: Cancel on the card sends nothing; LLM proposals cannot create message cards', async () => {
  await setup(async ({ sendTo, calls, actions }) => {
    const [card] = await sendTo('project:gamma')('go');
    assert.equal(actions.cancel(card.id, { actor: 'boss' }).ok, true);
    assert.equal(calls.message.length, 0);
    assert.equal(actions.validateProposal({ type: 'message', project: 'gamma', text: 'x' }).ok, false);
  }, { jobs: [job({ id: 'j9', repo_id: 'gamma' })] });
});

test('AC1: sendToJobNow interjects and audits without waiting for the handoff', () => {
  const audits = [];
  const running = { id: 'j1', repo_id: 'alpha', status: 'running' };
  const worker = { interject: (id, text, actor) => ({ ok: true, via: 'interrupt', next: new Promise(() => {}), seen: [id, text, actor] }) };
  const requests = { insertAudit: (a) => audits.push(a) };
  const out = sendToJobNow({ store: { get: () => running }, worker, requests, logger: quiet }, { id: 'j1', body: { text: 'hi' }, actor: 'ops', repoId: 'alpha' });
  assert.deepEqual(out, { ok: true, id: 'j1', status: 'running', delivered_via: 'interrupt', next_job_id: null });
  assert.equal(audits[0].action, 'job.message');
  assert.deepEqual(audits[0].details, { job: 'j1', next_job: null, bytes: 2 });
});

test('AC4: /run <prompt> still starts a new job while one runs; /help carries the rule', async () => {
  await setup(async ({ send, calls }) => {
    assert.equal((await send('/run build it'))[0].text, 'started job job_new on alpha');
    assert.equal(calls.message.length, 0);
    const help = (await send('/help'))[0].text;
    assert.equal(help.split('\n').at(-1), PROJECT_PLAIN_TEXT_RULE);
    assert.ok(help.includes('While a job runs, plain text goes to that job.'));
  }, { jobs: [job()] });
});

test('AC5: banner text names the running job; null when none', async () => {
  const source = fs.readFileSync(new URL('../web/src/lib/chat.ts', import.meta.url), 'utf8');
  const C = await import(`data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(source))}`);
  assert.equal(C.runningJobBanner('abc123', 'running'), 'Job abc123 is running: messages go to the agent. Use /run for a new job, /cancel to stop it.');
  assert.equal(C.runningJobBanner('abc123', 'pulling'), null);
  assert.equal(C.runningJobBanner('abc123'), null);
  assert.equal(C.runningJobBanner(null, 'running'), null);
  assert.equal(C.runningJobBanner(undefined), null);
  assert.equal(C.actionOf({ action: { type: 'message', project: 'p', text: 't', job_id: 'j' } })?.type, 'message');
  const d = fs.readFileSync(new URL('../web/src/components/chat/ProjectChatDrawer.tsx', import.meta.url), 'utf8');
  // Source checks are a smoke test only; the rendered banner is covered by E2E-3.
  assert.match(d, /running_job_status/);
  assert.match(d, /data-testid="running-job-banner"/);
  assert.match(d, /\/jobs\/\$\{encodeURIComponent\(runningJobId\)\}/);
});
