// src/gitSync.js
// Bring one repo's workspace to a pristine checkout of origin/<branch> and report the short commit.
// Covers T5 (latest code), T6 (branch selection), T12 (clean workspace), T9 (bad URL -> failed).

import fs from 'node:fs';
import path from 'node:path';
import { runProcess } from './lib/processRunner.js';
import { isValidBranchName, validateRepoUrl } from './lib/validate.js';
import { withoutSecrets } from './lib/secretEnv.js';
import { SecretDecryptError } from './secrets.js';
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
 */

/**
 * @typedef {Object} GitSync
 * @property {(branch: string, log?: (line: string) => void, signal?: AbortSignal) => Promise<{ commit: string|null, cwd?: string, dirty?: number|null }>} sync
 *           Rejects with GitSyncError on any failure. `signal` is forwarded to every run() call; if aborted,
 *           throw GitSyncError(<step>, 'aborted').
 */

/**
 * Factory. Exact command sequence for sync(branch) (all via `run`, no shell, cwd as noted):
 *
 *  0. if (!isValidBranchName(branch)) throw new GitSyncError('validate', 'invalid branch name')
 *     token = getToken() for https URLs (a throw -> GitSyncError('validate', 'token cannot be decrypted' |
 *     'token could not be read'), message never includes the cause's text)
 *  1. if exists(path.join(workspaceDir, '.git')):
 *       - git remote get-url origin must equal repoUrl (ignoring a trailing "/" or ".git"),
 *         else GitSyncError('validate', ...) — never sync/run in a clone of another repo
 *     else:
 *       - if workspaceDir exists and is non-empty -> GitSyncError('clone', 'workspace exists and is not a git repo')
 *       - mkdir -p path.dirname(workspaceDir)
 *       - git clone --no-checkout -- <repoUrl> <workspaceDir>          (cwd: dirname(workspaceDir))
 *       - on failure: fs.rmSync(workspaceDir, {recursive:true, force:true}) so the next job retries a clean clone
 *  2. git fetch --upload-pack=git-upload-pack --prune origin +refs/heads/<branch>:refs/remotes/origin/<branch>
 *       (cwd: workspaceDir) explicit refspec so origin/<branch> exists even for branches not in the clone's
 *       default refspec; explicit --upload-pack so a planted remote.origin.uploadpack never runs
 *  3. git checkout -f -B <branch> origin/<branch>
 *       (equivalent to spec's `checkout -f` + works when the local branch doesn't exist yet)
 *  4. git reset --hard origin/<branch>
 *  5. git clean -fdx -e node_modules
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
  } = opts;

  return {
    async sync(branch, log = () => {}, signal) {
      const safeLog = (line) => { try { log(line); } catch { /* ignore */ } };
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
      if (fs.existsSync(path.join(workspaceDir, '.git'))) {
        const r = await git('validate', ['remote', 'get-url', 'origin'], workspaceDir);
        if (normalizeRemote(r.stdout.trim()) !== normalizeRemote(repoUrl)) {
          throw new GitSyncError('validate', 'workspace is a clone of a different repo; delete it so it is re-cloned');
        }
      } else {
        if (fs.existsSync(workspaceDir) && fs.readdirSync(workspaceDir).length > 0) {
          throw new GitSyncError('clone', 'workspace exists and is not a git repo');
        }
        const parent = path.dirname(workspaceDir);
        fs.mkdirSync(parent, { recursive: true });
        try {
          await git('clone', ['clone', '--no-checkout', '--', repoUrl, workspaceDir], parent);
        } catch (err) {
          fs.rmSync(workspaceDir, { recursive: true, force: true });
          throw err;
        }
      }

      const ref = `origin/${branch}`;
      await git('fetch', ['fetch', '--upload-pack=git-upload-pack', '--prune', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], workspaceDir);
      await git('checkout', ['checkout', '-f', '-B', branch, ref], workspaceDir);
      await git('reset', ['reset', '--hard', ref], workspaceDir);
      await git('clean', ['clean', '-fdx', '-e', 'node_modules'], workspaceDir);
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
