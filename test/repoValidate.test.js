// Covers: validation of one repo definition and of a repo token (src/lib/repoValidate.js). Pure unit tests.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateRepoInput, validateToken, isSameOrInside, MAX_TOKEN_LENGTH } from '../src/lib/repoValidate.js';

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-')));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const key = path.join(dir, 'id_test');
fs.writeFileSync(key, 'key');

function problems(input, opts) {
  const r = validateRepoInput(input, opts);
  assert.equal(r.ok, false, JSON.stringify(input));
  return r.problems;
}
const hasProblem = (input, re, opts) => {
  const p = problems(input, opts);
  assert.ok(p.some((x) => re.test(x)), `${re}: ${p.join(' | ')}`);
};

test('valid https repo: defaults applied, extra fields ignored', () => {
  const r = validateRepoInput({ id: 'web', url: 'https://github.com/o/r.git', extra: 1 });
  assert.deepEqual(r, { ok: true, repo: { id: 'web', url: 'https://github.com/o/r.git', kind: 'https', defaultBranch: 'main', sshKeyPath: null } });
});

test('valid ssh (ssh:// and scp-style) with a key inside sshKeysDir; local with allowLocal', () => {
  for (const url of ['ssh://git@github.com/o/r.git', 'git@github.com:o/r.git']) {
    const r = validateRepoInput({ id: 'api', url, defaultBranch: 'dev', sshKeyPath: ` ${key} ` }, { sshKeysDir: dir });
    assert.ok(r.ok, url);
    assert.equal(r.repo.kind, 'ssh');
    assert.equal(r.repo.sshKeyPath, key);
    assert.equal(r.repo.defaultBranch, 'dev');
  }
  const l = validateRepoInput({ id: 'loc', url: '/srv/x.git', sshKeyPath: null }, { allowLocal: true });
  assert.ok(l.ok);
  assert.equal(l.repo.kind, 'local');
  assert.equal(l.repo.sshKeyPath, null);
});

test('not an object -> single problem', () => {
  for (const v of [null, 'x', [], 1]) assert.deepEqual(validateRepoInput(v), { ok: false, problems: ['must be an object'] });
});

test('ported id/url/branch problems', () => {
  hasProblem({ id: 'Bad_Id', url: 'https://h/o/r' }, /id must be/);
  hasProblem({ id: 'admin', url: 'https://h/o/r' }, /id must be/);
  hasProblem({ id: 'rce', url: 'ext::sh' }, /remote-helper/);
  hasProblem({ id: 'creds', url: 'https://user:pass@github.com/o/r.git' }, /must not embed credentials/);
  hasProblem({ id: 'plain', url: 'http://github.com/o/r.git' }, /http:\/\/ is not allowed/);
  hasProblem({ id: 'branch', url: 'https://h/o/r', defaultBranch: '--upload-pack=x' }, /defaultBranch/);
});

test('local repos need allowLocal', () => {
  hasProblem({ id: 'loc', url: '/srv/x.git' }, /ALLOW_LOCAL_REPOS=true/);
  hasProblem({ id: 'loc', url: 'file:///srv/x.git' }, /ALLOW_LOCAL_REPOS=true/);
});

test('credential kind rules', () => {
  hasProblem({ id: 'api', url: 'git@github.com:o/r.git' }, /set sshKeyPath/);
  hasProblem({ id: 'web', url: 'https://h/o/r', sshKeyPath: key }, /only applies to ssh URLs/);
  hasProblem({ id: 'loc', url: '/x.git', sshKeyPath: key }, /only applies to ssh URLs/, { allowLocal: true });
});

test('sshKeyPath rules', () => {
  const ssh = (sshKeyPath, opts = { sshKeysDir: dir }) => ({ input: { id: 'api', url: 'git@h:o/r', sshKeyPath }, opts });
  const check = ({ input, opts }, re) => hasProblem(input, re, opts);
  check(ssh(`${dir}/../x`), /inside SSH_KEYS_DIR/);
  check(ssh('/etc/x'), /inside SSH_KEYS_DIR/);
  check(ssh(dir), /inside SSH_KEYS_DIR/);
  check(ssh('rel/key'), /absolute/);
  check(ssh("/a'b"), /single quote/);
  check(ssh(''), /non-empty string/);
  check(ssh(5), /non-empty string/);
  check(ssh(path.join(dir, 'missing')), /does not exist/);
  assert.ok(validateRepoInput(ssh(path.join(dir, 'missing')).input, { sshKeysDir: dir, checkKeyFile: false }).ok);
  // no sshKeysDir -> any absolute existing path is fine
  assert.ok(validateRepoInput(ssh(key).input).ok);
});

