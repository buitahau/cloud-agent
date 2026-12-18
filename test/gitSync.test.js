// Covers: T5 (pulls latest), T6 (branch selection), T12 (clean workspace), T9 (bad URL -> GitSyncError).
// Real git against local bare repos from test-support/gitFixture.js. No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createGitSync, createNoSync, readGitInfo, buildGitEnv, normalizeRemote, GitSyncError, inspectFolder, readFolderOrigin,
  sameRemote, originCredentialsMessage, otherRemoteMessage, folderProblemMessage,
} from '../src/gitSync.js';
import { runProcess } from '../src/lib/processRunner.js';
import { SecretDecryptError } from '../src/secrets.js';
import { createGitFixture, createWorkingFolder, git } from '../test-support/gitFixture.js';

function setup(over = {}) {
  const fx = createGitFixture();
  const gs = createGitSync({ repoUrl: fx.originUrl, workspaceDir: fx.workspaceDir, timeoutMs: 30_000, ...over });
  return { fx, gs };
}
const read = (fx, f) => fs.readFileSync(path.join(fx.workspaceDir, f), 'utf8');
const rejectsStep = (p, step) => assert.rejects(p, (err) => {
  assert.ok(err instanceof GitSyncError, String(err));
  assert.equal(err.step, step);
  assert.match(err.message, new RegExp(`^git ${step} failed: `));
  return true;
});

test('first sync clones into a non-existent workspaceDir and returns short commit of origin/main', async () => {
  const { fx, gs } = setup();
  try {
    assert.equal(fs.existsSync(fx.workspaceDir), false);
    const { commit } = await gs.sync('main');
    assert.match(commit, /^[0-9a-f]{4,40}$/);
    assert.ok(fx.head('main').startsWith(commit));
    assert.equal(read(fx, 'README.md'), 'main\n');
  } finally { fx.cleanup(); }
});

test('T5: new commit pushed to origin is picked up on next sync (MARKER.txt present, commit matches)', async () => {
  const { fx, gs } = setup();
  try {
    const first = await gs.sync('dev');
    const sha = fx.commit('dev', 'MARKER.txt', 'marker-42\n');
    const { commit } = await gs.sync('dev');
    assert.notEqual(commit, first.commit);
    assert.ok(sha.startsWith(commit));
    assert.equal(read(fx, 'MARKER.txt'), 'marker-42\n');
  } finally { fx.cleanup(); }
});

test('T6: sync("dev") then sync("main") then sync("dev") — README content and commit match each branch', async () => {
  const { fx, gs } = setup();
  try {
    for (const b of ['dev', 'main', 'dev']) {
      const { commit } = await gs.sync(b);
      assert.ok(fx.head(b).startsWith(commit), b);
      assert.equal(read(fx, 'README.md'), `${b}\n`);
      assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], fx.workspaceDir), b);
    }
  } finally { fx.cleanup(); }
});

test('T6: branch that exists only on origin (created after clone) can be synced', async () => {
  const { fx, gs } = setup();
  try {
    await gs.sync('main');
    const sha = fx.commit('main', 'x.txt', 'x');
    git(['push', 'origin', `${sha}:refs/heads/feature/new`], path.join(fx.root, 'seed'));
    const { commit } = await gs.sync('feature/new');
    assert.ok(sha.startsWith(commit));
    assert.equal(read(fx, 'x.txt'), 'x');
  } finally { fx.cleanup(); }
});

test('T12: untracked files, ignored files, modified tracked files are removed; node_modules/ and env files are kept', async () => {
  const { fx, gs } = setup();
  try {
    fx.commit('main', '.gitignore', 'ignored.log\n');
    await gs.sync('main');
    const ws = fx.workspaceDir;
    fs.writeFileSync(path.join(ws, 'junk.txt'), 'junk');
    fs.mkdirSync(path.join(ws, 'junkdir'));
    fs.writeFileSync(path.join(ws, 'junkdir', 'a.txt'), 'a');
    fs.writeFileSync(path.join(ws, 'ignored.log'), 'log');
    fs.appendFileSync(path.join(ws, 'README.md'), 'dirty\n');
    fs.mkdirSync(path.join(ws, 'node_modules'));
    fs.writeFileSync(path.join(ws, 'node_modules', 'keep.txt'), 'keep');
    git(['add', 'junk.txt'], ws); // staged changes are dropped too
    const envFiles = ['.env', '.env.test', 'junkdir/.env'];
    for (const f of envFiles) fs.writeFileSync(path.join(ws, f), 'KEY=1');
    fs.writeFileSync(path.join(ws, '.envrc'), 'x');
    await gs.sync('main');
    for (const f of envFiles) assert.equal(read(fx, f), 'KEY=1', f);
    assert.equal(fs.existsSync(path.join(ws, '.envrc')), false);
    for (const f of envFiles) fs.rmSync(path.join(ws, f));
    fs.rmdirSync(path.join(ws, 'junkdir'));
    assert.equal(fs.existsSync(path.join(ws, 'junk.txt')), false);
    assert.equal(fs.existsSync(path.join(ws, 'junkdir', 'a.txt')), false);
    assert.equal(fs.existsSync(path.join(ws, 'ignored.log')), false);
    assert.equal(read(fx, 'README.md'), 'main\n');
    assert.equal(read(fx, 'node_modules/keep.txt'), 'keep');
    assert.equal(git(['status', '--porcelain'], ws), '?? node_modules/'); // only the kept dir
  } finally { fx.cleanup(); }
});

test('T9: bad repoUrl -> GitSyncError step "clone"; workspaceDir removed so a later good sync can clone', async () => {
  const fx = createGitFixture();
  try {
    const bad = createGitSync({ repoUrl: path.join(fx.root, 'nope.git'), workspaceDir: fx.workspaceDir, timeoutMs: 30_000 });
    await rejectsStep(bad.sync('main'), 'clone');
    assert.equal(fs.existsSync(fx.workspaceDir), false);
    const good = createGitSync({ repoUrl: fx.originUrl, workspaceDir: fx.workspaceDir, timeoutMs: 30_000 });
    const { commit } = await good.sync('main');
    assert.ok(fx.head('main').startsWith(commit));
  } finally { fx.cleanup(); }
});

test('T9: unknown branch -> GitSyncError step "fetch"', async () => {
  const { fx, gs } = setup();
  try {
    await rejectsStep(gs.sync('does-not-exist'), 'fetch');
  } finally { fx.cleanup(); }
});

test('invalid branch name -> GitSyncError step "validate" without running git (stub run never called)', async () => {
  let calls = 0;
  const gs = createGitSync({ repoUrl: '/x', workspaceDir: '/tmp/never-used-ws', timeoutMs: 1000, run: async () => { calls++; throw new Error('no'); } });
  for (const b of ['-rf', 'a..b', '']) await rejectsStep(gs.sync(b), 'validate');
  assert.equal(calls, 0);
});

test('workspaceDir exists, non-empty, not a repo -> GitSyncError step "clone"', async () => {
  const { fx, gs } = setup();
  try {
    fs.mkdirSync(fx.workspaceDir);
    fs.writeFileSync(path.join(fx.workspaceDir, 'stuff.txt'), 'x');
    await assert.rejects(gs.sync('main'), /git clone failed: workspace exists and is not a git repo/);
    assert.equal(fs.existsSync(path.join(fx.workspaceDir, 'stuff.txt')), true); // untouched
  } finally { fx.cleanup(); }
});

