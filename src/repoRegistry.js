// src/repoRegistry.js
// The repos (loaded from the database at startup) with one GitSync each, plus repo health derived from job
// history. Tokens are never held here: each GitSync reads its repo's token from the store per sync.
// Mutable at runtime through the admin API: each mutation = DB write + audit row in one store.tx, then the
// in-memory entry is swapped. A running job keeps its snapshot (worker.js start()); a queued job uses the entry
// current when it's picked.
//
// No race between a mutation and the worker: every mutation is fully synchronous (the 409 checks, the DB
// transaction on DatabaseSync, the Map swap and fs.rmSync all run in one JS turn). The worker's pump() also runs
// synchronously inside a setImmediate callback, and processJob only yields at `await gitSync.sync`,
// `await gitSync.checkWorkspace` (both while 'pulling') and `await claudeRunner.run`. start() defers processJob by
// one microtask, so for that window a picked job is still "queued" in the store; but
// microtasks drain before any I/O callback and an HTTP handler is an I/O callback, so a handler always sees "pulling" or later. remove() counts every non-terminal job anyway.

import fs from 'node:fs';
import path from 'node:path';
import {
  createGitSync, createNoSync, GitSyncError, normalizeRemote, readGitInfo as defaultReadGitInfo, inspectFolder as defaultInspectFolder,
  folderProblemMessage, urlChangeRefusedMessage, INSPECT_TIMEOUT_MS,
} from './gitSync.js';
import { STATUS, TERMINAL_STATUSES } from './jobStore.js';
import { validateRepoInput, validateToken, validateWorkspacePath, isSameOrInside, findOverlaps } from './lib/repoValidate.js';
import { resolveStatusFile } from './lib/statusFile.js';
import { validateRepoUrl } from './lib/validate.js';
import { originOf } from './secrets.js';

/** A rejected admin mutation; admin.js maps `status` to the HTTP status. Messages never contain token values. */
export class RepoMutationError extends Error {
  /** @param {400|404|409} status @param {string} message @param {string[]} [problems] */
  constructor(status, message, problems) {
    super(message);
    this.name = 'RepoMutationError';
    this.status = status;
    if (problems) this.problems = problems;
  }
}

/** @typedef {{ actor: string, ip?: string|null }} MutationContext */

/**
 * One target repository (a repos row plus its workspace). No token field.
 * @typedef {Object} RepoConfig
 * @property {string}      id             url-safe id, used in routes (/<id>/run-agent) and as the workspace dir name
 * @property {string}      url            git remote URL
 * @property {'https'|'ssh'|'local'} kind
 * @property {string}      defaultBranch  branch used when a job does not name one
 * @property {string|null} sshKeyPath     absolute (ssh URLs only)
 * @property {string|null} sourcePath     realpath of an in-place project's folder; null = clone project
 * @property {'dev'|'deploy'} projectType
 * @property {string|null} description
 * @property {string|null} statusFile
 * @property {number|null} jobTimeoutSeconds  per-project hard cap in seconds; null = global
 * @property {number|null} idleTimeoutSeconds  per-project idle timeout in seconds (0 = off); null = global
 * @property {number|null} maxTurns  per-project max turns (0 = no limit); null = global
 * @property {string|null} workspacePath  custom clone folder of a clone project; null = <workspaceRoot>/<id>
 * @property {boolean}     enabled
 * @property {string}      workspaceDir   ABSOLUTE: workspacePath, else <workspaceRoot>/<id>; the folder's realpath for in-place projects
 */

/**
 * @typedef {Object} RepoEntry
 * @property {RepoConfig} config
 * @property {import('./gitSync.js').GitSync} gitSync
 * @property {string} workspaceDir
 */

/**
 * @typedef {'ok'|'syncing'|'sync_error'|'never_synced'} RepoHealth
 */

/**
 * @typedef {Object} RepoStatus
 * @property {string} id
 * @property {string} url_display
 * @property {string} default_branch
 * @property {'dev'|'deploy'} project_type
 * @property {string|null} description
 * @property {string|null} status_file
 * @property {number|null} job_timeout_seconds
 * @property {number|null} idle_timeout_seconds
 * @property {number|null} max_turns
 * @property {string|null} source_path
 * @property {string|null} workspace_path  custom clone folder; null = default workspace or in-place
 * @property {boolean} in_place
 * @property {string} workspace_dir
 * @property {boolean} cloned
 * @property {RepoHealth} health
 * @property {{ at: string, ok: boolean, branch: string, commit: string|null, duration_ms: number|null, error: string|null, job_id: string }|null} last_sync
 * @property {Record<string, number>} counts   jobs per status (jobs still in memory)
 * @property {string|null} running_job_id
 * @property {string|null} running_job_status   status of that job (`pulling` until git sync is done, then `running`)
 * @property {number} queued
 * @property {boolean} enabled
 * @property {{ kind: 'https'|'ssh'|'local', token: { set: true, hint: string, updated_at: string }|null, ssh_key_path: string|null }} auth
 * @property {{ id: string, status: string, created_at: string, finished_at: string|null }|null} last_job
 * @property {boolean} [git_pending]   in-place only: true until the first git read finished
 * @property {{ branch: string, head: string, dirty: number }|null} [git]   in-place projects only (cached, see gitInfo)
 */

