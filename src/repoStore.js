// src/repoStore.js
// Repos and their encrypted tokens in SQLite (tables from src/db/migrations.js), the audit log, plus the startup
// helpers that verify/rotate stored secrets, re-validate stored repos and find env vars holding a stored token. Write methods (insert/update/enable/
// delete repos, set/delete tokens, audit rows) never open a transaction: callers wrap them in store.tx(fn) (tx()
// cannot nest). Never puts token values in error messages or return values
// other than getToken().

import fs from 'node:fs';
import { tx } from './db.js';
import { encryptSecret, decryptSecret, needsRotation, reencryptSecret, originOf, SecretDecryptError } from './secrets.js';
import { validateRepoInput, validateToken, validateWorkspacePath, findOverlaps, isSameOrInside } from './lib/repoValidate.js';

/** Name of the per-repo https token in repo_secrets. */
export const TOKEN = 'token';

/**
 * @typedef {Object} RepoRecord
 * @property {string} id
 * @property {string} url
 * @property {'https'|'ssh'|'local'} kind
 * @property {string} defaultBranch
 * @property {string|null} sshKeyPath
 * @property {string|null} sourcePath  absolute folder of an in-place project; null = clone project
 * @property {string|null} workspacePath  custom clone folder of a clone project; null = <WORKSPACE_ROOT>/<id>
 * @property {'dev'|'deploy'} projectType
 * @property {string|null} description
 * @property {string|null} statusFile  path relative to the project workspace
 * @property {number|null} jobTimeoutSeconds  per-project hard cap; null = global
 * @property {number|null} idleTimeoutSeconds  per-project idle timeout (0 = off); null = global
 * @property {number|null} maxTurns  per-project max turns (0 = no limit); null = global
 * @property {boolean} enabled
 * @property {string} createdAt  ISO timestamp
 * @property {string} updatedAt  ISO timestamp
 */

/**
 * AAD for a repo's token. A non-https URL (e.g. a tampered row) makes decryption fail closed.
 * @param {string} repoId
 * @param {string} url
 */
function aad(repoId, url) {
  try {
    return { repoId, name: TOKEN, origin: originOf(url) };
  } catch {
    throw new SecretDecryptError('malformed', 'repo URL is not https');
  }
}

