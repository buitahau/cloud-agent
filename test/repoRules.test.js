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
  customPathPlaceholder, createBody, splitProblems, customPathPatch, clonePatch, workspaceLabel, runLimitProblem, runLimitsText, RUN_LIMITS,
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

const CUSTOM = {
  in_place: false, source_path: null, workspace_path: '/srv/a', workspace_dir: '/srv/a',
  url_display: 'https://h/o/r', default_branch: 'main', project_type: 'dev', description: 'd', status_file: null,
  auth: { kind: 'https', token: { hint: '1234' }, ssh_key_path: null },
};
const UNCHANGED = { url: 'https://h/o/r', defaultBranch: 'main', projectType: 'dev', description: 'd', statusFile: '', workspacePath: '/srv/a' };

test('customPathPatch of an unchanged form saves nothing, also with surrounding spaces (custom path 006 AC2)', () => {
  assert.deepEqual(customPathPatch(CUSTOM, UNCHANGED), {});
  assert.deepEqual(customPathPatch(CUSTOM, { ...UNCHANGED, url: ' https://h/o/r ', defaultBranch: ' main ', workspacePath: '  /srv/a ', token: '' }), {});
});

test('customPathPatch adds the trimmed workspacePath only when it differs (custom path 006 AC2)', () => {
  assert.deepEqual(customPathPatch(CUSTOM, { ...UNCHANGED, workspacePath: ' /srv/b ' }), { workspacePath: '/srv/b' });
  // The server normalizes the path, so a trailing slash is sent and decided there.
  assert.deepEqual(customPathPatch(CUSTOM, { ...UNCHANGED, workspacePath: '/srv/a/' }), { workspacePath: '/srv/a/' });
});

test('customPathPatch combines a URL and path change, and never sends sourcePath (custom path 006 AC2, AC3)', () => {
  assert.deepEqual(customPathPatch(CUSTOM, { ...UNCHANGED, url: 'https://h/o/other', workspacePath: '/srv/b', token: 't0k', sourcePath: '/x' }),
    { url: 'https://h/o/other', workspacePath: '/srv/b', token: 't0k' });
  assert.deepEqual(customPathPatch(CUSTOM, { ...UNCHANGED, url: 'https://h/o/other' }), { url: 'https://h/o/other' });
});

test('customPathPatch of metadata only leaves the clone fields and the path out (custom path 006 AC2)', () => {
  assert.deepEqual(customPathPatch(CUSTOM, { ...UNCHANGED, description: 'new', projectType: 'deploy', statusFile: 's.md' }),
    { projectType: 'deploy', description: 'new', statusFile: 's.md' });
});

test('clonePatch sends only the credential of the URL kind and a changed ssh key (custom path 006 AC1, AC5)', () => {
  const ssh = { ...CUSTOM, url_display: 'git@h:o/r.git', auth: { kind: 'ssh', token: null, ssh_key_path: '/k/id' } };
  const v = { ...UNCHANGED, url: 'git@h:o/r.git', token: 'left-over', sshKeyPath: ' /k/id ' };
  assert.deepEqual(clonePatch(ssh, v), {});
  assert.deepEqual(clonePatch(ssh, { ...v, sshKeyPath: '/k/other', defaultBranch: 'dev' }), { defaultBranch: 'dev', sshKeyPath: '/k/other' });
  assert.deepEqual(clonePatch(CUSTOM, { ...UNCHANGED, token: 'new', sshKeyPath: '/k/id', workspacePath: '/srv/typed' }), { token: 'new' },
    'a default-workspace patch never carries a path');
});

