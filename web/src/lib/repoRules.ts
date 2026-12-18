// Client-side mirror of src/lib/validate.js (validateRepoUrl, isValidRepoId), the project metadata rules of
// src/lib/repoValidate.js and the token rule in src/repoRegistry.js update(). Hints only: the server re-validates everything.
import type { ProjectMeta, ProjectType, RepoCreate, RepoKind, RepoPatch, RepoStatus } from '../api/types';

export const REPO_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
export const RESERVED_REPO_IDS = ['admin', 'health', 'repos', 'run-agent'];
/** Whitespace or control characters (validateToken / validateRepoUrl reject them). */
export const TOKEN_BAD = /[\s\x00-\x1f\x7f]/;
export const MAX_TOKEN_LENGTH = 1000;

/** Kind of a git URL as the server classifies it, or null when it would be rejected. */
export function urlKind(url: string): RepoKind | null {
  if (!url || TOKEN_BAD.test(url) || url.startsWith('-')) return null;
  if (/^https:\/\//i.test(url)) return 'https';
  if (/^ssh:\/\//i.test(url)) return 'ssh';
  if (/^file:\/\/\//i.test(url) || url.startsWith('/')) return 'local';
  if (/^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9.-]+:[^/\\][^\\]*$/.test(url) || /^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9.-]+:\/[^\\]+$/.test(url)) return 'ssh';
  return null;
}

/** Absolute POSIX path (client-side hint; the server applies the path rules). */
export const isAbsPath = (p: string) => /^\/[^\x00-\x1f\x7f]*$/.test(p);

/** Where the server clones a repo (`<WORKSPACE_ROOT>/<id>`), for display only. */
export function defaultWorkspacePath(root: string | null | undefined, id: string): string {
  return `${(root ?? 'WORKSPACE_ROOT').replace(/\/$/, '')}/${id.trim() || '<id>'}`;
}

/** Placeholder of the custom folder box. */
export const customPathPlaceholder = (id: string) => `/srv/projects/${id.trim() || 'my-repo'}`;

/** https origin a stored token is bound to (src/secrets.js originOf), or null. */
export function httpsOrigin(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
}

/** True if an https URL embeds user:pass (the server rejects it; catch it before the secret is sent). */
export function hasCredentials(url: string): boolean {
  try {
    const u = new URL(url);
    return Boolean(u.username || u.password);
  } catch {
    return false;
  }
}

/**
 * For PATCH: 'required' when the URL changes to https and the stored token can't follow (none stored, or another
 * origin, or the repo wasn't https); 'optional' (replace) for an unchanged/same-origin https URL; 'none' otherwise.
 */
export function tokenRequirement(cur: Pick<RepoStatus, 'url_display' | 'auth'>, nextUrl: string): 'required' | 'optional' | 'none' {
  if (urlKind(nextUrl) !== 'https') return 'none';
  if (nextUrl === cur.url_display) return 'optional';
  const o = httpsOrigin(nextUrl);
  const keeps = cur.auth.kind === 'https' && cur.auth.token !== null && o !== null && o === httpsOrigin(cur.url_display);
  return keeps ? 'optional' : 'required';
}

/** True when saving this URL deletes the stored token (leaving https, or another https origin). */
export function tokenWillDrop(cur: Pick<RepoStatus, 'url_display' | 'auth'>, nextUrl: string): boolean {
  if (nextUrl === cur.url_display || cur.auth.kind !== 'https' || !cur.auth.token) return false;
  return urlKind(nextUrl) !== 'https' || httpsOrigin(nextUrl) !== httpsOrigin(cur.url_display);
}

/** Text for "N uncommitted changes" / "not a git folder" of an in-place project. */
export const changesText = (n: number) => `${n} uncommitted change${n === 1 ? '' : 's'}`;

export const dirtyText = (git: RepoStatus['git']) =>
  !git ? 'not a git folder' : changesText(git.dirty);

export const tokenHint = (hint: string) => (hint ? `…${hint}` : '(short token)');

export const MAX_DESCRIPTION_LENGTH = 500;
export const MAX_STATUS_FILE_LENGTH = 200;

/** Why the server would reject this description, or null. */
export function descriptionProblem(raw: string): string | null {
  const d = raw.replace(/\r\n/g, '\n').trim();
  if (d.length > MAX_DESCRIPTION_LENGTH) return `At most ${MAX_DESCRIPTION_LENGTH} characters`;
  return /[\x00-\x09\x0b-\x1f\x7f]/.test(d) ? 'No control characters (such as tabs) other than newlines' : null;
}

/** Why the server would reject this status file path, or null. */
export function statusFileProblem(raw: string): string | null {
  if (/[\x00-\x1f\x7f]/.test(raw)) return 'No control characters';
  const f = raw.trim();
  if (f.length > MAX_STATUS_FILE_LENGTH) return `At most ${MAX_STATUS_FILE_LENGTH} characters`;
  return f.startsWith('/') || f.split(/[\\/]/).includes('..') ? 'The status file must be a relative path inside the project' : null;
}

/** [form/API key, RepoStatus key, label, min, max] of the per-project run limits (kept in step with RUN_LIMITS in src/lib/repoValidate.js). */
export const RUN_LIMITS = [
  ['jobTimeoutSeconds', 'job_timeout_seconds', 'Hard cap (seconds)', 1, 86400],
  ['idleTimeoutSeconds', 'idle_timeout_seconds', 'Idle timeout (seconds)', 0, 86400],
  ['maxTurns', 'max_turns', 'Max turns', 0, 10000],
] as const;

/** Why the server would reject this run limit (an empty field is null = global), or null. */
export function runLimitProblem(v: number | null | undefined, min: number, max: number): string | null {
  if (v === null || v === undefined) return null;
  return Number.isInteger(v) && v >= min && v <= max ? null : `Whole number from ${min} to ${max}, or empty for the global value`;
}

type RunLimitCols = Pick<RepoStatus, 'job_timeout_seconds' | 'idle_timeout_seconds' | 'max_turns'>;

export type RunLimitValues = { [K in typeof RUN_LIMITS[number][0]]?: number | null };

/** "Hard cap 7200 s · idle timeout off · no turn limit" of the non-default limits, or null when all use the global value. */
export function runLimitsText(r: Pick<RepoStatus, 'job_timeout_seconds' | 'idle_timeout_seconds' | 'max_turns'>): string | null {
  const parts: string[] = [];
  if (r.job_timeout_seconds !== null && r.job_timeout_seconds !== undefined) parts.push(`hard cap ${r.job_timeout_seconds} s`);
  if (r.idle_timeout_seconds !== null && r.idle_timeout_seconds !== undefined) parts.push(r.idle_timeout_seconds === 0 ? 'idle timeout off' : `idle timeout ${r.idle_timeout_seconds} s`);
  if (r.max_turns !== null && r.max_turns !== undefined) parts.push(r.max_turns === 0 ? 'no turn limit' : `max ${r.max_turns} turns`);
  return parts.length ? parts.join(' · ') : null;
}

export interface MetaValues extends RunLimitValues { projectType?: ProjectType; description?: string; statusFile?: string }

/** The metadata fields that differ from `cur` (omit `cur` for a new project). */
export function metaChanges(v: MetaValues, cur?: Partial<Pick<RepoStatus, 'project_type' | 'description' | 'status_file' | 'job_timeout_seconds' | 'idle_timeout_seconds' | 'max_turns'>>): ProjectMeta {
  const out: ProjectMeta = {};
  const type = v.projectType ?? 'dev';
  const description = (v.description ?? '').replace(/\r\n/g, '\n').trim();
  const statusFile = (v.statusFile ?? '').trim();
  if (type !== (cur?.project_type ?? 'dev')) out.projectType = type;
  if (description !== (cur?.description ?? '')) out.description = description;
  if (statusFile !== (cur?.status_file ?? '')) out.statusFile = statusFile;
  for (const [key, col] of RUN_LIMITS) {
    const next = v[key] ?? null; // an emptied field is null = use the global value
    if (next !== (cur?.[col] ?? null)) out[key] = next;
  }
  return out;
}

/** The PATCH body of the in-place edit form: changed metadata, plus `sourcePath` only when the trimmed path differs. */
export function inPlacePatch(
  repo: Pick<RepoStatus, 'source_path' | 'project_type' | 'description' | 'status_file'> & Partial<RunLimitCols>,
  values: MetaValues & { sourcePath?: string },
): RepoPatch {
  const patch: RepoPatch = metaChanges(values, repo);
  const next = (values.sourcePath ?? '').trim();
  if (next !== (repo.source_path ?? '')) patch.sourcePath = next;
  return patch;
}

export interface CreateValues extends MetaValues {
  id?: string; url?: string; defaultBranch?: string; sshKeyPath?: string; token?: string;
  useDefaultWorkspace?: boolean; workspacePath?: string;
}

/** The POST body of the create form: always a clone; unticked "Use default workspace" adds the custom folder. */
export function createBody(v: CreateValues): RepoCreate {
  const url = (v.url ?? '').trim();
  const kind = urlKind(url);
  const body: RepoCreate = { id: (v.id ?? '').trim(), url, defaultBranch: (v.defaultBranch ?? '').trim() || 'main', ...metaChanges(v) };
  if (v.useDefaultWorkspace === false) body.workspacePath = (v.workspacePath ?? '').trim();
  if (kind === 'ssh') body.sshKeyPath = (v.sshKeyPath ?? '').trim();
  if (kind === 'https') body.token = v.token;
  return body;
}

export interface CloneValues extends MetaValues {
  url?: string; defaultBranch?: string; sshKeyPath?: string; token?: string;
}

/** The PATCH body of the clone fields and metadata, shared by the default-workspace and custom-path edit forms. */
export function clonePatch(
  repo: Pick<RepoStatus, 'url_display' | 'default_branch' | 'auth' | 'project_type' | 'description' | 'status_file'> & Partial<RunLimitCols>,
  values: CloneValues,
): RepoPatch {
  const patch: RepoPatch = {};
  const url = (values.url ?? '').trim();
  const kind = urlKind(url);
  if (url !== repo.url_display) patch.url = url;
  const branch = (values.defaultBranch ?? '').trim();
  if (branch !== repo.default_branch) patch.defaultBranch = branch;
  if (kind === 'ssh') {
    const key = (values.sshKeyPath ?? '').trim();
    if (key !== (repo.auth.ssh_key_path ?? '')) patch.sshKeyPath = key; // only when changed: the server checks the file
  }
  if (kind === 'https' && values.token) patch.token = values.token;
  return Object.assign(patch, metaChanges(values, repo));
}

/** The PATCH body of the custom-path edit form: clonePatch, plus `workspacePath` only when the trimmed path differs. */
export function customPathPatch(
  repo: Parameters<typeof clonePatch>[0] & Pick<RepoStatus, 'workspace_path'>,
  values: CloneValues & { workspacePath?: string },
): RepoPatch {
  const patch = clonePatch(repo, values);
  const next = (values.workspacePath ?? '').trim();
  if (next !== (repo.workspace_path ?? '')) patch.workspacePath = next;
  return patch;
}

export interface WorkspaceLabel {
  kind: 'custom' | 'in-place' | 'default';
  /** The folder itself, as it appears inside `text` and `deleteNote`. */
  path: string;
  text: string;
  tooltip: string;
  /** Body of the delete dialog. */
  deleteNote: string;
  /** Edit form warning about a changed URL; empty for in-place projects, which have no URL. */
  urlChangeNote: string;
}

/** How the dashboard words a repo's folder, by workspace mode. */
export function workspaceLabel(
  repo: Pick<RepoStatus, 'in_place' | 'source_path' | 'workspace_path' | 'workspace_dir'>,
): WorkspaceLabel {
  if (repo.in_place) {
    const path = repo.source_path ?? repo.workspace_dir;
    return {
      kind: 'in-place',
      path,
      text: `In-place: ${path}`,
      tooltip: 'Source folder on the server',
      deleteNote: `This removes the project from the service. The folder ${path} on the server is not touched. Job history is kept.`,
      urlChangeNote: '',
    };
  }
  if (repo.workspace_path) {
    const path = repo.workspace_path;
    return {
      kind: 'custom',
      path,
      text: `Custom folder: ${path}`,
      tooltip: 'Custom workspace folder on the server',
      deleteNote: `This removes the repository and its stored token from the service. The folder ${path} on the server is not touched. Job history is kept.`,
      urlChangeNote: 'The folder is not deleted. To switch to a different remote, run git remote set-url origin <new url> in the folder or enter a new folder path (a missing or empty folder is also accepted).',
    };
  }
  return {
    kind: 'default',
    path: repo.workspace_dir,
    text: repo.workspace_dir,
    tooltip: 'Workspace directory on the server',
    deleteNote: 'This removes the repository, its stored token and its workspace clone on the server. Job history is kept.',
    urlChangeNote: 'If it points to a different remote, the workspace clone is deleted; the next job clones again.',
  };
}

/** Server problems of a rejected create or path change: those about the custom folder go on its box, the rest in the general alert. */
export function splitProblems(problems: string[]): { path: string[]; other: string[] } {
  const isPath = (p: string) => p.startsWith('workspacePath ');
  return { path: problems.filter(isPath), other: problems.filter((p) => !isPath(p)) };
}
