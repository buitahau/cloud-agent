// src/gitSync.js
// Bring one repo's workspace to a pristine checkout of origin/<branch> and report the short commit.
// Covers T5 (latest code), T6 (branch selection), T12 (clean workspace), T9 (bad URL -> failed).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runProcess } from './lib/processRunner.js';
import { isValidBranchName, validateRepoUrl } from './lib/validate.js';
import { withoutSecrets } from './lib/secretEnv.js';
import { SecretDecryptError, hasUrlCredentials, redactUrl, stripUrlCredentials } from './secrets.js';
import { isSameOrInside } from './lib/repoValidate.js';

/**
 * Thrown for any git failure. `step` names the failing command so the job error is readable.
 */
export class GitSyncError extends Error {
  /**
   * @param {string} step  one of: "validate" | "clone" | "fetch" | "checkout" | "reset" | "clean" | "rev-parse"
   * @param {string} message  short human text, e.g. last non-empty stderr line of git
   * @param {{ code?: number|null, timedOut?: boolean }} [extra]
   */
  constructor(step, message, extra = {}) {
    super(`git ${step} failed: ${message}`);
    this.name = 'GitSyncError';
    this.step = step;
    Object.assign(this, extra);
  }
}

/**
 * @typedef {Object} GitSyncOptions
 * @property {string}      repoUrl
 * @property {string}      workspaceDir     absolute path
 * @property {string|null} [sshKeyPath]     absolute (already ~-expanded)
 * @property {() => string|null} [getToken]  the repo's https token; called once per sync, only for https:// URLs; may throw
 * @property {number}      timeoutMs        per git command
 * @property {string}      [gitBin='git']
 * @property {import('./lib/processRunner.js').RunFn} [run=runProcess]
 * @property {NodeJS.ProcessEnv} [baseEnv=process.env]
 * @property {string[]} [secretEnvNames=[]]  env var names to hide from git (env vars holding a stored repo token)
 * @property {() => void} [guard]  re-check of the workspace folder, called before anything else; throws GitSyncError('validate', …)
 * @property {boolean} [customPath=false]  workspaceDir is a custom workspace path (outside WORKSPACE_ROOT): its content
 *           and origin are checked with the same function as at create time
 */

/**
 * @typedef {Object} GitSync
 * @property {(branch: string, log?: (line: string) => void, signal?: AbortSignal) => Promise<{ commit: string|null, cwd?: string, dirty?: number|null }>} sync
 *           Rejects with GitSyncError on any failure. `signal` is forwarded to every run() call; if aborted,
 *           throw GitSyncError(<step>, 'aborted').
 * @property {(log?: (line: string) => void, signal?: AbortSignal) => Promise<void>} [checkWorkspace]  resume jobs: the
 *           folder guard, then for a custom path the read-only content and origin check of sync() (a missing or empty
 *           folder is refused too: nothing is cloned). Rejects with GitSyncError; only with a `guard`
 */

/**
 * Factory. Exact command sequence for sync(branch) (all via `run`, no shell, cwd as noted):
 *
 *  0. guard() when given (custom workspace path), before the token is read or any git command runs
 *     if (!isValidBranchName(branch)) throw new GitSyncError('validate', 'invalid branch name')
 *     token = getToken() for https URLs (a throw -> GitSyncError('validate', 'token cannot be decrypted' |
 *     'token could not be read'), message never includes the cause's text)
 *  1. if customPath: inspectFolder(workspaceDir) (`rev-parse --show-toplevel` + `config --get-all remote.origin.url`,
 *     only when the folder has a .git): missing or empty -> clone as below; a clone of the same remote -> step 2;
 *     anything else -> GitSyncError('validate', ...) whose text never says to delete the folder
 *     else if exists(path.join(workspaceDir, '.git')):
 *       - git remote get-url origin must equal repoUrl (ignoring a trailing "/" or ".git"),
 *         else GitSyncError('validate', ...) — never sync/run in a clone of another repo
 *     else:
 *       - if workspaceDir exists and is non-empty -> GitSyncError('clone', 'workspace exists and is not a git repo')
 *       - mkdir -p path.dirname(workspaceDir)
 *       - git clone --no-checkout -- <repoUrl> <workspaceDir>          (cwd: dirname(workspaceDir))
 *       - on failure, so the next job retries a clean clone (guard() re-checked first): a folder that did not exist
 *         is removed; a folder that existed is kept and only emptied. Created parent folders stay.
 *  2. git fetch --upload-pack=git-upload-pack --prune origin +refs/heads/<branch>:refs/remotes/origin/<branch>
 *       (cwd: workspaceDir) explicit refspec so origin/<branch> exists even for branches not in the clone's
 *       default refspec; explicit --upload-pack so a planted remote.origin.uploadpack never runs
 *  3. git checkout -f -B <branch> origin/<branch>
 *       (equivalent to spec's `checkout -f` + works when the local branch doesn't exist yet)
 *  4. git reset --hard origin/<branch>
 *  5. git clean -fdx -e node_modules -e .env -e '.env.*'
 *       (dependencies and env files survive; git cannot restore an env file)
 *  6. git rev-parse --short HEAD   -> stdout.trim() is the commit
 *
 * Every command: env = buildGitEnv(...), timeoutMs = opts.timeoutMs, signal = the sync() signal.
 * Log each command as "[git] $ git <args...>" (no redaction needed: the token is in env, never in args),
 * and pass every stdout/stderr line to log as "[git] <line>".
 * A command fails if spawnError || timedOut || code !== 0 -> throw GitSyncError(step, reason) where reason is
 * "timed out after Ns" | spawnError.message | last non-empty stderr line (fallback "exit code N").
 *
 * @param {GitSyncOptions} opts
 * @returns {GitSync}
 */
