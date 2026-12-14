// Covers: src/chat/commands.js (orchestrator-chat 003 AC1-AC6).
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, closeDb } from '../src/db.js';
import { migrate } from '../src/db/migrations.js';
import { createChatStore } from '../src/chatStore.js';
import { createChatCore, STUB_REPLY } from '../src/chat/core.js';
import { parseCommand, createCommandHandler, COMMANDS } from '../src/chat/commands.js';
import { buildDigest, renderDigestText } from '../src/digest.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRepoStore } from '../src/repoStore.js';
import { createKeyRing } from '../src/secrets.js';
import { createRequestStore, abandonRequest } from '../src/requestStore.js';
import { createJobStore } from '../src/jobStore.js';
import { answerRequest } from '../src/jobs.js';

const NOW = Date.parse('2026-12-09T12:00:00.000Z');
const ago = (s) => new Date(NOW - s * 1000).toISOString();
const status = (extra = {}) => ({ project_type: 'dev', description: null, enabled: true, health: 'ok', queued: 0, in_place: false, status_file: false, ...extra });
const quiet = { error() {} };

function digestDeps({ running = true, request = true } = {}) {
  const projects = { alpha: status(), beta: status({ queued: 2, status_file: true }), gamma: status() };
  const job = { id: 'job_1', repo_id: 'alpha', status: 'running', started_at: ago(720), finished_at: null, result: null, claude: null, workspace: null };
  return {
    repos: { ids: () => Object.keys(projects), status: (id) => projects[id], hasStatusFile: () => false },
    store: { list: () => (running ? [job] : []), get: () => job, lastEventAt: () => ago(90) },
    worker: { stats: () => ({ running: running ? [{ repoId: 'alpha', jobId: 'job_1' }] : [], queued: 2 }) },
    jobsPersisted: true,
    now: () => NOW,
    listOpenRequests: () => (request ? [{ repo_id: 'gamma', id: 7, code: '#7', job_id: 'j', reason: 'asked', blocking: true, question: 'Which DB?', options: [] }] : []),
    readStatusFile: () => ({ text: 'STATUS HEAD', truncated: false }),
  };
}

async function withChat(opts, fn) {
  const db = openDb(':memory:');
  try {
    migrate(db);
    const chatStore = createChatStore({ db });
    const core = createChatCore({ chatStore, logger: quiet });
    const deps = digestDeps(opts);
    let digestCalls = 0;
    core.addHandler(createCommandHandler({ getDigest: (o = {}) => { digestCalls++; return buildDigest(deps, { view: 'admin', project: o.project ?? null }); } }));
    const send = async (text) => {
      const { id, done } = await core.handleInbound({ conversationId: 'web', channel: 'web', author: 'ops', text });
      await done;
      return chatStore.listAfter('web', id).filter((m) => m.role !== 'user');
    };
    await fn({ send, deps, digestCalls: () => digestCalls });
  } finally { closeDb(db); }
}

test('parseCommand: spacing, case, # codes, free text (AC5)', () => {
  assert.deepEqual(parseCommand('/status'), { name: 'status', args: '' });
  assert.deepEqual(parseCommand('  /STATUS   Alpha  '), { name: 'status', args: 'Alpha' });
  assert.deepEqual(parseCommand('/run p do a\nmulti-line'), { name: 'run', args: 'p do a\nmulti-line' });
  assert.deepEqual(parseCommand('#12 use postgres'), { name: '#12', args: 'use postgres' });
  assert.deepEqual(parseCommand('/'), { name: '', args: '' });
  for (const t of ['hello', 'say /status', '', '#x', 'a/b', '/etc/hosts', '/foo/bar']) assert.equal(parseCommand(t), null);
});

test('/status replies with the rendered digest of all projects (AC1)', async () => {
  await withChat({}, async ({ send, deps }) => {
    const [r] = await send('/status');
    assert.equal(r.role, 'assistant');
    assert.equal(r.author, 'commands');
    assert.equal(r.meta.command, 'status');
    assert.equal(r.text, renderDigestText(buildDigest(deps)));
  });
});

