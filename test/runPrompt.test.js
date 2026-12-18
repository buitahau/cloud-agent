import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

// The dashboard's Run modal rules, with their types stripped (works on every supported Node, without web/ deps).
const source = fs.readFileSync(new URL('../web/src/lib/run.ts', import.meta.url), 'utf8');
const { MAX_PROMPT_BYTES, promptBytes, canSubmit, requestNotice, runBody } = await import(
  `data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(source))}`
);

const blocking = { id: 12, code: '#12', blocking: true };
const advisory = { id: 7, code: '#7', blocking: false };

test('prompt is required (task 011 AC2)', () => {
  for (const empty of ['', '   ', '\n\t']) assert.equal(canSubmit(empty), false);
  assert.equal(canSubmit('fix the bug'), true);
});

test('prompt limit is 8 kB of UTF-8, not characters (task 011 AC2)', () => {
  assert.equal(MAX_PROMPT_BYTES, 8192);
  assert.equal(canSubmit('a'.repeat(8192)), true);
  assert.equal(canSubmit('a'.repeat(8193)), false);
  assert.equal(promptBytes('é€'), 5);
  assert.equal(canSubmit('é'.repeat(4096)), true);
  assert.equal(canSubmit('é'.repeat(4097)), false);
});

test('warning text for a blocking, an advisory and no open request (task 011 AC3)', () => {
  assert.equal(requestNotice(blocking), 'Project waits for an answer to #12');
  assert.equal(requestNotice(advisory), 'Project has an open request #7 (advisory); it will be abandoned when this run starts');
  assert.equal(requestNotice(undefined), null);
});

test('force is sent only when ticked for the blocking request shown (task 011 AC3, AC4)', () => {
  assert.deepEqual(runBody('go', blocking, 12), { prompt: 'go', force: true });
  assert.deepEqual(runBody('go', blocking, null), { prompt: 'go' });
  assert.deepEqual(runBody('go', blocking, 11), { prompt: 'go' }, 'a tick for an earlier request does not carry over');
  assert.deepEqual(runBody('go', advisory, 7), { prompt: 'go' });
  assert.deepEqual(runBody('go', undefined, 12), { prompt: 'go' });
});

test('long is sent only when ticked (task 025 AC2)', () => {
  assert.deepEqual(runBody('go', undefined, null, true), { prompt: 'go', long: true });
  assert.deepEqual(runBody('go', blocking, 12, true), { prompt: 'go', force: true, long: true });
  assert.deepEqual(runBody('go', undefined, null, false), { prompt: 'go' });
});
