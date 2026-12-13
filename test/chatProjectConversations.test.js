// Covers: src/chat/conversations.js, project scope of src/chat/core.js, commands.js, actions.js (orchestrator-chat 009 AC3-AC6).
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, closeDb } from '../src/db.js';
import { migrate } from '../src/db/migrations.js';
import { createChatStore } from '../src/chatStore.js';
import { createChatCore } from '../src/chat/core.js';
import { createCommandHandler } from '../src/chat/commands.js';
import { createChatActions } from '../src/chat/actions.js';
import { parseConversation, projectOfConversation, createProjectPlainTextHandler, PROJECT_PLAIN_TEXT_REPLY } from '../src/chat/conversations.js';
import { buildDigest } from '../src/digest.js';

const NOW = Date.parse('2026-12-09T12:00:00.000Z');
const quiet = { error() {}, info() {} };
const status = (extra = {}) => ({ project_type: 'dev', description: null, enabled: true, health: 'ok', queued: 0, in_place: false, status_file: false, ...extra });
const job = (repo) => ({ id: `job_${repo}`, repo_id: repo, status: 'running', started_at: new Date(NOW - 60000).toISOString(), finished_at: null, result: null, claude: null, workspace: null });
const REQS = {
  1: { id: 1, code: '#1', repo_id: 'alpha', job_id: 'j1', state: 'open', options: [] },
  2: { id: 2, code: '#2', repo_id: 'beta', job_id: 'j2', state: 'open', options: [] },
};
const digestDeps = () => {
  const projects = { alpha: status({ status_file: true }), beta: status({ status_file: true }), gamma: status({ project_type: 'deploy' }), off: status({ enabled: false }) };
  return {
    repos: { ids: () => Object.keys(projects), status: (id) => projects[id], hasStatusFile: () => false },
    store: { list: () => [job('alpha'), job('beta')], get: (id) => job(id.slice(4)), lastEventAt: () => new Date(NOW - 5000).toISOString() },
    worker: { stats: () => ({ running: [{ repoId: 'alpha', jobId: 'job_alpha' }, { repoId: 'beta', jobId: 'job_beta' }], queued: 0 }) },
    jobsPersisted: true,
    now: () => NOW,
    listOpenRequests: () => Object.values(REQS).map((r) => ({ ...r, reason: 'asked', blocking: true, question: `Q${r.id}?` })),
    readStatusFile: (repo) => ({ text: `STATUS ${repo?.id ?? ''}`, truncated: false }),
  };
};

async function withProject(fn, { orchestrator } = {}) {
  const db = openDb(':memory:');
  try {
    migrate(db);
    const chatStore = createChatStore({ db });
    const core = createChatCore({ chatStore, logger: quiet });
    const calls = { submit: [], answer: [], abandon: [] };
    const cfg = { alpha: { id: 'alpha', projectType: 'dev', enabled: true }, gamma: { id: 'gamma', projectType: 'deploy', enabled: true }, off: { id: 'off', projectType: 'dev', enabled: false }, beta: { id: 'beta', projectType: 'dev', enabled: true } };
    const requests = { get: (id) => REQS[id] ?? null };
    const answer = (input) => { calls.answer.push(input); return { ok: true, job: { id: 'job_ans' } }; };
    const abandon = (id) => { calls.abandon.push(id); return true; };
    const actions = createChatActions({
      chatStore, chat: core, repos: { get: (id) => (cfg[id] ? { config: cfg[id] } : null) }, requests,
      submit: (input) => { calls.submit.push(input); return { ok: true, job: { id: 'job_new' } }; }, answer, abandon, logger: quiet,
    });
    const deps = digestDeps();
    core.addHandler(createCommandHandler({ getDigest: (o = {}) => buildDigest(deps, { view: 'admin', project: o.project ?? null }), requests, answer, abandon, actions }));
    core.addHandler(createProjectPlainTextHandler());
    core.addHandler((ctx) => { orchestrator?.(ctx); ctx.reply({ text: 'orchestrator' }); return true; });
    const sendTo = (conversationId) => async (text) => {
      const { id, done } = await core.handleInbound({ conversationId, channel: 'web', author: 'ops', text });
      await done;
      return chatStore.listAfter(conversationId, id).filter((m) => m.role !== 'user');
    };
    await fn({ sendTo, send: sendTo('project:alpha'), global: sendTo('web'), calls, chatStore, actions });
  } finally { closeDb(db); }
}

test('parseConversation and ctx.project: web -> null, project:<id> -> id, anything else rejected (AC3-AC6)', () => {
  assert.deepEqual(parseConversation('web'), { kind: 'web' });
  assert.deepEqual(parseConversation('project:a-b1'), { kind: 'project', repoId: 'a-b1' });
  for (const v of ['project:', 'project:Bad!', 'zalo:x', 'foo', undefined, 5, `project:${'a'.repeat(41)}`]) assert.equal(parseConversation(v), null, String(v));
  assert.equal(projectOfConversation('project:alpha'), 'alpha');
  assert.equal(projectOfConversation('web'), null);
});