test('/status <project> adds the status-file head; unknown project is reported (AC1)', async () => {
  await withChat({}, async ({ send, deps }) => {
    const [r] = await send('/Status BETA');
    assert.match(r.text, /^running/);
    assert.match(r.text, /beta:/);
    assert.doesNotMatch(r.text, /alpha:/);
    assert.match(r.text, /STATUS HEAD/);
    assert.equal(r.text.split('\n')[0], renderDigestText(buildDigest(deps, { project: 'beta' })).split('\n')[0]);
    const [u] = await send('/status nope');
    assert.equal(u.text, 'unknown project nope; try /status');
  });
});

test('/running lists running and queued jobs, or says nothing is running (AC2)', async () => {
  await withChat({}, async ({ send }) => {
    const [r] = await send('/running');
    assert.equal(r.text, 'alpha job_1 running 12m, silent 1m\nbeta 2 queued (not started)');
  });
  await withChat({ running: false }, async ({ send, deps }) => {
    deps.worker.stats = () => ({ running: [], queued: 0 });
    deps.repos.status = () => status();
    const [r] = await send('/running');
    assert.equal(r.text, 'nothing is running');
  });
});

test('/stuck lists open requests, or says none needs an answer (AC3)', async () => {
  await withChat({}, async ({ send }) => {
    const [r] = await send('/stuck');
    assert.equal(r.text, '#7 gamma — asked — Which DB?');
  });
  await withChat({ request: false }, async ({ send }) => {
    assert.equal((await send('/stuck'))[0].text, 'no project needs an answer');
  });
});

test('/help lists every command including answer, abandon and run (AC4)', async () => {
  await withChat({}, async ({ send }) => {
    const [r] = await send('/help');
    for (const [usage] of COMMANDS) assert.ok(r.text.includes(usage), usage);
    for (const name of ['/status', '/running', '/stuck', '/answer', '/abandon', '/run', '/help']) assert.ok(r.text.includes(name), name);
    assert.equal(r.text.split('\n').length, COMMANDS.length);
  });
});

test('unknown command replies "unknown command, see /help"; commands are case-insensitive (AC5)', async () => {
  await withChat({}, async ({ send }) => {
    assert.equal((await send('/foo'))[0].text, 'unknown command, see /help');
    assert.equal((await send('/'))[0].text, 'unknown command, see /help');
    assert.equal((await send('/HELP'))[0].meta.command, 'help');
  });
});

test('commands are answered from the digest only; no claude runner exists to spawn (AC5)', async () => {
  // The handler's only dependency is getDigest; any other dependency would be a spawn path. It must be the only call.
  await withChat({}, async ({ send, digestCalls }) => {
    await send('/running');
    assert.equal(digestCalls(), 1);
    await send('/help');
    assert.equal(digestCalls(), 1, '/help needs no digest');
  });
});

test('free text and delegated commands are not taken here; free text gets the not-enabled reply (AC6)', async () => {
  assert.equal(STUB_REPLY, 'the assistant is not enabled yet; see /help');
  await withChat({}, async ({ send }) => {
    for (const t of ['hello there', '#7 use pg', '/answer 7 x', '/abandon 7', '/run alpha go']) {
      const [r] = await send(t);
      assert.equal(r.role, 'system', t);
      assert.equal(r.text, STUB_REPLY, t);
    }
  });
});

// ---- orchestrator-chat 004: answer / abandon ----

const openReq = (extra = {}) => ({ id: 12, code: '#12', repo_id: 'gamma', job_id: 'job_9', state: 'open', options: ['yes', 'no', 'maybe'], ...extra });

async function withRequests({ request = openReq(), authorize, answerResult, abandonResult = true } = {}, fn) {
  const db = openDb(':memory:');
  try {
    migrate(db);
    const chatStore = createChatStore({ db });
    const core = createChatCore({ chatStore, logger: quiet, ...(authorize ? { authorize } : {}) });
    const calls = [];
    core.addHandler(createCommandHandler({
      getDigest: (o = {}) => buildDigest(digestDeps(), { view: 'admin', project: o.project ?? null }),
      requests: { get: (id) => (request && id === request.id ? request : null) },
      answer: (input) => { calls.push(['answer', input]); return answerResult ?? { ok: true, job: { id: 'job_77' } }; },
      abandon: (id, ctx) => { calls.push(['abandon', id, ctx]); return abandonResult; },
    }));
    const send = async (text) => {
      const { id, done } = await core.handleInbound({ conversationId: 'web', channel: 'web', author: 'ops', text });
      await done;
      return chatStore.listAfter('web', id).filter((m) => m.role !== 'user');
    };
    await fn({ send, calls });
  } finally { closeDb(db); }
}