test('git command timeout -> GitSyncError with "timed out after Ns"', async () => {
  const stubRun = async () => ({ code: null, signal: 'SIGTERM', stdout: '', stderr: '', timedOut: true, aborted: false, truncated: false, spawnError: null, durationMs: 2000 });
  const { fx } = setup();
  try {
    const gs = createGitSync({ repoUrl: fx.originUrl, workspaceDir: fx.workspaceDir, timeoutMs: 2000, run: stubRun });
    await rejectsStep(gs.sync('main'), 'clone');
    await assert.rejects(gs.sync('main'), /git clone failed: timed out after 2s/);
  } finally { fx.cleanup(); }
});

test('log callback receives "[git] $ git ..." lines', async () => {
  const { fx, gs } = setup();
  try {
    const lines = [];
    await gs.sync('main', (l) => lines.push(l));
    const cmds = lines.filter((l) => l.startsWith('[git] $ '));
    assert.deepEqual(cmds, [
      `[git] $ git clone --no-checkout -- ${fx.originUrl} ${fx.workspaceDir}`,
      '[git] $ git fetch --upload-pack=git-upload-pack --prune origin +refs/heads/main:refs/remotes/origin/main',
      '[git] $ git checkout -f -B main origin/main',
      '[git] $ git reset --hard origin/main',
      '[git] $ git clean -fdx -e node_modules -e .env -e .env.*',
      '[git] $ git rev-parse --short HEAD',
    ]);
    assert.ok(lines.some((l) => l.startsWith('[git] ') && !l.startsWith('[git] $ ')), 'git output lines logged');
  } finally { fx.cleanup(); }
});

test('buildGitEnv: GIT_TERMINAL_PROMPT=0; ssh key -> GIT_SSH_COMMAND; https+token -> GIT_CONFIG_* header; token never in argv', async () => {
  const base = { PATH: '/bin' };
  const plain = buildGitEnv({ baseEnv: base, repoUrl: 'git@github.com:o/r.git' });
  assert.deepEqual(plain, {
    PATH: '/bin', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'ssh', GIT_TRACE_REDACT: '1',
    GIT_CONFIG_COUNT: '4',
    GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null',
    GIT_CONFIG_KEY_1: 'core.fsmonitor', GIT_CONFIG_VALUE_1: 'false',
    GIT_CONFIG_KEY_2: 'credential.helper', GIT_CONFIG_VALUE_2: '',
    GIT_CONFIG_KEY_3: 'core.askPass', GIT_CONFIG_VALUE_3: '',
  });
  assert.deepEqual(base, { PATH: '/bin' });

  const ssh = buildGitEnv({ baseEnv: base, repoUrl: 'git@github.com:o/r.git', sshKeyPath: '/home/u/.ssh/id', token: 'tok' });
  assert.equal(ssh.GIT_SSH_COMMAND, "ssh -i '/home/u/.ssh/id' -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new");
  assert.equal(ssh.GIT_CONFIG_COUNT, '4'); // token only applies to https URLs
  assert.ok(!Object.values(ssh).some((v) => String(v).startsWith('Authorization')));
  assert.throws(() => buildGitEnv({ baseEnv: base, repoUrl: 'x', sshKeyPath: "/a'b" }), GitSyncError);

  const https = buildGitEnv({ baseEnv: base, repoUrl: 'https://github.com/o/r.git', token: 'ghp_secret' });
  assert.equal(https.GIT_CONFIG_COUNT, '5');
  assert.equal(https.GIT_CONFIG_KEY_4, 'http.https://github.com/.extraHeader'); // token only sent to the repo's own host
  assert.equal(https.GIT_CONFIG_VALUE_4, `Authorization: Basic ${Buffer.from('x-access-token:ghp_secret').toString('base64')}`);

  // token is passed via env only, never argv
  const calls = [];
  const stub = async (o) => {
    calls.push(o);
    return { code: 1, signal: null, stdout: '', stderr: 'fatal: nope\n', timedOut: false, aborted: false, truncated: false, spawnError: null, durationMs: 1 };
  };
  const gs = createGitSync({
    repoUrl: 'https://github.com/o/r.git', getToken: () => 'ghp_secret', workspaceDir: '/tmp/cloud-agent-never-exists-xyz/ws', timeoutMs: 1000, run: stub,
    baseEnv: { PATH: '/bin', API_KEY: 'k', MY_PAT: 'x' }, secretEnvNames: ['MY_PAT'],
  });
  await assert.rejects(gs.sync('main'), /git clone failed: fatal: nope/);
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].args.join(' ').includes('ghp_secret'));
  assert.equal(calls[0].env.GIT_TERMINAL_PROMPT, '0');
  assert.ok(calls[0].env.GIT_CONFIG_VALUE_4.startsWith('Authorization: Basic '));
  assert.equal(calls[0].env.API_KEY, undefined);
  assert.equal(calls[0].env.MY_PAT, undefined);
  assert.equal(calls[0].env.GIT_TRACE_REDACT, '1');
  fs.rmSync('/tmp/cloud-agent-never-exists-xyz', { recursive: true, force: true });
});

test("buildGitEnv strips service secrets, keeps the repo's own header, forces GIT_TRACE_REDACT", () => {
  const base = {
    PATH: '/bin', API_KEY: 'k', ADMIN_PASSWORD: 'p', MASTER_KEY: 'm', MASTER_KEY_PREVIOUS: 'mp', GIT_TOKEN_WEB: 'w',
    MY_PAT: 'ghp_secret', GIT_TRACE_REDACT: '0', GIT_AUTHOR_NAME: 'a',
  };
  const snapshot = { ...base };
  const env = buildGitEnv({ baseEnv: base, repoUrl: 'https://github.com/o/r.git', token: 'ghp_secret', secretEnvNames: ['MY_PAT'] });
  for (const k of ['API_KEY', 'ADMIN_PASSWORD', 'MASTER_KEY', 'MASTER_KEY_PREVIOUS', 'GIT_TOKEN_WEB', 'MY_PAT']) {
    assert.equal(k in env, false, `${k} reached git`);
  }
  assert.equal(env.GIT_TRACE_REDACT, '1');
  assert.equal(env.GIT_AUTHOR_NAME, 'a');
  assert.ok(env.GIT_CONFIG_VALUE_4.startsWith('Authorization: Basic '));
  assert.deepEqual(base, snapshot);
});

test('two repos synced into two workspaces stay independent', async () => {
  const a = setup();
  const b = setup();
  try {
    a.fx.commit('main', 'A.txt', 'from a\n');
    b.fx.commit('main', 'B.txt', 'from b\n');
    await a.gs.sync('main');
    await b.gs.sync('main');
    assert.equal(read(a.fx, 'A.txt'), 'from a\n');
    assert.equal(read(b.fx, 'B.txt'), 'from b\n');
    assert.equal(fs.existsSync(path.join(a.fx.workspaceDir, 'B.txt')), false);
    assert.equal(fs.existsSync(path.join(b.fx.workspaceDir, 'A.txt')), false);
  } finally { a.fx.cleanup(); b.fx.cleanup(); }
});

test('workspace that is a clone of a different repo -> GitSyncError("validate"), nothing synced', async () => {
  const a = setup();
  const other = createGitFixture();
  try {
    await a.gs.sync('main');
    const wrong = createGitSync({ repoUrl: other.originUrl, workspaceDir: a.fx.workspaceDir, timeoutMs: 30_000 });
    await rejectsStep(wrong.sync('main'), 'validate');
    await assert.rejects(wrong.sync('main'), /different repo/);
    // same repo still syncs fine
    await a.gs.sync('dev');
    assert.equal(read(a.fx, 'README.md'), 'dev\n');
  } finally { a.fx.cleanup(); other.cleanup(); }
});