test('ctx.project is set for project:<id> and null for web (AC3-AC6)', async () => {
  const db = openDb(':memory:');
  try {
    migrate(db);
    const core = createChatCore({ chatStore: createChatStore({ db }), logger: quiet });
    const seen = [];
    core.addHandler((ctx) => { seen.push(ctx.project); ctx.reply({ text: 'ok' }); return true; });
    for (const c of ['web', 'project:alpha']) await (await core.handleInbound({ conversationId: c, channel: 'web', author: 'ops', text: 'hi' })).done;
    assert.deepEqual(seen, [null, 'alpha']);
  } finally { closeDb(db); }
});

test('/status without argument shows this project with its status file; /status <other> shows the other (AC3)', async () => {
  await withProject(async ({ send, global }) => {
    const [own] = await send('/status');
    assert.match(own.text, /alpha/);
    assert.doesNotMatch(own.text, /beta/);
    assert.match(own.text, /--- status file ---/);
    assert.ok(own.meta.command === 'status');
    const [other] = await send('/status beta');
    assert.match(other.text, /beta/);
    assert.match(other.text, /--- status file ---/);
    const [all] = await global('/status');
    assert.match(all.text, /alpha/);
    assert.match(all.text, /beta/);
  });
});

test('/running and /stuck list only this project; /help lists the project forms (AC3)', async () => {
  await withProject(async ({ send, global }) => {
    const [r] = await send('/running');
    assert.match(r.text, /alpha/);
    assert.doesNotMatch(r.text, /beta/);
    const [s] = await send('/stuck');
    assert.match(s.text, /alpha/);
    assert.doesNotMatch(s.text, /beta/);
    assert.deepEqual(s.meta.request_ids, [1]);
    const [h] = await send('/help');
    assert.match(h.text, /\/run <prompt>/);
    assert.doesNotMatch(h.text, /\/run <project>/);
    assert.match((await global('/help'))[0].text, /\/run <project> <prompt>/);
    assert.match((await global('/running'))[0].text, /beta/);
  });
});

test('/run <prompt>: dev project starts a job at once with the whole argument as prompt (AC4)', async () => {
  await withProject(async ({ send, calls }) => {
    const [r] = await send('/run beta fix the thing\nplease');
    assert.equal(r.text, 'started job job_new on alpha');
    assert.equal(r.meta.job_id, 'job_new');
    assert.equal(calls.submit.length, 1);
    assert.equal(calls.submit[0].repo.id, 'alpha');
    assert.deepEqual(calls.submit[0].body, { prompt: 'beta fix the thing\nplease' });
    assert.equal(calls.submit[0].actor, 'ops');
    assert.match((await send('/run'))[0].text, /^usage: \/run <prompt>/);
    assert.equal(calls.submit.length, 1);
  });
});

test('/run <prompt> on a deploy project stores a pending run card; on a disabled project it refuses (AC4)', async () => {
  await withProject(async ({ sendTo, calls }) => {
    const [card] = await sendTo('project:gamma')('/run ship it');
    assert.equal(card.action_state, 'pending');
    assert.deepEqual(card.meta.action, { type: 'run', project: 'gamma', text: 'ship it', deploy: true });
    const [off] = await sendTo('project:off')('/run anything');
    assert.equal(off.text, 'off is disabled');
    assert.equal(calls.submit.length, 0);
  });
});

test('#N, /answer N and /abandon N work for this project and refuse another project, leaving it open (AC5)', async () => {
  await withProject(async ({ send, calls }) => {
    assert.match((await send('#1 yes'))[0].text, /^#1 answered/);
    assert.match((await send('/answer 1 yes'))[0].text, /^#1 answered/);
    assert.equal((await send('/abandon 1'))[0].text, '#1 abandoned');
    assert.equal(calls.answer.length, 2);
    assert.deepEqual(calls.abandon, [1]);
    const msg = "request #2 belongs to beta; answer it in the global chat or in that project's chat";
    for (const t of ['#2 yes', '/answer 2 yes', '/abandon 2']) assert.equal((await send(t))[0].text, msg, t);
    assert.equal(calls.answer.length, 2, 'nothing was answered');
    assert.deepEqual(calls.abandon, [1], 'nothing was abandoned');
    assert.equal(REQS[2].state, 'open');
  });
});

test('the global chat still answers any project request (AC5)', async () => {
  await withProject(async ({ global, calls }) => {
    assert.match((await global('#2 yes'))[0].text, /^#2 answered/);
    assert.equal(calls.answer.length, 1);
  });
});

test('plain text in a project conversation gets the interim reply and no orchestrator turn; web still reaches it (AC6)', async () => {
  let turns = 0;
  await withProject(async ({ send, global }) => {
    const [r] = await send('what is going on?');
    assert.equal(r.text, PROJECT_PLAIN_TEXT_REPLY);
    assert.equal(r.role, 'system');
    assert.equal(turns, 0);
    assert.equal((await global('what is going on?'))[0].text, 'orchestrator');
    assert.equal(turns, 1);
  }, { orchestrator: () => { turns++; } });
});

test('a card confirmed from a project conversation posts its result there (AC4)', async () => {
  await withProject(async ({ sendTo, chatStore, actions, calls }) => {
    const [card] = await sendTo('project:gamma')('/run ship it');
    const out = actions.confirm(card.id, { actor: 'ops' });
    assert.equal(out.ok, true);
    assert.equal(calls.submit.length, 1);
    const last = chatStore.listAfter('project:gamma').at(-1);
    assert.equal(last.text, 'started job job_new on gamma');
    assert.deepEqual(chatStore.listAfter('web'), []);
  });
});