test('workspaceLabel of a custom-path repo says the folder is kept (custom path 006 AC1, AC3, AC4)', () => {
  const l = workspaceLabel(CUSTOM);
  assert.equal(l.kind, 'custom');
  assert.equal(l.path, '/srv/a');
  assert.equal(l.text, 'Custom folder: /srv/a');
  assert.equal(l.tooltip, 'Custom workspace folder on the server');
  assert.match(l.deleteNote, /The folder \/srv\/a on the server is not touched\./);
  assert.doesNotMatch(l.deleteNote, /workspace clone/);
  assert.equal(l.urlChangeNote, 'The folder is not deleted. To switch to a different remote, run git remote set-url origin <new url> in the folder or enter a new folder path (a missing or empty folder is also accepted).');
  assert.doesNotMatch(l.urlChangeNote, /clone is deleted/);
});

test('workspaceLabel keeps the texts of default-workspace and legacy in-place repos (custom path 006 AC5)', () => {
  const dflt = workspaceLabel({ ...CUSTOM, workspace_path: null, workspace_dir: '/ws/web' });
  assert.deepEqual(dflt, {
    kind: 'default', path: '/ws/web', text: '/ws/web', tooltip: 'Workspace directory on the server',
    deleteNote: 'This removes the repository, its stored token and its workspace clone on the server. Job history is kept.',
    urlChangeNote: 'If it points to a different remote, the workspace clone is deleted; the next job clones again.',
  });
  const inPlace = workspaceLabel({ in_place: true, source_path: '/srv/p', workspace_path: null, workspace_dir: '/srv/p' });
  assert.deepEqual(inPlace, {
    kind: 'in-place', path: '/srv/p', text: 'In-place: /srv/p', tooltip: 'Source folder on the server',
    deleteNote: 'This removes the project from the service. The folder /srv/p on the server is not touched. Job history is kept.',
    urlChangeNote: '',
  });
});

test('run limit rules accept and reject exactly what the server does (interactive-long-running-jobs 004 AC2, AC4)', () => {
  for (const [key, , , min, max] of RUN_LIMITS) {
    for (const v of [null, undefined, min, max, min - 1, max + 1, 1.5, 0]) {
      assert.equal(runLimitProblem(v, min, max) === null, v === undefined || serverOk({ [key]: v }), `${key}=${v}`);
    }
  }
});

test('metaChanges maps an emptied run limit to null and sends only changed limits (004 AC4)', () => {
  assert.deepEqual(metaChanges({ projectType: 'dev', maxTurns: null, jobTimeoutSeconds: undefined }), {});
  assert.deepEqual(metaChanges({ projectType: 'dev', maxTurns: 0, idleTimeoutSeconds: 7200 }), { maxTurns: 0, idleTimeoutSeconds: 7200 });
  const cur = { project_type: 'dev', description: null, status_file: null, job_timeout_seconds: 60, idle_timeout_seconds: null, max_turns: 0 };
  assert.deepEqual(metaChanges({ projectType: 'dev', jobTimeoutSeconds: 60, idleTimeoutSeconds: null, maxTurns: 0 }, cur), {});
  assert.deepEqual(metaChanges({ projectType: 'dev', jobTimeoutSeconds: null, idleTimeoutSeconds: null, maxTurns: 5 }, cur), { jobTimeoutSeconds: null, maxTurns: 5 });
  assert.deepEqual(createBody({ id: 'a', url: 'https://h/o/r', token: 't', maxTurns: 0 }).maxTurns, 0);
  assert.ok(!('maxTurns' in createBody({ id: 'a', url: 'https://h/o/r', token: 't', maxTurns: null })));
});

test('runLimitsText lists only non-default limits (004 AC4)', () => {
  assert.equal(runLimitsText({ job_timeout_seconds: null, idle_timeout_seconds: null, max_turns: null }), null);
  assert.equal(runLimitsText({ job_timeout_seconds: 7200, idle_timeout_seconds: 0, max_turns: 0 }), 'hard cap 7200 s · idle timeout off · no turn limit');
  assert.equal(runLimitsText({ job_timeout_seconds: null, idle_timeout_seconds: 30, max_turns: 5 }), 'idle timeout 30 s · max 5 turns');
});
