// src/lib/repoValidate.js
// Validation of one repo definition (id, url, defaultBranch, sshKeyPath, project metadata) and of a repo token. Shared by the
// repos.json importer, the startup check of stored repos and the admin API. Pure apart from fs reads: the ssh key
// file and the folders of sourcePath / workspacePath. Never puts token values in error messages.

import fs from 'node:fs';
import path from 'node:path';
import { isValidBranchName, isValidRepoId, validateRepoUrl, RESERVED_REPO_IDS } from './validate.js';

/** Max accepted token length in characters. */
export const MAX_TOKEN_LENGTH = 1000;
export const PROJECT_TYPES = Object.freeze(['dev', 'deploy']);
export const MAX_DESCRIPTION_LENGTH = 500;
export const MAX_STATUS_FILE_LENGTH = 200;
export const MAX_WORKSPACE_PATH_LENGTH = 1024;
/** Per-project run limits: [field, min, max]. null clears (= use the global value). */
export const RUN_LIMITS = Object.freeze([['jobTimeoutSeconds', 1, 86400], ['idleTimeoutSeconds', 0, 86400], ['maxTurns', 0, 10000]]);

/**
 * Project metadata. Only keys present in the input appear in the result (absent = keep the stored / default value);
 * a null or blank description / statusFile means "none".
 * @param {Record<string, unknown>} r
 * @param {string[]} problems  appended to
 * @returns {Pick<ValidRepo, 'projectType'|'description'|'statusFile'|'jobTimeoutSeconds'|'idleTimeoutSeconds'|'maxTurns'>}
 */
function validateMeta(r, problems) {
  /** @type {Pick<ValidRepo, 'projectType'|'description'|'statusFile'|'jobTimeoutSeconds'|'idleTimeoutSeconds'|'maxTurns'>} */
  const meta = {};
  if (r.projectType !== undefined) {
    if (PROJECT_TYPES.includes(/** @type {string} */ (r.projectType))) meta.projectType = /** @type {'dev'|'deploy'} */ (r.projectType);
    else problems.push(`projectType must be one of ${PROJECT_TYPES.join(', ')}`);
  }
  if (r.description !== undefined) {
    const raw = r.description ?? '';
    const d = typeof raw === 'string' ? raw.replace(/\r\n/g, '\n').trim() : null;
    if (d === null) problems.push('description must be a string');
    else if (d.length > MAX_DESCRIPTION_LENGTH) problems.push(`description must be at most ${MAX_DESCRIPTION_LENGTH} characters`);
    // eslint-disable-next-line no-control-regex
    else if (/[\x00-\x09\x0b-\x1f\x7f]/.test(d)) problems.push('description must not contain control characters other than newlines');
    else meta.description = d || null;
  }
  if (r.statusFile !== undefined) {
    const raw = r.statusFile ?? '';
    const f = typeof raw === 'string' ? raw.trim() : null;
    if (f === null) problems.push('statusFile must be a string');
    // eslint-disable-next-line no-control-regex
    else if (/[\x00-\x1f\x7f]/.test(/** @type {string} */ (raw))) problems.push('statusFile must not contain control characters');
    else if (f.length > MAX_STATUS_FILE_LENGTH) problems.push(`statusFile must be at most ${MAX_STATUS_FILE_LENGTH} characters`);
    else if (path.isAbsolute(f) || f.split(/[\\/]/).includes('..')) problems.push('statusFile must be a relative path inside the project');
    else meta.statusFile = f || null;
  }
  for (const [key, min, max] of RUN_LIMITS) {
    const v = r[key];
    if (v === undefined) continue;
    if (v === null) meta[key] = null;
    else if (!Number.isInteger(v) || /** @type {number} */ (v) < min || /** @type {number} */ (v) > max) problems.push(`${key} must be an integer from ${min} to ${max}, or null`);
    else meta[key] = /** @type {number} */ (v);
  }
  if (meta.jobTimeoutSeconds != null && meta.idleTimeoutSeconds != null && meta.idleTimeoutSeconds > meta.jobTimeoutSeconds) {
    problems.push('idleTimeoutSeconds must not exceed jobTimeoutSeconds');
  }
  return meta;
}

/**
 * True iff `child` is `parent` or lies inside it. Both absolute.
 * @param {string} child
 * @param {string} parent
 * @returns {boolean}
 */
