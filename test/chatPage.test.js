import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

// The dashboard's chat helpers, with types stripped (no web/ deps needed).
const source = fs.readFileSync(new URL('../web/src/lib/chat.ts', import.meta.url), 'utf8');
const C = await import(`data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(source))}`);
const read = (p) => fs.readFileSync(new URL(`../web/src/${p}`, import.meta.url), 'utf8');

const msg = (id, role = 'assistant', meta = {}) => ({ id, conversation_id: 'web', at: '2026-01-01T00:00:00Z', role, author: null, text: `m${id}`, meta, action_state: null });

test('chat page (task 002 AC1): router and nav entry point at /chat', () => {
  assert.match(read('router.tsx'), /path: 'chat', element: <ChatPage \/>/);
  const nav = read('layout/AppLayout.tsx');
  assert.match(nav, /to="\/chat"/);
  assert.match(nav, />Chat</);
});

test('chat page (AC2): messages render as text with author and time, auto-scroll honours scrolling up', () => {
  const list = read('components/chat/MessageList.tsx');
  assert.ok(!/dangerouslySetInnerHTML/.test(list));
  assert.match(list, /\{m\.text\}/);
  assert.match(list, /m\.author/);
  assert.match(list, /clock\(m\.at\)/);
  assert.equal(C.isNearBottom({ scrollHeight: 1000, scrollTop: 600, clientHeight: 400 }), true);
  assert.equal(C.isNearBottom({ scrollHeight: 1000, scrollTop: 100, clientHeight: 400 }), false);
});

