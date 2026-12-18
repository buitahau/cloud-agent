import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

// Task interactive-long-running-jobs/022: "Send to agent" composer helpers (web/src/lib/sendToAgent.ts, lib/events.ts) and wiring.
const read = (p) => fs.readFileSync(new URL(`../web/src/${p}`, import.meta.url), 'utf8');
const load = async (p) => import(`data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(read(p)))}`);
const S = await load('lib/sendToAgent.ts');
const E = await load('lib/events.ts');

test('AC1: composer enabled while running, disabled before start, hidden when finished', () => {
  assert.equal(S.composerMode('running'), 'enabled');
  assert.equal(S.composerMode('queued'), 'disabled');
  assert.equal(S.composerMode('pulling'), 'disabled');
  for (const s of ['succeeded', 'failed', 'timeout', 'cancelled']) assert.equal(S.composerMode(s), 'hidden');
  assert.equal(S.NOT_STARTED_TEXT, 'The agent has not started yet');
});

test('AC1: hint only while running and says sending interrupts and stops background tasks', () => {
  assert.equal(S.showHint('running'), true);
  for (const s of ['queued', 'pulling', 'succeeded', 'failed']) assert.equal(S.showHint(s), false);
  assert.match(S.COMPOSER_HINT, /interrupts the agent/);
  assert.match(S.COMPOSER_HINT, /Background tasks it started .* are stopped and the agent is told to restart them/);
});

test('task 027: stream mode hint and sent notice say the message goes to the running agent', () => {
  assert.equal(S.hintFor('interrupt'), S.COMPOSER_HINT);
  assert.equal(S.hintFor(undefined), S.COMPOSER_HINT);
  assert.equal(S.hintFor('stream'), S.STREAM_HINT);
  assert.doesNotMatch(S.STREAM_HINT, /interrupt|stopped/);
  assert.equal(S.sentNotice('stream', null, null), 'Sent to the running agent');
  assert.equal(S.sentNotice('interrupt', null, null), S.SENT_PENDING);
  assert.equal(S.sentNotice('interrupt', 2, 'j2'), 'Sent; the agent continues as run 2');
});

test('AC1/AC4: byte counter counts UTF-8 bytes against 8 kB and blocks sending over the limit', () => {
  assert.equal(S.byteLength('abc'), 3);
  assert.equal(S.byteLength('é'), 2);
  assert.equal(S.counterText('abc'), '3 / 8192 bytes');
  assert.equal(S.overLimit('a'.repeat(8192)), false);
  assert.equal(S.overLimit('a'.repeat(8193)), true);
  assert.equal(S.canSend('running', 'hi'), true);
  assert.equal(S.canSend('running', '   '), false);
  assert.equal(S.canSend('running', 'a'.repeat(8193)), false);
  assert.equal(S.canSend('queued', 'hi'), false);
  assert.equal(S.canSend('succeeded', 'hi'), false);
});

test('AC1: Ctrl or Cmd plus Enter sends', () => {
  assert.equal(S.isSendShortcut({ key: 'Enter', ctrlKey: true, metaKey: false }), true);
  assert.equal(S.isSendShortcut({ key: 'Enter', ctrlKey: false, metaKey: true }), true);
  assert.equal(S.isSendShortcut({ key: 'Enter', ctrlKey: false, metaKey: false }), false);
  assert.equal(S.isSendShortcut({ key: 'a', ctrlKey: true, metaKey: false }), false);
});

test('AC2: sent notice before and after the resume run is known', () => {
  assert.equal(S.sentText(null), 'Sent; the agent continues shortly');
  assert.equal(S.sentText(2), 'Sent; the agent continues as run 2');
});

test('AC2: user_message and warning events become display items with their text searchable', () => {
  const evs = [
    { key: '1', seq: 1, type: 'user_message', data: { actor: 'admin', text: 'Please STOP' } },
    { key: '2', seq: 2, type: 'warning', data: { message: 'background task wf was stopped to deliver your message' } },
  ];
  const items = E.groupEvents(evs);
  assert.deepEqual(items.map((i) => i.kind), ['user', 'warning']);
  assert.equal(E.categoryOf(items[0]), 'messages');
  assert.equal(E.categoryOf(items[1]), 'system');
  assert.match(E.itemText(items[0]), /admin please stop/);
  assert.match(E.itemText(items[1]), /background task wf was stopped/);
});

test('AC4: composer stays visible after the job finished while there is an error or a draft', () => {
  const v = (o) => S.composerVisible({ status: 'succeeded', sent: false, error: false, text: '', ...o });
  assert.equal(v({}), false);
  assert.equal(v({ error: true }), true);
  assert.equal(v({ text: 'draft' }), true);
  assert.equal(v({ sent: true }), true);
  assert.equal(S.composerVisible({ status: 'running', sent: false, error: false, text: '' }), true);
});

test('AC3: auto-follow once, only after sending, with a known next run, and not when scrolled away', () => {
  const base = { sent: true, nextId: 'job_2', navigated: false, scrollY: 0, sentScrollY: 0 };
  assert.equal(S.shouldAutoFollow(base), true);
  assert.equal(S.shouldAutoFollow({ ...base, sent: false }), false);
  assert.equal(S.shouldAutoFollow({ ...base, nextId: null }), false);
  assert.equal(S.shouldAutoFollow({ ...base, navigated: true }), false);
  assert.equal(S.shouldAutoFollow({ ...base, scrollY: 900 }), false);
  assert.equal(S.shouldAutoFollow({ ...base, scrollY: 900, sentScrollY: 850 }), true);
  assert.equal(S.shouldAutoFollow({ ...base, scrollY: 900, sentScrollY: 100 }), false);
});

test('wiring: composer posts to the messages endpoint, shows errors inline, asks to confirm on deploy, is mounted on the job page', () => {
  const q = read('api/queries.ts');
  assert.match(q, /useSendToJob/);
  assert.match(q, /\/jobs\/\$\{enc\(jobId\)\}\/messages/);
  const c = read('components/SendToAgent.tsx');
  assert.match(c, /ApiErrorAlert error=\{send\.error\}/); // AC4: shown inline
  assert.match(c, /onSuccess: \(r\) => \{ setText\(''\)/); // AC4: text cleared only on success, kept on error
  assert.match(c, /project_type === 'deploy'/); // AC5
  assert.match(c, /<Popconfirm title=\{DEPLOY_CONFIRM\}/);
  assert.equal(S.DEPLOY_CONFIRM, 'Send this to a deploy agent?');
  assert.match(read('pages/JobPage.tsx'), /<SendToAgent key=\{j\.id\}/);
});
