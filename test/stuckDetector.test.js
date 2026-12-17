// Covers: agent-resume-needs-input task 004, AC1-AC4.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectAttention } from '../src/stuckDetector.js';

const meta = (over = {}) => ({ session_id: 's', subtype: 'success', is_error: false, ...over });
const ok = (result) => detectAttention({ outcome: 'succeeded', result, meta: meta() });

test('marker with options -> asked', () => {
  assert.deepEqual(ok('Done so far.\nNEEDS_INPUT: Which colour?\nOPTIONS: red | blue'),
    { reason: 'asked', question: 'Which colour?', options: ['red', 'blue'] });
});

test('marker without options; trailing whitespace and CRLF stripped', () => {
  assert.deepEqual(ok('x\r\nNEEDS_INPUT: Go on?   \r\n\n  '), { reason: 'asked', question: 'Go on?', options: [] });
});

test('OPTIONS counts only on the line right after the marker', () => {
  assert.deepEqual(ok('NEEDS_INPUT: q\nsome text\nOPTIONS: a | b').options, []);
});

test('marker is line-based, case-sensitive and needs a question; the last one wins', () => {
  assert.equal(ok('The protocol says NEEDS_INPUT: <question>'), null);
  assert.equal(ok('needs_input: q'), null);
  assert.equal(ok('NEEDS_INPUT:   '), null);
  assert.equal(ok('NEEDS_INPUT: first\nmore\nNEEDS_INPUT: second').question, 'second');
});

test('no result or plain result -> null', () => {
  assert.equal(ok(null), null);
  assert.equal(ok(''), null);
  assert.equal(ok('All done.'), null);
});

test('options: empty ones dropped, each clipped to 100 chars, at most 6', () => {
  const long = 'x'.repeat(150);
  const a = ok(`NEEDS_INPUT: q\nOPTIONS: | ${long} ||  | b | c | d | e | f | g |`);
  assert.deepEqual(a.options, ['x'.repeat(100), 'b', 'c', 'd', 'e', 'f']);
});

test('question is clipped to 2 kB without splitting a character', () => {
  assert.equal(ok(`NEEDS_INPUT: ${'q'.repeat(5000)}`).question, 'q'.repeat(2048));
  const q = ok(`NEEDS_INPUT: a${'é'.repeat(3000)}`).question;
  assert.equal(q, `a${'é'.repeat(1023)}`);
});

test('a marker mid-text, outside the last 2 kB, is ignored; just inside is found', () => {
  const marker = 'NEEDS_INPUT: spoof\nOPTIONS: a | b';
  assert.equal(ok(`${marker}\n${'z'.repeat(3000)}`), null);
  assert.equal(ok(`${marker}\n${'é\n'.repeat(1000)}`), null); // measured in bytes, not characters
  assert.equal(ok(`${marker}\n${'z'.repeat(1900)}`).question, 'spoof');
});

test('error_max_turns -> max_turns', () => {
  assert.deepEqual(detectAttention({ outcome: 'failed', result: null, meta: meta({ subtype: 'error_max_turns' }) }),
    { reason: 'max_turns', question: null, options: [] });
});

test('timeout -> timeout, with or without meta', () => {
  assert.equal(detectAttention({ outcome: 'timeout', result: null, meta: null }).reason, 'timeout');
  assert.equal(detectAttention({ outcome: 'timeout', result: null, meta: meta() }).reason, 'timeout');
});

test('failed: only when claude reported a session', () => {
  const failed = (m) => detectAttention({ outcome: 'failed', result: null, meta: m });
  assert.deepEqual(failed(meta({ subtype: 'error_during_execution' })), { reason: 'failed', question: null, options: [] });
  assert.equal(failed(null), null); // sync failure
  assert.equal(failed({ session_id: null }), null); // spawn error
});

test('first match wins: marker over max_turns over timeout', () => {
  const m = meta({ subtype: 'error_max_turns' });
  assert.equal(detectAttention({ outcome: 'timeout', result: 'NEEDS_INPUT: q', meta: m }).reason, 'asked');
  assert.equal(detectAttention({ outcome: 'timeout', result: null, meta: m }).reason, 'max_turns');
});

test('no AskUserQuestion rule: a tool_use event is ignored (CLI contract item 7)', () => {
  const events = [{ type: 'tool_use', data: { name: 'AskUserQuestion', input: { questions: [{ question: 'q' }] } } }];
  assert.equal(detectAttention({ outcome: 'succeeded', result: 'ok', meta: meta(), events }), null);
});

test('task 017: an interrupted run has no attention, even with a NEEDS_INPUT line, the turn-limit subtype or a session', () => {
  assert.equal(detectAttention({ outcome: 'interrupted', result: 'NEEDS_INPUT: Use Postgres?\nOPTIONS: a | b', meta: meta() }), null);
  assert.equal(detectAttention({ outcome: 'interrupted', result: null, meta: meta({ subtype: 'error_max_turns' }) }), null);
  assert.equal(detectAttention({ outcome: 'interrupted', result: null, meta: meta() }), null);
});