export function isSameOrInside(child, parent) {
  const rel = path.relative(parent, child);
  // A name that only starts with ".." (e.g. "..sub") is a child; only a ".." segment leaves the parent.
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * The overlap rule of project folders (feature custom-workspace-path F4): the entries whose folder equals, contains
 * or is inside `folder`. Entries without a folder (default workspace) never overlap.
 * @template {{ folder: string|null }} T
 * @param {string} folder  absolute
 * @param {T[]} others
 * @returns {T[]} in the order given
 */
export function findOverlaps(folder, others) {
  return others.filter((o) => o.folder && (isSameOrInside(folder, o.folder) || isSameOrInside(o.folder, folder)));
}

/**
 * Rules for a custom workspace path (feature custom-workspace-path F3), built from the config.
 * @typedef {Object} PathRules
 * @property {[string, string][]} protectedPaths  [label, absolute path]: the folder must not equal, contain or be inside it
 * @property {string} homeDir  the folder must not equal or contain it (being inside it is fine)
 * @property {[string, string][]} homeDenied  [label, absolute path]: the folder must not equal or be inside it
 */

/**
 * Realpath of the deepest existing ancestor of `p` joined with the remaining segments (`..` is collapsed first).
 * @param {string} p  absolute
 * @returns {{ path: string, ancestor: string, rest: string[], errorCode: string|null }}  errorCode = a resolve
 *   failure other than "missing" (e.g. EACCES, ELOOP) met on the way up
 */
function resolveDeepest(p) {
  let dir = path.resolve(p);
  /** @type {string[]} */
  const rest = [];
  /** @type {string|null} */
  let errorCode = null;
  for (;;) {
    try {
      const ancestor = fs.realpathSync(dir);
      return { path: path.join(ancestor, ...rest), ancestor, rest, errorCode };
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') errorCode ??= err.code ?? 'error';
      const parent = path.dirname(dir);
      if (parent === dir) return { path: path.join(dir, ...rest), ancestor: dir, rest, errorCode };
      rest.unshift(path.basename(dir));
      dir = parent;
    }
  }
}

/** Existence and writability of a resolved workspace folder. @param {ReturnType<typeof resolveDeepest>} r @returns {string|null} */
function folderProblem({ path: target, ancestor, rest, errorCode }) {
  if (errorCode) return `workspacePath cannot be resolved (${errorCode}): ${target}`;
  const missing = rest.length > 0;
  try {
    if (!fs.statSync(ancestor).isDirectory()) return `workspacePath is not a directory: ${ancestor}`;
    // A dangling symlink looks "missing" to realpath, but a clone would follow it past the rules above.
    if (missing && fs.lstatSync(path.join(ancestor, rest[0]), { throwIfNoEntry: false })?.isSymbolicLink()) {
      return `workspacePath must not go through a broken symlink: ${path.join(ancestor, rest[0])}`;
    }
  } catch (err) {
    return `workspacePath cannot be resolved (${err.code ?? 'error'}): ${target}`;
  }
  try {
    fs.accessSync(ancestor, fs.constants.W_OK);
  } catch {
    return missing
      ? `workspacePath cannot be created: ${ancestor} is not writable by the service user`
      : `workspacePath is not writable by the service user: ${target}`;
  }
  return null;
}

/**
 * Validate a custom workspace path. Collects one problem per broken rule; every problem starts with "workspacePath ".
 * @param {unknown} raw
 * @param {PathRules} rules
 * @param {{ checkFs?: boolean }} [opts]  false = skip the existence and writability rules (startup re-check)
 * @returns {{ ok: true, path: string } | { ok: false, problems: string[] }}  path = normalized
 */
export function validateWorkspacePath(raw, rules, { checkFs = true } = {}) {
  if (typeof raw !== 'string') return { ok: false, problems: ['workspacePath must be a string'] };
  if (raw === '') return { ok: false, problems: ['workspacePath must not be empty'] };
  /** @type {string[]} */
  const problems = [];
  if (raw !== raw.trim()) problems.push('workspacePath must not start or end with whitespace');
  if (!path.isAbsolute(raw.trim())) problems.push('workspacePath must be an absolute path');
  if (raw.length > MAX_WORKSPACE_PATH_LENGTH) problems.push(`workspacePath must be at most ${MAX_WORKSPACE_PATH_LENGTH} characters`);
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(raw)) problems.push('workspacePath must not contain control characters');
  if (problems.length) return { ok: false, problems };

  const resolved = resolveDeepest(raw);
  const target = resolved.path;
  // Each rule path is compared both as configured and with its symlinks resolved.
  const forms = (p) => [path.resolve(p), resolveDeepest(p).path];

  if (target === path.parse(target).root) problems.push('workspacePath must not be /');
  for (const [label, p] of rules.protectedPaths) {
    if (forms(p).some((q) => isSameOrInside(target, q) || isSameOrInside(q, target))) {
      problems.push(`workspacePath must not be, contain or be inside ${label}`);
    }
  }
  if (forms(rules.homeDir).some((q) => isSameOrInside(q, target))) {
    problems.push('workspacePath must not be $HOME or one of its parents');
  }
  for (const [label, p] of rules.homeDenied) {
    if (forms(p).some((q) => isSameOrInside(target, q))) problems.push(`workspacePath must not be or be inside ${label}`);
  }
  if (checkFs) {
    const problem = folderProblem(resolved);
    if (problem) problems.push(problem);
  }
  return problems.length ? { ok: false, problems } : { ok: true, path: target };
}

