// Covers: src/chat/commands.js (orchestrator-chat 003 AC1-AC6).
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, closeDb } from '../src/db.js';
import { migrate } from '../src/db/migrations.js';
import { createChatStore } from '../src/chatStore.js';
import { createChatCore, STUB_REPLY } from '../src/chat/core.js';
import { parseCommand, createCommandHandler, COMMANDS } from '../src/chat/commands.js';
import { buildDigest, renderDigestText } from '../src/digest.js';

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