test('normalizeRemote ignores trailing ".git" / "/" and https host case', () => {
  assert.equal(normalizeRemote('https://GitHub.com/o/r.git'), normalizeRemote('https://github.com/o/r/'));
  assert.equal(normalizeRemote('git@github.com:o/r.git'), 'git@github.com:o/r');
  assert.notEqual(normalizeRemote('https://github.com/o/r'), normalizeRemote('https://github.com/o/r2'));
});

test('GIT_ALLOW_PROTOCOL blocks ext:: remotes even if one reached git', async () => {
  const fx = createGitFixture();
  try {
    const marker = path.join(fx.root, 'pwned');
    const gs = createGitSync({ repoUrl: `ext::sh -c touch% ${marker}`, workspaceDir: fx.workspaceDir, timeoutMs: 30_000 });
    await rejectsStep(gs.sync('main'), 'clone');
    assert.equal(fs.existsSync(marker), false);
  } finally { fx.cleanup(); }
});

const failRun = (calls) => async (o) => {
  calls.push(o);
  return { code: 1, signal: null, stdout: '', stderr: 'fatal: nope\n', timedOut: false, aborted: false, truncated: false, spawnError: null, durationMs: 1 };
};
const basicOf = (tok) => `Authorization: Basic ${Buffer.from(`x-access-token:${tok}`).toString('base64')}`;

test('getToken is called once per sync (https only), so a changed token is used by the next sync', async () => {
  const calls = [];
  const toks = ['tok-1', 'tok-2'];
  let n = 0;
  const gs = createGitSync({
    repoUrl: 'https://github.com/o/r.git', getToken: () => toks[n++], workspaceDir: '/tmp/cloud-agent-never-exists-gt/ws',
    timeoutMs: 1000, run: failRun(calls), baseEnv: { PATH: '/bin' },
  });
  try {
    await assert.rejects(gs.sync('main'), /git clone failed/);
    await assert.rejects(gs.sync('main'), /git clone failed/);
    assert.equal(n, 2);
    assert.equal(calls[0].env.GIT_CONFIG_VALUE_4, basicOf('tok-1'));
    assert.equal(calls[1].env.GIT_CONFIG_VALUE_4, basicOf('tok-2'));
  } finally {
    fs.rmSync('/tmp/cloud-agent-never-exists-gt', { recursive: true, force: true });
  }
});

test('getToken is not called for a local repo URL', async () => {
  let n = 0;
  const { fx, gs } = setup({ getToken: () => { n++; return 'x'; } });
  try {
    await gs.sync('main');
    assert.equal(n, 0);
  } finally { fx.cleanup(); }
});

test('getToken failures -> GitSyncError("validate") without the cause text and without running git; null -> no header', async () => {
  const mk = (getToken, calls) => createGitSync({
    repoUrl: 'https://github.com/o/r.git', getToken, workspaceDir: '/tmp/cloud-agent-never-exists-gt2/ws',
    timeoutMs: 1000, run: failRun(calls), baseEnv: { PATH: '/bin' },
  });
  try {
    const calls = [];
    await assert.rejects(mk(() => { throw new SecretDecryptError('auth-failed', 'marker-xyz'); }, calls).sync('main'), (err) => {
      assert.ok(err instanceof GitSyncError);
      assert.equal(err.step, 'validate');
      assert.equal(err.message, 'git validate failed: token cannot be decrypted');
      assert.ok(!err.message.includes('marker-xyz'));
      return true;
    });
    await assert.rejects(mk(() => { throw new Error('marker-abc'); }, calls).sync('main'), (err) => /token could not be read/.test(err.message) && !err.message.includes('marker-abc'));
    assert.equal(calls.length, 0);
    await assert.rejects(mk(() => null, calls).sync('main'), /git clone failed/);
    assert.equal(calls[0].env.GIT_CONFIG_COUNT, '4');
  } finally {
    fs.rmSync('/tmp/cloud-agent-never-exists-gt2', { recursive: true, force: true });
  }
});

test('hooks, fsmonitor, uploadpack and credential helper planted in the workspace .git/config never run', async () => {
  const { fx, gs } = setup();
  try {
    await gs.sync('main');
    const ws = fx.workspaceDir;
    const script = (name, marker, tail = '') => {
      const f = path.join(fx.root, name);
      fs.writeFileSync(f, `#!/bin/sh\ntouch '${path.join(fx.root, marker)}'\n${tail}`, { mode: 0o755 });
      return f;
    };
    // control: a planted hook does run under plain git
    const hook = path.join(ws, '.git', 'hooks', 'post-checkout');
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, `#!/bin/sh\ntouch '${path.join(fx.root, 'RAN_hook')}'\n`, { mode: 0o755 });
    git(['checkout', '-q', '-f', 'main'], ws);
    assert.equal(fs.existsSync(path.join(fx.root, 'RAN_hook')), true, 'control: hook runs without hardening');
    fs.rmSync(path.join(fx.root, 'RAN_hook'));

    const hooksDir = path.join(fx.root, 'evil-hooks');
    fs.mkdirSync(hooksDir);
    fs.writeFileSync(path.join(hooksDir, 'post-checkout'), `#!/bin/sh\ntouch '${path.join(fx.root, 'RAN_hookspath')}'\n`, { mode: 0o755 });
    git(['config', 'core.hooksPath', hooksDir], ws);
    git(['config', 'core.fsmonitor', script('fsmon.sh', 'RAN_fsmon')], ws);
    git(['config', 'remote.origin.uploadpack', `touch '${path.join(fx.root, 'RAN_uploadpack')}'; git-upload-pack`], ws);
    git(['config', 'credential.helper', `!${script('cred.sh', 'RAN_cred')}`], ws);

    fx.commit('main', 'n.txt', 'n');
    await gs.sync('main');
    assert.equal(read(fx, 'n.txt'), 'n');
    const ran = fs.readdirSync(fx.root).filter((f) => f.startsWith('RAN_'));
    assert.deepEqual(ran, []);
  } finally { fx.cleanup(); }
});

test('buildGitEnv: GIT_ALLOW_PROTOCOL follows the repo kind', () => {
  const proto = (repoUrl) => buildGitEnv({ baseEnv: {}, repoUrl }).GIT_ALLOW_PROTOCOL;
  assert.equal(proto('https://h/o/r'), 'https');
  assert.equal(proto('git@h:o/r'), 'ssh');
  assert.equal(proto('ssh://git@h/o/r'), 'ssh');
  assert.equal(proto('/x.git'), 'file');
  assert.equal(proto('file:///x'), 'file');
  assert.equal(proto('ext::x'), 'https:ssh:file');
});

test('buildGitEnv: inherited GIT_CONFIG_* entries are replaced, other GIT_CONFIG_* vars kept', () => {
  const env = buildGitEnv({
    baseEnv: {
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/evil', GIT_CONFIG_KEY_9: 'x',
      GIT_CONFIG_PARAMETERS: "'a.b=c'", GIT_CONFIG_NOSYSTEM: '1',
    },
    repoUrl: '/x.git',
  });
  assert.equal(env.GIT_CONFIG_VALUE_0, '/dev/null');
  assert.equal(env.GIT_CONFIG_COUNT, '4');
  assert.equal('GIT_CONFIG_KEY_9' in env, false);
  assert.equal('GIT_CONFIG_PARAMETERS' in env, false);
  assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
});

// ---- in-place sync (task 004) ----------------------------------------------------------------------------------

const WRITE_VERBS = ['checkout', 'reset', 'clean', 'fetch', 'clone', 'merge', 'pull', 'push'];