/**
 * @typedef {Object} ValidRepo
 * @property {string} id
 * @property {string} url
 * @property {'https'|'ssh'|'local'} kind
 * @property {string} defaultBranch
 * @property {string|null} sshKeyPath  absolute (ssh only)
 * @property {string} [sourcePath]  realpath of the folder (in-place projects only; then url === sourcePath, kind 'local')
 * @property {string} [workspacePath]  normalized custom clone folder (only when given)
 * @property {'dev'|'deploy'} [projectType]  only when given
 * @property {string|null} [description]  only when given
 * @property {string|null} [statusFile]  only when given
 * @property {number|null} [jobTimeoutSeconds]  only when given; null = global
 * @property {number|null} [idleTimeoutSeconds]  only when given; null = global
 * @property {number|null} [maxTurns]  only when given; null = global
 */

/**
 * Validate a repo definition. Collects every problem. Extra input fields are ignored.
 * @param {unknown} input  { id, url, defaultBranch?, sshKeyPath?, workspacePath?, projectType?, description?, statusFile? }
 * @param {{ allowLocal?: boolean, sshKeysDir?: string|null, checkKeyFile?: boolean, existingRoots?: string[], workspaceRoot?: string|null, pathRules?: PathRules|null }} [opts]
 *   existingRoots = EXISTING_SOURCE_ROOTS (realpaths); empty = in-place projects are off.
 *   pathRules = rules of a custom `workspacePath`; without them a clone repo's `workspacePath` is a problem.
 * @returns {{ ok: true, repo: ValidRepo } | { ok: false, problems: string[] }}
 */
export function validateRepoInput(input, { allowLocal = false, sshKeysDir = null, checkKeyFile = true, existingRoots = [], workspaceRoot = null, pathRules = null } = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return { ok: false, problems: ['must be an object'] };
  const r = /** @type {Record<string, unknown>} */ (input);
  /** @type {string[]} */
  const problems = [];

  if (!isValidRepoId(r.id)) {
    problems.push(`id must be 1-40 chars of a-z, 0-9 and "-" (not at the ends), and not one of ${RESERVED_REPO_IDS.join(', ')}`);
  }

  const meta = validateMeta(r, problems);

  if (r.sourcePath !== undefined && r.sourcePath !== null) {
    return validateInPlace(r, problems, meta, { existingRoots, workspaceRoot });
  }

  const urlCheck = validateRepoUrl(r.url);
  if (!urlCheck.ok) problems.push(urlCheck.error);
  else if (urlCheck.kind === 'local' && !allowLocal) {
    problems.push('local repos (absolute paths, file://) are disabled; set ALLOW_LOCAL_REPOS=true to allow them');
  }

  const defaultBranch = r.defaultBranch ?? 'main';
  if (!isValidBranchName(defaultBranch)) problems.push('defaultBranch is not a valid branch name');

  /** @type {string|null} */
  let sshKeyPath = null;
  const hasKey = r.sshKeyPath !== undefined && r.sshKeyPath !== null;
  if (hasKey) {
    const raw = r.sshKeyPath;
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (trimmed === '') problems.push('sshKeyPath must be a non-empty string');
    else if (trimmed.includes("'")) problems.push('sshKeyPath must not contain a single quote');
    else if (!path.isAbsolute(trimmed)) problems.push('sshKeyPath must be an absolute path');
    else {
      const resolved = path.resolve(trimmed);
      if (sshKeysDir && !(isSameOrInside(resolved, sshKeysDir) && resolved !== path.resolve(sshKeysDir))) {
        problems.push(`sshKeyPath must be inside SSH_KEYS_DIR (${sshKeysDir})`);
      } else if (checkKeyFile && !fs.existsSync(resolved)) {
        problems.push(`sshKeyPath does not exist: ${resolved}`);
      } else {
        sshKeyPath = resolved;
      }
    }
  }

  /** @type {string|undefined} */
  let workspacePath;
  if (r.workspacePath !== undefined && r.workspacePath !== null) {
    const w = pathRules ? validateWorkspacePath(r.workspacePath, pathRules) : null;
    if (!w) problems.push('workspacePath is not supported here');
    else if (w.ok) workspacePath = w.path;
    else problems.push(...w.problems);
  }

  if (urlCheck.ok) {
    if (urlCheck.kind === 'ssh' && !hasKey) problems.push('ssh repos need their own credential: set sshKeyPath');
    if (urlCheck.kind !== 'ssh' && hasKey) problems.push('sshKeyPath only applies to ssh URLs');
  }

  if (problems.length) return { ok: false, problems };
  return {
    ok: true,
    repo: {
      id: /** @type {string} */ (r.id),
      url: /** @type {string} */ (r.url),
      kind: /** @type {'https'|'ssh'|'local'} */ (urlCheck.ok && urlCheck.kind),
      defaultBranch: /** @type {string} */ (defaultBranch),
      sshKeyPath,
      ...(workspacePath === undefined ? {} : { workspacePath }),
      ...meta,
    },
  };
}

