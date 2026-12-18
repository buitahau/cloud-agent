import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

// The dashboard's wording module, with its types stripped (works on every supported Node, without web/ deps).
const source = fs.readFileSync(new URL('../web/src/lib/attention.ts', import.meta.url), 'utf8');
const { REASON_LABEL, FRESH_RUN_WARNING, replyLabel, outgoing, closedSummary, resumeOption, pendingClipped, CLIP_MARKER, CLIPPED_WARNING, INTERRUPTED_LABEL, isUsageLimit, usageLimitText, USAGE_LIMIT_PROMPT } = await import(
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

test('interactive-long-running-jobs 007 AC5: detail interrupted maps option 1 to the primary Resume button; other requests have none', () => {
  const options = ['Use Postgres 16', 'Continue where you stopped.'];
  assert.deepEqual(resumeOption({ detail: 'interrupted', options }), { number: 1, text: 'Use Postgres 16' });
  assert.equal(resumeOption({ detail: null, options }), null);
  assert.equal(resumeOption({ detail: 'interrupted', options: [] }), null);
  assert.equal(INTERRUPTED_LABEL, 'Interrupted by a service restart');
});

test('interactive-long-running-jobs 007 AC3: a clipped option 1 yields the "Pending message was clipped" warning', () => {
  assert.equal(CLIPPED_WARNING, 'Pending message was clipped');
  assert.equal(pendingClipped({ detail: 'interrupted', options: [`text${CLIP_MARKER}`, 'Continue where you stopped.'] }), true);
  assert.equal(pendingClipped({ detail: 'interrupted', options: ['text', 'Continue where you stopped.'] }), false);
  assert.equal(pendingClipped({ detail: null, options: [`text${CLIP_MARKER}`] }), false);
});
test('usage-limit request wording (task 023 AC5)', () => {
  assert.equal(isUsageLimit({ detail: 'usage_limit' }), true);
  assert.equal(isUsageLimit({ detail: 'interrupted' }), false);
  assert.equal(usageLimitText({ resume_after: '2026-12-18T15:00:00.000Z' }, (iso) => `<${iso}>`), 'Usage limit reached: resumes at <2026-12-18T15:00:00.000Z>');
  assert.equal(usageLimitText({ resume_after: null }), 'Usage limit reached: auto-resume limit reached');
  assert.equal(USAGE_LIMIT_PROMPT, 'Continue where you stopped.');
});
