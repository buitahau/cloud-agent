// API-level E2E for saving uncommitted work to local cloud-agent/<chain> branches (interactive-long-running-jobs 010,
// E2E-1..2, plus coverage gaps G1..G3). Opt-in: E2E=1 node --test test/e2e-auto-commit-wip.test.js
//
// How it runs: two services (child processes) with fake claude (CLAUDE_BIN=test-support/fake-claude.js, prompt directive
// [[fake:...]]) on E2E_WIP_PORT (default 3931, the disabled instance uses the next port). No browser and no real claude login:
// runs are driven with x-api-key and the admin API. Each service uses temp DB, JOBS, WORKSPACE folders and a temp
// EXISTING_SOURCE_ROOTS folder. Clone projects use local bare repos as origin (test-support/gitFixture.js pattern).
//
// Knobs (env):
//   E2E_WIP_PORT=3931                       port of the default instance (AUTO_COMMIT_WIP on)
//   E2E_JOB_WAIT_SECONDS=300                max wait for a job to reach a status
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the auto-commit WIP flows';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAKE_CLAUDE = path.join(ROOT, 'test-support', 'fake-claude.js');
const PORT = Number(process.env.E2E_WIP_PORT || 3931);
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 300) * 1000;
const API_KEY = 'e2e-wip-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-wip-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
const WIP_AUTHOR = 'cloud-agent <cloud-agent@localhost>';

let tmp = '';
let roots = '';
let origins = '';
/** Default instance: AUTO_COMMIT_WIP on. Disabled instance: AUTO_COMMIT_WIP=false. */
const inst = { on: null, off: null };
const opened = [];

// ---- helpers ----------------------------------------------------------------------------------------------------

/** Polls fn until it returns a truthy value (auto-wait; no fixed sleep). Returns that value or throws on timeout. */
async function until(fn, { timeout = 15000, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  let lastErr = null;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
      lastErr = null;
    } catch (err) {
      lastErr = err;
    }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}${lastErr ? `: ${lastErr.message}` : ''}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

const GIT_ARGS = ['-c', 'user.email=e2e@example.invalid', '-c', 'user.name=e2e'];

/** git in a folder, returns trimmed stdout. */
function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...GIT_ARGS, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** Sha of a ref in a repo, or null when the ref does not exist. */
function refSha(repo, ref) {
  try {
    return git(repo, 'rev-parse', '--verify', '-q', ref);
  } catch {
    return null;
  }
}

