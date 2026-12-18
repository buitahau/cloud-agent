// Covers task 013 AC4: the job page's progress line text, token units, and which events the stream shows (web/src/lib).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

const load = async (name) => {
  const source = fs.readFileSync(new URL(`../web/src/lib/${name}.ts`, import.meta.url), 'utf8');
  return import(`data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(source))}`);
};
const { progressLine, progressText, tokenCount } = await load('format');
const { groupEvents, latestProgress, categoryOf } = await load('events');

const p = { elapsed_ms: (2 * 3600 + 14 * 60) * 1000, turns: 312, input_tokens: 1_000_000, output_tokens: 200_000, last_tool: 'Bash', silent_ms: 12_000 };

test('progressLine renders the documented line', () => {
  assert.equal(progressLine(p), 'Running 2h 14m · 312 turns · 1.2M tokens · last tool: Bash · silent 12s');
});

test('progressLine advances elapsed and silent by the local clock; omits the tool when unknown; singular turn', () => {
  assert.equal(
    progressLine({ ...p, elapsed_ms: 5000, turns: 1, input_tokens: 600, output_tokens: 0, last_tool: null, silent_ms: 1000 }, 4500),
    'Running 9s · 1 turn · 600 tokens · silent 5s',
  );
  assert.equal(progressLine(p, -5000), progressLine(p)); // a clock that went backwards never shrinks the line
});

test('tokenCount units', () => {
  assert.deepEqual([0, 999, 1000, 1500, 12_345, 999_999, 1_000_000, 1_250_000].map(tokenCount), ['0', '999', '1K', '1.5K', '12.3K', '1M', '1M', '1.3M']);
  assert.equal(tokenCount(-1), '0');
  assert.equal(tokenCount(NaN), '0');
});

test('progress events are not listed in the stream; compact shows as a notice; latestProgress picks the newest', () => {
  const ev = (seq, type, data = {}) => ({ key: String(seq), seq, type, data, at: `2026-12-18T10:00:${String(seq).padStart(2, '0')}Z` });
  const events = [ev(1, 'log', { line: 'a' }), ev(2, 'progress', { ...p, turns: 1 }), ev(3, 'compact', { trigger: 'auto' }), ev(4, 'progress', p)];
  const items = groupEvents(events);
  assert.deepEqual(items.map((i) => i.kind), ['logs', 'compact']);
  assert.equal(categoryOf(items[1]), 'system');
  assert.equal(latestProgress(events).data.turns, 312);
  assert.equal(latestProgress(events).at, '2026-12-18T10:00:04Z');
  assert.equal(latestProgress([ev(1, 'log')]), null);
});

test('progressText before the first snapshot shows the run time and does not throw', () => {
  const start = '2026-01-01T00:00:00.000Z';
  const now = Date.parse(start) + 5000;
  assert.equal(progressText(null, null, start, now), 'Running 5.0s');
  assert.equal(progressText(null, null, undefined, now), 'Running —');
});

test('progressText without a live event derives the age from the run start; with one, from its arrival', () => {
  const start = '2026-01-01T00:00:00.000Z';
  const s0 = Date.parse(start);
  const snap = { elapsed_ms: 10_000, turns: 2, input_tokens: 5, output_tokens: 5, last_tool: null, silent_ms: 0 };
  assert.equal(progressText(snap, null, start, s0 + 15_000), 'Running 15s · 2 turns · 10 tokens · silent 5s');
  assert.equal(progressText(snap, s0 + 12_000, start, s0 + 15_000), 'Running 13s · 2 turns · 10 tokens · silent 3s');
});