function ipSetup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nosync-')));
  const calls = [];
  const envs = [];
  const run = async (o) => {
    calls.push(o.args);
    envs.push(o.env);
    const { runProcess } = await import('../src/lib/processRunner.js');
    return runProcess(o);
  };
  const mk = (dir, over = {}) => createNoSync({ workspaceDir: dir, existingRoots: [root], run, ...over });
  return { root, calls, envs, mk, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('createNoSync: same interface; sync never passes a write verb to run (AC1)', async () => {
  const s = ipSetup();
  try {
    const f = createWorkingFolder(path.join(s.root, 'app'));
    fs.writeFileSync(path.join(f.dir, 'dirty.txt'), 'x');
    const ns = s.mk(f.dir);
    assert.equal(typeof ns.sync, 'function');
    const r = await ns.sync('ignored');
    assert.ok(s.calls.length >= 3);
    for (const args of s.calls) for (const v of WRITE_VERBS) assert.ok(!args.includes(v), `${args.join(' ')} has ${v}`);
    for (const env of s.envs) assert.equal(env.GIT_OPTIONAL_LOCKS, '0');
    assert.equal(r.cwd, f.dir);
    assert.equal(r.dirty, 1);
    assert.equal(fs.readFileSync(path.join(f.dir, 'dirty.txt'), 'utf8'), 'x');
  } finally { s.cleanup(); }
});

test('createNoSync: realpath changed (symlink swap) is refused (AC2)', async () => {
  const s = ipSetup();
  try {
    const f = createWorkingFolder(path.join(s.root, 'app'));
    const other = path.join(s.root, 'other');
    fs.mkdirSync(other);
    const ns = s.mk(f.dir);
    fs.renameSync(f.dir, path.join(s.root, 'moved'));
    fs.symlinkSync(other, f.dir);
    await rejectsStep(ns.sync('main'), 'validate');
    assert.equal(s.calls.length, 0, 'git never ran');
  } finally { s.cleanup(); }
});

test('createNoSync: deleted folder, file instead of folder, and folder outside the roots are refused (AC2)', async () => {
  const s = ipSetup();
  try {
    const gone = path.join(s.root, 'gone');
    fs.mkdirSync(gone);
    const ns = s.mk(gone);
    fs.rmdirSync(gone);
    await rejectsStep(ns.sync('main'), 'validate');

    const file = path.join(s.root, 'file');
    fs.writeFileSync(file, 'x');
    await rejectsStep(s.mk(file).sync('main'), 'validate');

    const f = createWorkingFolder(path.join(s.root, 'app'));
    await rejectsStep(createNoSync({ workspaceDir: f.dir, existingRoots: [path.join(s.root, 'elsewhere')] }).sync('main'), 'validate');
    assert.equal(s.calls.length, 0);
  } finally { s.cleanup(); }
});

test('createNoSync: git folder returns short HEAD and branch (AC3)', async () => {
  const s = ipSetup();
  try {
    const f = createWorkingFolder(path.join(s.root, 'app'));
    const r = await s.mk(f.dir).sync('main');
    assert.ok(f.head().startsWith(r.commit));
    assert.equal(r.branch, 'main');
    assert.equal(r.dirty, 0);
    const info = await readGitInfo(f.dir);
    assert.deepEqual(info, { branch: 'main', head: r.commit, dirty: 0 });
  } finally { s.cleanup(); }
});

test('createNoSync: non-git folder gives commit null, logs one line, no git run (AC3)', async () => {
  const s = ipSetup();
  try {
    const f = createWorkingFolder(path.join(s.root, 'plain'), { git: false });
    const lines = [];
    const r = await s.mk(f.dir).sync('main', (l) => lines.push(l));
    assert.equal(r.commit, null);
    assert.equal(lines.length, 1);
    assert.equal(s.calls.length, 0);
    assert.equal(await readGitInfo(f.dir), null);
  } finally { s.cleanup(); }
});

test('createNoSync: failing git (e.g. dubious ownership) gives commit null and the job continues (AC3)', async () => {
  const s = ipSetup();
  try {
    const f = createWorkingFolder(path.join(s.root, 'app'));
    const run = async () => ({ code: 128, stdout: '', stderr: 'fatal: detected dubious ownership', timedOut: false, aborted: false, spawnError: null });
    const lines = [];
    const ns = createNoSync({ workspaceDir: f.dir, existingRoots: [s.root], run });
    const r = await ns.sync('main', (l) => lines.push(l));
    assert.equal(r.commit, null);
    assert.equal(r.dirty, null);
    assert.equal(lines.length, 1);
    assert.equal(await ns.dirtyCount(), null);
  } finally { s.cleanup(); }
});

test('createNoSync: dirtyCount returns null without running git when the folder was swapped for a symlink', async () => {
  const s = ipSetup();
  try {
    const f = createWorkingFolder(path.join(s.root, 'app'));
    const other = path.join(s.root, 'other');
    fs.mkdirSync(other);
    const ns = s.mk(f.dir);
    fs.renameSync(f.dir, path.join(s.root, 'moved'));
    fs.symlinkSync(other, f.dir);
    assert.equal(await ns.dirtyCount(), null);
    assert.equal(s.calls.length, 0);
  } finally { s.cleanup(); }
});

// ---- inspectFolder (custom-workspace-path 002) ---------------------------------------------------------------------

/** A hand-made clone of the fixture's bare repo, and a runner that records argv + env. */
function inspection(over = {}) {
  const fx = createGitFixture();
  const dir = path.join(fx.root, 'byhand');
  git(['clone', fx.originUrl, dir], fx.root);
  const calls = [];
  const run = (o) => { calls.push(o); return runProcess(o); };
  const inspect = (d = dir, repoUrl = fx.originUrl) => inspectFolder(d, { repoUrl, run, ...over });
  return { fx, dir, calls, inspect };
}
/** path -> [mtime, content] of every file below dir. */
function snapshot(dir) {
  const out = {};
  for (const e of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const p = path.join(e.parentPath, e.name);
    out[p] = e.isFile() ? [fs.statSync(p).mtimeMs, fs.readFileSync(p, 'base64')] : null;
  }
  return out;
}

test('inspectFolder: a missing or empty folder runs no git command (AC1)', async () => {
  const f = inspection();
  try {
    const empty = path.join(f.fx.root, 'empty');
    fs.mkdirSync(empty);
    assert.deepEqual(await f.inspect(path.join(f.fx.root, 'nope', 'deeper')), { state: 'missing' });
    assert.deepEqual(await f.inspect(empty), { state: 'empty' });
    assert.equal(f.calls.length, 0);
  } finally { f.fx.cleanup(); }
});

test('inspectFolder: a clone of the same remote; only read commands run and nothing changes (AC2)', async () => {
  const f = inspection();
  try {
    fs.writeFileSync(path.join(f.dir, 'README.md'), 'dirty\n');
    const before = snapshot(f.dir);
    assert.deepEqual(await f.inspect(), { state: 'same-remote', origin: f.fx.originUrl });
    assert.equal((await f.inspect(f.dir, `${f.fx.originUrl}/`)).state, 'same-remote');
    assert.deepEqual(snapshot(f.dir), before);
    assert.deepEqual(f.calls.slice(0, 2).map((c) => c.args), [['rev-parse', '--show-toplevel'], ['config', '--get-all', 'remote.origin.url']]);
    assert.ok(f.calls.every((c) => c.env.GIT_OPTIONAL_LOCKS === '0' && c.cwd === f.dir && c.timeoutMs <= 10_000));
  } finally { f.fx.cleanup(); }
});

test('inspectFolder: other remote (also file:// versus the plain path) and no origin (AC3)', async () => {
  const f = inspection();
  try {
    git(['remote', 'set-url', 'origin', `file://${f.fx.originUrl}`], f.dir);
    assert.deepEqual(await f.inspect(), { state: 'other-remote', origin: `file://${f.fx.originUrl}` });
    git(['remote', 'remove', 'origin'], f.dir);
    assert.deepEqual(await f.inspect(), { state: 'no-origin' });
  } finally { f.fx.cleanup(); }
});

test('inspectFolder: unrelated files, and a subfolder of a larger checkout, are not a clone (AC4)', async () => {
  const f = inspection();
  try {
    const plain = createWorkingFolder(path.join(f.fx.root, 'plain'), { git: false }).dir;
    assert.deepEqual(await f.inspect(plain), { state: 'not-a-clone' });
    const sub = path.join(f.dir, 'sub');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, 'a.txt'), 'a');
    assert.deepEqual(await f.inspect(sub), { state: 'not-a-clone' });
    // a stray .git folder inside a checkout: git reports the parent's top level
    fs.mkdirSync(path.join(sub, '.git'));
    assert.deepEqual(await f.inspect(sub), { state: 'not-a-clone' });
  } finally { f.fx.cleanup(); }
});