/** Bare origin with one commit on main (README.md, .gitignore ignoring *.log). Returns its path (usable as a git URL). */
function makeOrigin(id) {
  const bare = path.join(origins, `${id}.git`);
  const seed = path.join(origins, `${id}-seed`);
  fs.mkdirSync(seed, { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', '--initial-branch=main', bare]);
  execFileSync('git', ['init', '-q', '--initial-branch=main', seed]);
  fs.writeFileSync(path.join(seed, 'README.md'), `${id}\n`);
  fs.writeFileSync(path.join(seed, '.gitignore'), '*.log\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-q', '-m', 'init');
  git(seed, 'remote', 'add', 'origin', bare);
  git(seed, 'push', '-q', 'origin', 'main');
  return bare;
}

/** A clean git project under the roots (in-place projects need a git folder). */
function makeProject(name) {
  const dir = path.join(roots, name);
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  fs.writeFileSync(path.join(dir, 'README.md'), `${name}\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

/** Admin API call (Basic auth + X-Admin-Request on writes, as the dashboard makes it). */
async function admin(inst_, method, apiPath, body) {
  const res = await fetch(inst_.origin + apiPath, {
    method,
    headers: { Authorization: BASIC, 'X-Admin-Request': '1', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: json ?? text };
}

/** Caller call with x-api-key. */
async function caller(inst_, method, apiPath, body) {
  const res = await fetch(inst_.origin + apiPath, {
    method,
    headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: json ?? text };
}

/** Creates a clone project (origin = local bare repo) through the admin API and returns its id. */
async function freshClone(i, id) {
  const url = makeOrigin(id);
  const created = await admin(i, 'POST', '/admin/api/repos', { id, url, defaultBranch: 'main' });
  assert.ok(created.status === 200 || created.status === 201, `create clone ${id} failed: ${created.status} ${JSON.stringify(created.body)}`);
  return { id, workspace: path.join(i.wsRoot, id), origin: url };
}

/** Creates an in-place project through the admin API and returns its id and folder. */
async function freshInPlace(i, id) {
  const dir = makeProject(id);
  const created = await admin(i, 'POST', '/admin/api/repos', { id, sourcePath: dir });
  assert.ok(created.status === 200 || created.status === 201, `create ${id} failed: ${created.status} ${JSON.stringify(created.body)}`);
  return { id, workspace: dir };
}

async function submit(i, repoId, prompt) {
  const run = await caller(i, 'POST', `/${repoId}/run-agent`, { prompt });
  assert.equal(run.status, 202, `run-agent on ${repoId} failed: ${run.status} ${JSON.stringify(run.body)}`);
  opened.push({ i, repoId, id: run.body.id });
  return run.body.id;
}

/** Admin view of a job (has chain_id, branch, git, logs_tail). */
async function jobOf(i, id) {
  const r = await admin(i, 'GET', `/admin/api/jobs/${id}`);
  assert.equal(r.status, 200, `GET admin job ${id} failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

const TERMINAL = ['succeeded', 'failed', 'timeout', 'cancelled', 'asked'];

/** Waits until the job reaches a terminal status and returns its admin view. */
function waitDone(i, id, timeout = 60000) {
  return until(async () => {
    const job = await jobOf(i, id);
    return TERMINAL.includes(job.status) ? job : null;
  }, { timeout, what: `job ${id} to finish` });
}

/** Submits a prompt and waits until it succeeded (asserts the status, so a failing run is visible). */
async function runOk(i, repoId, prompt) {
  const id = await submit(i, repoId, prompt);
  const job = await waitDone(i, id, JOB_WAIT_MS);
  assert.equal(job.status, 'succeeded', `job ${id} ended ${job.status}: ${job.error ?? ''}\n${job.logs_tail ?? ''}`);
  return job;
}

/** Log text of a job (admin view; logs_tail holds the last lines). */
const logOf = (job) => String(job.logs_tail ?? '');

/** Files (names) in the commit tree at a ref. */
function treeFiles(repo, sha) {
  return git(repo, 'ls-tree', '-r', '--name-only', sha).split('\n').filter(Boolean);
}

/** git status lines other than the node_modules folder that `git clean -e node_modules` keeps on purpose. */
function untrackedOutsideNodeModules(repo) {
  return git(repo, 'status', '--porcelain').split('\n').filter((l) => l && !/^\?\? node_modules\//.test(l)).join('\n');
}

/** Pid file written by the fake claude's sleep mode (FAKE_CLAUDE_PIDFILE): removed before each sleep run. */
function sleepPidFile(i) {
  return path.join(i.dir, 'sleeper.pid');
}

/** Wraps a test body: on failure, adds the service log tail to the error so the cause is visible. */
function withLog(which, fn) {
  return async () => {
    try {
      await fn();
    } catch (err) {
      err.message += `\n--- service log (tail) ---\n${(inst[which]?.log ?? '').slice(-2000)}`;
      throw err;
    }
  };
}

/** Starts one service instance on `port` with its own temp folders. */
async function startInstance(name, port, extraEnv) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  const i = {
    name,
    dir,
    wsRoot: path.join(dir, 'ws'),
    port,
    origin: `http://127.0.0.1:${port}`,
    log: '',
    proc: null,
  };
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    MASTER_KEY: crypto.randomBytes(32).toString('base64'),
    API_KEY,
    ADMIN_USER,
    ADMIN_PASSWORD: ADMIN_PASS,
    DB_FILE: path.join(dir, 'db.sqlite'),
    JOBS_FILE: path.join(dir, 'jobs.jsonl'),
    WORKSPACE_ROOT: i.wsRoot,
    PORT: String(port),
    EXISTING_SOURCE_ROOTS: roots,
    CLAUDE_BIN: FAKE_CLAUDE,
    ALLOW_LOCAL_REPOS: 'true', // origins are local bare repos
    FAKE_CLAUDE_PIDFILE: sleepPidFile(i),
    ...extraEnv,
  };
  i.proc = spawn(process.execPath, ['src/index.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  i.proc.stdout.on('data', (d) => { i.log += d; });
  i.proc.stderr.on('data', (d) => { i.log += d; });
  await until(async () => (await fetch(`${i.origin}/admin/api/summary`, { headers: { Authorization: BASIC } })).ok,
    { timeout: 30000, what: `${name} on ${i.origin}` }).catch((err) => {
    throw new Error(`${err.message}\n${i.log}`);
  });
  return i;
}

// ---- suite (fake claude, two services) ---------------------------------------------------------------------------

describe('save uncommitted work to cloud-agent/<chain> (interactive-long-running-jobs 010)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-wip-'));
    roots = path.join(tmp, 'roots');
    origins = path.join(tmp, 'origins');
    fs.mkdirSync(roots);
    fs.mkdirSync(origins);
    inst.on = await startInstance('on', PORT, {});
    inst.off = await startInstance('off', PORT + 1, { AUTO_COMMIT_WIP: 'false' });
  });

  after(async () => {
    for (const { i, repoId, id } of opened) {
      try {
        const job = await jobOf(i, id);
        if (!TERMINAL.includes(job.status)) await caller(i, 'POST', `/${repoId}/run-agent/${id}/cancel`);
      } catch { /* best effort */ }
    }
    for (const i of [inst.on, inst.off]) {
      i?.proc?.kill('SIGTERM');
    }
    await new Promise((r) => setTimeout(r, 300));
  });

  test('E2E-1 / AC1, AC5: a run that ends with uncommitted changes is saved to cloud-agent/<chain> and HEAD, index and tree stay as they were',
    { timeout: JOB_WAIT_MS }, withLog('on', async () => {
      const i = inst.on;
      const repo = await freshClone(i, 'wip-e1');
      const job = await runOk(i, repo.id, 'Leave junk behind [[fake:junk]]');
      const branch = `cloud-agent/${job.chain_id}`;
      const sha = refSha(repo.workspace, `refs/heads/${branch}`);
      assert.ok(sha, `expected ${branch} in the workspace after a run that left junk\n${logOf(job)}`);
      assert.match(logOf(job), new RegExp(`saved work to ${branch.replace('/', '\\/')}`), 'the job log should name the WIP branch');

      // commit: parent is HEAD of the run, message and author, the tree holds the junk and not the tracked README change lost
      const headAtRunEnd = git(repo.workspace, 'rev-parse', 'HEAD');
      assert.equal(git(repo.workspace, 'rev-parse', `${sha}^`), headAtRunEnd, 'the WIP commit must be a child of HEAD');
      assert.equal(git(repo.workspace, 'log', '-1', '--format=%s', sha), `cloud-agent WIP ${job.id} (${job.run_index})`);
      assert.equal(git(repo.workspace, 'log', '-1', '--format=%an <%ae>', sha), WIP_AUTHOR);
      const files = treeFiles(repo.workspace, sha);
      assert.ok(files.includes('junk.txt') && files.includes('junkdir/a.txt'), `WIP tree should hold the untracked junk: ${files}`);
      assert.equal(git(repo.workspace, 'show', `${sha}:README.md`).includes('dirty change'), true, 'WIP tree should hold the tracked edit');

      // HEAD, index and working tree are unchanged: HEAD is still the origin main commit, the junk is still on disk
      assert.equal(headAtRunEnd, git(repo.workspace, 'rev-parse', 'refs/remotes/origin/main'), 'HEAD must not move onto the WIP commit');
      assert.equal(git(repo.workspace, 'diff', '--cached', '--name-only'), '', 'the index must stay unchanged');
      assert.match(git(repo.workspace, 'status', '--porcelain'), /junk\.txt/, 'the working tree must keep its changes');

      // AC5: the job records the git facts of the clone after the claude step
      assert.ok(job.git?.head_after, `job.git.head_after should be set: ${JSON.stringify(job.git)}`);
      assert.ok(job.git.dirty_after >= 3, `job.git.dirty_after should count the untracked and tracked changes: ${JSON.stringify(job.git)}`);
    }));

  test('E2E-1 / AC1: .env, .env.* at any depth and ignored files are never part of the WIP commit', { timeout: JOB_WAIT_MS },
    withLog('on', async () => {
      const i = inst.on;
      const repo = await freshClone(i, 'wip-secrets');
      const id = await submit(i, repo.id, 'Write secrets and logs [[fake:sleep=3]]');
      const pidFile = sleepPidFile(i);
      await until(() => fs.existsSync(pidFile), { timeout: 60000, what: 'the sleep to start' });
      fs.writeFileSync(path.join(repo.workspace, 'keep.txt'), 'keep\n');
      fs.writeFileSync(path.join(repo.workspace, '.env'), 'SECRET=1\n');
      fs.mkdirSync(path.join(repo.workspace, 'sub'), { recursive: true });
      fs.writeFileSync(path.join(repo.workspace, 'sub', '.env.local'), 'SECRET=2\n');
      fs.writeFileSync(path.join(repo.workspace, 'debug.log'), 'ignored by .gitignore\n');
      const job = await waitDone(i, id, JOB_WAIT_MS);
      assert.equal(job.status, 'succeeded', `job ended ${job.status}\n${logOf(job)}`);
      const sha = refSha(repo.workspace, `refs/heads/cloud-agent/${job.chain_id}`);
      assert.ok(sha, `expected cloud-agent/${job.chain_id} after untracked work\n${logOf(job)}`);
      const files = treeFiles(repo.workspace, sha);
      assert.ok(files.includes('keep.txt'), `keep.txt should be saved: ${files}`);
      assert.ok(!files.includes('.env') && !files.includes('sub/.env.local'), `secret env files must be excluded: ${files}`);
      assert.ok(!files.includes('debug.log'), `ignored files must not be included: ${files}`);
      assert.ok(fs.existsSync(path.join(repo.workspace, '.env')), 'the .env file must stay on disk');
    }));

  test('E2E-1 / AC3: a new job saves work the previous run left behind (killed before its snapshot) before the sync resets the clone',
    { timeout: JOB_WAIT_MS }, withLog('on', async () => {
      const i = inst.on;
      const repo = await freshClone(i, 'wip-e1-next');
      const first = await runOk(i, repo.id, 'Leave junk behind [[fake:junk]]');
      const branch = `cloud-agent/${first.chain_id}`;
      const before = refSha(repo.workspace, `refs/heads/${branch}`);
      assert.ok(before, `expected ${branch} after the first run`);
      // work that no end-of-run snapshot holds: a new file in the clone after the first run ended
      fs.writeFileSync(path.join(repo.workspace, 'manual.txt'), 'written after the run\n');
      const second = await runOk(i, repo.id, 'Next task [[fake:success]]');
      assert.match(logOf(second), new RegExp(`saved work of ${first.id} to cloud-agent/${first.chain_id}`),
        'the new job log should say the work of the previous job was saved');
      const after = refSha(repo.workspace, `refs/heads/${branch}`);
      assert.notEqual(after, before, 'the chain branch should get a new commit');
      assert.ok(treeFiles(repo.workspace, after).includes('manual.txt'), 'the saved commit should hold manual.txt');
      // the new job ran on a clean tree: the reset and clean removed the leftovers
      assert.equal(fs.existsSync(path.join(repo.workspace, 'manual.txt')), false, 'the sync should have cleaned manual.txt');
      // node_modules is kept by design (git clean -e node_modules), so it is the only thing that may remain
      assert.equal(untrackedOutsideNodeModules(repo.workspace), '', 'the new job should start and end on a clean tree');
      assert.equal(second.git?.dirty_after, 1, `second job should record only the kept node_modules: ${JSON.stringify(second.git)}`);
    }));

  test('E2E-2 / AC2: a clean clone whose HEAD is ahead of origin is saved to cloud-agent/<chain> pointing at HEAD',
    { timeout: JOB_WAIT_MS }, withLog('on', async () => {
      const i = inst.on;
      const repo = await freshClone(i, 'wip-ahead');
      const pidFile = sleepPidFile(i);
      fs.rmSync(pidFile, { force: true });
      const id = await submit(i, repo.id, 'Commit locally [[fake:sleep=3]]');
      await until(() => fs.existsSync(pidFile), { timeout: 60000, what: 'the sleep to start' });
      // a local commit on the clone while the run is going: clean tree, HEAD ahead of origin/main
      fs.writeFileSync(path.join(repo.workspace, 'local.txt'), 'local commit\n');
      git(repo.workspace, 'add', '-A');
      git(repo.workspace, 'commit', '-q', '-m', 'local only');
      const localHead = git(repo.workspace, 'rev-parse', 'HEAD');
      const job = await waitDone(i, id, JOB_WAIT_MS);
      assert.equal(job.status, 'succeeded', `job ended ${job.status}\n${logOf(job)}`);
      assert.equal(refSha(repo.workspace, `refs/heads/cloud-agent/${job.chain_id}`), localHead,
        'cloud-agent/<chain> should point at the local HEAD commit');
    }));

  test('E2E-2 / AC2: a clean clone at origin/main writes no cloud-agent branch', { timeout: JOB_WAIT_MS },
    withLog('on', async () => {
      const i = inst.on;
      const repo = await freshClone(i, 'wip-clean');
      const job = await runOk(i, repo.id, 'Nothing to save [[fake:success]]');
      assert.equal(refSha(repo.workspace, `refs/heads/cloud-agent/${job.chain_id}`), null, 'no WIP ref for a clean run at origin');
      assert.equal(job.git?.dirty_after, 0, `a clean run should record dirty_after 0: ${JSON.stringify(job.git)}`);
    }));

  test('E2E-2 / AC4: an in-place project that ends with uncommitted changes gets no cloud-agent branch and its folder is untouched',
    { timeout: JOB_WAIT_MS }, withLog('on', async () => {
      const i = inst.on;
      const repo = await freshInPlace(i, 'wip-inplace');
      const job = await runOk(i, repo.id, 'Leave junk in the folder [[fake:junk]]');
      assert.equal(git(repo.workspace, 'for-each-ref', '--format=%(refname)', 'refs/heads/cloud-agent/'), '',
        'an in-place project must not get a cloud-agent/* branch');
      assert.doesNotMatch(logOf(job), /saved work/, 'an in-place job must not log a save');
      assert.ok(fs.existsSync(path.join(repo.workspace, 'junk.txt')), 'the in-place folder must keep its junk');
    }));

  test('E2E-2 / AC4: with AUTO_COMMIT_WIP=false a clone run writes no WIP branch and the next job still resets the clone',
    { timeout: JOB_WAIT_MS }, withLog('off', async () => {
      const i = inst.off;
      const repo = await freshClone(i, 'wip-disabled');
      const first = await runOk(i, repo.id, 'Leave junk behind [[fake:junk]]');
      assert.equal(refSha(repo.workspace, `refs/heads/cloud-agent/${first.chain_id}`), null, 'AUTO_COMMIT_WIP=false must write no WIP ref');
      assert.doesNotMatch(logOf(first), /saved work/, 'no save line when disabled');
      const second = await runOk(i, repo.id, 'Next task [[fake:success]]');
      assert.equal(fs.existsSync(path.join(repo.workspace, 'junk.txt')), false, 'the sync still resets and cleans the clone');
      assert.equal(untrackedOutsideNodeModules(repo.workspace), '');
      assert.equal(second.git?.dirty_after, 1, `only the kept node_modules remains: ${JSON.stringify(second.git)}`);
    }));

  test('E2E-2 / AC4: no WIP branch is ever pushed to origin', { timeout: JOB_WAIT_MS }, withLog('on', async () => {
    for (const id of ['wip-e1', 'wip-e1-next', 'wip-ahead', 'wip-disabled']) {
      const origin = path.join(origins, `${id}.git`);
      if (!fs.existsSync(origin)) continue;
      assert.equal(git(origin, 'for-each-ref', '--format=%(refname)', 'refs/heads/cloud-agent/'), '',
        `origin of ${id} must not receive cloud-agent/* branches`);
    }
  }));
});
