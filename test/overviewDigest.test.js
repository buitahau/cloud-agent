import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

// The dashboard's digest module, with its types stripped (works on every supported Node, without web/ deps).
const read = (p) => fs.readFileSync(new URL(`../web/src/${p}`, import.meta.url), 'utf8');
const { stuckProjects, stuckTitle, runTimes } = await import(
  `data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(read('lib/digest.ts')))}`
);

const project = (id, question, extra = {}) => ({
  id, open_request: question === null ? null : { code: '#7', job_id: `job_${id}`, question }, ...extra,
});

test('banner rows: only projects with an open request, by id, each with its stuck job (AC1)', () => {
  const digest = { projects: [project('web', 'Which\n  DB?'), project('idle', null), project('api', '')] };
  assert.deepEqual(stuckProjects(digest), [
    { project: 'api', code: '#7', question: '', jobId: 'job_api' },
    { project: 'web', code: '#7', question: 'Which DB?', jobId: 'job_web' },
  ]);
  assert.equal(stuckTitle(1), '1 project needs your answer');
  assert.equal(stuckTitle(2), '2 projects need your answer');
});

test('banner question is clipped to its first 80 characters without splitting a character (AC1)', () => {
  const [row] = stuckProjects({ projects: [project('a', 'x'.repeat(80))] });
  assert.equal(row.question, 'x'.repeat(80));
  const [cut] = stuckProjects({ projects: [project('a', `${'x'.repeat(79)}😀tail`)] });
  assert.equal(cut.question, `${'x'.repeat(79)}😀…`);
});

test('no open requests: no rows, and the banner renders nothing (AC2)', () => {
  assert.deepEqual(stuckProjects({ projects: [] }), []);
  assert.deepEqual(stuckProjects({ projects: [project('a', null)] }), []);
  assert.match(read('components/StuckBanner.tsx'), /if \(stuck\.length === 0\) return null;/);
});

test('running times in whole minutes, highlighted from 10 silent minutes (AC3)', () => {
  const run = (silent_seconds) => ({ state: 'running', job_id: 'j', elapsed_seconds: 4500, silent_seconds });
  assert.deepEqual(runTimes(run(59)), { text: 'running 75m, silent 0m', stale: false });
  assert.deepEqual(runTimes(run(599)), { text: 'running 75m, silent 9m', stale: false });
  assert.deepEqual(runTimes(run(600)), { text: 'running 75m, silent 10m', stale: true });
  for (const other of [undefined, { state: 'idle' }, { state: 'queued', count: 2 }]) assert.equal(runTimes(other), null);
});

test('the digest is polled with the shared 5 s interval (AC4)', () => {
  assert.match(read('api/queries.ts'), /useDigest = [^;]*getJson<Digest>\('\/digest'\), refetchInterval: POLL_MS/);
});
