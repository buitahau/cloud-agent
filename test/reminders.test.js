// Covers: task 024 (interactive-long-running-jobs) src/reminders.js, requestStore.dueForReminder/markReminded, REQUEST_REMINDER_HOURS (AC1-AC4).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createReminders, formatSince, MAX_REMINDERS } from '../src/reminders.js';
import { createRequestStore } from '../src/requestStore.js';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db.js';
import { migrate } from '../src/db/migrations.js';

const silent = { info() {}, warn() {}, error() {} };
const T0 = Date.parse('2026-12-18T00:00:00.000Z');
const HOUR = 3600 * 1000;
const base = { repoId: 'p', jobId: 'j1', sessionId: 's', cwd: '/x', prompt: 'do', reason: 'asked', question: 'Which db?', options: ['pg', 'sqlite'] };

function setup({ hours = 4, db = openDb(':memory:'), migrated = false } = {}) {
  if (!migrated) migrate(db);
  const clock = { t: T0 };
  const requests = createRequestStore({ db, now: () => new Date(clock.t).toISOString() });
  const posts = [];
  const chat = { post: (c, m) => posts.push([c, m]) };
  const repos = { get: (id) => (id === 'gone' ? null : { id }) };
  const make = () => createReminders({ requests, chat, repos, hours, now: () => clock.t, logger: silent });
  const add = (over = {}) => requests.tx(() => requests.insert({ ...base, ...over }));
  return { db, clock, requests, posts, make, reminders: make(), add };
}

test('AC1: a request that waited N hours is reminded in web and the project chat, counters updated', () => {
  const { clock, requests, posts, reminders, add } = setup();
  const id = add();
  clock.t = T0 + 3 * HOUR;
  assert.equal(reminders.tick(), 0);
  clock.t = T0 + 4 * HOUR;
  assert.equal(reminders.tick(), 1);
  assert.deepEqual(posts.map(([c]) => c), ['web', 'project:p']);
  const m = posts[0][1];
  assert.equal(m.text, `Reminder: #${id} p is waiting for your answer since 4 h ago: Which db?`);
  assert.deepEqual(m.options, ['pg', 'sqlite']);
  assert.equal(m.request_id, id);
  const r = requests.get(id);
  assert.equal(r.reminder_count, 1);
  assert.equal(r.reminded_at, new Date(clock.t).toISOString());
  assert.equal(reminders.tick(), 0); // not again until N hours later
  clock.t += 4 * HOUR;
  assert.equal(reminders.tick(), 1);
  assert.equal(requests.get(id).reminder_count, 2);
});

test('AC1: at most 3 reminders', () => {
  const { clock, requests, reminders, add } = setup({ hours: 1 });
  const id = add();
  for (let i = 0; i < 6; i++) { clock.t += HOUR; reminders.tick(); }
  assert.equal(requests.get(id).reminder_count, MAX_REMINDERS);
});

test('AC1: a request without a question gets its reason; the project chat is skipped when the project is gone', () => {
  const { clock, posts, reminders, add } = setup({ hours: 1 });
  add({ repoId: 'gone', reason: 'max_turns', question: null, options: [] });
  clock.t += HOUR;
  reminders.tick();
  assert.deepEqual(posts.map(([c]) => c), ['web']);
  assert.match(posts[0][1].text, /it hit the turn limit/);
});

test('AC2: a future resume_after, and requests no longer open, get no reminder', () => {
  const { clock, requests, posts, reminders, add } = setup({ hours: 1 });
  add({ reason: 'failed', question: null, detail: 'usage_limit', resumeAfter: new Date(T0 + 5 * HOUR).toISOString() });
  clock.t = T0 + 2 * HOUR;
  assert.equal(reminders.tick(), 0);
  clock.t = T0 + 6 * HOUR; // the timer time has passed (and the service failed to resume): a person is needed
  assert.equal(reminders.tick(), 1);
  const other = add({ repoId: 'q', jobId: 'j2' });
  requests.markAnswered(other, { actor: 'u' });
  const n = posts.length;
  clock.t += 2 * HOUR;
  reminders.tick();
  assert.equal(posts.slice(n).some(([, m]) => m.request_id === other), false);
});

test('AC3: REQUEST_REMINDER_HOURS=0 posts nothing; config validates the value', () => {
  const { clock, posts, reminders, add } = setup({ hours: 0 });
  add();
  clock.t += 100 * HOUR;
  assert.equal(reminders.tick(), 0);
  assert.equal(posts.length, 0);
  const env = { API_KEY: 'k'.repeat(16), MASTER_KEY: Buffer.alloc(32, 1).toString('base64'), ADMIN_PASSWORD: 'longenough1' };
  const hoursOf = (v) => loadConfig({ ...env, ...(v === undefined ? {} : { REQUEST_REMINDER_HOURS: v }) }, { cwd: process.cwd() }).requestReminderHours;
  assert.equal(hoursOf(undefined), 4);
  assert.equal(hoursOf('0'), 0);
  assert.equal(hoursOf('168'), 168);
  assert.equal(hoursOf('0.5'), 0.5);
  for (const bad of ['-1', 'abc', '169']) {
    assert.throws(() => hoursOf(bad), (e) => e.problems.some((p) => p.includes('REQUEST_REMINDER_HOURS')), bad);
  }
});

test('AC4: after a restart reminders continue from the stored counters', () => {
  const { db, clock, posts, reminders, add } = setup();
  add();
  clock.t = T0 + 4 * HOUR;
  reminders.tick();
  assert.equal(posts.length, 2);
  // A new service instance on the same database, 1 h later.
  clock.t += HOUR;
  const second = setup({ db, migrated: true });
  second.clock.t = clock.t;
  assert.equal(second.reminders.tick(), 0);
  second.clock.t = T0 + 8 * HOUR;
  assert.equal(second.reminders.tick(), 1);
  assert.equal(second.requests.list()[0].reminder_count, 2);
});

test('describeRequestReason words usage-limit and interrupted requests', () => {
  const { clock, posts, reminders, add } = setup({ hours: 1 });
  add({ reason: 'failed', question: null, detail: 'interrupted' });
  clock.t += HOUR;
  reminders.tick();
  assert.match(posts.at(-1)[1].text, /interrupted by a service restart/);
  const s2 = setup({ hours: 1 });
  s2.add({ reason: 'failed', question: null, detail: 'usage_limit', resumeAfter: new Date(T0 + 0.5 * HOUR).toISOString() });
  s2.clock.t += HOUR;
  s2.reminders.tick();
  assert.match(s2.posts.at(-1)[1].text, /usage limit/);
});

test('start() fires on the interval, ignores a second start, stop() ends it; formatSince words the wait', async () => {
  const { clock, posts, requests, add } = setup({ hours: 1 });
  const rem = createReminders({ requests, chat: { post: (c, m) => posts.push([c, m]) }, hours: 1, now: () => clock.t, intervalMs: 5, logger: silent });
  add();
  clock.t += HOUR;
  rem.start();
  rem.start();
  await new Promise((r) => setTimeout(r, 40));
  rem.stop();
  const n = posts.length;
  assert.ok(n > 0);
  clock.t += HOUR;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(posts.length, n);
  assert.equal(formatSince(5 * 60000), '5 min ago');
  assert.equal(formatSince(4 * HOUR), '4 h ago');
  assert.equal(formatSince(26 * HOUR), '1 d 2 h ago');
  assert.equal(formatSince(48 * HOUR), '2 d ago');
});