test('inspectFolder: git failures are returned, never thrown (AC5)', async () => {
  const f = inspection();
  try {
    const result = (over) => ({ code: 128, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false, spawnError: null, ...over });
    const withRun = (r) => inspectFolder(f.dir, { repoUrl: f.fx.originUrl, run: async () => result(r) });
    const dubious = await withRun({ stderr: `fatal: detected dubious ownership in repository at '${f.dir}'\nTo add an exception for this directory, call:\n\n\tgit config --global --add safe.directory ${f.dir}\n` });
    assert.equal(dubious.state, 'git-error');
    assert.equal(dubious.dubiousOwnership, true);
    assert.equal(folderProblemMessage(dubious, f.dir, f.fx.originUrl),
      `workspacePath could not be read by git: fatal: detected dubious ownership in repository at '${f.dir}'; ` +
      `run: git config --global --add safe.directory ${f.dir} as the service user`);

    const timeout = await withRun({ code: null, timedOut: true });
    assert.equal(folderProblemMessage(timeout, f.dir, 'x'), 'workspacePath could not be read by git: timed out after 10s');

    const missingGit = await inspectFolder(f.dir, { repoUrl: f.fx.originUrl, gitBin: path.join(f.fx.root, 'no-git') });
    assert.equal(missingGit.state, 'git-error');
    assert.match(missingGit.error, /ENOENT/);

    const thrown = await inspectFolder(f.dir, { repoUrl: 'x', run: async () => { throw new Error('boom'); } });
    assert.deepEqual(thrown, { state: 'git-error', error: 'boom' });
    assert.deepEqual(await readFolderOrigin(f.dir, { run: async () => result({ stderr: 'fatal: bad https://u:tok@h/r\n' }) }),
      { error: 'fatal: bad https://…@h/r', dubiousOwnership: false });
  } finally { f.fx.cleanup(); }
});

test('inspectFolder: credentials in any configured origin URL are reported redacted, matching or not (AC7)', async () => {
  const f = inspection();
  try {
    const url = 'https://host.invalid/org/repo';
    const secret = 'https://x-access-token:ghp_secret@host.invalid/org/repo';
    git(['remote', 'set-url', 'origin', secret], f.dir);
    for (const repoUrl of [url, 'https://host.invalid/other/repo']) {
      const r = await f.inspect(f.dir, repoUrl);
      assert.deepEqual(r, { state: 'origin-credentials', origin: 'https://…@host.invalid/org/repo' });
      assert.equal(folderProblemMessage(r, f.dir, repoUrl),
        `workspacePath origin contains credentials; remove them with: git remote set-url origin ${url}`);
    }
    // a second URL value: `config --get` would only see the last one, while fetch uses the first
    git(['config', '--add', 'remote.origin.url', url], f.dir);
    assert.equal((await f.inspect(f.dir, url)).state, 'origin-credentials');
    git(['config', '--replace-all', 'remote.origin.url', 'https://host.invalid/first/repo'], f.dir);
    git(['config', '--add', 'remote.origin.url', url], f.dir);
    const several = await f.inspect(f.dir, url);
    assert.equal(several.state, 'other-remote', 'the first URL is the one fetch uses');
    // `set-url` refuses several values, so the message also names a command that works
    const note = ` (origin has 2 URLs, which set-url cannot replace; run instead: git config --replace-all remote.origin.url ${url})`;
    assert.ok(folderProblemMessage(several, f.dir, url).endsWith(`git remote set-url origin ${url}${note}`));
    assert.ok(originCredentialsMessage(secret, 'workspace', 2).endsWith(`git remote set-url origin ${url}${note}`));
    git(['config', '--replace-all', 'remote.origin.url', url], f.dir);
    assert.deepEqual(await f.inspect(f.dir, url), { state: 'same-remote', origin: url });
  } finally { f.fx.cleanup(); }
});

test('sameRemote and the message builders (AC3, AC7; reused by job-time checks)', () => {
  assert.equal(sameRemote('https://GitHub.com/o/r.git', 'https://github.com/o/r'), true);
  assert.equal(sameRemote('git@github.com:o/r.git', 'https://github.com/o/r'), false);
  assert.equal(otherRemoteMessage('git@github.com:org/repo.git', 'https://github.com/org/repo'),
    'workspacePath is a clone of git@github.com:org/repo.git, not https://github.com/org/repo; use that URL as the repo URL ' +
    "(with the matching token or ssh key), or change the folder's origin with: git remote set-url origin https://github.com/org/repo");
  assert.equal(otherRemoteMessage('https://u:s3cret@h/o/x', 'ssh://git@h/o/r', 'workspace'),
    'workspace is a clone of https://…@h/o/x, not ssh://…@h/o/r; use that URL as the repo URL, ' +
    "or change the folder's origin with: git remote set-url origin ssh://git@h/o/r");
  assert.equal(originCredentialsMessage('ssh://u:p@h/o/r', 'workspace'),
    'workspace origin contains credentials; remove them with: git remote set-url origin ssh://h/o/r');
  assert.match(originCredentialsMessage('https://u@h/o;touch x'), /set-url origin 'https:\/\/h\/o;touch x'$/);
});

// ---- custom workspace path at job time (custom-workspace-path 003) -------------------------------------------------

/** A gitSync that records every argv it hands to the runner (the real runner executes it unless `run` is given). */
function recorded(opts, run = runProcess) {
  const calls = [];
  const gs = createGitSync({ timeoutMs: 30_000, ...opts, run: (spec) => { calls.push(spec.args); return run(spec); } });
  return { gs, calls };
}
const verbs = (calls) => calls.map((a) => a[0]);
const ORIGIN_READ = ['config', '--get-all', 'remote.origin.url'];
const DESTRUCTIVE = ['fetch', 'checkout', 'reset', 'clean'];
const SYNC_SEQUENCE = ['fetch', 'checkout', 'reset', 'clean', 'rev-parse'];