test('validateToken', () => {
  for (const t of ['', 'a b', 'a\n', 'x'.repeat(MAX_TOKEN_LENGTH + 1), null, 5]) assert.equal(validateToken(t).ok, false, JSON.stringify(t));
  assert.deepEqual(validateToken('x'.repeat(MAX_TOKEN_LENGTH)), { ok: true, token: 'x'.repeat(MAX_TOKEN_LENGTH) });
  const r = validateToken('ghp_secret with space');
  assert.equal(r.ok, false);
  assert.match(r.error, /whitespace/);
  assert.ok(!r.error.includes('ghp_secret'));
});

test('isSameOrInside', () => {
  assert.equal(isSameOrInside('/a', '/a'), true);
  assert.equal(isSameOrInside('/a/b', '/a'), true);
  assert.equal(isSameOrInside('/ab', '/a'), false);
  assert.equal(isSameOrInside('/', '/a'), false);
  assert.equal(isSameOrInside('/a', '/'), true);
});

// ---- in-place projects (sourcePath) ----------------------------------------------------------------------------
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-ip-')));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const root = path.join(base, 'root');
const proj = path.join(root, 'proj');
const outside = path.join(base, 'outside');
const wsRoot = path.join(root, 'ws');
for (const d of [proj, outside, wsRoot]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(root, 'file.txt'), 'x');
fs.symlinkSync(outside, path.join(root, 'escape'));
fs.symlinkSync(proj, path.join(root, 'link-ok'));
const IP = { existingRoots: [root], workspaceRoot: wsRoot };

test('in-place: valid folder -> realpath stored as url and sourcePath, kind local, default branch main (allowLocal not needed)', () => {
  const r = validateRepoInput({ id: 'ip', sourcePath: proj }, IP);
  assert.deepEqual(r, { ok: true, repo: { id: 'ip', url: proj, kind: 'local', defaultBranch: 'main', sshKeyPath: null, sourcePath: proj } });
  const via = validateRepoInput({ id: 'ip', sourcePath: path.join(root, 'link-ok') }, IP); // symlink inside the root
  assert.ok(via.ok);
  assert.equal(via.repo.sourcePath, proj);
});

test('in-place: AC2 rules each give a problem', () => {
  const bad = (sp, re, opts = IP) => hasProblem({ id: 'ip', sourcePath: sp }, re, opts);
  bad(` ${proj}`, /trimmed absolute/);
  bad('rel/dir', /trimmed absolute/);
  bad('', /trimmed absolute/);
  bad(42, /trimmed absolute/);
  bad(`${proj}\n`, /trimmed absolute/);
  bad(`${proj}\u0000x`, /trimmed absolute/);
  bad(path.join(root, 'missing'), /cannot be resolved/);
  bad(path.join(root, 'file.txt'), /not a directory/);
  bad(root, /not the root itself/);
  bad(outside, /outside EXISTING_SOURCE_ROOTS/);
  bad(wsRoot, /inside WORKSPACE_ROOT/);
  bad(proj, /feature off/, { ...IP, existingRoots: [] });
  bad(proj, /feature off/, { workspaceRoot: wsRoot });
});

test('in-place: not writable by the service user', { skip: process.getuid?.() === 0 }, () => {
  const ro = path.join(root, 'readonly');
  fs.mkdirSync(ro);
  fs.chmodSync(ro, 0o555);
  try { hasProblem({ id: 'ip', sourcePath: ro }, /not writable/, IP); } finally { fs.chmodSync(ro, 0o755); }
});

test('in-place: AC3 ".." and symlink escapes are judged by the realpath', () => {
  hasProblem({ id: 'ip', sourcePath: `${proj}/../../outside` }, /outside EXISTING_SOURCE_ROOTS/, IP);
  hasProblem({ id: 'ip', sourcePath: path.join(root, 'escape') }, /outside EXISTING_SOURCE_ROOTS/, IP);
  hasProblem({ id: 'ip', sourcePath: path.join(root, 'escape', 'sub-missing') }, /cannot be resolved/, IP);
});