export function createGitSync(opts) {
  const {
    repoUrl,
    workspaceDir,
    sshKeyPath = null,
    getToken = () => null,
    timeoutMs,
    gitBin = 'git',
    run = runProcess,
    baseEnv = process.env,
    secretEnvNames = [],
    guard,
    customPath = false,
  } = opts;

  /** Undo a failed clone. A folder that was there before (made by the admin) is emptied, never removed. */
  const cleanupFailedClone = (existed, log) => {
    try {
      guard?.(); // never delete through a folder that was swapped while git ran
      if (!existed) {
        fs.rmSync(workspaceDir, { recursive: true, force: true });
        return;
      }
      for (const name of fs.readdirSync(workspaceDir)) fs.rmSync(path.join(workspaceDir, name), { recursive: true, force: true });
    } catch (err) {
      log(`[git] could not clean up after the failed clone: ${err?.message ?? err}`);
    }
  };

  /**
   * The custom-folder check of both sync() and checkWorkspace(): the same read and rules as at create time. Only
   * read-only git; its output is never logged (an origin may hold credentials).
   * @returns {Promise<'missing'|'empty'|'same-remote'>} the state of a folder that may be used
   */
  const checkCustomFolder = async (safeLog, signal) => {
    const found = await inspectFolder(workspaceDir, {
      repoUrl, baseEnv, secretEnvNames, gitBin, timeoutMs, signal,
      run: (spec) => { safeLog(`[git] $ ${gitBin} ${spec.args.join(' ')}`); return run(spec); },
    });
    if (signal?.aborted) throw new GitSyncError('validate', 'aborted');
    const problem = folderProblemMessage(found, workspaceDir, repoUrl, 'workspace');
    if (problem) throw new GitSyncError('validate', problem);
    return /** @type {'missing'|'empty'|'same-remote'} */ (found.state);
  };

  /** Resume jobs: the session needs the files it left, so unlike sync() a missing or empty folder is refused. */
  const checkWorkspace = async (log = () => {}, signal) => {
    guard?.();
    if (!customPath) return;
    const safeLog = (line) => { try { log(line); } catch { /* ignore */ } };
    const state = await checkCustomFolder(safeLog, signal);
    if (state !== 'same-remote') {
      throw new GitSyncError('validate', `workspace folder ${state === 'missing' ? 'does not exist' : 'is empty'}; ` +
        'a resume job does not clone, so start a new run (in Docker, check the bind mount)');
    }
  };

  /**
   * Task 010: save the working tree of this clone to the local branch `cloud-agent/<chainId>` without touching HEAD, the
   * index or the working tree (a temporary index is used). Never pushes. Rejects with GitSyncError('snapshot', ...).
   *  - skipped (`written: false`) for a detached HEAD or an unborn branch, and for a tree equal to HEAD's when HEAD is
   *    not ahead of origin/<branch>
   *  - tree equal to HEAD's and HEAD ahead: the branch is pointed at HEAD
   *  - otherwise a commit of the tree (.env and .env.* files and directories excluded at any depth; ignored files are never added) whose
   *    parent is HEAD is written
   *  - `unlessSameAsChain`: skipped when the tree equals the tree of the newest commit on cloud-agent/<that chain>
   * @param {{ chainId: string, message: string, branch: string, unlessSameAsChain?: string|null }} spec
   * @param {(line: string) => void} [log]
   * @param {AbortSignal} [signal]
   * @returns {Promise<{ written: boolean, ref: string|null, commit: string|null, reason?: string }>}
   */
  const snapshotWip = async (spec, log = () => {}, signal) => {
    const safeLog = (line) => { try { log(line); } catch { /* ignore */ } };
    const { chainId, message, branch, unlessSameAsChain = null } = spec;
    guard?.();
    const skip = (reason) => ({ written: false, ref: null, commit: null, reason });
    if (!isValidBranchName(`cloud-agent/${chainId}`) || !isValidBranchName(branch)) throw new GitSyncError('snapshot', 'invalid branch or chain id');
    if (!fs.existsSync(path.join(workspaceDir, '.git'))) return skip('no checkout');
    const baseGitEnv = buildGitEnv({ baseEnv, repoUrl, sshKeyPath, token: null, secretEnvNames });
    const exec = async (args, extraEnv = {}, { allowFail = false } = {}) => {
      if (signal?.aborted) throw new GitSyncError('snapshot', 'aborted');
      const r = await run({ cmd: gitBin, args, cwd: workspaceDir, env: { ...baseGitEnv, ...extraEnv }, timeoutMs, signal, onLine: () => {} });
      if (r.aborted) throw new GitSyncError('snapshot', 'aborted');
      if (r.spawnError || r.timedOut || r.code !== 0) {
        if (allowFail) return null;
        const lines = (r.stderr ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        throw new GitSyncError('snapshot', r.timedOut ? `timed out after ${Math.round(timeoutMs / 1000)}s` : r.spawnError?.message ?? lines.at(-1) ?? `exit code ${r.code}`);
      }
      return r.stdout.trim();
    };
    if ((await exec(['symbolic-ref', '-q', 'HEAD'], {}, { allowFail: true })) === null) {
      safeLog('[git] warning: detached HEAD, work not saved to a cloud-agent branch');
      return skip('detached HEAD');
    }
    const head = await exec(['rev-parse', '--verify', '-q', 'HEAD'], {}, { allowFail: true });
    if (!head) {
      safeLog('[git] warning: no commit yet (unborn branch), work not saved to a cloud-agent branch');
      return skip('unborn branch');
    }
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-agent-wip-'));
    try {
      const idx = { GIT_INDEX_FILE: path.join(tmpDir, 'index') };
      // read-tree HEAD (not a copy of .git/index) on purpose: a staged .env can never enter the tree; the cost is that
      // every tracked file is hashed again by `add -A`.
      await exec(['read-tree', 'HEAD'], idx);
      await exec(['add', '-A', '--', '.', ':(exclude,glob)**/.env', ':(exclude,glob)**/.env.*',
        ':(exclude,glob)**/.env/**', ':(exclude,glob)**/.env.*/**'], idx);
      const tree = await exec(['write-tree'], idx);
      const headTree = await exec(['rev-parse', 'HEAD^{tree}']);
      // origin/<branch> missing (deleted and pruned): assume local commits, so they are never discarded unsaved
      const ahead = Number((await exec(['rev-list', '--count', 'HEAD', '--not', `refs/remotes/origin/${branch}`], {}, { allowFail: true })) ?? 1) > 0;
      const ref = `refs/heads/cloud-agent/${chainId}`;
      if (tree === headTree && !ahead) return skip('nothing to save');
      if (unlessSameAsChain) {
        const last = await exec(['rev-parse', '--verify', '-q', `refs/heads/cloud-agent/${unlessSameAsChain}^{tree}`], {}, { allowFail: true });
        if (last === tree) return skip('already saved');
      }
      let commit = head;
      if (tree !== headTree) {
        const who = { GIT_AUTHOR_NAME: 'cloud-agent', GIT_AUTHOR_EMAIL: 'cloud-agent@localhost', GIT_COMMITTER_NAME: 'cloud-agent', GIT_COMMITTER_EMAIL: 'cloud-agent@localhost' };
        commit = await exec(['commit-tree', tree, '-p', 'HEAD', '-m', message], who);
      }
      await exec(['update-ref', ref, commit]);
      return { written: true, ref: `cloud-agent/${chainId}`, commit };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  };

  /**
   * Task 026: before a resume run, fetch origin/<branch> (refs only: no reset, merge, checkout or clean) and compare it with
   * the commit the chain started from. Never throws: a failure is logged as a warning and reported as `error`.
   * @param {string} branch
   * @param {string|null} sinceCommit  the chain root's commit (short or full); null = unknown, nothing is done
   * @param {(line: string) => void} [log]
   * @param {AbortSignal} [signal]
   * @returns {Promise<{ moved: boolean, from?: string, to?: string, commits?: number, error?: string }>}
   */
  const checkDrift = async (branch, sinceCommit, log = () => {}, signal) => {
    const safeLog = (line) => { try { log(line); } catch { /* ignore */ } };
    if (!sinceCommit || !isValidBranchName(branch)) return { moved: false };
    const ref = `origin/${branch}`;
    try {
      guard?.();
      let token = null;
      if (repoUrl.startsWith('https://')) token = getToken() ?? null;
      const env = buildGitEnv({ baseEnv, repoUrl, sshKeyPath, token, secretEnvNames });
      const git = async (args) => {
        if (signal?.aborted) throw new Error('aborted');
        safeLog(`[git] $ ${gitBin} ${args.join(' ')}`);
        const r = await run({ cmd: gitBin, args, cwd: workspaceDir, env, timeoutMs, signal, onLine: () => {} });
        if (r.aborted) throw new Error('aborted');
        if (r.timedOut) throw new Error(`timed out after ${Math.round(timeoutMs / 1000)}s`);
        if (r.spawnError) throw new Error(r.spawnError.message);
        if (r.code !== 0) {
          const lines = (r.stderr ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
          throw new Error(lines.at(-1) ?? `exit code ${r.code}`);
        }
        return r.stdout.trim();
      };
      await git(['fetch', '--upload-pack=git-upload-pack', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
      const from = await git(['rev-parse', '--verify', '-q', `${sinceCommit}^{commit}`]);
      const to = await git(['rev-parse', '--verify', '-q', `refs/remotes/${ref}^{commit}`]);
      if (from === to) return { moved: false };
      const commits = Number(await git(['rev-list', '--count', `${from}..${to}`])) || 0;
      const shortOf = (s) => s.slice(0, 7);
      safeLog(`[git] warning: ${ref} moved from ${shortOf(from)} to ${shortOf(to)} (${commits} commits) since this task started; continuing on the session's tree`);
      return { moved: true, from: shortOf(from), to: shortOf(to), commits };
    } catch (err) {
      const reason = String(err?.message ?? err).replace(/\s+/g, ' ').slice(0, 300);
      safeLog(`[git] warning: could not check ${ref}: ${reason}`);
      return { moved: false, error: reason };
    }
  };

  /** Short HEAD and porcelain line count of the clone, or null when unreadable. Read-only. */
  const headInfo = async (signal) => {
    const info = await readGitInfo(workspaceDir, { run, baseEnv, secretEnvNames, gitBin, timeoutMs, signal });
    return info ? { head: info.head, dirty: info.dirty } : null;
  };

  return {
    snapshotWip,
    headInfo,
    checkDrift,
    ...(guard ? { checkWorkspace } : {}),
    async sync(branch, log = () => {}, signal) {
      const safeLog = (line) => { try { log(line); } catch { /* ignore */ } };
      guard?.();
      if (!isValidBranchName(branch)) throw new GitSyncError('validate', 'invalid branch name');
      let token = null;
      if (repoUrl.startsWith('https://')) {
        try {
          token = getToken() ?? null;
        } catch (err) {
          throw new GitSyncError('validate', err instanceof SecretDecryptError ? 'token cannot be decrypted' : 'token could not be read');
        }
      }
      const env = buildGitEnv({ baseEnv, repoUrl, sshKeyPath, token, secretEnvNames });

      const git = async (step, args, cwd) => {
        if (signal?.aborted) throw new GitSyncError(step, 'aborted');
        safeLog(`[git] $ ${gitBin} ${args.join(' ')}`);
        const r = await run({
          cmd: gitBin,
          args,
          cwd,
          env,
          timeoutMs,
          signal,
          onLine: (line) => safeLog(`[git] ${line}`),
        });
        if (r.aborted) throw new GitSyncError(step, 'aborted', { code: r.code });
        if (r.spawnError || r.timedOut || r.code !== 0) {
          let reason;
          if (r.timedOut) reason = `timed out after ${Math.round(timeoutMs / 1000)}s`;
          else if (r.spawnError) reason = r.spawnError.message;
          else {
            const lines = r.stderr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
            reason = lines.length ? lines[lines.length - 1] : `exit code ${r.code ?? r.signal}`;
          }
          throw new GitSyncError(step, reason, { code: r.code, timedOut: r.timedOut });
        }
        return r;
      };

      // 1. clone on first run; otherwise make sure the workspace really is a clone of THIS repo
      let needsClone;
      if (customPath) {
        needsClone = (await checkCustomFolder(safeLog, signal)) !== 'same-remote';
      } else if (fs.existsSync(path.join(workspaceDir, '.git'))) {
        const r = await git('validate', ['remote', 'get-url', 'origin'], workspaceDir);
        if (normalizeRemote(r.stdout.trim()) !== normalizeRemote(repoUrl)) {
          throw new GitSyncError('validate', 'workspace is a clone of a different repo; delete it so it is re-cloned');
        }
        needsClone = false;
      } else {
        if (fs.existsSync(workspaceDir) && fs.readdirSync(workspaceDir).length > 0) {
          throw new GitSyncError('clone', 'workspace exists and is not a git repo');
        }
        needsClone = true;
      }
      if (needsClone) {
        const existed = fs.existsSync(workspaceDir);
        const parent = path.dirname(workspaceDir);
        fs.mkdirSync(parent, { recursive: true });
        try {
          await git('clone', ['clone', '--no-checkout', '--', repoUrl, workspaceDir], parent);
        } catch (err) {
          cleanupFailedClone(existed, safeLog);
          throw err;
        }
      }

      const ref = `origin/${branch}`;
      await git('fetch', ['fetch', '--upload-pack=git-upload-pack', '--prune', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], workspaceDir);
      await git('checkout', ['checkout', '-f', '-B', branch, ref], workspaceDir);
      await git('reset', ['reset', '--hard', ref], workspaceDir);
      await git('clean', ['clean', '-fdx', '-e', 'node_modules', '-e', '.env', '-e', '.env.*'], workspaceDir);
      const r = await git('rev-parse', ['rev-parse', '--short', 'HEAD'], workspaceDir);
      return { commit: r.stdout.trim() };
    },
  };
}

/**
 * Read-only git facts about a folder: { branch, head, dirty } (dirty = `status --porcelain` line count), or null for
 * a folder that is not a git checkout or when any git command fails (e.g. "dubious ownership"). Never throws, only
 * runs rev-parse and status (with GIT_OPTIONAL_LOCKS=0). The folder itself must be the git root: a subfolder of a
 * larger checkout reports null rather than the parent's state.
 * @param {string} dir
 * @param {{ run?: import('./lib/processRunner.js').RunFn, baseEnv?: NodeJS.ProcessEnv, secretEnvNames?: string[],
 *           gitBin?: string, timeoutMs?: number, signal?: AbortSignal }} [opts]
 * @returns {Promise<{ branch: string, head: string, dirty: number }|null>}
 */
export async function readGitInfo(dir, opts = {}) {
  const { run = runProcess, baseEnv = process.env, secretEnvNames = [], gitBin = 'git', timeoutMs = 15_000, signal } = opts;
  try {
    if (!fs.existsSync(path.join(dir, '.git'))) return null;
    // GIT_OPTIONAL_LOCKS=0: `status` must not take .git/index.lock or refresh the index on disk.
    const env = { ...buildGitEnv({ baseEnv, repoUrl: dir, secretEnvNames }), GIT_OPTIONAL_LOCKS: '0' };
    const git = async (args) => {
      const r = await run({ cmd: gitBin, args, cwd: dir, env, timeoutMs, signal, onLine: () => {} });
      if (r.aborted || r.spawnError || r.timedOut || r.code !== 0) return null;
      return r.stdout.trim();
    };
    const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD']);
    const head = await git(['rev-parse', '--short', 'HEAD']);
    const status = await git(['status', '--porcelain']);
    if (branch === null || head === null || status === null || !head) return null;
    return { branch, head, dirty: status === '' ? 0 : status.split(/\r?\n/).filter(Boolean).length };
  } catch {
    return null;
  }
}

/** Time cap of the whole folder inspection (both git commands). */
export const INSPECT_TIMEOUT_MS = 10_000;

/** @typedef {{ run?: import('./lib/processRunner.js').RunFn, baseEnv?: NodeJS.ProcessEnv, secretEnvNames?: string[],
 *             gitBin?: string, timeoutMs?: number, signal?: AbortSignal }} FolderGitOptions */

/** One read-only git command in a folder. @param {string} dir @param {string[]} args @param {FolderGitOptions} opts */
function runFolderGit(dir, args, opts) {
  const { run = runProcess, baseEnv = process.env, secretEnvNames = [], gitBin = 'git', timeoutMs = INSPECT_TIMEOUT_MS, signal } = opts;
  const env = { ...buildGitEnv({ baseEnv, repoUrl: dir, secretEnvNames }), GIT_OPTIONAL_LOCKS: '0' };
  return run({ cmd: gitBin, args, cwd: dir, env, timeoutMs, signal, onLine: () => {} });
}

/** Hide userinfo of any URL inside a line of git output. @param {string} line */
const redactLine = (line) => line.replace(/(:\/\/)[^/\s'"]*@/g, '$1…@');

/** @param {import('./lib/processRunner.js').RunResult} r @param {number} timeoutMs */
function gitFailure(r, timeoutMs) {
  const lines = (r.stderr ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const dubiousOwnership = /dubious ownership/i.test(r.stderr ?? '');
  // git ends a dubious-ownership refusal with the command to run, so the cause is its `fatal:` line, not the last one
  let error = (dubiousOwnership ? lines.findLast((l) => l.startsWith('fatal:')) : undefined)
    ?? lines.at(-1) ?? `exit code ${r.code ?? r.signal}`;
  if (r.timedOut) error = `timed out after ${Math.round(timeoutMs / 1000)}s`;
  else if (r.spawnError) error = r.spawnError.message;
  return { error: redactLine(error), dubiousOwnership };
}

const failed = (r) => Boolean(r.aborted || r.spawnError || r.timedOut || r.code !== 0);

/**
 * The origin of a folder as configured (no `insteadOf` rewriting). `origin` is the URL `git fetch` uses (the first
 * one), `urls` every configured value. The values are RAW and may hold credentials: redact before showing them.
 * `--get-all`, because plain `--get` returns the last value while fetch uses the first. Never throws.
 * @param {string} dir
 * @param {FolderGitOptions} [opts]
 * @returns {Promise<{ origin: string|null, urls: string[] } | { error: string, dubiousOwnership?: boolean }>}
 */
export async function readFolderOrigin(dir, opts = {}) {
  try {
    const r = await runFolderGit(dir, ['config', '--get-all', 'remote.origin.url'], opts);
    // exit 1 without output on stderr = the key is not set
    if (r.code === 1 && !r.timedOut && !r.spawnError && !r.stderr.trim()) return { origin: null, urls: [] };
    if (failed(r)) return gitFailure(r, opts.timeoutMs ?? INSPECT_TIMEOUT_MS);
    const values = r.stdout.replace(/\r?\n$/, '').split(/\r?\n/);
    // an empty value resets the list
    const live = values.slice(values.lastIndexOf('') + 1);
    return { origin: live[0] ?? null, urls: values.filter(Boolean) };
  } catch (err) {
    return { error: redactLine(String(err?.message ?? err)) };
  }
}

/** Whether a folder's origin is the repo's remote. @param {string} origin @param {string} repoUrl */
export function sameRemote(origin, repoUrl) {
  return normalizeRemote(origin) === normalizeRemote(repoUrl);
}

/** A word of a command an admin may copy into a shell: quoted only when needed. @param {string} s */
const shellWord = (s) => (/^[A-Za-z0-9_@%+=:,./~…-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);

/** `git remote set-url` refuses a key with several values, so name the command that does replace them. */
const manyUrlsNote = (target, urlCount) => (urlCount > 1
  ? ` (origin has ${urlCount} URLs, which set-url cannot replace; run instead: git config --replace-all remote.origin.url ${shellWord(target)})`
  : '');

/**
 * Refusal of an origin with embedded credentials.
 * @param {string} origin  raw or redacted; its userinfo never appears in the result
 * @param {string} [subject]
 * @param {number} [urlCount]  number of configured origin URLs
 */
export function originCredentialsMessage(origin, subject = 'workspacePath', urlCount = 1) {
  const target = stripUrlCredentials(origin);
  return `${subject} origin contains credentials; remove them with: git remote set-url origin ${shellWord(target)}` +
    manyUrlsNote(target, urlCount);
}

/**
 * Refusal of a clone of another remote, with the two ways to fix it. The command keeps a plain ssh user of the repo
 * URL, so it can be run as shown.
 * @param {string} origin  raw or redacted
 * @param {string} repoUrl
 * @param {string} [subject]  'workspacePath' (create/update) also names the credential to use
 * @param {number} [urlCount]  number of configured origin URLs
 */
export function otherRemoteMessage(origin, repoUrl, subject = 'workspacePath', urlCount = 1) {
  const note = subject === 'workspacePath' ? ' (with the matching token or ssh key)' : '';
  const target = hasUrlCredentials(repoUrl) ? redactUrl(repoUrl) : repoUrl;
  return `${subject} is a clone of ${redactUrl(origin)}, not ${redactUrl(repoUrl)}; use that URL as the repo URL${note}, ` +
    `or change the folder's origin with: git remote set-url origin ${shellWord(target)}` + manyUrlsNote(target, urlCount);
}

/**
 * Refusal of a URL change to another remote while the custom folder holds something else, with the two ways to fix
 * it. It never advises removing anything from the folder.
 * @param {string} dir
 * @param {string} repoUrl  the new URL; userinfo never appears in the result
 */
export function urlChangeRefusedMessage(dir, repoUrl) {
  const target = hasUrlCredentials(repoUrl) ? redactUrl(repoUrl) : repoUrl;
  return `url points to a different remote and the folder ${dir} is not a clone of it; the folder is not deleted: ` +
    `run git remote set-url origin ${shellWord(target)} in the folder, or set a new workspacePath in the same edit`;
}

/**
 * @typedef {Object} FolderInspection
 * @property {'missing'|'empty'|'same-remote'|'other-remote'|'origin-credentials'|'no-origin'|'not-a-clone'|'git-error'} state
 * @property {string} [origin]  always redacted
 * @property {number} [urlCount]  set only when origin has more than one URL
 * @property {string} [error]   git-error only
 * @property {boolean} [dubiousOwnership]  git-error only
 */

/**
 * What is in a custom workspace folder. Read-only: no git command for a missing, empty or `.git`-less folder,
 * otherwise only `rev-parse --show-toplevel` and `config --get-all remote.origin.url`. Never throws.
 * @param {string} dir
 * @param {FolderGitOptions & { repoUrl: string }} opts  timeoutMs caps the whole inspection
 * @returns {Promise<FolderInspection>}
 */
export async function inspectFolder(dir, opts) {
  const { repoUrl, timeoutMs = INSPECT_TIMEOUT_MS } = opts;
  try {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch (err) {
      if (err?.code === 'ENOENT') return { state: 'missing' };
      throw err;
    }
    if (!names.length) return { state: 'empty' };
    if (!names.includes('.git')) return { state: 'not-a-clone' };

    const deadline = Date.now() + timeoutMs;
    const left = () => Math.max(1, deadline - Date.now());
    const top = await runFolderGit(dir, ['rev-parse', '--show-toplevel'], { ...opts, timeoutMs: left() });
    if (failed(top)) return { state: 'git-error', ...gitFailure(top, timeoutMs) };
    if (fs.realpathSync(top.stdout.replace(/\r?\n$/, '')) !== fs.realpathSync(dir)) return { state: 'not-a-clone' };

    const read = await readFolderOrigin(dir, { ...opts, timeoutMs: left() });
    if ('error' in read) return { state: 'git-error', ...read };
    const many = read.urls.length > 1 ? { urlCount: read.urls.length } : {};
    const secret = read.urls.find(hasUrlCredentials);
    if (secret !== undefined) return { state: 'origin-credentials', origin: redactUrl(secret), ...many };
    if (read.origin === null) return { state: 'no-origin' };
    const state = sameRemote(read.origin, repoUrl) ? 'same-remote' : 'other-remote';
    return { state, origin: redactUrl(read.origin), ...many };
  } catch (err) {
    return { state: 'git-error', error: redactLine(String(err?.message ?? err)) };
  }
}

/**
 * The problem of an inspected folder, or null when it may be used.
 * @param {FolderInspection} result
 * @param {string} dir
 * @param {string} repoUrl
 * @param {'workspacePath'|'workspace'} [subject]  'workspacePath' = create/update field problem; 'workspace' = job error
 * @returns {string|null}
 */
export function folderProblemMessage(result, dir, repoUrl, subject = 'workspacePath') {
  switch (result.state) {
    case 'missing':
    case 'empty':
    case 'same-remote':
      return null;
    case 'origin-credentials':
      return originCredentialsMessage(result.origin, subject, result.urlCount);
    case 'other-remote':
      return otherRemoteMessage(result.origin, repoUrl, subject, result.urlCount);
    case 'no-origin':
      return `${subject} is a git repo without an origin remote`;
    case 'not-a-clone':
      return `${subject === 'workspace' ? 'workspace folder' : subject} is not empty and is not a clone of this repo`;
    default: {
      const hint = result.dubiousOwnership
        ? `; run: git config --global --add safe.directory ${shellWord(dir)} as the service user`
        : '';
      return `${subject} could not be read by git: ${result.error}${hint}`;
    }
  }
}

/**
 * Sync object for an in-place project: it never writes. sync() re-checks the folder (realpath equals the stored
 * path, still inside a root, still a directory), then reads branch/HEAD/dirty with read-only git commands. The
 * branch argument is ignored. Same interface as createGitSync, plus `inPlace`, `dirtyCount()` and
 * `checkFolder()` (the folder check alone, no git: used by resume jobs) for the worker.
 *
 * @param {{ workspaceDir: string, existingRoots?: string[], run?: import('./lib/processRunner.js').RunFn,
 *           baseEnv?: NodeJS.ProcessEnv, secretEnvNames?: string[], gitBin?: string, timeoutMs?: number,
 *           log?: (line: string) => void }} opts
 * @returns {GitSync & { inPlace: true, dirtyCount: () => Promise<number|null>, checkFolder: () => string }}
 */
export function createNoSync(opts) {
  const { workspaceDir, existingRoots = [], run = runProcess, baseEnv = process.env, secretEnvNames = [], gitBin = 'git', timeoutMs = 15_000 } = opts;
  const gitOpts = { run, baseEnv, secretEnvNames, gitBin, timeoutMs };

  const checkFolder = () => {
    let real;
    try {
      real = fs.realpathSync(workspaceDir);
    } catch {
      throw new GitSyncError('validate', 'project folder is missing or not accessible');
    }
    if (real !== workspaceDir) throw new GitSyncError('validate', 'project folder now resolves to a different path (symlink changed)');
    const roots = existingRoots.map((r) => { try { return fs.realpathSync(r); } catch { return r; } });
    if (!roots.some((r) => isSameOrInside(real, r))) throw new GitSyncError('validate', 'project folder is no longer inside EXISTING_SOURCE_ROOTS');
    let isDir = false;
    try { isDir = fs.statSync(real).isDirectory(); } catch { /* treated as not a directory */ }
    if (!isDir) throw new GitSyncError('validate', 'project folder is not a directory');
    return real;
  };

  return {
    inPlace: true,
    checkFolder,
    async sync(_branch, log = () => {}, signal) {
      const safeLog = (line) => { try { log(line); } catch { /* ignore */ } };
      const cwd = checkFolder();
      if (signal?.aborted) throw new GitSyncError('validate', 'aborted');
      const info = await readGitInfo(cwd, { ...gitOpts, signal });
      if (!info) safeLog('[git] not a readable git checkout; running in place without commit info');
      else safeLog(`[git] in place on ${info.branch} at ${info.head} (${info.dirty} uncommitted)`);
      return { commit: info?.head ?? null, branch: info?.branch ?? null, dirty: info?.dirty ?? null, cwd };
    },
    async dirtyCount() {
      // Short timeout (shutdown grace is 30 s) and re-check the folder so a swapped symlink is never read.
      let cwd;
      try { cwd = checkFolder(); } catch { return null; }
      const info = await readGitInfo(cwd, { ...gitOpts, timeoutMs: Math.min(timeoutMs, 10_000) });
      return info ? info.dirty : null;
    },
  };
}

/**
 * Forced on every git command at command-line scope (GIT_CONFIG_*), which beats a workspace's planted
 * .git/config (a job's claude run can write there).
 */
export const GIT_HARDENING_CONFIG = Object.freeze([
  ['core.hooksPath', '/dev/null'], // .git/hooks and a planted core.hooksPath never run
  ['core.fsmonitor', 'false'],
  ['credential.helper', ''], // an empty value resets ALL helpers, incl. credential.<url>.helper
  ['core.askPass', ''],
]);

/** GIT_ALLOW_PROTOCOL per repo kind: a repo only ever talks its own transport. */
const PROTOCOL_BY_KIND = Object.freeze({ https: 'https', ssh: 'ssh', local: 'file' });

/**
 * Build the child env for git. Never mutates baseEnv. Secrets go in env, never in argv or .git/config.
 *
 *  - baseEnv minus service secrets (withoutSecrets) and minus inherited GIT_CONFIG_COUNT / KEY_n / VALUE_n /
 *    PARAMETERS; the repo's own token reaches git only via the last GIT_CONFIG_VALUE_n.
 *  - Always: GIT_TERMINAL_PROMPT=0 (never hang on a credential prompt) and GIT_ALLOW_PROTOCOL set to the
 *    repo's own transport (https | ssh | file; "https:ssh:file" if the URL does not validate), so no
 *    ext::/fd::/git:// transports, also for submodules.
 *  - Always GIT_TRACE_REDACT=1 (overrides the operator's value) so GIT_TRACE_CURL/GIT_TRACE_PACKET can't write
 *    the Authorization header into job logs.
 *  - If sshKeyPath: GIT_SSH_COMMAND = `ssh -i '<sshKeyPath>' -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new`
 *    (single-quote the path; reject paths containing a single quote).
 *  - GIT_CONFIG_COUNT / KEY_n / VALUE_n = GIT_HARDENING_CONFIG (hooks, fsmonitor, credential helpers, askPass
 *    disabled), plus, if token AND repoUrl starts with "https://", an auth header as the LAST entry (index 4),
 *    scoped to the repo's own origin so redirects/submodules on other hosts never receive the token:
 *      GIT_CONFIG_KEY_4=http.<https://host[:port]/>.extraHeader
 *      GIT_CONFIG_VALUE_4=`Authorization: Basic ${base64('x-access-token:' + token)}`
 *    (works for GitHub PATs and GitHub App tokens).
 *  Known limit: filter drivers and http.* overrides planted in a workspace's .git/config are not neutralised.
 *
 * @param {{ baseEnv: NodeJS.ProcessEnv, repoUrl: string, sshKeyPath?: string|null, token?: string|null, secretEnvNames?: Iterable<string> }} p
 * @returns {NodeJS.ProcessEnv}
 */
export function buildGitEnv(p) {
  const env = withoutSecrets(p.baseEnv, p.secretEnvNames ?? []);
  for (const k of Object.keys(env)) {
    if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/.test(k)) delete env[k];
  }
  const u = validateRepoUrl(p.repoUrl);
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_ALLOW_PROTOCOL = u.ok ? PROTOCOL_BY_KIND[u.kind] : 'https:ssh:file';
  env.GIT_TRACE_REDACT = '1';
  if (p.sshKeyPath) {
    if (p.sshKeyPath.includes("'")) throw new GitSyncError('validate', 'sshKeyPath must not contain a single quote');
    env.GIT_SSH_COMMAND = `ssh -i '${p.sshKeyPath}' -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new`;
  }
  /** @type {Array<readonly [string, string]>} */
  const cfg = [...GIT_HARDENING_CONFIG];
  if (p.token && typeof p.repoUrl === 'string' && p.repoUrl.startsWith('https://')) {
    let origin;
    try { origin = new URL(p.repoUrl).origin; } catch { throw new GitSyncError('validate', 'repo URL is not a valid https URL'); }
    const basic = Buffer.from(`x-access-token:${p.token}`, 'utf8').toString('base64');
    cfg.push([`http.${origin}/.extraHeader`, `Authorization: Basic ${basic}`]);
  }
  env.GIT_CONFIG_COUNT = String(cfg.length);
  cfg.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = k;
    env[`GIT_CONFIG_VALUE_${i}`] = v;
  });
  return env;
}

/**
 * Compare-friendly form of a remote URL: trailing "/" and ".git" removed, https host lowercased.
 * @param {string} url
 * @returns {string}
 */
export function normalizeRemote(url) {
  let u = url.trim().replace(/\/+$/, '').replace(/\.git$/, '').replace(/\/+$/, '');
  if (/^https:\/\//i.test(u)) {
    try { const x = new URL(u); u = `https://${x.host.toLowerCase()}${x.pathname.replace(/\/+$/, '')}`; } catch { /* keep as is */ }
  }
  return u;
}
