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

export interface MetaValues { projectType?: ProjectType; description?: string; statusFile?: string }

/** The metadata fields that differ from `cur` (omit `cur` for a new project). */
export function metaChanges(v: MetaValues, cur?: Pick<RepoStatus, 'project_type' | 'description' | 'status_file'>): ProjectMeta {
  const out: ProjectMeta = {};
  const type = v.projectType ?? 'dev';
  const description = (v.description ?? '').replace(/\r\n/g, '\n').trim();
  const statusFile = (v.statusFile ?? '').trim();
  if (type !== (cur?.project_type ?? 'dev')) out.projectType = type;
  if (description !== (cur?.description ?? '')) out.description = description;
  if (statusFile !== (cur?.status_file ?? '')) out.statusFile = statusFile;
  return out;
}

/** The PATCH body of the in-place edit form: changed metadata, plus `sourcePath` only when the trimmed path differs. */
export function inPlacePatch(
  repo: Pick<RepoStatus, 'source_path' | 'project_type' | 'description' | 'status_file'>,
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

/** Server problems of a rejected create: those about the custom folder go on its box, the rest in the general alert. */
export function splitProblems(problems: string[]): { path: string[]; other: string[] } {
  const isPath = (p: string) => p.startsWith('workspacePath ');
  return { path: problems.filter(isPath), other: problems.filter((p) => !isPath(p)) };
}
