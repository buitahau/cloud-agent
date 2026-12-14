// Covers: src/chat/projectAgent.js, src/chat/answerReply.js, commands.js fall-through (orchestrator-chat 012 AC1-AC6).
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, closeDb } from '../src/db.js';
import { migrate } from '../src/db/migrations.js';
import { createChatStore } from '../src/chatStore.js';
import { createChatCore } from '../src/chat/core.js';
import { createCommandHandler, PROJECT_PLAIN_TEXT_RULE } from '../src/chat/commands.js';
import { createChatActions } from '../src/chat/actions.js';
import { createProjectAgentHandler } from '../src/chat/projectAgent.js';

const quiet = { error() {}, info() {} };
const cfg = {
  alpha: { id: 'alpha', projectType: 'dev', enabled: true },
  gamma: { id: 'gamma', projectType: 'deploy', enabled: true },
  off: { id: 'off', projectType: 'dev', enabled: false },
};
const mkReq = (o) => ({ id: 7, code: '#7', repo_id: 'alpha', job_id: 'j7', state: 'open', reason: 'asked', blocking: true, options: [], ...o });

async function setup(fn, { reqs = {}, answerOut, ahead = 0 } = {}) {
  const db = openDb(':memory:');
  try {
    migrate(db);
    const chatStore = createChatStore({ db });
    const core = createChatCore({ chatStore, logger: quiet });
    const calls = { submit: [], answer: [], orchestrator: 0, queue: [], asked: [] };
    const requests = { get: (id) => Object.values(reqs).find((r) => r.id === id) ?? null, openAny: (repo) => reqs[repo] ?? null };
    const repos = { get: (id) => (cfg[id] ? { config: cfg[id] } : null) };
    const answer = (input) => {
      calls.answer.push(input);
      return answerOut ? answerOut(input) : { ok: true, job: { id: 'job_ans' } };
    };
    const actions = createChatActions({
      chatStore, chat: core, repos, requests, answer, abandon: () => true, logger: quiet,
      submit: (input) => { calls.submit.push(input); return { ok: true, job: { id: 'job_new' } }; },
    });
    const digest = () => ({ projects: [] });
    core.addHandler(createCommandHandler({ getDigest: digest, requests, answer, abandon: () => true, actions, ask: (ctx) => { calls.asked.push(ctx.text); return true; } }));
    core.addHandler(createProjectAgentHandler({ requests, answer, actions, repos, getQueueInfo: (id) => { calls.queue.push(id); return ahead; } }));
    core.addHandler((ctx) => { calls.orchestrator++; ctx.reply({ text: 'orchestrator' }); return true; });
    const sendTo = (conversationId) => async (text) => {
      const { id, done } = await core.handleInbound({ conversationId, channel: 'web', author: 'ops', text });
      await done;
      return chatStore.listAfter(conversationId, id).filter((m) => m.role !== 'user');
    };
    await fn({ send: sendTo('project:alpha'), sendTo, calls, chatStore, actions });
  } finally { closeDb(db); }
}

test('AC1: plain text answers the open request with the exact text and links the resume job', async () => {
  await setup(async ({ send, calls }) => {
    const [r] = await send('use the blue one');
    assert.equal(r.text, '#7 answered; resume job job_ans queued');
    assert.equal(r.meta.job_id, 'job_ans');
    assert.deepEqual(calls.answer, [{ id: 7, body: { text: 'use the blue one' }, actor: 'ops' }]);
    assert.equal(calls.submit.length, 0);
    assert.equal(calls.orchestrator, 0);
  }, { reqs: { alpha: mkReq() } });
});

test('AC1: a bare number on a request without options is the text; a number with options is handled by AC2', async () => {
  await setup(async ({ send, calls }) => {
    await send('3');
    assert.deepEqual(calls.answer[0].body, { text: '3' });
  }, { reqs: { alpha: mkReq() } });
});

test('AC1: an advisory (failed / timeout) request is resumed and the reply says so', async () => {
  for (const [reason, label] of [['failed', 'failed'], ['timeout', 'timed-out']]) {
    await setup(async ({ send, calls }) => {
      const [r] = await send('try again with more care');
      assert.equal(r.text, `#7 (${label} job) resumed with your text; use /run <prompt> for a fresh job`);
      assert.equal(r.meta.job_id, 'job_ans');
      assert.equal(calls.answer.length, 1);
      assert.equal(calls.submit.length, 0);
    }, { reqs: { alpha: mkReq({ reason, blocking: false }) } });
  }
});

test('AC1: the request closed by a racing answer gives "already answered" and no new run', async () => {
  await setup(async ({ send, calls }) => {
    const [r] = await send('late answer');
    assert.equal(r.text, '#7: already answered or abandoned');
    assert.equal(calls.submit.length, 0);
    assert.equal(calls.orchestrator, 0);
  }, { reqs: { alpha: mkReq() }, answerOut: () => ({ ok: false, status: 409, body: { error: 'already answered or abandoned' } }) });
});