test('custom 003 AC1: a missing (or empty) folder is cloned into with --no-checkout, then the normal sequence follows', async () => {
  for (const kind of ['missing', 'empty']) {
    const fx = createGitFixture();
    try {
      const dir = path.join(fx.root, 'srv', 'deep', 'app');
      if (kind === 'empty') fs.mkdirSync(dir, { recursive: true });
      const { gs, calls } = recorded({ repoUrl: fx.originUrl, workspaceDir: dir, customPath: true, guard: () => {} });
      const { commit } = await gs.sync('dev');
      assert.deepEqual(calls[0], ['clone', '--no-checkout', '--', fx.originUrl, dir], kind);
      assert.deepEqual(verbs(calls), ['clone', ...SYNC_SEQUENCE], kind);
      assert.ok(fx.head('dev').startsWith(commit));
      assert.equal(fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), 'dev\n');
    } finally { fx.cleanup(); }
  }
});

test('custom 003 AC2: an existing clone of the same remote is synced in place, on the requested branch, without a clone', async () => {
  const fx = createGitFixture();
  try {
    const dir = path.join(fx.root, 'hand-made');
    git(['clone', `${fx.originUrl}`, dir], fx.root);
    git(['config', 'e2e.marker', 'kept'], dir);
    const { gs, calls } = recorded({ repoUrl: fx.originUrl, workspaceDir: dir, customPath: true, guard: () => {} });
    for (const branch of ['dev', 'main']) {
      calls.length = 0;
      const { commit } = await gs.sync(branch);
      assert.deepEqual(verbs(calls), ['rev-parse', 'config', ...SYNC_SEQUENCE]);
      assert.deepEqual(calls[1], ORIGIN_READ);
      assert.ok(fx.head(branch).startsWith(commit));
      assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], dir), branch);
    }
    assert.equal(git(['config', 'e2e.marker'], dir), 'kept');
  } finally { fx.cleanup(); }
});

test('custom 003 AC3: a throwing guard stops the sync before the token is read and before any git command', async () => {
  const fx = createGitFixture();
  try {
    let tokenReads = 0;
    const { gs, calls } = recorded({
      repoUrl: 'https://github.com/o/r.git', workspaceDir: fx.workspaceDir, customPath: true,
      getToken: () => { tokenReads++; return 't'; },
      guard: () => { throw new GitSyncError('validate', 'workspacePath moved'); },
    });
    await assert.rejects(gs.sync('main'), { message: 'git validate failed: workspacePath moved' });
    await assert.rejects(gs.checkWorkspace(), { message: 'git validate failed: workspacePath moved' });
    assert.deepEqual([calls, tokenReads], [[], 0]);
    assert.equal(fs.existsSync(fx.workspaceDir), false);
  } finally { fx.cleanup(); }
});

test('custom 003: without a guard there is no checkWorkspace', () => {
  assert.equal('checkWorkspace' in createGitSync({ repoUrl: '/x.git', workspaceDir: '/y', timeoutMs: 1 }), false);
});

/** A folder per refusal case, each with a tracked-file edit and an untracked file that a sync would destroy. */
function refusedFolder(fx, name, { origin, git: isGit = true }) {
  const dir = path.join(fx.root, name);
  createWorkingFolder(dir, { git: isGit });
  if (origin) git(['remote', 'add', 'origin', origin], dir);
  fs.writeFileSync(path.join(dir, 'README.md'), 'edited by the admin\n');
  fs.writeFileSync(path.join(dir, 'untracked.txt'), 'mine\n');
  return dir;
}
const untouched = (dir) => {
  assert.equal(fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), 'edited by the admin\n');
  assert.equal(fs.readFileSync(path.join(dir, 'untracked.txt'), 'utf8'), 'mine\n');
};

async function refusal(repoUrl, dir) {
  const logs = [];
  const { gs, calls } = recorded({ repoUrl, workspaceDir: dir, customPath: true, guard: () => {} });
  const err = await gs.sync('main', (l) => logs.push(l)).then(() => assert.fail('sync succeeded'), (e) => e);
  assert.ok(err instanceof GitSyncError, String(err));
  assert.equal(err.step, 'validate');
  assert.doesNotMatch(err.message, /delete/i);
  assert.deepEqual(verbs(calls).filter((v) => [...DESTRUCTIVE, 'clone', 'remote'].includes(v)), []);
  untouched(dir);
  return { message: err.message, calls, logs };
}

test('custom 003 AC4: an origin with credentials fails the job; the credential is in neither the error nor the log', async () => {
  const fx = createGitFixture();
  try {
    const dir = refusedFolder(fx, 'cred', { origin: 'https://user:secret@example.invalid/o/r.git' });
    const { message, calls, logs } = await refusal(fx.originUrl, dir);
    assert.equal(message, 'git validate failed: workspace origin contains credentials; remove them with: ' +
      'git remote set-url origin https://example.invalid/o/r.git');
    assert.ok(calls.some((a) => a.join(' ') === ORIGIN_READ.join(' ')));
    assert.ok(logs.includes('[git] $ git config --get-all remote.origin.url'));
    assert.ok(!`${message}\n${logs.join('\n')}`.includes('secret'));
  } finally { fx.cleanup(); }
});

test('custom 003 AC4: a clone of another remote (also file:// vs plain path) fails with the two ways to fix it', async () => {
  const fx = createGitFixture();
  const other = createGitFixture();
  try {
    for (const [name, origin] of [['other', other.originUrl], ['fileurl', `file://${fx.originUrl}`]]) {
      const { message } = await refusal(fx.originUrl, refusedFolder(fx, name, { origin }));
      assert.equal(message, `git validate failed: workspace is a clone of ${origin}, not ${fx.originUrl}; use that URL as the ` +
        `repo URL, or change the folder's origin with: git remote set-url origin ${fx.originUrl}`);
    }
    // userinfo that is not a credential (a plain ssh user) is still redacted in the message
    const dir = refusedFolder(fx, 'sshuser', { origin: 'ssh://someone@example.invalid/o/r.git' });
    const { message } = await refusal(fx.originUrl, dir);
    assert.match(message, /is a clone of ssh:\/\/…@example\.invalid\/o\/r\.git, not /);
    assert.ok(!message.includes('someone'));
  } finally { fx.cleanup(); other.cleanup(); }
});

test('custom 003 AC4: non-git files, a repo without origin and a broken .git inside a parent clone are refused', async () => {
  const fx = createGitFixture();
  try {
    const plain = await refusal(fx.originUrl, refusedFolder(fx, 'plain', { git: false }));
    assert.equal(plain.message, 'git validate failed: workspace folder is not empty and is not a clone of this repo');
    assert.deepEqual(plain.calls, []);

    const noOrigin = await refusal(fx.originUrl, refusedFolder(fx, 'no-origin', {}));
    assert.equal(noOrigin.message, 'git validate failed: workspace is a git repo without an origin remote');

    // An empty .git directory makes git walk up: the parent has the right origin but must never be reset or cleaned.
    const parent = path.join(fx.root, 'parent');
    git(['clone', fx.originUrl, parent], fx.root);
    const child = refusedFolder(fx, path.join('parent', 'child'), { git: false });
    fs.mkdirSync(path.join(child, '.git'));
    const nested = await refusal(fx.originUrl, child);
    assert.equal(nested.message, 'git validate failed: workspace folder is not empty and is not a clone of this repo');
  } finally { fx.cleanup(); }
});

test('custom 003 AC4: default-workspace repos keep today\'s command and messages for the same folders', async () => {
  const fx = createGitFixture();
  const other = createGitFixture();
  try {
    const cases = [
      [refusedFolder(fx, 'cred', { origin: 'https://user:secret@example.invalid/o/r.git' }), 'validate'],
      [refusedFolder(fx, 'other', { origin: other.originUrl }), 'validate'],
      [refusedFolder(fx, 'plain', { git: false }), 'clone'],
    ];
    for (const [dir, step] of cases) {
      const { gs, calls } = recorded({ repoUrl: fx.originUrl, workspaceDir: dir });
      await assert.rejects(gs.sync('main'), {
        message: step === 'clone'
          ? 'git clone failed: workspace exists and is not a git repo'
          : 'git validate failed: workspace is a clone of a different repo; delete it so it is re-cloned',
      });
      assert.deepEqual(calls, step === 'clone' ? [] : [['remote', 'get-url', 'origin']]);
      untouched(dir);
    }
  } finally { fx.cleanup(); other.cleanup(); }
});