test('in-place: url, sshKeyPath or token together with sourcePath are rejected', () => {
  hasProblem({ id: 'ip', sourcePath: proj, url: 'https://h/o/r' }, /url cannot be combined/, IP);
  hasProblem({ id: 'ip', sourcePath: proj, sshKeyPath: key }, /sshKeyPath cannot be combined/, IP);
  hasProblem({ id: 'ip', sourcePath: proj, token: 'abc' }, /token cannot be combined/, IP);
});

test('in-place: id and defaultBranch are still validated', () => {
  hasProblem({ id: 'Bad_Id', sourcePath: proj }, /id must be/, IP);
  hasProblem({ id: 'ip', sourcePath: proj, defaultBranch: '--x' }, /defaultBranch/, IP);
});

// ---- project metadata (digest 001 AC2) ----

const META_BASE = { id: 'web', url: 'https://github.com/o/r.git' };
const meta = (extra) => validateRepoInput({ ...META_BASE, ...extra });

test('metadata: valid values are trimmed; blank or null clears; absent keys stay absent', () => {
  const r = meta({ projectType: 'deploy', description: '  line one\r\nline two \n', statusFile: ' docs/STATUS.md ' });
  assert.ok(r.ok);
  assert.equal(r.repo.projectType, 'deploy');
  assert.equal(r.repo.description, 'line one\nline two');
  assert.equal(r.repo.statusFile, 'docs/STATUS.md');
  for (const blank of ['', '   ', null]) {
    const c = meta({ description: blank, statusFile: blank });
    assert.deepEqual([c.repo.description, c.repo.statusFile], [null, null]);
  }
  assert.ok(!('projectType' in meta({}).repo) && !('description' in meta({}).repo) && !('statusFile' in meta({}).repo));
});

test('metadata: projectType must be dev or deploy', () => {
  assert.ok(meta({ projectType: 'dev' }).ok);
  for (const v of ['prod', '', null, 1]) hasProblem({ ...META_BASE, projectType: v }, /^projectType must be one of dev, deploy/);
});

test('metadata: description length and control characters', () => {
  assert.ok(meta({ description: `  ${'a'.repeat(500)}  ` }).ok);
  hasProblem({ ...META_BASE, description: 'a'.repeat(501) }, /description must be at most 500/);
  hasProblem({ ...META_BASE, description: 'a'.repeat(600) }, /description must be at most 500/);
  for (const v of ['a\tb', 'a\x00b', 'a\rb', 'a\x7fb']) hasProblem({ ...META_BASE, description: v }, /description must not contain control/);
  hasProblem({ ...META_BASE, description: 5 }, /description must be a string/);
});

test('metadata: statusFile must be a short relative path without ".." or control characters', () => {
  assert.ok(meta({ statusFile: 'a'.repeat(200) }).ok);
  assert.ok(meta({ statusFile: 'notes..v2/STATUS.md' }).ok);
  hasProblem({ ...META_BASE, statusFile: 'a'.repeat(201) }, /statusFile must be at most 200/);
  for (const v of ['../x', '..', 'a/../b', 'a/..', '..\\x', '/etc/passwd']) {
    hasProblem({ ...META_BASE, statusFile: v }, /statusFile must be a relative path inside the project/);
  }
  for (const v of ['a\nb', 'STATUS.md\n', 'a\x00']) hasProblem({ ...META_BASE, statusFile: v }, /statusFile must not contain control/);
  hasProblem({ ...META_BASE, statusFile: {} }, /statusFile must be a string/);
});

test('metadata also applies to in-place projects', () => {
  const root = path.join(dir, 'roots');
  fs.mkdirSync(path.join(root, 'p'), { recursive: true });
  const input = { id: 'p', sourcePath: path.join(root, 'p'), projectType: 'deploy', statusFile: 'STATUS.md' };
  const r = validateRepoInput(input, { existingRoots: [root] });
  assert.ok(r.ok);
  assert.deepEqual([r.repo.projectType, r.repo.statusFile], ['deploy', 'STATUS.md']);
  hasProblem({ ...input, statusFile: '../x' }, /statusFile must be a relative path/, { existingRoots: [root] });
});