/**
 * @param {{ repoStore: import('./repoStore.js').RepoStore, jobs?: Pick<import('./jobStore.js').JobStore, 'list'>,
 *           hasOpenRequest?: (id: string) => number|null,
 *           workspaceRoot: string, gitTimeoutMs: number, secretEnvNames?: string[], gitSyncFactory?: typeof createGitSync, noSyncFactory?: typeof createNoSync,
 *           allowLocal?: boolean, sshKeysDir?: string|null, existingSourceRoots?: string[],
 *           protectedPaths?: [string, string][], homeDir?: string, homeDenied?: [string, string][],
 *           readGitInfo?: typeof defaultReadGitInfo, inspectFolder?: typeof defaultInspectFolder, now?: () => number,
 *           log?: { info: (m: string) => void, error: (m: string) => void } }} opts
 *   Read-only callers (tests) may pass a repoStore with only list/getToken/tokenInfo.
 *   protectedPaths, homeDir and homeDenied come from the config; without all three, `workspacePath` is a 400.
 *   hasOpenRequest returns the id of the project's open input request (blocking or advisory), or null.
 */
export function createRepoRegistry(opts) {
  const factory = opts.gitSyncFactory ?? createGitSync;
  const repoStore = opts.repoStore;
  const jobs = opts.jobs ?? { list: () => [] };
  const hasOpenRequest = opts.hasOpenRequest ?? (() => null);
  const log = opts.log ?? { info: (m) => console.log(m), error: (m) => console.error(m) };
  let workspaceReal = opts.workspaceRoot;
  try { workspaceReal = fs.realpathSync(opts.workspaceRoot); } catch { /* not created yet: compare the typed path */ }
  // Custom workspace paths (feature custom-workspace-path F3). No partial or default rules: a registry built without
  // all three lists of the config refuses every workspacePath.
  const { protectedPaths, homeDir, homeDenied } = opts;
  const rules = {
    pathRules: protectedPaths && homeDir && homeDenied ? { protectedPaths, homeDir, homeDenied } : null,
    allowLocal: opts.allowLocal ?? false,
    sshKeysDir: opts.sshKeysDir ?? null,
    existingRoots: opts.existingSourceRoots ?? [],
    workspaceRoot: workspaceReal,
  };

  // Git info of in-place folders: Map<id, {at, info}> with a TTL, so dashboard polls do not run git each time.
  // readGitInfo is async while status() is sync: status() returns the cached value (null until the first read
  // lands) and starts a background refresh once the entry is missing or older than the TTL (single-flight per id).
  const GIT_INFO_TTL_MS = 30_000;
  const readInfo = opts.readGitInfo ?? defaultReadGitInfo;
  const now = opts.now ?? Date.now;
  /** @type {Map<string, { at: number, info: { branch: string, head: string, dirty: number }|null }>} */
  const gitCache = new Map();
  /** @type {Map<string, Promise<void>>} */
  const gitInflight = new Map();

  /**
   * Reads git now and stores the result. Never rejects; a result for a dropped/replaced entry is discarded.
   * With `force` and a read already running, a fresh read is chained after it (the running one may predate the
   * caller's changes) and the running one's result is discarded. The read is capped at 10 s so a hung git cannot stall callers.
   * @param {string} id @param {boolean} [force] @returns {Promise<void>}
   */
  function refreshGitInfo(id, force = false) {
    const e = entries.get(id);
    if (!e || e.config.sourcePath == null) return Promise.resolve();
    const running = gitInflight.get(id);
    if (running && !force) return running;
    const p = (async () => {
      if (running) {
        await running;
        if (gitInflight.get(id) !== p) return; // dropped while waiting
      }
      let info = null;
      let failed = false;
      try {
        info = await readInfo(e.workspaceDir, { timeoutMs: Math.min(opts.gitTimeoutMs ?? 10_000, 10_000), secretEnvNames: opts.secretEnvNames ?? [] });
      } catch (err) {
        failed = true;
        log.error(`[repos] git info for ${id} failed: ${err?.message ?? err}`);
      }
      if (gitInflight.get(id) !== p) return; // entry dropped or edited meanwhile
      if (info === null && !failed) log.error(`[repos] no git info for ${id} (${e.workspaceDir}): not a git checkout or git failed`);
      gitCache.set(id, { at: now(), info });
    })().finally(() => { if (gitInflight.get(id) === p) gitInflight.delete(id); });
    gitInflight.set(id, p);
    return p;
  }
  const dropGitInfo = (id) => { gitCache.delete(id); gitInflight.delete(id); };
  /** @param {string} id */
  function gitInfo(id) {
    const e = entries.get(id);
    if (!e || e.config.sourcePath == null) return null;
    const c = gitCache.get(id);
    if (!c || now() - c.at >= GIT_INFO_TTL_MS) void refreshGitInfo(id);
    return c ? c.info : null;
  }

  /**
   * Job-time re-check of a custom workspace folder (it is outside WORKSPACE_ROOT and git is destructive there): the
   * path rules, including writability, still hold and it still normalizes to the stored path (no swapped symlink).
   * @param {string} stored  @returns {() => void}  throws GitSyncError('validate', …)
   */
  const customGuard = (stored) => () => {
    if (!rules.pathRules) throw new GitSyncError('validate', 'workspacePath is not supported here');
    const v = validateWorkspacePath(stored, rules.pathRules);
    if (!v.ok) throw new GitSyncError('validate', v.problems.join('; '));
    if (v.path !== stored) throw new GitSyncError('validate', 'workspacePath now resolves to a different path (symlink changed)');
  };

  /** @param {import('./repoStore.js').RepoRecord} rec @returns {RepoEntry} */
  function buildEntry(rec) {
    const workspaceDir = rec.sourcePath ?? rec.workspacePath ?? path.join(opts.workspaceRoot, rec.id);
    /** @type {RepoConfig} */
    const config = Object.freeze({
      id: rec.id,
      url: rec.url,
      kind: rec.kind,
      defaultBranch: rec.defaultBranch,
      sshKeyPath: rec.sshKeyPath ?? null,
      sourcePath: rec.sourcePath ?? null,
      workspacePath: rec.workspacePath ?? null,
      projectType: rec.projectType ?? 'dev',
      description: rec.description ?? null,
      statusFile: rec.statusFile ?? null,
      jobTimeoutSeconds: rec.jobTimeoutSeconds ?? null,
      idleTimeoutSeconds: rec.idleTimeoutSeconds ?? null,
      maxTurns: rec.maxTurns ?? null,
      enabled: rec.enabled !== false,
      workspaceDir,
    });
    if (rec.sourcePath != null) {
      const gitSync = (opts.noSyncFactory ?? createNoSync)({
        workspaceDir, existingRoots: rules.existingRoots, timeoutMs: opts.gitTimeoutMs, secretEnvNames: opts.secretEnvNames ?? [],
      });
      return { config, workspaceDir, gitSync };
    }
    return {
      config,
      workspaceDir,
      gitSync: factory({
        repoUrl: rec.url,
        workspaceDir,
        sshKeyPath: config.sshKeyPath,
        getToken: () => repoStore.getToken(rec.id),
        timeoutMs: opts.gitTimeoutMs,
        secretEnvNames: opts.secretEnvNames ?? [],
        ...(rec.workspacePath != null ? { customPath: true, guard: customGuard(rec.workspacePath) } : {}),
      }),
    };
  }

  /** @type {Map<string, RepoEntry>} */
  const entries = new Map();
  for (const rec of repoStore.list()) entries.set(rec.id, buildEntry(rec));

  const META_FIELDS = /** @type {const} */ (['projectType', 'description', 'statusFile', 'jobTimeoutSeconds', 'idleTimeoutSeconds', 'maxTurns']);
  const CREATE_FIELDS = new Set(['id', 'url', 'sourcePath', 'workspacePath', 'defaultBranch', 'sshKeyPath', 'token', ...META_FIELDS]);
  const UPDATE_FIELDS = new Set(['url', 'sourcePath', 'workspacePath', 'defaultBranch', 'sshKeyPath', 'enabled', 'token', ...META_FIELDS]);
  /** Metadata of a patched repo: the patch value where given, else the current one. @param {Record<string, any>} p @param {RepoConfig} cur */
  const patchedMeta = (p, cur) => Object.fromEntries(META_FIELDS.map((k) => [k, k in p ? p[k] : cur[k]]));
  /** Audit rows [field, from, to] of the metadata. @param {RepoConfig} cur @param {Record<string, any>} next */
  const metaChanges = (cur, next) => META_FIELDS.map((k) => /** @type {[string, unknown, unknown]} */ ([k, cur[k], next[k]]));
  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const given = (v) => v !== undefined && v !== null;
  const tokenNote = (hint) => (hint ? `set …${hint}` : 'set');
  const sameOrigin = (a, b) => { try { return originOf(a) === originOf(b); } catch { return false; } };

  /** @param {unknown} id @returns {RepoEntry} */
  const mustGet = (id) => {
    const e = typeof id === 'string' ? entries.get(id) : undefined;
    if (!e) throw new RepoMutationError(404, 'repo not found');
    return e;
  };
  /** @param {unknown} body @param {Set<string>} allowed */
  const checkBody = (body, allowed) => {
    if (!isObj(body)) throw new RepoMutationError(400, 'body must be a JSON object');
    const bad = Object.keys(/** @type {object} */ (body)).filter((k) => !allowed.has(k));
    if (bad.length) throw new RepoMutationError(400, `unknown field${bad.length > 1 ? 's' : ''}: ${bad.join(', ')}`);
  };
  /** @param {string[]} problems */
  const invalid = (problems) => new RepoMutationError(400, problems.join('; '), problems);
  /** @param {unknown} t @returns {string} */
  const checkToken = (t) => {
    const v = validateToken(t);
    if (!v.ok) throw new RepoMutationError(400, v.error);
    return v.token;
  };
  /** Non-terminal jobs of a repo: queued vs pulling/running; queuedResume counts the queued resume jobs. @param {string} id */
  const activity = (id) => {
    let queued = 0;
    let running = 0;
    let queuedResume = 0;
    for (const j of jobs.list()) {
      if (j.repo_id !== id || TERMINAL_STATUSES.has(j.status)) continue;
      if (j.status !== STATUS.QUEUED) { running++; continue; }
      queued++;
      if (j.resume_of) queuedResume++;
    }
    return { queued, running, queuedResume };
  };
  /**
   * 409 while the project has an open input request: changing the remote/path or deleting would destroy the tree the
   * session waits in. @param {string} id
   */
  const assertNoOpenRequest = (id) => {
    const n = hasOpenRequest(id);
    if (n !== null) throw new RepoMutationError(409, `project waits for an answer to #${n}; abandon it first`);
  };
  /** @param {MutationContext} ctx @param {string} action @param {string} repoId @param {object} details  never secrets */
  const audit = (ctx, action, repoId, details) =>
    repoStore.insertAudit({ actor: ctx.actor, ip: ctx.ip ?? null, action, repoId, details });
  /** Log line after commit. @param {MutationContext} ctx @param {string} action @param {string} repoId @param {object} details */
  const announce = (ctx, action, repoId, details) =>
    log.info(`[audit] ${ctx.actor}${ctx.ip ? ` (${ctx.ip})` : ''} ${action} ${repoId} ${JSON.stringify(details)}`);
  /**
   * The only place that deletes a workspace. Deletes only when realpath(dir) is strictly inside realpath(WORKSPACE_ROOT);
   * otherwise logs a refusal and deletes nothing (so an in-place project's folder, or anything outside, is never touched).
   * A missing dir is a no-op. @param {string} dir
   */
  const wipe = (dir) => {
    try {
      let real;
      try { real = fs.realpathSync(dir); } catch (err) { if (err?.code === 'ENOENT') return; throw err; }
      let root;
      try { root = fs.realpathSync(opts.workspaceRoot); } catch { log.error(`[repos] refused to delete ${dir}: WORKSPACE_ROOT does not resolve`); return; }
      if (real === root || !isSameOrInside(real, root)) {
        log.error(`[repos] refused to delete ${dir}: not strictly inside WORKSPACE_ROOT`);
        return;
      }
      // Use the realpath only for the check; delete the given path so a symlink is removed, not its target.
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      log.error(`[repos] could not delete workspace ${dir}: ${err?.message ?? err}`);
    }
  };
  /** @param {string} field @param {string} id @param {string} other */
  const overlap = (field, id, other) => new RepoMutationError(409, `${field} overlaps project "${id}" (${other})`);
  /**
   * 409 when `folder` equals, contains or is inside another project's custom workspace or in-place folder.
   * @param {'sourcePath'|'workspacePath'} field  the input field that named the folder
   * @param {string} folder @param {string} [exceptId]
   */
  const assertNoOverlap = (field, folder, exceptId) => {
    const others = [...entries.values()]
      .filter((e) => e.config.id !== exceptId)
      .map((e) => ({ id: e.config.id, folder: e.config.workspacePath ?? e.config.sourcePath }));
    const [hit] = findOverlaps(folder, others);
    if (hit) throw overlap(field, hit.id, /** @type {string} */ (hit.folder));
  };
  /**
   * The unique index decides when another writer stored the same folder after the overlap check: that error as a 409,
   * any other error unchanged.
   * @param {any} err @param {string|undefined} folder
   */
  const workspaceTaken = (err, folder) => {
    if (!/UNIQUE constraint failed: repos\.workspace_path/.test(String(err?.message))) return err;
    const owner = repoStore.list().find((r) => r.workspacePath === folder);
    return overlap('workspacePath', owner?.id ?? 'unknown', /** @type {string} */ (folder));
  };
  const inspectImpl = opts.inspectFolder ?? defaultInspectFolder;
  /** Read-only content check of a custom folder against a repo URL. @param {string} dir @param {string} repoUrl */
  const inspect = (dir, repoUrl) => inspectImpl(dir, {
    repoUrl,
    secretEnvNames: opts.secretEnvNames ?? [],
    timeoutMs: Math.min(opts.gitTimeoutMs ?? INSPECT_TIMEOUT_MS, INSPECT_TIMEOUT_MS),
  });
  /** Synchronous re-check right before a mutation. Anything unreadable counts as not empty. @param {string} dir */
  const isMissingOrEmpty = (dir) => {
    try {
      return fs.readdirSync(dir).length === 0;
    } catch (err) {
      return err?.code === 'ENOENT';
    }
  };

  /**
   * Every synchronous check of a create (body, rules, duplicate id, overlap, token). Writes nothing.
   * @param {unknown} input
   */
  const prepareCreate = (input) => {
    checkBody(input, CREATE_FIELDS);
    const body = /** @type {Record<string, any>} */ (input);
    const v = validateRepoInput(body, rules); // checkKeyFile: true (default)
    if (!v.ok) throw invalid(v.problems);
    const repo = v.repo;
    if (entries.has(repo.id) || repoStore.get(repo.id)) throw new RepoMutationError(409, `repo "${repo.id}" already exists`);
    if (repo.sourcePath) assertNoOverlap('sourcePath', repo.sourcePath);
    if (repo.workspacePath) assertNoOverlap('workspacePath', repo.workspacePath);
    let token = null;
    if (repo.kind === 'https') {
      if (!given(body.token)) throw new RepoMutationError(400, 'https repos need a token');
      token = checkToken(body.token);
    } else if (given(body.token)) {
      throw new RepoMutationError(400, 'token only applies to https URLs');
    }
    return { repo, token };
  };

  const MODE_MSG = 'mode cannot be changed; delete and recreate the project';

  /** 409 while the project has a non-terminal job (a path change). @param {string} id */
  const assertIdle = (id) => {
    const a = activity(id);
    if (a.queued || a.running) {
      throw new RepoMutationError(409, `project has ${a.queued} queued and ${a.running} running job(s); wait for them to finish before changing the path`);
    }
  };

  /** PATCH of an in-place project: sourcePath (idle and no open request only, re-validated, no overlap), defaultBranch, enabled. @param {RepoEntry} e @param {Record<string, any>} p @param {MutationContext} ctx */
  function updateInPlace(e, p, ctx) {
    const cur = e.config;
    const v = validateRepoInput(
      {
        id: cur.id,
        sourcePath: 'sourcePath' in p ? p.sourcePath : cur.sourcePath,
        defaultBranch: 'defaultBranch' in p ? p.defaultBranch : cur.defaultBranch,
        ...patchedMeta(p, cur),
      },
      rules,
    );
    if (!v.ok) throw invalid(v.problems);
    const next = v.repo;
    const pathChanged = next.sourcePath !== cur.sourcePath;
    if (pathChanged) {
      assertNoOverlap('sourcePath', next.sourcePath, cur.id);
      assertNoOpenRequest(cur.id);
      assertIdle(cur.id);
    }
    const enabled = 'enabled' in p ? p.enabled : cur.enabled;
    /** @type {Record<string, unknown>} */
    const details = {};
    for (const [k, from, to] of /** @type {Array<[string, unknown, unknown]>} */ ([
      ['sourcePath', cur.sourcePath, next.sourcePath],
      ['defaultBranch', cur.defaultBranch, next.defaultBranch],
      ['enabled', cur.enabled, enabled],
      ...metaChanges(cur, next),
    ])) {
      if (from !== to) details[k] = { from, to };
    }
    if (!Object.keys(details).length) return cur;
    repoStore.tx(() => {
      repoStore.updateRepo(cur.id, next);
      if (enabled !== cur.enabled) repoStore.setEnabled(cur.id, enabled);
      audit(ctx, 'repo.update', cur.id, details);
    });
    const ne = swap(cur.id);
    announce(ctx, 'repo.update', cur.id, details);
    return ne.config;
  }

  /**
   * Every synchronous check of a PATCH of a clone project (mode, validation, token, open request, jobs, overlap) except
   * the content of its custom folder. Writes nothing.
   * @param {RepoEntry} e @param {Record<string, any>} p
   */
  function prepareCloneUpdate(e, p) {
    const cur = e.config;
    const { id } = cur;
    const custom = cur.workspacePath != null;
    // The workspace mode is fixed at create: default <-> custom <-> in-place is delete and recreate.
    if (given(p.sourcePath) || (custom ? p.workspacePath === null : given(p.workspacePath))) throw new RepoMutationError(400, MODE_MSG);
    const url = 'url' in p ? p.url : cur.url;
    const urlChanged = url !== cur.url;
    // Switching away from ssh clears the key path unless the patch says otherwise.
    let sshKeyPath = 'sshKeyPath' in p ? p.sshKeyPath : cur.sshKeyPath;
    if (!('sshKeyPath' in p) && urlChanged) {
      const u = validateRepoUrl(url);
      if (u.ok && u.kind !== 'ssh') sshKeyPath = null;
    }
    // The stored path is not re-validated here (an unmounted folder must not block other edits).
    const newPath = custom && p.workspacePath !== undefined && p.workspacePath !== cur.workspacePath ? p.workspacePath : undefined;
    const v = validateRepoInput(
      {
        id, url, defaultBranch: 'defaultBranch' in p ? p.defaultBranch : cur.defaultBranch, sshKeyPath, ...patchedMeta(p, cur),
        ...(newPath === undefined ? {} : { workspacePath: newPath }),
      },
      { ...rules, checkKeyFile: given(p.sshKeyPath) },
    );
    if (!v.ok) throw invalid(v.problems);
    const next = v.repo;
    // e.g. only a trailing slash differs
    const pathChanged = next.workspacePath !== undefined && next.workspacePath !== cur.workspacePath;
    const hadToken = cur.kind === 'https' && repoStore.tokenInfo(id) !== null;
    const dropToken = hadToken && (next.kind !== 'https' || !sameOrigin(next.url, cur.url));
    if (given(p.token) && next.kind !== 'https') throw new RepoMutationError(400, 'token only applies to https URLs');
    const token = given(p.token) ? checkToken(p.token) : null;
    if (urlChanged && next.kind === 'https' && (!hadToken || dropToken) && token === null) {
      throw new RepoMutationError(400, 'token is required: the stored token only works for the old host (or there is none)');
    }
    if (pathChanged) {
      assertNoOverlap('workspacePath', /** @type {string} */ (next.workspacePath), id);
      assertNoOpenRequest(id);
      assertIdle(id);
    }
    if (urlChanged) {
      assertNoOpenRequest(id);
      const a = activity(id);
      if (a.running) throw new RepoMutationError(409, 'repo has a running job; wait for it to finish before changing the URL');
      // A queued resume job continues the paused work in the clone and never syncs: a wipe would destroy it.
      if (a.queuedResume) throw new RepoMutationError(409, 'repo has a queued resume job; wait for it to finish before changing the URL');
    }
    const remoteChanged = urlChanged && normalizeRemote(next.url) !== normalizeRemote(cur.url);
    return { next, token, dropToken, remoteChanged, pathChanged };
  }

  /** Rebuild the entry from the (committed) row. @param {string} id */
  const swap = (id) => {
    const prev = entries.get(id);
    const e = buildEntry(/** @type {import('./repoStore.js').RepoRecord} */ (repoStore.get(id)));
    entries.set(id, e);
    if (prev?.workspaceDir !== e.workspaceDir) dropGitInfo(id);
    return e;
  };

  /** @param {string} id @param {unknown} enabled @param {MutationContext} ctx @returns {RepoConfig} */
  function setEnabled(id, enabled, ctx) {
    const e = mustGet(id);
    if (typeof enabled !== 'boolean') throw new RepoMutationError(400, 'enabled must be true or false');
    if (e.config.enabled === enabled) return e.config;
    const action = enabled ? 'repo.enable' : 'repo.disable';
    const details = { enabled: { from: e.config.enabled, to: enabled } };
    repoStore.tx(() => {
      repoStore.setEnabled(id, enabled);
      audit(ctx, action, id, details);
    });
    const ne = swap(id);
    announce(ctx, action, id, details);
    return ne.config;
  }

  return {
    /** @param {string} id @returns {RepoEntry|undefined} */
    get: (id) => entries.get(id),
    /** @param {string} id */
    has: (id) => entries.has(id),
    ids: () => [...entries.keys()],
    /** @returns {RepoConfig[]} */
    list: () => [...entries.values()].map((e) => e.config),

    /**
     * Content check of the `workspacePath` of a create: a missing or empty folder or a clone of the same remote passes.
     * Async (read-only git), so call it BEFORE create(), which stays synchronous and repeats every other check: a
     * concurrent create is still refused there. Does nothing without a `workspacePath`.
     * @param {unknown} input  the create() input
     * @returns {Promise<void>}
     * @throws {RepoMutationError} the errors of create(), or 400 with the folder's problem
     */
    async checkCreateFolder(input) {
      if (!isObj(input) || !given(/** @type {Record<string, any>} */ (input).workspacePath)) return;
      const { repo } = prepareCreate(input);
      const dir = /** @type {string} */ (repo.workspacePath);
      const result = await inspect(dir, repo.url);
      const problem = folderProblemMessage(result, dir, repo.url);
      if (problem) throw invalid([problem]);
    },

    /**
     * Content check of the folder of a custom-path repo before a PATCH: a new `workspacePath` is checked like on create,
     * against the (possibly new) URL; a URL change to another remote alone checks the stored folder against the new
     * URL. Async (read-only git), so call it BEFORE update() and pass its result on. Does nothing for other repos.
     * A folder that is not a clone of the new URL is left to update(), which decides on missing/empty at write time.
     * @param {string} id @param {unknown} patch  the update() input
     * @returns {Promise<{ matchingFolder?: string }>}  matchingFolder = the stored folder, a clone of the new URL
     * @throws {RepoMutationError} the errors of update(), or 400 with the folder's problem
     */
    async checkUpdateFolder(id, patch) {
      const e = entries.get(id);
      const stored = e?.config.workspacePath;
      if (!e || stored == null || !isObj(patch)) return {};
      const p = /** @type {Record<string, any>} */ (patch);
      if (!('workspacePath' in p) && !('url' in p)) return {};
      checkBody(p, UPDATE_FIELDS);
      const { next, pathChanged, remoteChanged } = prepareCloneUpdate(e, p);
      if (!pathChanged && !remoteChanged) return {};
      const dir = pathChanged ? /** @type {string} */ (next.workspacePath) : stored;
      const result = await inspect(dir, next.url);
      // Another remote or unrelated files in the stored folder: update() refuses with the URL-change message.
      if (!pathChanged && (result.state === 'other-remote' || result.state === 'not-a-clone')) return {};
      const problem = folderProblemMessage(result, dir, next.url);
      if (problem) throw invalid([problem]);
      return !pathChanged && result.state === 'same-remote' ? { matchingFolder: dir } : {};
    },

    /**
     * Add a repo (https needs a token). Does not wipe a leftover <workspaceRoot>/<id> dir: gitSync refuses a
     * clone of another remote with an actionable message.
     * @param {unknown} input  { id, url, defaultBranch?, sshKeyPath?, token?, sourcePath?, workspacePath?, projectType?, description?, statusFile?, jobTimeoutSeconds?, idleTimeoutSeconds?, maxTurns? }
     * @param {MutationContext} ctx
     * @returns {RepoConfig}
     * @throws {RepoMutationError}
     */
    create(input, ctx) {
      const { repo, token } = prepareCreate(input);
      /** @type {Record<string, unknown>} */
      const details = { url: repo.url, kind: repo.kind, defaultBranch: repo.defaultBranch, sshKeyPath: repo.sshKeyPath };
      if (repo.sourcePath) details.source_path = repo.sourcePath;
      if (repo.workspacePath) details.workspace_path = repo.workspacePath;
      for (const k of META_FIELDS) if (repo[k] != null) details[k] = repo[k];
      try {
        repoStore.tx(() => {
          repoStore.insertRepo(repo);
          if (token !== null) details.token = tokenNote(repoStore.setToken(repo.id, token).hint);
          audit(ctx, 'repo.create', repo.id, details);
        });
      } catch (err) {
        throw workspaceTaken(err, repo.workspacePath);
      }
      const e = swap(repo.id);
      announce(ctx, 'repo.create', repo.id, details);
      return e.config;
    },

    /**
     * Partial update. A URL change is refused (409) while the repo has an open input request, a job of it is pulling/running or a resume job is queued; a different remote
     * wipes the default workspace after the commit. A custom folder is never deleted: a different remote is a 400 unless
     * the folder is missing or empty, is `options.matchingFolder`, or the patch moves to a new `workspacePath` (409
     * while a job is queued or running or a request is open). Moving to another https origin (or to https from ssh/local) needs
     * `token` in the same patch because the stored token is bound to the old origin; leaving https drops it.
     * @param {string} id
     * @param {unknown} patch  { url?, defaultBranch?, sshKeyPath?, enabled?, token?, sourcePath?, workspacePath?, projectType?, description?, statusFile?, jobTimeoutSeconds?, idleTimeoutSeconds?, maxTurns? }
     *   (sourcePath only for in-place projects, workspacePath only for custom-path projects; url/sshKeyPath/token/workspacePath
     *   on an in-place project, sourcePath on a clone project, workspacePath on a default-workspace project or
     *   `workspacePath: null` is a 400: mode cannot be changed)
     * @param {MutationContext} ctx
     * @param {{ matchingFolder?: string }} [options]  result of checkUpdateFolder() for the same patch
     * @returns {RepoConfig}
     * @throws {RepoMutationError}
     */
    update(id, patch, ctx, options = {}) {
      const e = mustGet(id);
      checkBody(patch, UPDATE_FIELDS);
      const p = /** @type {Record<string, any>} */ (patch);
      const keys = Object.keys(p);
      if (!keys.length) throw new RepoMutationError(400, 'nothing to update');
      if ('enabled' in p && typeof p.enabled !== 'boolean') throw new RepoMutationError(400, 'enabled must be true or false');
      if (keys.length === 1 && keys[0] === 'enabled') return setEnabled(id, p.enabled, ctx);
      const cur = e.config;
      if (cur.sourcePath != null) {
        if ('url' in p || 'sshKeyPath' in p || 'workspacePath' in p || p.sourcePath === null) throw new RepoMutationError(400, MODE_MSG);
        if ('token' in p) throw new RepoMutationError(400, 'in-place projects have no token');
        return updateInPlace(e, p, ctx);
      }
      const { next, token, dropToken, remoteChanged, pathChanged } = prepareCloneUpdate(e, p);
      const stored = cur.workspacePath;
      if (stored != null && remoteChanged && !pathChanged && options.matchingFolder !== stored && !isMissingOrEmpty(stored)) {
        throw invalid([urlChangeRefusedMessage(stored, next.url)]);
      }
      const enabled = 'enabled' in p ? p.enabled : cur.enabled;
      /** @type {Record<string, unknown>} */
      const details = {};
      for (const [k, from, to] of /** @type {Array<[string, unknown, unknown]>} */ ([
        ['url', cur.url, next.url],
        ['defaultBranch', cur.defaultBranch, next.defaultBranch],
        ['sshKeyPath', cur.sshKeyPath, next.sshKeyPath],
        ['workspacePath', stored, pathChanged ? next.workspacePath : stored],
        ['enabled', cur.enabled, enabled],
        ...metaChanges(cur, next),
      ])) {
        if (from !== to) details[k] = { from, to };
      }
      const wipeWorkspace = stored == null && remoteChanged;
      if (wipeWorkspace) details.workspace = 'wiped';
      if (!Object.keys(details).length && token === null) return cur; // no-op: no write, no audit
      try {
        repoStore.tx(() => {
          repoStore.updateRepo(id, next);
          if (enabled !== cur.enabled) repoStore.setEnabled(id, enabled);
          if (dropToken) {
            repoStore.deleteSecret(id);
            details.token = 'dropped';
          }
          // After updateRepo: the AAD uses the new origin.
          if (token !== null) details.token = tokenNote(repoStore.setToken(id, token).hint);
          audit(ctx, 'repo.update', id, details);
        });
      } catch (err) {
        throw workspaceTaken(err, next.workspacePath);
      }
      if (wipeWorkspace) wipe(e.workspaceDir);
      const ne = swap(id);
      announce(ctx, 'repo.update', id, details);
      return ne.config;
    },

    setEnabled,

    /**
     * Replace the https token (write-only; never returned). The entry is unchanged: GitSync reads the token per sync.
     * @param {string} id @param {unknown} token @param {MutationContext} ctx
     * @throws {RepoMutationError}
     */
    setToken(id, token, ctx) {
      const e = mustGet(id);
      if (e.config.sourcePath != null) throw new RepoMutationError(400, 'in-place projects have no token');
      if (e.config.kind !== 'https') throw new RepoMutationError(400, 'tokens only apply to https repos');
      const t = checkToken(token);
      /** @type {Record<string, unknown>} */
      const details = {};
      repoStore.tx(() => {
        details.token = tokenNote(repoStore.setToken(id, t).hint);
        audit(ctx, 'token.set', id, details);
      });
      announce(ctx, 'token.set', id, details);
    },

    /**
     * Delete a repo and its token. Only a default workspace is deleted; a custom or in-place folder is kept. 409 while it has an open input request or queued/pulling/running jobs. Job history stays.
     * @param {string} id @param {MutationContext} ctx
     * @throws {RepoMutationError}
     */
    remove(id, ctx) {
      const e = mustGet(id);
      assertNoOpenRequest(id);
      const a = activity(id);
      if (a.queued || a.running) {
        throw new RepoMutationError(409, `repo has ${a.queued} queued and ${a.running} running job(s); disable it and wait for them to finish`);
      }
      const inPlace = e.config.sourcePath != null;
      const custom = e.config.workspacePath != null;
      /** @type {Record<string, unknown>} */
      const details = { url: e.config.url, kind: e.config.kind };
      if (inPlace) details.workspace = 'kept (external)';
      if (custom) details.workspace = 'kept (custom path)';
      repoStore.tx(() => {
        repoStore.deleteRepo(id);
        audit(ctx, 'repo.delete', id, details);
      });
      entries.delete(id);
      dropGitInfo(id);
      if (!inPlace && !custom) wipe(e.workspaceDir);
      announce(ctx, 'repo.delete', id, details);
    },

    /** Whether the project's status file exists as a file inside its workspace (a symlink leading out does not count). @param {string} id */
    hasStatusFile(id) {
      const e = entries.get(id);
      if (!e?.config.statusFile) return false;
      try {
        return fs.statSync(resolveStatusFile(e.workspaceDir, e.config.statusFile)).isFile();
      } catch {
        return false;
      }
    },

    /** Cached {branch, head, dirty} of an in-place project, or null (clone, unknown id, not a git repo, not read yet). At most one git read per project per 30 s. */
    gitInfo,
    /** Re-reads git now and replaces the cache entry (the worker calls it after an in-place job ends). Never rejects. */
    refreshGitInfo,

    /** @param {{ repoId?: string|null, limit?: number, before?: number|null }} [q] */
    listAudit: (q) => repoStore.listAudit(q),

    /**
     * Admin view of one repo. Health comes from the newest job that reached "pulling":
     * still pulling -> syncing; went on to running -> ok; failed while pulling -> sync_error.
     * @param {string} id
     * @param {import('./jobStore.js').JobStore} store
     * @param {Pick<import('./worker.js').Worker, 'queueLength'|'stats'>} worker
     * @returns {RepoStatus|null}
     */
    status(id, store, worker) {
      const e = entries.get(id);
      if (!e) return null;
      const jobs = store.list().filter((j) => j.repo_id === id);
      /** @type {Record<string, number>} */
      const counts = Object.fromEntries(Object.values(STATUS).map((s) => [s, 0]));
      for (const j of jobs) counts[j.status] = (counts[j.status] ?? 0) + 1;

      let lastSync = null;
      let health = /** @type {RepoHealth} */ ('never_synced');
      for (let i = jobs.length - 1; i >= 0; i--) {
        const j = jobs[i];
        const idx = j.history.findIndex((h) => h.status === STATUS.PULLING);
        if (idx < 0) continue;
        const pulledAt = j.history[idx].at;
        const after = j.history[idx + 1];
        if (!after) { health = 'syncing'; break; }
        const ok = after.status === STATUS.RUNNING;
        health = ok ? 'ok' : 'sync_error';
        lastSync = {
          at: pulledAt,
          ok,
          branch: j.branch,
          commit: ok ? j.commit : null,
          duration_ms: Date.parse(after.at) - Date.parse(pulledAt),
          error: ok ? null : j.error,
          job_id: j.id,
        };
        break;
      }

      const runningJob = worker.stats().running.find((r) => r.repoId === id);
      const last = jobs.at(-1);
      /** @type {RepoStatus} */
      const status = {
        id,
        url_display: e.config.url,
        default_branch: e.config.defaultBranch,
        project_type: e.config.projectType,
        description: e.config.description,
        status_file: e.config.statusFile,
        job_timeout_seconds: e.config.jobTimeoutSeconds,
        idle_timeout_seconds: e.config.idleTimeoutSeconds,
        max_turns: e.config.maxTurns,
        source_path: e.config.sourcePath,
        workspace_path: e.config.workspacePath,
        in_place: e.config.sourcePath != null,
        workspace_dir: e.workspaceDir,
        cloned: e.config.sourcePath == null && fs.existsSync(path.join(e.workspaceDir, '.git')),
        health,
        last_sync: lastSync,
        counts,
        running_job_id: runningJob?.jobId ?? null,
        running_job_status: runningJob ? (store.get(runningJob.jobId)?.status ?? null) : null,
        queued: worker.queueLength(id),
        last_job: last ? { id: last.id, status: last.status, created_at: last.created_at, finished_at: last.finished_at } : null,
        enabled: e.config.enabled,
        auth: (() => {
          const t = e.config.kind === 'https' ? repoStore.tokenInfo(id) : null;
          return {
            kind: e.config.kind,
            token: t ? { set: /** @type {const} */ (true), hint: t.hint, updated_at: t.updatedAt } : null,
            ssh_key_path: e.config.sshKeyPath,
          };
        })(),
      };
      if (e.config.sourcePath != null) {
        status.git = gitInfo(id);
        if (!gitCache.has(id)) status.git_pending = true; // first read still running: not the same as "not a git folder"
      }
      return status;
    },
  };
}

/** @typedef {ReturnType<typeof createRepoRegistry>} RepoRegistry */