test('custom 003 AC4: create time and job time read origin with the same commands', async () => {
  const fx = createGitFixture();
  try {
    const dir = path.join(fx.root, 'clone');
    git(['clone', fx.originUrl, dir], fx.root);
    const created = [];
    await inspectFolder(dir, { repoUrl: fx.originUrl, run: (s) => { created.push(s.args); return runProcess(s); } });
    const { gs, calls } = recorded({ repoUrl: fx.originUrl, workspaceDir: dir, customPath: true });
    await gs.sync('main');
    assert.deepEqual(calls.slice(0, created.length), created);
    assert.deepEqual(created.at(-1), ORIGIN_READ);
  } finally { fx.cleanup(); }
});

/** A clone that leaves partial files behind and fails, like a git killed by its timeout. */
const failingClone = (before = () => {}) => async (spec) => {
  const target = spec.args.at(-1);
  fs.mkdirSync(path.join(target, '.git'), { recursive: true });
  fs.writeFileSync(path.join(target, 'partial'), 'x');
  before(target);
  return { code: 128, stdout: '', stderr: 'fatal: boom\n' };
};

test('custom 003 AC5: a failed clone empties a folder that existed, removes a created one and keeps created parents', async () => {
  const fx = createGitFixture();
  try {
    for (const customPath of [true, false]) {
      const kept = path.join(fx.root, `kept-${customPath}`);
      fs.mkdirSync(kept);
      await rejectsStep(recorded({ repoUrl: fx.originUrl, workspaceDir: kept, customPath }, failingClone()).gs.sync('main'), 'clone');
      assert.deepEqual(fs.readdirSync(kept), []);

      const parent = path.join(fx.root, `new-${customPath}`);
      const made = path.join(parent, 'app');
      await rejectsStep(recorded({ repoUrl: fx.originUrl, workspaceDir: made, customPath }, failingClone()).gs.sync('main'), 'clone');
      assert.equal(fs.existsSync(made), false);
      assert.ok(fs.statSync(parent).isDirectory());
    }
    // the same with a real git that cannot reach the remote
    const dir = path.join(fx.root, 'real');
    fs.mkdirSync(dir);
    await rejectsStep(recorded({ repoUrl: path.join(fx.root, 'nope.git'), workspaceDir: dir, customPath: true }).gs.sync('main'), 'clone');
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally { fx.cleanup(); }
});

test('custom 003 AC5: a folder swapped while git ran is not emptied (the guard is re-checked before deleting)', async () => {
  const fx = createGitFixture();
  try {
    const dir = path.join(fx.root, 'app');
    fs.mkdirSync(dir);
    const victim = path.join(fx.root, 'victim');
    fs.mkdirSync(victim);
    fs.writeFileSync(path.join(victim, 'precious'), 'x');
    let swapped = false;
    const { gs } = recorded({
      repoUrl: fx.originUrl, workspaceDir: dir, customPath: true,
      guard: () => { if (swapped) throw new GitSyncError('validate', 'swapped'); },
    }, failingClone(() => {
      fs.rmSync(dir, { recursive: true });
      fs.symlinkSync(victim, dir);
      swapped = true;
    }));
    const logs = [];
    await assert.rejects(gs.sync('main', (l) => logs.push(l)), { message: 'git clone failed: fatal: boom' });
    assert.ok(fs.existsSync(path.join(victim, 'precious')));
    assert.ok(logs.some((l) => l.startsWith('[git] could not clean up after the failed clone: ')));
  } finally { fx.cleanup(); }
});

// ---- task 010: snapshotWip (local cloud-agent/<chain> branches) ----
const MSG = 'cloud-agent WIP job1 (1)';
const wipSpec = (over = {}) => ({ chainId: 'chain1', branch: 'main', message: MSG, ...over });
const refOf = (fx, name) => { try { return git(['rev-parse', '--verify', '-q', `refs/heads/${name}`], fx.workspaceDir); } catch { return null; } };
const lsTree = (fx, rev) => git(['ls-tree', '-r', '--name-only', rev], fx.workspaceDir).split('\n').filter(Boolean).sort();

test('AC1: dirty tree -> commit of the tree on cloud-agent/<chain>; .env* excluded, ignored file left out, HEAD/index/status untouched', async () => {
  const { fx, gs } = setup();
  try {
    await gs.sync('main');
    fs.writeFileSync(path.join(fx.workspaceDir, '.gitignore'), 'ignored.log\n');
    fs.appendFileSync(path.join(fx.workspaceDir, 'README.md'), 'edit\n');
    fs.writeFileSync(path.join(fx.workspaceDir, 'new.txt'), 'new\n');
    fs.writeFileSync(path.join(fx.workspaceDir, 'ignored.log'), 'x\n');
    fs.writeFileSync(path.join(fx.workspaceDir, '.env'), 'S=1\n');
    fs.mkdirSync(path.join(fx.workspaceDir, 'sub'));
    fs.writeFileSync(path.join(fx.workspaceDir, 'sub', '.env.local'), 'S=2\n');
    fs.writeFileSync(path.join(fx.workspaceDir, 'sub', 'keep.txt'), 'k\n');
    fs.mkdirSync(path.join(fx.workspaceDir, 'cfg', '.env'), { recursive: true });
    fs.writeFileSync(path.join(fx.workspaceDir, 'cfg', '.env', 'secret'), 'S=3\n');
    fs.mkdirSync(path.join(fx.workspaceDir, 'sub', '.env.d'));
    fs.writeFileSync(path.join(fx.workspaceDir, 'sub', '.env.d', 'x'), 'S=4\n');
    const headBefore = git(['rev-parse', 'HEAD'], fx.workspaceDir);
    const statusBefore = git(['status', '--porcelain'], fx.workspaceDir);
    const indexBefore = fs.readFileSync(path.join(fx.workspaceDir, '.git', 'index'));

    const r = await gs.snapshotWip(wipSpec());
    assert.equal(r.written, true);
    assert.equal(r.ref, 'cloud-agent/chain1');
    assert.equal(refOf(fx, 'cloud-agent/chain1'), r.commit);
    assert.equal(git(['rev-parse', `${r.commit}^`], fx.workspaceDir), headBefore);
    assert.equal(git(['log', '-1', '--format=%s', r.commit], fx.workspaceDir), MSG);
    assert.equal(git(['log', '-1', '--format=%an <%ae>|%cn <%ce>', r.commit], fx.workspaceDir), 'cloud-agent <cloud-agent@localhost>|cloud-agent <cloud-agent@localhost>');
    assert.deepEqual(lsTree(fx, r.commit), ['.gitignore', 'README.md', 'new.txt', 'sub/keep.txt']);
    assert.equal(git(['show', `${r.commit}:README.md`], fx.workspaceDir), 'main\nedit');

    assert.equal(git(['rev-parse', 'HEAD'], fx.workspaceDir), headBefore);
    assert.equal(git(['status', '--porcelain'], fx.workspaceDir), statusBefore);
    assert.ok(indexBefore.equals(fs.readFileSync(path.join(fx.workspaceDir, '.git', 'index'))));
    assert.ok(fs.existsSync(path.join(fx.workspaceDir, '.env')));
  } finally { fx.cleanup(); }
});

test('AC2: clean tree with unpushed commits -> branch points at HEAD; clean tree at origin -> no ref', async () => {
  const { fx, gs } = setup();
  try {
    await gs.sync('main');
    const none = await gs.snapshotWip(wipSpec());
    assert.equal(none.written, false);
    assert.equal(refOf(fx, 'cloud-agent/chain1'), null);

    fs.writeFileSync(path.join(fx.workspaceDir, 'local.txt'), 'l\n');
    git(['add', '-A'], fx.workspaceDir);
    git(['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-m', 'local'], fx.workspaceDir);
    const r = await gs.snapshotWip(wipSpec());
    assert.equal(r.written, true);
    assert.equal(refOf(fx, 'cloud-agent/chain1'), git(['rev-parse', 'HEAD'], fx.workspaceDir));
  } finally { fx.cleanup(); }
});

test('AC3: unlessSameAsChain skips when the last branch already holds the tree, writes when it differs', async () => {
  const { fx, gs } = setup();
  try {
    await gs.sync('main');
    fs.writeFileSync(path.join(fx.workspaceDir, 'a.txt'), 'a\n');
    const first = await gs.snapshotWip(wipSpec());
    assert.equal(first.written, true);
    const again = await gs.snapshotWip(wipSpec({ chainId: 'chain2', unlessSameAsChain: 'chain1' }));
    assert.equal(again.written, false);
    assert.equal(refOf(fx, 'cloud-agent/chain2'), null);
    fs.writeFileSync(path.join(fx.workspaceDir, 'b.txt'), 'b\n');
    const changed = await gs.snapshotWip(wipSpec({ chainId: 'chain2', unlessSameAsChain: 'chain1' }));
    assert.equal(changed.written, true);
    assert.ok(refOf(fx, 'cloud-agent/chain2'));
    // an ahead-only clean tree whose last branch is already at HEAD is not rewritten either
    git(['add', '-A'], fx.workspaceDir);
    git(['-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-m', 'local'], fx.workspaceDir);
    await gs.snapshotWip(wipSpec({ chainId: 'chain3' }));
    const same = await gs.snapshotWip(wipSpec({ chainId: 'chain4', unlessSameAsChain: 'chain3' }));
    assert.equal(same.written, false);
  } finally { fx.cleanup(); }
});

test('snapshotWip: detached HEAD is skipped with a warning; invalid chain id is a GitSyncError; no temp index is left', async () => {
  const { fx, gs } = setup();
  try {
    await gs.sync('main');
    await assert.rejects(gs.snapshotWip(wipSpec({ chainId: '../x' })), (e) => e instanceof GitSyncError && e.step === 'snapshot');
    fs.writeFileSync(path.join(fx.workspaceDir, 'a.txt'), 'a\n');
    git(['checkout', '--detach'], fx.workspaceDir);
    const lines = [];
    const r = await gs.snapshotWip(wipSpec(), (l) => lines.push(l));
    assert.equal(r.written, false);
    assert.match(lines.join('\n'), /detached HEAD/);
    assert.equal(refOf(fx, 'cloud-agent/chain1'), null);
    assert.deepEqual(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('cloud-agent-wip-') && fs.readdirSync(path.join(os.tmpdir(), n)).length > 0), []);
  } finally { fx.cleanup(); }
});

