import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

// Task interactive-long-running-jobs/016: chain panel helpers (web/src/lib/chain.ts) and wiring.
const load = async (p) => import(`data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(fs.readFileSync(new URL(`../web/src/${p}`, import.meta.url), 'utf8')))}`);
const read = (p) => fs.readFileSync(new URL(`../web/src/${p}`, import.meta.url), 'utf8');
const C = await load('lib/chain.ts');

const T = (s) => `2026-12-18T10:${s}Z`; // mm:ss
const run = (n, o = {}) => ({ id: `job_${n}`, status: 'succeeded', run_index: n, continue_reason: n > 1 ? 'answer' : null, started_at: T('00:00'), finished_at: T('01:00'), num_turns: 3, cost_usd: 0.1, ...o });

test('AC1: reason labels', () => {
  assert.equal(C.reasonLabel('answer'), 'answer');
  assert.equal(C.reasonLabel('message'), 'message');
  assert.equal(C.reasonLabel('auto_continue'), 'auto-continue');
  assert.equal(C.reasonLabel('usage_limit'), 'usage limit');
  assert.equal(C.reasonLabel('resume'), 'resume');
  assert.equal(C.reasonLabel(null), 'first run');
});

test('AC2: totals of finished runs: wall from first start to last end, summed run time and turns', () => {
  const chain = [run(1), run(2, { started_at: T('05:00'), finished_at: T('06:00'), num_turns: 4 })];
  const t = C.chainTotals(chain, Date.parse(T('59:00')));
  assert.equal(t.wallMs, 6 * 60_000);
  assert.equal(t.runMs, 2 * 60_000);
  assert.equal(t.turns, 7);
});

test('AC2: a running last run counts to now; null turns count as 0', () => {
  const chain = [run(1), run(2, { status: 'running', started_at: T('05:00'), finished_at: null, num_turns: null })];
  const t = C.chainTotals(chain, Date.parse(T('05:30')));
  assert.equal(t.wallMs, 5.5 * 60_000);
  assert.equal(t.runMs, 60_000 + 30_000);
  assert.equal(t.turns, 3);
  assert.equal(C.runMs(run(3, { status: 'queued', started_at: null, finished_at: null }), 0), null);
});

test('AC1/AC2: truncated chain starting at run 3 still totals', () => {
  const t = C.chainTotals([run(3), run(4)], Date.parse(T('59:00')));
  assert.equal(t.turns, 6);
  assert.equal(C.chainTotals([], 0).wallMs, null);
});

test('AC2: a terminal last run without finished_at falls back to the latest known end', () => {
  const chain = [run(1), run(2, { status: 'cancelled', started_at: null, finished_at: null })];
  assert.equal(C.chainTotals(chain, Date.parse(T('59:00'))).wallMs, 60_000);
});

test('AC3: job page refetches on chain-relevant channel events only', () => {
  for (const t of ['job.status', 'job.finished', 'request.closed', 'message.delivered']) assert.equal(C.jobRefreshOn(t), true);
  for (const t of ['hello', 'chat.message', 'request.opened']) assert.equal(C.jobRefreshOn(t), false);
  assert.match(read('pages/JobPage.tsx'), /useProjectEvents\([\s\S]*jobRefreshOn/);
  assert.match(read('pages/JobPage.tsx'), /chain\.length > 1 \|\| j\.chain_truncated/);
});

test('AC3: nextRun gives the next run index and whether it is live', () => {
  const chain = [run(1), run(2, { status: 'running', finished_at: null })];
  assert.deepEqual(C.nextRun('job_2', 1, chain), { id: 'job_2', runIndex: 2, live: true });
  assert.deepEqual(C.nextRun('job_2', 1, [run(1), run(2)]), { id: 'job_2', runIndex: 2, live: false });
  assert.deepEqual(C.nextRun('job_9', 4, []), { id: 'job_9', runIndex: 5, live: false });
  assert.equal(C.nextRun(null, 1, chain), null);
});

test('AC1: newestRun links to the last run unless current or single', () => {
  const chain = [run(1), run(2)];
  assert.equal(C.newestRun(chain, 'job_1').id, 'job_2');
  assert.equal(C.newestRun(chain, 'job_2'), null);
  assert.equal(C.newestRun([run(1)], 'job_1'), null);
});

test('AC4: run index shown only for run_index > 1', () => {
  assert.equal(C.showRunIndex(1), false);
  assert.equal(C.showRunIndex(undefined), false);
  assert.equal(C.showRunIndex(2), true);
});

test('wiring: job page, lists and types use the chain fields', () => {
  assert.match(read('pages/JobPage.tsx'), /ChainPanel[\s\S]*ContinuedBanner/);
  assert.match(read('components/ChainPanel.tsx'), /older runs no longer kept/);
  assert.match(read('components/ChainPanel.tsx'), /This run continued as run/);
  assert.match(read('components/JobsTable.tsx'), /showRunIndex/);
  assert.match(read('components/JobListItem.tsx'), /showRunIndex/);
  assert.match(read('api/types.ts'), /chain_truncated/);
});
