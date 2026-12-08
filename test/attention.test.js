import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

// The dashboard's wording module, with its types stripped (works on every supported Node, without web/ deps).
const source = fs.readFileSync(new URL('../web/src/lib/attention.ts', import.meta.url), 'utf8');
const { REASON_LABEL, FRESH_RUN_WARNING, replyLabel, outgoing, closedSummary } = await import(
  `data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(source))}`
);

test('reason tags (task 010 AC1)', () => {
  assert.deepEqual(REASON_LABEL, { asked: 'asked', max_turns: 'max turns', timeout: 'timeout', failed: 'failed' });
});

test('confirmation shows the project and the exact text sent (task 010 AC2)', () => {
  const r = { repo_id: 'web', fresh_run_prefix: 'original\nAnswer: ' };
  assert.deepEqual(outgoing(r, 'resume', ' yes '), { project: 'web', text: ' yes ' });
  assert.deepEqual(outgoing(r, 'fresh', 'yes'), { project: 'web', text: 'original\nAnswer: yes' });
});

test('timeout reply label and fresh-run warning (task 010 AC3)', () => {
  assert.equal(replyLabel('timeout'), 'Resume (experimental)');
  for (const reason of ['asked', 'max_turns', 'failed']) assert.equal(replyLabel(reason), 'Send');
  assert.equal(FRESH_RUN_WARNING, 'clone projects are reset to the latest commit first');
});

test('closed requests say who answered (task 010 AC4)', () => {
  assert.equal(closedSummary({ state: 'answered', answered_by: 'ops' }), 'answered by ops');
  assert.equal(closedSummary({ state: 'abandoned', answered_by: 'system' }), 'abandoned by system');
  assert.equal(closedSummary({ state: 'superseded', answered_by: null }), 'superseded');
});