/**
 * In-place branch of validateRepoInput: `sourcePath` names an existing folder that claude works in directly.
 * Checks the realpath (not the typed string) against the roots. Never reaches the ALLOW_LOCAL_REPOS rule.
 * @param {Record<string, unknown>} r
 * @param {string[]} problems  already holds the id and metadata problems, if any
 * @param {ReturnType<typeof validateMeta>} meta
 * @param {{ existingRoots: string[], workspaceRoot: string|null }} rules
 * @returns {{ ok: true, repo: ValidRepo } | { ok: false, problems: string[] }}
 */
function validateInPlace(r, problems, meta, { existingRoots, workspaceRoot }) {
  const defaultBranch = r.defaultBranch ?? 'main';
  if (!isValidBranchName(defaultBranch)) problems.push('defaultBranch is not a valid branch name');
  for (const f of ['url', 'sshKeyPath', 'token', 'workspacePath']) {
    if (r[f] !== undefined && r[f] !== null) problems.push(`${f} cannot be combined with sourcePath`);
  }
  const sp = r.sourcePath;
  /** @type {string|null} */
  let real = null;
  if (!existingRoots.length) {
    problems.push('sourcePath is not available: EXISTING_SOURCE_ROOTS is not set (feature off)');
  } else if (typeof sp !== 'string' || sp === '' || sp !== sp.trim() || !path.isAbsolute(sp)
    // eslint-disable-next-line no-control-regex
    || /[\x00-\x1f\x7f]/.test(sp)) {
    problems.push('sourcePath must be a trimmed absolute path without control characters');
  } else {
    try {
      real = fs.realpathSync(sp);
    } catch (err) {
      problems.push(`sourcePath cannot be resolved (${err?.code ?? 'error'}): ${sp}`);
    }
  }
  if (real !== null) {
    if (!fs.statSync(real).isDirectory()) {
      problems.push(`sourcePath is not a directory: ${real}`);
    } else if (existingRoots.some((root) => root === real)) {
      problems.push(`sourcePath must be inside an EXISTING_SOURCE_ROOTS entry, not the root itself: ${real}`);
    } else if (!existingRoots.some((root) => isSameOrInside(real, root))) {
      problems.push(`sourcePath is outside EXISTING_SOURCE_ROOTS: ${real}`);
    } else if (workspaceRoot && isSameOrInside(real, workspaceRoot)) {
      problems.push(`sourcePath must not be inside WORKSPACE_ROOT: ${real}`);
    } else {
      try {
        fs.accessSync(real, fs.constants.W_OK);
      } catch {
        problems.push(`sourcePath is not writable by the service user: ${real}`);
      }
    }
  }
  if (problems.length || real === null) return { ok: false, problems };
  return {
    ok: true,
    repo: {
      id: /** @type {string} */ (r.id), url: real, kind: 'local', defaultBranch: /** @type {string} */ (defaultBranch), sshKeyPath: null, sourcePath: real, ...meta,
    },
  };
}

/**
 * Validate a repo token. The error never contains the value.
 * @param {unknown} token
 * @returns {{ ok: true, token: string } | { ok: false, error: string }}
 */
export function validateToken(token) {
  if (typeof token !== 'string' || token.length < 1 || token.length > MAX_TOKEN_LENGTH) {
    return { ok: false, error: `token must be 1-${MAX_TOKEN_LENGTH} characters` };
  }
  // eslint-disable-next-line no-control-regex
  if (/[\s\x00-\x1f\x7f]/.test(token)) return { ok: false, error: 'token must not contain whitespace or control characters' };
  return { ok: true, token };
}
