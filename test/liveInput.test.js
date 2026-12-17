// src/liveInput.js (interactive-long-running-jobs task 018 AC1b, AC3): the in-memory buffer of accepted messages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLiveInput, appendMessage, storedPending } from '../src/liveInput.js';
import { messageResumePrompt } from '../src/interrupted.js';

test('add keeps arrival order; take returns the buffer once and empties it', () => {
  const li = createLiveInput();
  li.add('j1', 'ops', 'one');
  li.add('j1', 'ops', 'two');
  li.add('j2', 'ops', 'other job');
  assert.deepEqual(li.take('j1'), { actor: 'ops', texts: ['one', 'two'], items: [{ actor: 'ops', text: 'one' }, { actor: 'ops', text: 'two' }] });
  assert.equal(li.take('j1'), null);
  li.clear('j2');
  assert.equal(li.take('j2'), null);
});

test('a later message from another actor gets its own "Message from" header; the stored form has no items', () => {
  const buf = { actor: 'ops', texts: [], items: [] };
  appendMessage(buf, 'ops', 'first');
  appendMessage(buf, 'alice', 'second');
  assert.deepEqual(storedPending(buf), { actor: 'ops', texts: ['first', 'Message from alice:\nsecond'] });
});

test('messageResumePrompt: the AC1 text; stopped background tasks end the prompt (AC8)', () => {
  const pending = { actor: 'ops', texts: ['a', 'b'] };
  assert.equal(messageResumePrompt(pending), 'Message from ops while you were working:\na\n\nb\n\nTake this into account and continue the task.');
  assert.ok(messageResumePrompt(pending, ['wf']).endsWith('\n\nYour background task wf was stopped; restart it if still needed.'));
  assert.ok(messageResumePrompt(pending, ['x', 'y']).endsWith('Your background tasks x, y were stopped; restart them if still needed.'));
});
