// Covers the project metadata rules the dashboard form uses (web/src/lib/repoRules.ts), kept in step with the server.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import { validateRepoInput } from '../src/lib/repoValidate.js';

const source = fs.readFileSync(new URL('../web/src/lib/repoRules.ts', import.meta.url), 'utf8');
const {
  descriptionProblem, statusFileProblem, metaChanges, defaultWorkspacePath, inPlacePatch,
  customPathPlaceholder, createBody, splitProblems,
} = await import(`data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(source))}`);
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

test('defaultWorkspacePath shows the folder a new repo is cloned to (default workspace 001 AC2)', () => {
  assert.equal(defaultWorkspacePath('/srv/ws', 'web'), '/srv/ws/web');
  assert.equal(defaultWorkspacePath('/srv/ws/', 'web'), '/srv/ws/web');
  assert.equal(defaultWorkspacePath('/', 'web'), '/web');
  // The server reports workspace_dir as path.join(WORKSPACE_ROOT, id) (src/repoRegistry.js).
  for (const root of ['/srv/ws', '/']) assert.equal(defaultWorkspacePath(root, 'my-repo'), path.join(root, 'my-repo'));
  for (const id of ['', '   ']) assert.equal(defaultWorkspacePath('/srv/ws', id), '/srv/ws/<id>');
  for (const root of [undefined, null]) assert.equal(defaultWorkspacePath(root, 'web'), 'WORKSPACE_ROOT/web');
  assert.equal(defaultWorkspacePath(undefined, ''), 'WORKSPACE_ROOT/<id>');
});

test('defaultWorkspacePath trims the id and shows invalid characters as typed (default workspace 001 AC2)', () => {
  assert.equal(defaultWorkspacePath('/srv/ws', '  web  '), '/srv/ws/web');
  assert.equal(defaultWorkspacePath('/srv/ws', 'My_Repo'), '/srv/ws/My_Repo');
});

const IN_PLACE = { source_path: '/srv/a', project_type: 'dev', description: 'd', status_file: 's.md' };
const SAME = { sourcePath: '/srv/a', projectType: 'dev', description: 'd', statusFile: 's.md' };

test('inPlacePatch sends sourcePath only when the trimmed path changed (default workspace 002 AC3)', () => {
  assert.deepEqual(inPlacePatch(IN_PLACE, { ...SAME, sourcePath: '/srv/b' }), { sourcePath: '/srv/b' });
  assert.deepEqual(inPlacePatch(IN_PLACE, { ...SAME, sourcePath: '  /srv/b ' }), { sourcePath: '/srv/b' });
  assert.deepEqual(inPlacePatch(IN_PLACE, SAME), {});
  assert.deepEqual(inPlacePatch(IN_PLACE, { ...SAME, sourcePath: ' /srv/a ' }), {});
});

test('inPlacePatch adds only the changed metadata (default workspace 002 AC3)', () => {
  assert.deepEqual(inPlacePatch(IN_PLACE, { ...SAME, description: 'new' }), { description: 'new' });
  assert.deepEqual(inPlacePatch(IN_PLACE, { ...SAME, sourcePath: '/srv/b', projectType: 'deploy' }),
    { projectType: 'deploy', sourcePath: '/srv/b' });
});

test('customPathPlaceholder uses the trimmed id, or my-repo, and shows invalid characters as typed (custom path 005 AC2)', () => {
  for (const id of ['', '   ']) assert.equal(customPathPlaceholder(id), '/srv/projects/my-repo');
  assert.equal(customPathPlaceholder('web'), '/srv/projects/web');
  assert.equal(customPathPlaceholder('  web '), '/srv/projects/web');
  assert.equal(customPathPlaceholder('My_Repo'), '/srv/projects/My_Repo');
});

const FORM = { id: ' web ', url: ' https://h/o/r ', defaultBranch: ' dev ', token: 't0k', projectType: 'dev', description: '', statusFile: '' };

test('createBody of a ticked form is the clone body without workspacePath (custom path 005 AC1, AC5)', () => {
  const expected = { id: 'web', url: 'https://h/o/r', defaultBranch: 'dev', token: 't0k' };
  assert.deepEqual(createBody({ ...FORM, useDefaultWorkspace: true }), expected);
  // A path left over from an unticked state is never sent once the box is ticked again.
  assert.deepEqual(createBody({ ...FORM, useDefaultWorkspace: true, workspacePath: '/srv/typed' }), expected);
  assert.deepEqual(createBody(FORM), expected, 'undefined means ticked');
});

test('createBody of an unticked form adds the trimmed workspacePath and never sourcePath (custom path 005 AC3)', () => {
  const v = { ...FORM, useDefaultWorkspace: false, workspacePath: '  /tmp/x/app/ ', sourcePath: '/srv/legacy' };
  assert.deepEqual(createBody(v), { id: 'web', url: 'https://h/o/r', defaultBranch: 'dev', token: 't0k', workspacePath: '/tmp/x/app/' });
});

test('createBody sends only the credential of the URL kind, with the metadata (custom path 005 AC3)', () => {
  const base = { id: 'web', defaultBranch: '  ', token: 'left-over', sshKeyPath: ' /k/id ', useDefaultWorkspace: false, workspacePath: '/srv/a' };
  assert.deepEqual(createBody({ ...base, url: 'git@h:o/r.git', projectType: 'deploy', description: ' d ' }), {
    id: 'web', url: 'git@h:o/r.git', defaultBranch: 'main', workspacePath: '/srv/a', sshKeyPath: '/k/id', projectType: 'deploy', description: 'd',
  });
  assert.deepEqual(createBody({ ...base, url: '/srv/o.git' }), { id: 'web', url: '/srv/o.git', defaultBranch: 'main', workspacePath: '/srv/a' });
  assert.deepEqual(createBody({ ...base, url: 'https://h/o/r' }),
    { id: 'web', url: 'https://h/o/r', defaultBranch: 'main', workspacePath: '/srv/a', token: 'left-over' });
});

test('splitProblems puts only workspacePath problems on the folder box (custom path 005 AC4)', () => {
  const path1 = 'workspacePath must be an absolute path';
  const path2 = 'workspacePath is a clone of https://h/a, not https://h/b; use that URL as the repo URL';
  const url = 'url must not contain credentials';
  const meta = 'statusFile must be a relative path inside the project';
  assert.deepEqual(splitProblems([url, path1, meta, path2]), { path: [path1, path2], other: [url, meta] });
  assert.deepEqual(splitProblems([]), { path: [], other: [] });
  assert.deepEqual(splitProblems(['workspacePaths x', 'bad workspacePath ']), { path: [], other: ['workspacePaths x', 'bad workspacePath '] });
});

test('splitProblems matches the problems the server really sends (custom path 005 AC4)', () => {
  const r = validateRepoInput({ id: 'web', url: 'http://h/o/r', workspacePath: '/srv/a' });
  assert.equal(r.ok, false);
  const { path: onBox, other } = splitProblems(r.problems);
  assert.deepEqual(onBox, ['workspacePath is not supported here']);
  assert.equal(other.length, r.problems.length - 1);
  assert.ok(other.length >= 1, 'the URL problem stays in the general alert');
});
