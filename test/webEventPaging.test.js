// Covers task 012 AC5: the page merge helper behind "Load earlier events" (web/src/lib/events.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

const source = fs.readFileSync(new URL('../web/src/lib/events.ts', import.meta.url), 'utf8');
const { prependEvents, appendCapped } = await import(`data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(source))}`);
const ev = (seq, type = 'log') => ({ key: seq === null ? `gap-${type}` : String(seq), seq, type, data: {} });
const seqs = (list) => list.map((e) => e.seq);

test('AC5: an older page goes in front, ascending, without duplicating events already shown', () => {
  const current = [ev(10), ev(11), ev(12)];
  assert.deepEqual(seqs(prependEvents(current, [ev(7), ev(8), ev(9)])), [7, 8, 9, 10, 11, 12]);
  assert.deepEqual(seqs(prependEvents(current, [ev(9), ev(10), ev(11)])), [9, 10, 11, 12]); // overlap dropped
  assert.deepEqual(seqs(prependEvents(current, [ev(8), ev(7), ev(7)])), [7, 8, 10, 11, 12]); // unordered / repeated page
});

test('AC5: an empty page or an empty list leaves things unchanged; gap events (no seq) are kept', () => {
  const current = [ev(5)];
  assert.equal(prependEvents(current, []), current);
  assert.equal(prependEvents(current, [ev(5)]), current);
  assert.deepEqual(seqs(prependEvents([], [ev(1), ev(2)])), [1, 2]);
  assert.deepEqual(seqs(prependEvents(current, [ev(null, 'gap'), ev(4)])).length, 3);
});

const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => ev(a + i));

test('AC5: appending under the cap changes nothing about the cursor', () => {
  const r = appendCapped(range(1, 5), range(6, 8), 10);
  assert.equal(r.trimmed, false);
  assert.deepEqual(seqs(r.events), [1, 2, 3, 4, 5, 6, 7, 8]);
});

test('AC5: trimming the tail moves the cursor to the first event kept (scenario: a job opened empty then 3000 events)', () => {
  const r = appendCapped([], range(1, 3000), 2000);
  assert.equal(r.trimmed, true);
  assert.equal(r.events.length, 2000);
  assert.equal(r.events[0].seq, 1001);
  assert.equal(r.cursor, 1001); // "Load earlier events" can now reach 1..1000
});

test('AC5: trimming a tail that starts mid-history keeps the cursor adjacent (no hole between earlier pages and the tail)', () => {
  const r = appendCapped(range(5001, 6000), range(6001, 7500), 2000);
  assert.equal(r.cursor, 5501);
  assert.equal(r.events[0].seq, 5501);
});

test('AC5: the cursor skips seq-less events and is null when the first event is kept', () => {
  assert.equal(appendCapped([ev(null, 'gap')], range(2, 4), 3).cursor, 2);
  assert.equal(appendCapped(range(1, 2), range(3, 4), 3).cursor, 2);
  assert.equal(appendCapped([], range(1, 3), 3).trimmed, false);
});

test('AC5: the events trimmed off the tail are returned oldest first and contiguous with the kept ones', () => {
  const r = appendCapped(range(5001, 6000), range(6001, 7500), 2000);
  assert.deepEqual(seqs(r.dropped), Array.from({ length: 500 }, (_, i) => 5001 + i));
  assert.equal(r.dropped.at(-1).seq + 1, r.events[0].seq);
  assert.deepEqual(appendCapped(range(1, 2), range(3, 4), 10).dropped, []);
  // earlier pages (loaded) + dropped + tail stay one gap-free list
  const earlier = range(4501, 5000);
  const joined = earlier.concat(r.dropped, r.events);
  assert.deepEqual(seqs(joined), Array.from({ length: 3000 }, (_, i) => 4501 + i));
});
