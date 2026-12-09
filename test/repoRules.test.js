// Covers the project metadata rules the dashboard form uses (web/src/lib/repoRules.ts), kept in step with the server.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { validateRepoInput } from '../src/lib/repoValidate.js';

const source = fs.readFileSync(new URL('../web/src/lib/repoRules.ts', import.meta.url), 'utf8');
const { descriptionProblem, statusFileProblem, metaChanges } = await import(
  `data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(source))}`
);
const serverOk = (extra) => validateRepoInput({ id: 'web', url: 'https://h/o/r', ...extra }).ok;

test('description and status file rules accept and reject exactly what the server does (digest 001 AC4)', () => {
  for (const d of ['', 'ok', 'two\nlines', 'a\r\nb', 'a'.repeat(500), 'a'.repeat(501), 'a\tb', 'a\x00', 'a\rb']) {
    assert.equal(descriptionProblem(d) === null, serverOk({ description: d }), JSON.stringify(d));
  }
  for (const f of ['', 'STATUS.md', 'docs/s.md', 'a..b', '../x', 'a/../b', '..\\x', '/abs', ' /abs', 'a\nb', 'a'.repeat(200), 'a'.repeat(201)]) {
    assert.equal(statusFileProblem(f) === null, serverOk({ statusFile: f }), JSON.stringify(f));
  }
  assert.match(statusFileProblem('../secret'), /must be a relative path inside the project/);
});

test('metaChanges sends only what differs (digest 001 AC4)', () => {
  assert.deepEqual(metaChanges({ projectType: 'dev', description: ' ', statusFile: '' }), {});
  assert.deepEqual(metaChanges({ projectType: 'deploy', description: ' d ', statusFile: 's.md' }),
    { projectType: 'deploy', description: 'd', statusFile: 's.md' });
  const cur = { project_type: 'deploy', description: 'd', status_file: 's.md' };
  assert.deepEqual(metaChanges({ projectType: 'deploy', description: 'd', statusFile: 's.md' }, cur), {});
  assert.deepEqual(metaChanges({ projectType: 'dev', description: '', statusFile: '' }, cur),
    { projectType: 'dev', description: '', statusFile: '' });
});
