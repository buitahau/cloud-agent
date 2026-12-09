// Covers: src/chat/core.js (orchestrator-chat 001 AC3, AC6).
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, closeDb } from '../src/db.js';
import { migrate } from '../src/db/migrations.js';
import { createChatStore } from '../src/chatStore.js';
import { createChatCore, ChatError, MAX_TEXT_BYTES, STUB_REPLY } from '../src/chat/core.js';

const quiet = { error() {} };
async function withCore(opts, fn) {
  const db = openDb(':memory:');
  try {
    migrate(db);
    const chatStore = createChatStore({ db });
    await fn({ core: createChatCore({ chatStore, logger: quiet, ...opts }), chatStore });
  } finally { closeDb(db); }
}
const inbound = (text, extra = {}) => ({ conversationId: 'web', channel: 'web', author: 'ops', text, ...extra });
const rejects = (p, status) => assert.rejects(p, (e) => e instanceof ChatError && e.status === status);

test('handleInbound rejects empty, non-string and > 8 kB text with 400 and stores nothing (AC3)', async () => {
  await withCore({}, async ({ core, chatStore }) => {
    for (const t of ['', '   \n', undefined, null, 5, {}]) await rejects(core.handleInbound(inbound(t)), 400);
    await rejects(core.handleInbound(inbound('x'.repeat(MAX_TEXT_BYTES + 1))), 400);
    await rejects(core.handleInbound(inbound('é'.repeat(MAX_TEXT_BYTES / 2 + 1))), 400); // bytes, not chars
    assert.deepEqual(chatStore.listAfter('web'), []);
    const ok = await core.handleInbound(inbound('x'.repeat(MAX_TEXT_BYTES)));
    await ok.done;
    assert.equal(chatStore.get(ok.id).text.length, MAX_TEXT_BYTES);
  });
});

test('handleInbound checks authorize(channel, author, "chat"); denial -> 403, nothing stored (AC3)', async () => {
  const calls = [];
  await withCore({ authorize: (...a) => { calls.push(a); return false; } }, async ({ core, chatStore }) => {
    await rejects(core.handleInbound(inbound('hi', { channel: 'zalo', author: 'u1' })), 403);
    assert.deepEqual(calls, [['zalo', 'u1', 'chat']]);
    assert.deepEqual(chatStore.listAfter('web'), []);
  });
});

test('default authorize: web allowed for every capability, other channels denied (AC3)', async () => {
  await withCore({}, async ({ core }) => {
    for (const c of ['chat', 'answer', 'run', 'confirm', 'confirm_deploy']) assert.equal(core.authorize('web', 'ops', c), true);
    assert.equal(core.authorize('zalo', 'u', 'chat'), false);
    assert.equal(core.authorize('web', 'ops', 'nuke'), false);
    await rejects(core.handleInbound(inbound('hi', { channel: 'zalo' })), 403);
  });
});

test('with no handler a user message gets the stub system reply and pending is cleared (AC3, AC6)', async () => {
  await withCore({}, async ({ core, chatStore }) => {
    const { done } = await core.handleInbound(inbound('  hello  '));
    await done;
    const [u, r] = chatStore.listAfter('web');
    assert.deepEqual([u.role, u.author, u.text, u.meta.pending], ['user', 'ops', 'hello', false]);
    assert.deepEqual([r.role, r.text], ['system', STUB_REPLY]);
  });
});

test('handlers are tried in order; the first truthy one wins and the stub is not used (AC3)', async () => {
  const seen = [];
  await withCore({}, async ({ core, chatStore }) => {
    core.addHandler((ctx) => { seen.push('a'); return ctx.text === 'skip' ? false : (ctx.reply({ text: 'from a' }), true); });
    core.addHandler((ctx) => { seen.push('b'); ctx.reply({ text: 'from b', author: 'orchestrator' }); return true; });
    await (await core.handleInbound(inbound('go'))).done;
    await (await core.handleInbound(inbound('skip'))).done;
    assert.deepEqual(seen, ['a', 'a', 'b']);
    assert.deepEqual(chatStore.listAfter('web').filter((m) => m.role !== 'user').map((m) => [m.role, m.text, m.author]),
      [['assistant', 'from a', null], ['assistant', 'from b', 'orchestrator']]);
  });
});