test('chat page (AC3): size counter in bytes blocks text over 8 kB', () => {
  assert.equal(C.MAX_CHAT_BYTES, 8192);
  assert.deepEqual(C.checkSend('hi'), { ok: true });
  assert.deepEqual(C.checkSend('   '), { ok: false, reason: 'empty' });
  assert.deepEqual(C.checkSend('a'.repeat(8192)), { ok: true });
  assert.deepEqual(C.checkSend('a'.repeat(8193)), { ok: false, reason: 'too_long' });
  assert.equal(C.byteLength('é'), 2);
  assert.deepEqual(C.checkSend('é'.repeat(4097)), { ok: false, reason: 'too_long' });
  assert.equal(C.remainingAfterSend('/stuck', '/stuck'), '');
  assert.equal(C.remainingAfterSend('/stuck#2 9', '/stuck'), '#2 9', 'text typed while sending is kept');
  assert.equal(C.remainingAfterSend('edited', '/stuck'), 'edited');
  const composer = read('components/chat/Composer.tsx');
  assert.equal(C.shouldSubmitOnKey({ key: 'Enter', shiftKey: false }), true);
  assert.equal(C.shouldSubmitOnKey({ key: 'Enter', shiftKey: true }), false);
  assert.equal(C.shouldSubmitOnKey({ key: 'Enter', shiftKey: false, isComposing: true }), false);
  assert.equal(C.shouldSubmitOnKey({ key: 'a', shiftKey: false }), false);
  assert.match(composer, /shouldSubmitOnKey\(/);
  assert.match(composer, /setError\(errorMessage\(e\)\)/);
});

test('chat page (AC4): poll interval follows the last user message pending flag', () => {
  assert.equal(C.pollInterval([]), 5000);
  assert.equal(C.pollInterval([msg(1, 'user', { pending: true })]), 1500);
  assert.equal(C.pollInterval([msg(1, 'user', { pending: true }), msg(2)]), 1500);
  assert.equal(C.pollInterval([msg(1, 'user', { pending: false }), msg(2)]), 5000);
  assert.equal(C.pollInterval([msg(1, 'user', { pending: true }), msg(2, 'user', {})]), 5000);
  assert.ok(C.CHAT_POLL_FAST_MS >= 1000 && C.CHAT_POLL_FAST_MS <= 2000);
});

test('chat page (AC4): merge appends without duplicates and refreshes changed meta', () => {
  const a = [msg(1, 'user', { pending: true })];
  const merged = C.mergeMessages(a, [msg(1, 'user', { pending: false }), msg(2), msg(2)]);
  assert.deepEqual(merged.map((m) => m.id), [1, 2]);
  assert.equal(merged[0].meta.pending, false);
  assert.equal(C.mergeMessages(a, []), a);
  assert.equal(C.lastId([]), 0);
  assert.equal(C.afterCursor([msg(1), msg(2)]), 2);
  assert.equal(C.afterCursor([msg(1), msg(2, 'user', { pending: true }), msg(3)]), 1);
  const hook = read('hooks/useChatMessages.ts');
  assert.match(hook, /createChatPoller/);
  assert.match(hook, /fetchAfter: fetchChatAfter/);
  assert.match(read('api/queries.ts'), /after: String\(after\)/);
});

test('chat page (AC5): empty conversation shows the /help hint', () => {
  assert.equal(C.EMPTY_HINT, 'Type /help for commands');
  assert.equal(C.showEmptyHint(true, 0), true);
  assert.equal(C.showEmptyHint(false, 0), false, 'not before the first load finishes');
  assert.equal(C.showEmptyHint(true, 2), false);
  assert.match(read('components/chat/MessageList.tsx'), /showEmptyHint\(loaded, count\)/);
});

test('chat page (AC4): only the newest user message rewinds the cursor', () => {
  assert.equal(C.afterCursor([msg(1, 'user', { pending: true }), msg(2), msg(3, 'user', {}), msg(4)]), 4);
  assert.equal(C.afterCursor([msg(1, 'user', { pending: true }), msg(2), msg(3, 'user', { pending: true })]), 2);
  assert.equal(C.afterCursor([]), 0);
});

test('chat page (AC4): a poll requested while one runs is re-run, not dropped', () => {
  const g = C.createPollGate();
  assert.equal(g.request(), true);
  assert.equal(g.request(), false);
  assert.equal(g.done(), 'rerun');
  assert.equal(g.request(), true);
  assert.equal(g.done(), 'schedule');
  assert.equal(C.CHAT_PAGE_SIZE, 100);
});

test('request cards (task 004 AC4): ids come from meta, buttons send the equivalent commands', () => {
  assert.deepEqual(C.requestIdsOf({ request_id: 12 }), [12]);
  assert.deepEqual(C.requestIdsOf({ request_ids: [7, 9, 7] }), [7, 9]);
  assert.deepEqual(C.requestIdsOf({ request_id: 'x', request_ids: 'no' }), []);
  assert.deepEqual(C.requestIdsOf({}), []);
  assert.equal(C.optionCommand(12, 2), '#12 2');
  assert.equal(C.answerCommand(12, '  use pg '), '#12 use pg');
  assert.equal(C.abandonCommand(12), '/abandon 12');
  const card = read('components/chat/RequestCard.tsx');
  assert.ok(!/dangerouslySetInnerHTML/.test(card));
  for (const piece of ['optionCommand(id,', 'answerCommand(id,', 'abandonCommand(id)', 'Abandon', 'Open job', 'request.reason', 'request.question']) assert.ok(card.includes(piece), piece);
  assert.match(read('components/chat/MessageList.tsx'), /<RequestCard/);
});

// ---- orchestrator-chat 005 AC4, AC6: action card helpers and wiring ----
test('actionOf reads meta.action; shownActionState expires by age or by request state (005 AC4)', () => {
  const run = { type: 'run', project: 'prod', text: 'x', deploy: true };
  assert.deepEqual(C.actionOf({ action: run }), run);
  for (const bad of [{}, { action: null }, { action: { type: 'nope', project: 'p', text: 't' } }, { action: { type: 'run', project: 'p' } }]) assert.equal(C.actionOf(bad), null);
  const at = '2026-01-01T00:00:00Z';
  const t0 = Date.parse(at);
  assert.equal(C.shownActionState('pending', run, at, t0 + C.ACTION_TTL_MS), 'pending');
  assert.equal(C.shownActionState('pending', run, at, t0 + C.ACTION_TTL_MS + 1), 'expired');
  const answer = { type: 'answer', project: 'prod', text: 'y', request_id: 3 };
  assert.equal(C.shownActionState('pending', answer, at, t0, 'open'), 'pending');
  assert.equal(C.shownActionState('pending', answer, at, t0, undefined), 'pending');
  assert.equal(C.shownActionState('pending', answer, at, t0, 'answered'), 'expired');
  assert.equal(C.shownActionState('pending', run, at, t0, 'answered'), 'pending', 'a run does not depend on a request');
  for (const s of ['confirmed', 'cancelled', 'failed']) assert.equal(C.shownActionState(s, run, at, t0 + 10 * C.ACTION_TTL_MS), s);
});

test('ActionCard shows the proposal, exact text in a monospace block, deploy badge, Confirm / Cancel (005 AC6)', () => {
  const card = read('components/chat/ActionCard.tsx');
  assert.match(card, /Proposed: \{action\.type\} on \{action\.project\}/);
  assert.match(card, /fontFamily: token\.fontFamilyCode/);
  assert.match(card, /\{action\.text\}/);
  assert.match(card, />deploy</);
  assert.match(card, />Confirm</);
  assert.match(card, />Cancel</);
  assert.match(read('components/chat/MessageList.tsx'), /<ActionCard/);
  assert.match(read('api/queries.ts'), /`\/chat\/actions\/\$\{id\}\/\$\{verb\}`/);
});

test('chat page (task 005 AC6): a held card message gets its new action_state patched', () => {
  const a = [{ ...msg(1), action_state: 'pending' }, msg(2)];
  const out = C.patchActionState(a, 1, 'cancelled');
  assert.equal(out[0].action_state, 'cancelled');
  assert.equal(a[0].action_state, 'pending', 'input untouched');
  assert.equal(out[1], a[1]);
  assert.equal(C.patchActionState(a, 1, 'pending'), a, 'no change -> same array');
  assert.equal(C.patchActionState(a, 99, 'expired'), a);
});
