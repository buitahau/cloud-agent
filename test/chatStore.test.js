// Covers: src/chatStore.js (orchestrator-chat 001 AC2, AC5).
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, closeDb } from '../src/db.js';
import { migrate } from '../src/db/migrations.js';
import { createChatStore, startChatPruning } from '../src/chatStore.js';

function withStore(fn) {
  const db = openDb(':memory:');
  try {
    migrate(db);
    return fn(createChatStore({ db, now: () => '2026-01-01T00:00:00.000Z' }), db);
  } finally { closeDb(db); }
}
const user = (text, conversationId = 'web') => ({ conversationId, role: 'user', author: 'ops', text });

test('append returns increasing ids; listAfter returns id order with meta parsed (AC2)', () => withStore((s) => {
  const a = s.append({ ...user('one'), meta: { pending: true } });
  const b = s.append(user('two'));
  s.append(user('other', 'zalo:g'));
  assert.ok(b > a);
  const all = s.listAfter('web');
  assert.deepEqual(all.map((m) => m.text), ['one', 'two']);
  assert.deepEqual(all[0].meta, { pending: true });
  assert.equal(all[0].action_state, null);
  assert.deepEqual(s.listAfter('web', a).map((m) => m.id), [b]);
  assert.deepEqual(s.listAfter('web', b), []);
}));

test('listAfter honours limit and caps it at 200 (AC2)', () => withStore((s) => {
  for (let i = 0; i < 205; i++) s.append(user(`m${i}`));
  assert.equal(s.listAfter('web', 0, 3).length, 3);
  assert.equal(s.listAfter('web', 0, 1000).length, 200);
}));

test('append with resolves clears pending on the user message atomically; a failing insert rolls back (AC2)', () => withStore((s) => {
  const u = s.append({ ...user('q'), meta: { pending: true, keep: 1 } });
  s.append({ conversationId: 'web', role: 'system', text: 'a', resolves: u });
  assert.deepEqual(s.get(u).meta, { pending: false, keep: 1 });
  const u2 = s.append({ ...user('q2'), meta: { pending: true } });
  assert.throws(() => s.append({ conversationId: 'web', role: 'bogus', text: 'a', resolves: u2 }));
  assert.equal(s.get(u2).meta.pending, true);
}));

test('setActionState is optimistic: exactly one winner (AC2)', () => withStore((s) => {
  const id = s.append({ conversationId: 'web', role: 'assistant', text: 'card', actionState: 'pending' });
  assert.equal(s.setActionState(id, 'pending', 'confirmed'), true);
  assert.equal(s.setActionState(id, 'pending', 'confirmed'), false);
  assert.equal(s.setActionState(id, 'pending', 'cancelled'), false);
  assert.equal(s.get(id).action_state, 'confirmed');
  assert.equal(s.setActionState(9999, 'pending', 'confirmed'), false);
  assert.throws(() => s.setActionState(id, 'confirmed', 'bogus'), /CHECK/);
}));

test('prune keeps the newest N per conversation (AC2, AC5)', () => withStore((s) => {
  for (let i = 1; i <= 10; i++) s.append(user(`w${i}`));
  for (let i = 1; i <= 4; i++) s.append(user(`z${i}`, 'zalo:g'));
  assert.equal(s.prune('web', 3), 7);
  assert.deepEqual(s.listAfter('web').map((m) => m.text), ['w8', 'w9', 'w10']);
  assert.equal(s.listAfter('zalo:g').length, 4);
  assert.equal(s.prune('web', 3), 0);
  assert.equal(s.prune('web'), 0); // default keep = 5000
}));

test('pruneAll prunes every conversation; default keep is 5000 (AC5)', () => withStore((s, db) => {
  for (let i = 0; i < 5003; i++) db.prepare("INSERT INTO chat_messages (conversation_id,at,role,text) VALUES ('web','t','user','x')").run();
  s.append(user('z', 'other'));
  assert.equal(s.pruneAll(), 3);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE conversation_id='web'").get().n, 5000);
  assert.equal(s.listAfter('other').length, 1);
}));

test('011 AC6: deleteConversation removes only that conversation; pruneAll covers project conversations', () => withStore((s) => {
  s.append(user('a', 'project:p')); s.append(user('b', 'project:p')); s.append(user('c', 'web')); s.append(user('d', 'project:q'));
  assert.equal(s.deleteConversation('project:p'), 2);
  assert.equal(s.listAfter('project:p').length, 0);
  assert.equal(s.listAfter('web').length, 1);
  assert.equal(s.listAfter('project:q').length, 1);
  assert.equal(s.deleteConversation('project:p'), 0);
  for (let i = 1; i <= 6; i++) s.append(user(`q${i}`, 'project:q'));
  assert.equal(s.pruneAll(3), 4);
  assert.deepEqual(s.listAfter('project:q').map((m) => m.text), ['q4', 'q5', 'q6']);
}));

test('startChatPruning prunes at start and every 24 h; stop clears the timer (AC5)', () => withStore((s) => {
  for (let i = 0; i < 5; i++) s.append(user(`m${i}`));
  let timer; let cleared = false;
  const stop = startChatPruning({
    chatStore: s, keep: 2, logger: { info() {}, error() {} },
    setIntervalFn: (fn, ms) => { timer = { fn, ms, unref() {} }; return timer; },
    clearIntervalFn: (t) => { cleared = t === timer; },
  });
  assert.equal(s.listAfter('web').length, 2);
  assert.equal(timer.ms, 24 * 3600 * 1000);
  for (let i = 0; i < 3; i++) s.append(user(`n${i}`));
  timer.fn();
  assert.equal(s.listAfter('web').length, 2);
  stop();
  assert.equal(cleared, true);
}));

test('recentUpTo() stops at the given message id (orchestrator-chat 007)', () => {
  const db = openDb(':memory:');
  try {
    migrate(db);
    const store = createChatStore({ db });
    const ids = [1, 2, 3, 4].map((i) => store.append({ conversationId: 'web', role: 'user', text: `m${i}` }));
    assert.deepEqual(store.recentUpTo('web', ids[2], 2).map((m) => m.text), ['m2', 'm3']);
    assert.deepEqual(store.recentUpTo('web', ids[0], 12).map((m) => m.text), ['m1']);
  } finally {
    closeDb(db);
  }
});

test('recent() returns the newest N oldest-first; listPending() finds user messages with meta.pending (orchestrator-chat 007)', () => {
  const db = openDb(':memory:');
  try {
    migrate(db);
    const s = createChatStore({ db });
    const ids = [1, 2, 3, 4, 5].map((i) => s.append({ conversationId: 'web', role: 'user', text: `m${i}`, meta: i === 2 ? { pending: true } : {} }));
    s.append({ conversationId: 'other', role: 'user', text: 'x', meta: { pending: true } });
    s.append({ conversationId: 'web', role: 'assistant', text: 'a', meta: { pending: true } });
    assert.deepEqual(s.recent('web', 3).map((m) => m.text), ['m4', 'm5', 'a']);
    assert.deepEqual(s.recent('web', 100).length, 6);
    assert.deepEqual(s.listPending().map((m) => m.text), ['m2', 'x']);
    s.mergeMeta(ids[1], { pending: false });
    assert.deepEqual(s.listPending().map((m) => m.text), ['x']);
  } finally { closeDb(db); }
});