test('/answer, #code text and #code n call answerRequest with the author as actor (AC1)', async () => {
  await withRequests({}, async ({ send, calls }) => {
    const [a] = await send('/answer 12 use postgres');
    assert.equal(a.text, '#12 answered; resume job job_77 queued');
    assert.equal(a.meta.job_id, 'job_77');
    assert.equal(a.author, 'commands');
    await send('#12 use postgres');
    await send('/answer #12 2');
    await send('#12 2');
    assert.deepEqual(calls.map((c) => c[1]), [
      { id: 12, body: { text: 'use postgres' }, actor: 'ops' },
      { id: 12, body: { text: 'use postgres' }, actor: 'ops' },
      { id: 12, body: { option: 2 }, actor: 'ops' },
      { id: 12, body: { option: 2 }, actor: 'ops' },
    ]);
  });
});

test('a number is plain text when the request has no options (AC1)', async () => {
  await withRequests({ request: openReq({ options: [] }) }, async ({ send, calls }) => {
    await send('#12 2');
    assert.deepEqual(calls[0][1].body, { text: '2' });
  });
});

test('/abandon records the actor and replies "#12 abandoned" (AC2)', async () => {
  await withRequests({}, async ({ send, calls }) => {
    const [r] = await send('/abandon 12');
    assert.equal(r.text, '#12 abandoned');
    assert.deepEqual(calls, [['abandon', 12, { actor: 'ops' }]]);
  });
});

test('errors are replied in chat: unknown code, already closed, bad option, 409 fresh-run, usage (AC3)', async () => {
  await withRequests({}, async ({ send, calls }) => {
    assert.equal((await send('/answer 99 x'))[0].text, 'request #99 not found');
    assert.equal((await send('/abandon 99'))[0].text, 'request #99 not found');
    assert.match((await send('/answer 12'))[0].text, /^usage:/);
    assert.match((await send('#12'))[0].text, /^usage:/);
    assert.match((await send('/abandon'))[0].text, /^usage:/);
    assert.equal(calls.length, 0);
  });
  await withRequests({ abandonResult: false }, async ({ send }) => {
    assert.equal((await send('/abandon 12'))[0].text, '#12: already answered or abandoned');
  });
  await withRequests({ answerResult: { ok: false, status: 409, body: { error: 'already answered or abandoned' } } }, async ({ send }) => {
    assert.equal((await send('#12 again'))[0].text, '#12: already answered or abandoned');
  });
  await withRequests({ answerResult: { ok: false, status: 400, body: { error: 'option must be an integer between 1 and 3' } } }, async ({ send }) => {
    assert.equal((await send('#12 9'))[0].text, '#12: option must be an integer between 1 and 3');
  });
  await withRequests({ answerResult: { ok: false, status: 409, body: { error: 'project is disabled', fallback: 'fresh-run' } } }, async ({ send }) => {
    const [r] = await send('#12 go');
    assert.equal(r.text, '#12: project is disabled; use fresh run on the job page');
    assert.equal(r.meta.job_id, 'job_9');
  });
});

test('authorize(channel, author, "answer") runs before any answer or abandon (AC5)', async () => {
  const seen = [];
  const authorize = (channel, author, capability) => { seen.push([channel, author, capability]); return capability !== 'answer'; };
  await withRequests({ authorize }, async ({ send, calls }) => {
    for (const t of ['/answer 12 x', '#12 x', '/abandon 12']) {
      const [r] = await send(t);
      assert.match(r.text, /^not allowed to (answer|abandon) requests$/, t);
    }
    assert.equal(calls.length, 0, 'nothing was answered or abandoned');
    assert.ok(seen.some((s) => s.join() === 'web,ops,answer'));
  });
});

test('/stuck carries the open request ids for the request cards (AC4)', async () => {
  await withChat({}, async ({ send }) => {
    const [r] = await send('/stuck');
    assert.deepEqual(r.meta.request_ids, [7]);
    assert.equal(r.meta.command, 'stuck');
  });
});