test('outbound listeners get assistant/system messages only, with the stored row; errors are isolated; unsubscribe works (AC3)', async () => {
  await withCore({}, async ({ core }) => {
    const got = [];
    core.subscribeOutbound(() => { throw new Error('boom'); });
    const off = core.subscribeOutbound((c, m) => got.push([c, m.role, m.text, typeof m.id]));
    await (await core.handleInbound(inbound('hi'))).done;
    assert.deepEqual(got, [['web', 'system', STUB_REPLY, 'number']]);
    core.post('web', { role: 'system', text: 'notice', options: ['1', '2'], request_id: 7 });
    assert.equal(got.length, 2);
    off();
    core.post('web', { text: 'later' });
    assert.equal(got.length, 2);
    assert.throws(() => core.post('web', { role: 'user', text: 'x' }), TypeError);
  });
});

test('post stores options, action and request_id in meta and the action state (AC3)', async () => {
  await withCore({}, async ({ core, chatStore }) => {
    const id = core.post('web', { text: 'card', options: ['a'], request_id: 3, action: { type: 'run', project: 'p', text: 't' }, actionState: 'pending' });
    const m = chatStore.get(id);
    assert.deepEqual(m.meta, { options: ['a'], request_id: 3, action: { type: 'run', project: 'p', text: 't' } });
    assert.equal(m.action_state, 'pending');
  });
});

test('meta.pending: true when stored, still true while an async handler has not replied, false after (AC6)', async () => {
  await withCore({}, async ({ core, chatStore }) => {
    let release;
    const gate = new Promise((r) => { release = r; });
    core.addHandler(async (ctx) => { await gate; ctx.reply({ text: 'late', author: 'orchestrator' }); return true; });
    const { id, done } = await core.handleInbound(inbound('slow'));
    await new Promise((r) => setImmediate(r));
    assert.equal(chatStore.get(id).meta.pending, true);
    assert.equal(chatStore.listAfter('web').length, 1);
    release();
    await done;
    assert.equal(chatStore.get(id).meta.pending, false);
    assert.equal(chatStore.listAfter('web').length, 2);
  });
});

test('a handler that throws leaves a system error reply and clears pending (AC3, AC6)', async () => {
  await withCore({}, async ({ core, chatStore }) => {
    core.addHandler(() => { throw new Error('secret detail'); });
    const { id, done } = await core.handleInbound(inbound('x'));
    await done;
    const r = chatStore.listAfter('web', id)[0];
    assert.equal(r.role, 'system');
    assert.doesNotMatch(r.text, /secret detail/);
    assert.equal(chatStore.get(id).meta.pending, false);
  });
});

test('a handler that replies then returns falsy or throws gets no second reply (AC3)', async () => {
  for (const mode of ['falsy', 'throw']) {
    await withCore({}, async ({ core, chatStore }) => {
      let laterCalled = false;
      core.addHandler((ctx) => {
        ctx.reply({ role: 'assistant', text: 'done' });
        if (mode === 'throw') throw new Error('boom');
        return false;
      });
      core.addHandler((ctx) => { laterCalled = true; ctx.reply({ text: 'second' }); return true; });
      const { id, done } = await core.handleInbound(inbound('hi'));
      await done;
      const msgs = chatStore.listAfter('web', id);
      assert.deepEqual(msgs.map((m) => m.text), ['done']);
      assert.equal(laterCalled, false, 'a later handler must not run once a reply exists');
      assert.equal(chatStore.get(id).meta.pending, false);
    });
  }
});