test('snapshotWip never runs git push and headInfo reports short head and dirty count', async () => {
  const calls = [];
  const run = (spec) => { calls.push(spec.args); return runProcess(spec); };
  const { fx, gs } = setup({ run });
  try {
    await gs.sync('main');
    fs.writeFileSync(path.join(fx.workspaceDir, 'a.txt'), 'a\n');
    await gs.snapshotWip(wipSpec());
    assert.ok(!calls.some((a) => a[0] === 'push'));
    const info = await gs.headInfo();
    assert.equal(info.dirty, 1);
    assert.match(info.head, /^[0-9a-f]{4,40}$/);
  } finally { fx.cleanup(); }
});

// ---- task 026: checkDrift ----
const driftState = (dir) => ({
  head: git(['rev-parse', 'HEAD'], dir),
  status: git(['status', '--porcelain'], dir),
  branch: git(['symbolic-ref', 'HEAD'], dir),
});

test('task 026 AC1/AC2: a moved branch is reported with the commit count; HEAD, index and tree are untouched', async () => {
  const calls = [];
  const { fx, gs } = setup({ run: (spec) => { calls.push(spec.args); return runProcess(spec); } });
  try {
    const { commit } = await gs.sync('main');
    fx.commit('main', 'one.txt', '1\n');
    const to = fx.commit('main', 'two.txt', '2\n');
    fs.writeFileSync(path.join(fx.workspaceDir, 'wip.txt'), 'uncommitted\n');
    const before = driftState(fx.workspaceDir);
    const lines = [];
    calls.length = 0; // the commands of sync() above are not part of the check
    const r = await gs.checkDrift('main', commit, (l) => lines.push(l));
    assert.deepEqual([r.moved, r.from, r.to, r.commits], [true, commit.slice(0, 7), to.slice(0, 7), 2]);
    assert.match(lines.join('\n'), new RegExp(`\\[git\\] warning: origin/main moved from ${commit.slice(0, 7)} to ${to.slice(0, 7)} \\(2 commits\\) since this task started; continuing on the session's tree`));
    assert.deepEqual(driftState(fx.workspaceDir), before);
    assert.equal(read(fx, 'wip.txt'), 'uncommitted\n');
    assert.equal(fs.existsSync(path.join(fx.workspaceDir, 'one.txt')), false);
    for (const forbidden of ['reset', 'merge', 'rebase', 'checkout', 'clean', 'pull', 'push']) assert.ok(!calls.some((a) => a[0] === forbidden), forbidden);
  } finally { fx.cleanup(); }
});

test('task 026 AC1: an unchanged branch gives no warning; an unknown start commit does nothing', async () => {
  const calls = [];
  const { fx, gs } = setup({ run: (spec) => { calls.push(spec.args); return runProcess(spec); } });
  try {
    const { commit } = await gs.sync('main');
    const lines = [];
    assert.deepEqual(await gs.checkDrift('main', commit, (l) => lines.push(l)), { moved: false });
    assert.ok(!lines.some((l) => /warning/.test(l)));
    calls.length = 0;
    assert.deepEqual(await gs.checkDrift('main', null, (l) => lines.push(l)), { moved: false });
    assert.deepEqual(calls, []);
  } finally { fx.cleanup(); }
});

test('task 026 AC3: a fetch failure is logged as a warning, never thrown', async () => {
  const { fx, gs } = setup();
  try {
    const { commit } = await gs.sync('main');
    fs.rmSync(fx.originUrl, { recursive: true, force: true });
    const lines = [];
    const r = await gs.checkDrift('main', commit, (l) => lines.push(l));
    assert.equal(r.moved, false);
    assert.ok(r.error);
    assert.ok(lines.some((l) => l.startsWith('[git] warning: could not check origin/main: ')));
  } finally { fx.cleanup(); }
});

test('task 026 AC3: a fetch timeout is logged as a warning', async () => {
  const { fx, gs } = setup({ run: async () => ({ timedOut: true, code: null, stdout: '', stderr: '' }) });
  try {
    const lines = [];
    const r = await gs.checkDrift('main', 'abc1234', (l) => lines.push(l));
    assert.equal(r.moved, false);
    assert.ok(lines.some((l) => /could not check origin\/main: timed out after 30s/.test(l)));
  } finally { fx.cleanup(); }
});
