import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

// The job page's cancel rules, with their types stripped (works without web/ deps).
const source = fs.readFileSync(new URL('../web/src/lib/jobs.ts', import.meta.url), 'utf8');
const { isCancellable, cancelErrorText } = await import(`data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(source))}`);

test('Cancel shows only while the job is queued, pulling or running (006 AC1)', () => {
  for (const s of ['queued', 'pulling', 'running']) assert.equal(isCancellable(s), true, s);
  for (const s of ['succeeded', 'failed', 'timeout', 'cancelled']) assert.equal(isCancellable(s), false, s);
});

test('a 409 shows "job already finished" (006 AC1)', () => {
  assert.equal(cancelErrorText(409, 'HTTP 409'), 'job already finished');
  assert.equal(cancelErrorText(500, 'boom'), 'boom');
  assert.equal(cancelErrorText(undefined, 'offline'), 'offline');
});