test('wired to the real answerRequest, request store and abandonRequest, as in src/index.js (AC1-AC3)', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chatcmd-')));
  const db = openDb(':memory:');
  try {
    migrate(db);
    const repoStore = createRepoStore({ db, keyRing: createKeyRing(crypto.randomBytes(32)) });
    const requests = createRequestStore({ db, insertAudit: repoStore.insertAudit });
    const store = createJobStore();
    const queued = [];
    const worker = { enqueue: (id) => queued.push(id) };
    const repos = new Map([['web', { workspaceDir: dir, config: { id: 'web', enabled: true, defaultBranch: 'main' } }]]);
    const open = (options) => {
      const job = store.create({ prompt: 'pick', branch: 'dev', repoId: 'web' });
      return requests.tx(() => requests.insert({ repoId: 'web', jobId: job.id, sessionId: job.session_id, cwd: dir, prompt: 'pick', reason: 'asked', question: 'Q?', options }));
    };
    const quietLog = { info() {}, warn() {}, error() {} };
    const chatStore = createChatStore({ db });
    const core = createChatCore({ chatStore, logger: quiet });
    core.addHandler(createCommandHandler({
      getDigest: (o = {}) => buildDigest(digestDeps(), { view: 'admin', project: o.project ?? null }),
      requests,
      answer: (input) => answerRequest({ store, worker, requests, repos, logger: quietLog }, input),
      abandon: (id, { actor }) => abandonRequest(requests, id, { actor, log: quietLog }),
    }));
    const send = async (text) => {
      const { id, done } = await core.handleInbound({ conversationId: 'web', channel: 'web', author: 'ops', text });
      await done;
      return chatStore.listAfter('web', id).filter((m) => m.role !== 'user');
    };

    const a = open(['red', 'blue']);
    assert.match((await send(`#${a} 9`))[0].text, new RegExp(`^#${a}: option must be`));
    assert.equal(requests.get(a).state, 'open', 'a refused answer changes nothing');
    const [ok] = await send(`#${a} 2`);
    assert.match(ok.text, new RegExp(`^#${a} answered; resume job `));
    assert.equal(store.get(ok.meta.job_id).prompt, 'blue', 'option 2 is the second parsed option');
    assert.deepEqual(queued, [ok.meta.job_id]);
    assert.match((await send(`#${a} again`))[0].text, new RegExp(`^#${a}: already answered or abandoned`));

    const b = open([]);
    assert.equal((await send(`/abandon ${b}`))[0].text, `#${b} abandoned`);
    assert.equal((await send(`/abandon ${b}`))[0].text, `#${b}: already answered or abandoned`);
    const abandons = repoStore.listAudit({ limit: 50 }).entries.filter((e) => e.action === 'request.abandon');
    assert.deepEqual(abandons.map((e) => e.actor), ['ops']);
  } finally {
    closeDb(db);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('/ask: usage, global-chat hint and missing-dep fallback (013 AC4)', async () => {
  const db = openDb(':memory:');
  try {
    migrate(db);
    const chatStore = createChatStore({ db });
    const core = createChatCore({ chatStore, logger: quiet });
    const asked = [];
    const getDigest = () => ({});
    core.addHandler(createCommandHandler({ getDigest, ask: (ctx) => { asked.push(ctx.message.text); return true; } }));
    const say = async (conversationId, text) => {
      const { id, done } = await core.handleInbound({ conversationId, channel: 'web', author: 'ops', text });
      await done;
      return chatStore.listAfter(conversationId, id).filter((m) => m.role !== 'user').map((m) => m.text);
    };
    assert.deepEqual(await say('project:alpha', '/ask'), ['usage: /ask <question>']);
    assert.deepEqual(await say('project:alpha', '/ask    '), ['usage: /ask <question>']);
    assert.deepEqual(await say('web', '/ask hi'), ['use plain text in the global chat']);
    assert.deepEqual(asked, []);
    await say('project:alpha', '/ask what now?');
    assert.deepEqual(asked, ['/ask what now?']);

    const core2 = createChatCore({ chatStore, logger: quiet });
    core2.addHandler(createCommandHandler({ getDigest }));
    const { id, done } = await core2.handleInbound({ conversationId: 'project:alpha', channel: 'web', author: 'ops', text: '/ask hi' });
    await done;
    assert.deepEqual(chatStore.listAfter('project:alpha', id).map((m) => m.text), ['/ask is not available yet']);
  } finally { closeDb(db); }
});