/** @returns {RepoRecord} */
function toRecord(row) {
  return {
    id: row.id,
    url: row.url,
    kind: row.kind,
    defaultBranch: row.default_branch,
    sshKeyPath: row.ssh_key_path ?? null,
    sourcePath: row.source_path ?? null,
    workspacePath: row.workspace_path ?? null,
    projectType: row.project_type,
    description: row.description ?? null,
    statusFile: row.status_file ?? null,
    jobTimeoutSeconds: row.job_timeout_seconds ?? null,
    idleTimeoutSeconds: row.idle_timeout_seconds ?? null,
    maxTurns: row.max_turns ?? null,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Create the store. Call AFTER migrate(db).
 * @param {{ db: import('node:sqlite').DatabaseSync, keyRing: import('./secrets.js').KeyRing, now?: () => string }} opts
 */
export function createRepoStore({ db, keyRing, now = () => new Date().toISOString() }) {
  const q = {
    count: db.prepare('SELECT COUNT(*) AS n FROM repos'),
    list: db.prepare('SELECT * FROM repos ORDER BY rowid'),
    get: db.prepare('SELECT * FROM repos WHERE id = ?'),
    insertRepo: db.prepare(
      `INSERT INTO repos (id,url,kind,default_branch,ssh_key_path,source_path,workspace_path,project_type,description,status_file,job_timeout_seconds,idle_timeout_seconds,max_turns,enabled,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)`,
    ),
    secret: db.prepare('SELECT s.*, r.url FROM repo_secrets s JOIN repos r ON r.id = s.repo_id WHERE s.repo_id = ? AND s.name = ?'),
    upsertSecret: db.prepare(
      `INSERT INTO repo_secrets (repo_id,name,alg,key_id,iv,ciphertext,tag,hint,updated_at) VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT(repo_id,name) DO UPDATE SET alg=excluded.alg,key_id=excluded.key_id,iv=excluded.iv,
         ciphertext=excluded.ciphertext,tag=excluded.tag,hint=excluded.hint,updated_at=excluded.updated_at`,
    ),
    allSecrets: db.prepare('SELECT s.*, r.url FROM repo_secrets s JOIN repos r ON r.id = s.repo_id ORDER BY r.rowid, s.name'),
    updateCipher: db.prepare('UPDATE repo_secrets SET alg=?, key_id=?, iv=?, ciphertext=?, tag=? WHERE repo_id=? AND name=?'),
    getMeta: db.prepare('SELECT value FROM meta WHERE key = ?'),
    setMeta: db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'),
    insertAudit: db.prepare('INSERT INTO audit_log (at,actor,ip,action,repo_id,details) VALUES (?,?,?,?,?,?)'),
    updateRepo: db.prepare('UPDATE repos SET url=?, kind=?, default_branch=?, ssh_key_path=?, source_path=?, workspace_path=?, project_type=?, description=?, status_file=?, job_timeout_seconds=?, idle_timeout_seconds=?, max_turns=?, updated_at=? WHERE id=?'),
    setEnabled: db.prepare('UPDATE repos SET enabled=?, updated_at=? WHERE id=?'),
    deleteRepo: db.prepare('DELETE FROM repos WHERE id=?'),
    deleteSecret: db.prepare('DELETE FROM repo_secrets WHERE repo_id=? AND name=?'),
    listAudit: db.prepare(
      'SELECT * FROM audit_log WHERE (? IS NULL OR repo_id = ?) AND (? IS NULL OR id < ?) ORDER BY id DESC LIMIT ?',
    ),
  };

  return {
    /** @returns {number} */
    count() {
      return Number(q.count.get().n);
    },
    /** @returns {RepoRecord[]} insertion order */
    list() {
      return q.list.all().map(toRecord);
    },
    /** @param {string} id @returns {RepoRecord|null} */
    get(id) {
      const row = q.get.get(id);
      return row ? toRecord(row) : null;
    },
    /** @param {string} id @returns {{ set: true, hint: string, updatedAt: string } | null} */
    tokenInfo(id) {
      const row = q.secret.get(id, TOKEN);
      return row ? { set: true, hint: row.hint, updatedAt: row.updated_at } : null;
    },
    /**
     * @param {string} id
     * @returns {string|null} null when no token is stored
     * @throws {SecretDecryptError}
     */
    getToken(id) {
      const row = q.secret.get(id, TOKEN);
      if (!row) return null;
      return decryptSecret(keyRing, row, aad(id, row.url));
    },
    /** @param {string} key @returns {string|null} */
    getMeta(key) {
      const row = q.getMeta.get(key);
      return row ? row.value : null;
    },

    /** @param {import('./lib/repoValidate.js').ValidRepo} repo  validated; no transaction opened */
    insertRepo(repo) {
      const t = now();
      q.insertRepo.run(repo.id, repo.url, repo.kind, repo.defaultBranch, repo.sshKeyPath ?? null, repo.sourcePath ?? null,
        repo.workspacePath ?? null, repo.projectType ?? 'dev', repo.description ?? null, repo.statusFile ?? null,
        repo.jobTimeoutSeconds ?? null, repo.idleTimeoutSeconds ?? null, repo.maxTurns ?? null, t, t);
    },
    /**
     * Encrypt and store (or replace) the https token of a repo. No transaction opened.
     * @param {string} id
     * @param {string} token
     * @returns {{ hint: string, updatedAt: string }}
     * @throws {TypeError} invalid token, unknown repo, or non-https repo (message never contains the token)
     */
    setToken(id, token) {
      const v = validateToken(token);
      if (!v.ok) throw new TypeError(v.error);
      const repo = q.get.get(id);
      if (!repo) throw new TypeError(`unknown repo "${id}"`);
      if (repo.kind !== 'https') throw new TypeError(`repo "${id}" is not an https repo; tokens only apply to https URLs`);
      const enc = encryptSecret(keyRing, v.token, { repoId: id, name: TOKEN, origin: originOf(repo.url) });
      const updatedAt = now();
      q.upsertSecret.run(id, TOKEN, enc.alg, enc.key_id, enc.iv, enc.ciphertext, enc.tag, enc.hint, updatedAt);
      return { hint: enc.hint, updatedAt };
    },
    /** @param {string} id @param {import('./lib/repoValidate.js').ValidRepo} repo  validated; no transaction opened */
    updateRepo(id, repo) {
      // A repo object without a `sourcePath` / `workspacePath` / `projectType` / `description` / `statusFile` key keeps the stored value;
      // pass `null` to clear one explicitly.
      const row = q.get.get(id);
      const keep = (key, column) => (key in repo ? (repo[key] ?? null) : (row?.[column] ?? null));
      q.updateRepo.run(repo.url, repo.kind, repo.defaultBranch, repo.sshKeyPath ?? null, keep('sourcePath', 'source_path'),
        keep('workspacePath', 'workspace_path'), keep('projectType', 'project_type'), keep('description', 'description'), keep('statusFile', 'status_file'),
        keep('jobTimeoutSeconds', 'job_timeout_seconds'), keep('idleTimeoutSeconds', 'idle_timeout_seconds'), keep('maxTurns', 'max_turns'), now(), id);
    },
    /** @param {string} id @param {boolean} enabled */
    setEnabled(id, enabled) {
      q.setEnabled.run(enabled ? 1 : 0, now(), id);
    },
    /** Deletes the row; its repo_secrets go by ON DELETE CASCADE. @param {string} id */
    deleteRepo(id) {
      q.deleteRepo.run(id);
    },
    /** @param {string} id @param {string} [name=TOKEN] */
    deleteSecret(id, name = TOKEN) {
      q.deleteSecret.run(id, name);
    },
    /** @param {string} key @param {string} value */
    setMeta(key, value) {
      q.setMeta.run(key, value);
    },
    /** @param {{ actor: string, action: string, repoId?: string|null, ip?: string|null, details?: object }} e  never secrets */
    insertAudit({ actor, action, repoId = null, ip = null, details = {} }) {
      q.insertAudit.run(now(), actor, ip, action, repoId, JSON.stringify(details));
    },
    /**
     * Audit entries, newest first. `before` = audit id cursor (exclusive).
     * @param {{ repoId?: string|null, limit?: number, before?: number|null }} [o]
     * @returns {{ entries: Array<{ id: number, at: string, actor: string, ip: string|null, action: string, repo_id: string|null, details: object }>, next: number|null }}
     */
    listAudit({ repoId = null, limit = 50, before = null } = {}) {
      const rows = q.listAudit.all(repoId, repoId, before, before, limit + 1);
      const page = rows.slice(0, limit).map((r) => {
        let details = {};
        try { details = JSON.parse(r.details); } catch { /* keep {} */ }
        return { id: Number(r.id), at: r.at, actor: r.actor, ip: r.ip ?? null, action: r.action, repo_id: r.repo_id ?? null, details };
      });
      return { entries: page, next: rows.length > limit ? page[page.length - 1].id : null };
    },

    /** @returns {{ repoId: string, name: string, reason: string }[]} every stored secret that cannot be decrypted */
    verifySecrets() {
      const failures = [];
      for (const row of q.allSecrets.all()) {
        try {
          decryptSecret(keyRing, row, aad(row.repo_id, row.url));
        } catch (err) {
          failures.push({ repoId: row.repo_id, name: row.name, reason: err instanceof SecretDecryptError ? err.reason : 'error' });
        }
      }
      return failures;
    },
    /**
     * Re-encrypt every secret not on the current key. Leaves hint and updated_at alone. No transaction opened.
     * @returns {{ count: number, fromKeyIds: string[] }}
     */
    rotateSecrets() {
      let count = 0;
      const from = new Set();
      for (const row of q.allSecrets.all()) {
        if (!needsRotation(keyRing, row)) continue;
        const enc = reencryptSecret(keyRing, row, aad(row.repo_id, row.url));
        q.updateCipher.run(enc.alg, enc.key_id, enc.iv, enc.ciphertext, enc.tag, row.repo_id, row.name);
        from.add(row.key_id);
        count++;
      }
      return { count, fromKeyIds: [...from] };
    },

    /**
     * @template T
     * @param {() => T} fn
     * @returns {T}
     */
    tx(fn) {
      return tx(db, fn);
    },
  };
}

/** @typedef {ReturnType<typeof createRepoStore>} RepoStore */

/** Thrown at startup when stored secrets cannot be decrypted with the configured keys. */
export class SecretCheckError extends Error {
  /** @param {string[]} problems */
  constructor(problems) {
    super(`Stored secrets cannot be decrypted (check MASTER_KEY / MASTER_KEY_PREVIOUS):\n  - ${problems.join('\n  - ')}`);
    this.name = 'SecretCheckError';
    this.problems = problems;
  }
}

/**
 * Startup: every stored secret must decrypt; then re-encrypt the ones on a previous key (one tx, audited).
 * @param {{ store: RepoStore, keyRing: import('./secrets.js').KeyRing, log?: { info: (m: string) => void, warn: (m: string) => void } }} opts
 * @returns {{ rotated: number }}
 * @throws {SecretCheckError}
 */
export function verifyAndRotateSecrets({ store, keyRing, log = { info: console.log, warn: console.warn } }) {
  const failures = store.verifySecrets();
  if (failures.length) {
    throw new SecretCheckError(failures.map((f) =>
      `repo "${f.repoId}": ${f.name} cannot be decrypted with MASTER_KEY/MASTER_KEY_PREVIOUS (${f.reason})`));
  }
  const r = store.tx(() => {
    const res = store.rotateSecrets();
    if (res.count) {
      store.insertAudit({
        actor: 'system', action: 'key.rotate',
        details: { to: keyRing.currentKeyId, from: res.fromKeyIds, count: res.count },
      });
    }
    return res;
  });
  if (r.count) log.info(`Re-encrypted ${r.count} secret(s) to key ${keyRing.currentKeyId}`);
  if (keyRing.keyIds.length > 1) {
    log.warn('WARNING: MASTER_KEY_PREVIOUS is set but no stored secret uses it any more; remove it from .env once you have a backup');
  }
  return { rotated: r.count };
}

/**
 * Startup: overlaps between stored folders where at least one side is a custom workspace path. Each pair once.
 * Compares the stored (normalized at create time) strings; symlinks added later are for the job-time guard (task 003).
 * @param {RepoRecord[]} records
 * @returns {{ problems: string[], ids: Set<string> }}  problems name both repos; ids = every repo in an overlap
 */
function customOverlaps(records) {
  const problems = [];
  /** @type {Set<string>} */
  const ids = new Set();
  /** @type {{ id: string, folder: string, custom: boolean }[]} */
  const seen = [];
  for (const rec of records) {
    const folder = rec.sourcePath ?? rec.workspacePath;
    if (!folder) continue;
    const custom = rec.sourcePath == null;
    for (const other of findOverlaps(folder, seen)) {
      if (!custom && !other.custom) continue; // two in-place rows: not a custom workspace path matter
      problems.push(`repo "${rec.id}": ${custom ? 'workspacePath' : 'sourcePath'} ${folder} overlaps project "${other.id}" (${other.folder})`);
      ids.add(rec.id).add(other.id);
    }
    seen.push({ id: rec.id, folder, custom });
  }
  return { problems, ids };
}

/**
 * True only when nothing is at `p`. A lookup that fails otherwise (e.g. EACCES) does not tell, so it is not "missing".
 * @param {string} p
 */
function isMissing(p) {
  try {
    fs.statSync(p);
    return false;
  } catch (err) {
    return err.code === 'ENOENT' || err.code === 'ENOTDIR';
  }
}

/**
 * Startup: re-validate stored repos against the current rules (ALLOW_LOCAL_REPOS, SSH_KEYS_DIR, and for custom
 * workspace paths the format, deny-list and overlap rules).
 * Custom-path rows get the clone rules too. Existence and writability of a custom folder are not required (they can
 * change at run time): a missing one only logs a line.
 * @param {Pick<RepoStore, 'list'|'tokenInfo'>} store
 * In-place rows (sourcePath != null; never test `kind`, clone-from-local-path rows are also 'local') skip the
 * ALLOW_LOCAL_REPOS rule: their folder must exist (warning) and lie inside existingSourceRoots (fatal).
 * @param {{ allowLocal: boolean, sshKeysDir: string|null, existingSourceRoots?: string[],
 *           pathRules?: import('./lib/repoValidate.js').PathRules|null, log?: { warn: (m: string) => void } }} opts
 *   pathRules = rules of a custom `workspacePath`, from the config; without them a stored custom path is a problem.
 *   log receives the missing-folder lines (printed as they are, without a "WARNING: " prefix).
 * @returns {{ problems: string[], warnings: string[] }}  problems are fatal; warnings only affect that repo's jobs
 */
export function checkStoredRepos(store, { allowLocal, sshKeysDir, existingSourceRoots = [], pathRules = null, log = { warn: console.warn } }) {
  const problems = [];
  const warnings = [];
  const records = store.list();
  const overlaps = customOverlaps(records);
  for (const rec of records) {
    if (rec.sourcePath != null) {
      if (!existingSourceRoots.length) {
        problems.push(`repo "${rec.id}": in-place project but EXISTING_SOURCE_ROOTS is not set (feature off)`);
        continue;
      }
      let real;
      try {
        real = fs.realpathSync(rec.sourcePath);
      } catch (err) {
        warnings.push(`repo "${rec.id}": source folder ${err.code === 'ENOENT' ? 'does not exist' : `is not accessible (${err.code})`}: ${rec.sourcePath} (its jobs will fail)`);
        continue;
      }
      if (!existingSourceRoots.some((r) => isSameOrInside(real, r))) {
        problems.push(`repo "${rec.id}": source folder ${real} is outside EXISTING_SOURCE_ROOTS`);
      }
      continue;
    }
    if (rec.workspacePath != null) {
      const w = pathRules
        ? validateWorkspacePath(rec.workspacePath, pathRules, { checkFs: false })
        : { ok: false, problems: ['workspacePath is not supported here'] };
      if (!w.ok) {
        for (const p of w.problems) problems.push(`repo "${rec.id}": ${p}`);
      } else if (!overlaps.ids.has(rec.id) && isMissing(rec.workspacePath)) {
        log.warn(`[startup] repo ${rec.id}: custom folder ${rec.workspacePath} does not exist; it will be cloned on the next job (in Docker, check the bind mount)`);
      }
    }
    // The path is checked above (without the existence rules of a create), so it is left out here.
    const v = validateRepoInput({ ...rec, workspacePath: null }, { allowLocal, sshKeysDir, checkKeyFile: false });
    if (!v.ok) {
      for (const p of v.problems) problems.push(`repo "${rec.id}": ${p}`);
      continue;
    }
    if (v.repo.kind !== rec.kind) {
      problems.push(`repo "${rec.id}": stored kind does not match its url`);
      continue;
    }
    if (rec.kind === 'ssh' && rec.sshKeyPath && !fs.existsSync(rec.sshKeyPath)) {
      warnings.push(`repo "${rec.id}": sshKeyPath does not exist: ${rec.sshKeyPath} (its jobs will fail)`);
    }
    if (rec.kind === 'https' && !store.tokenInfo(rec.id)) {
      warnings.push(`repo "${rec.id}": no token stored (its jobs will fail to authenticate)`);
    }
  }
  problems.push(...overlaps.problems);
  return { problems, warnings };
}

/**
 * Startup: env vars whose (trimmed) value is a stored repo token, e.g. a custom auth.tokenEnv name left in .env
 * from the repos.json era. Their names are hidden from claude and git. Tokens < 8 chars are not matched (false
 * positives). Never returns or logs values. Call after verifyAndRotateSecrets.
 * @param {Pick<RepoStore, 'list'|'getToken'>} store
 * @param {Record<string, string|undefined>} env
 * @returns {{ name: string, repoId: string }[]} sorted by name
 */
export function findEnvVarsHoldingTokens(store, env) {
  const repoByToken = new Map();
  for (const rec of store.list()) {
    const t = store.getToken(rec.id);
    if (t && t.length >= 8 && !repoByToken.has(t)) repoByToken.set(t, rec.id);
  }
  if (repoByToken.size === 0) return [];
  const out = [];
  for (const [name, v] of Object.entries(env)) {
    const repoId = typeof v === 'string' ? repoByToken.get(v.trim()) : undefined;
    if (repoId) out.push({ name, repoId });
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