test('AC2: a bare option number in range picks the option; out of range is refused and nothing runs', async () => {
  await setup(async ({ send, calls }) => {
    await send('2');
    assert.deepEqual(calls.answer[0].body, { option: 2 });
    assert.equal((await send('5'))[0].text, '#7: option 5 does not exist (1–2)');
    assert.equal((await send('0'))[0].text, '#7: option 0 does not exist (1–2)');
    assert.equal(calls.answer.length, 1, 'only the valid option was sent');
    assert.equal(calls.submit.length, 0);
    await send('red please');
    assert.deepEqual(calls.answer[1].body, { text: 'red please' }, 'free text is still an answer');
  }, { reqs: { alpha: mkReq({ options: ['blue', 'green'] }) } });
});

test('AC3: no open request starts a run with the text as prompt; the queue suffix shows when jobs are active', async () => {
  await setup(async ({ send, calls }) => {
    const [r] = await send('also add a CHANGELOG entry');
    assert.equal(r.text, 'started job job_new on alpha');
    assert.equal(r.meta.job_id, 'job_new');
    assert.deepEqual(calls.submit.map((c) => [c.body.prompt, c.actor]), [['also add a CHANGELOG entry', 'ops']]);
    assert.equal(calls.answer.length, 0);
    assert.equal(calls.orchestrator, 0);
  });
  await setup(async ({ send }) => {
    assert.equal((await send('next'))[0].text, 'started job job_new on alpha (queued behind 2 job(s))');
  }, { ahead: 2 });
});

test('AC4: a deploy project stores an answer card (open request) or a run card (none); nothing runs', async () => {
  await setup(async ({ sendTo, calls }) => {
    const [card] = await sendTo('project:gamma')('go ahead');
    assert.equal(card.action_state, 'pending');
    assert.equal(card.meta.action.type, 'answer');
    assert.equal(card.meta.action.request_id, 8);
    assert.equal(card.meta.action.text, 'go ahead');
    assert.equal(calls.answer.length + calls.submit.length, 0);
  }, { reqs: { gamma: mkReq({ id: 8, repo_id: 'gamma' }) } });
  await setup(async ({ sendTo, calls }) => {
    const [card] = await sendTo('project:gamma')('ship it');
    assert.equal(card.meta.action.type, 'run');
    assert.equal(card.meta.action.text, 'ship it');
    assert.equal(calls.answer.length + calls.submit.length, 0);
  });
});

test('AC5: a disabled project refuses; a cwd-changed 409 shows the error and the job link', async () => {
  await setup(async ({ sendTo, calls }) => {
    assert.equal((await sendTo('project:off')('do it'))[0].text, 'project is disabled');
    assert.equal(calls.submit.length, 0);
  });
  await setup(async ({ send }) => {
    const [r] = await send('continue');
    assert.match(r.text, /^#7: project workspace is not the folder this session ran in; use fresh run on the job page$/);
    assert.equal(r.meta.job_id, 'j7');
  }, {
    reqs: { alpha: mkReq() },
    answerOut: () => ({ ok: false, status: 409, body: { error: 'project workspace is not the folder this session ran in', fallback: 'fresh-run' } }),
  });
});

test('AC6: a /name that is not a chat command is plain text in a project chat; in web it is unknown', async () => {
  const text = '/implement-ticket docs/tasks/x/003-foo.md';
  await setup(async ({ send, calls }) => {
    assert.equal((await send(text))[0].text, 'started job job_new on alpha');
    assert.equal(calls.submit[0].body.prompt, text);
  });
  await setup(async ({ send, calls }) => {
    await send(text);
    assert.deepEqual(calls.answer[0].body, { text });
  }, { reqs: { alpha: mkReq() } });
  await setup(async ({ sendTo, calls }) => {
    assert.equal((await sendTo('web')(text))[0].text, 'unknown command, see /help');
    assert.equal(calls.submit.length, 0);
  });
});

test('AC6 (013): /ask in a project chat goes to the assistant, never to the agent; in web it points to plain text', async () => {
  await setup(async ({ send, sendTo, calls }) => {
    await send('/ask what changed?');
    assert.deepEqual(calls.asked, ['/ask what changed?']);
    assert.equal(calls.submit.length + calls.answer.length + calls.orchestrator, 0);
    assert.equal((await sendTo('web')('/ask what changed?'))[0].text, 'use plain text in the global chat');
    assert.equal(calls.asked.length, 1);
  }, { reqs: { alpha: mkReq() } });
});

test('known commands and #N still go to the command handler; web plain text reaches the orchestrator', async () => {
  await setup(async ({ send, sendTo, calls }) => {
    assert.match((await send('/help'))[0].text, /\/run <prompt>/);
    assert.equal((await send('/run build it'))[0].text, 'started job job_new on alpha');
    assert.equal((await send('#7 yes'))[0].text, '#7 answered; resume job job_ans queued');
    assert.equal(calls.queue.length, 0, 'the agent handler was not involved');
    assert.equal((await sendTo('web')('hello there'))[0].text, 'orchestrator');
    assert.equal(calls.orchestrator, 1);
  }, { reqs: { alpha: mkReq() } });
});

test('AC6: /help ends with the plain-text rule in a project chat only', async () => {
  await setup(async ({ send, sendTo }) => {
    assert.equal((await send('/help'))[0].text.split('\n').at(-1), PROJECT_PLAIN_TEXT_RULE);
    assert.ok(!(await sendTo('web')('/help'))[0].text.includes('Plain text'));
  });
});
