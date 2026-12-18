// src/requestStore.js
// Durable input requests (table input_requests, src/db/migrations.js): one row per job that needs a human, so the open
// question survives restarts and job eviction. At most one open request per project. State changes are optimistic
// (`... WHERE state = 'open'`). Like repoStore, write methods never open a transaction: callers wrap them in tx().

import { tx } from './db.js';
import { clipBytes } from './lib/clip.js';
import { requestOpenedData } from './projectEvents.js';

const MAX_PROMPT_BYTES = 4096;
const BLOCKING_REASONS = Object.freeze(['asked', 'max_turns']);

/** Whether an open request with this reason stops new runs (`asked`, `max_turns`); the others are advisory. */
export const isBlocking = (reason) => BLOCKING_REASONS.includes(reason);

/**
 * @typedef {Object} InputRequest
 * @property {number} id
 * @property {string} code            "#<id>"
 * @property {string} repo_id
 * @property {string} job_id          the job that needs attention
 * @property {string} session_id
 * @property {string} cwd             realpath claude ran in
 * @property {string} prompt          the job's prompt, clipped to 4 kB
 * @property {'asked'|'max_turns'|'timeout'|'failed'} reason
 * @property {boolean} blocking
 * @property {string} question        "" unless reason is `asked`
 * @property {string[]} options
 * @property {string|null} detail         'interrupted' for a job a service restart stopped, 'usage_limit' for a subscription limit stop; null otherwise
 * @property {string|null} resume_after   ISO time a later task resumes the request at; null if none
 * @property {string|null} reminded_at
 * @property {number} reminder_count
 * @property {'open'|'answered'|'abandoned'|'superseded'} state
 * @property {string|null} answered_by    who answered or abandoned it
 * @property {string|null} answer_job_id
 * @property {string} created_at
 * @property {string} updated_at
 */

/** @returns {InputRequest} */
function toRequest(row) {
  let options = [];
  try { options = JSON.parse(row.options); } catch { /* keep [] */ }
  const id = Number(row.id);
  return { ...row, id, code: `#${id}`, blocking: isBlocking(row.reason), options };
}

/**
 * The x-api-key view of a request: a whitelist, so `cwd`, the session id and the prompt never leave the service.
 * @param {InputRequest} r
 */
export function toPublicRequest(r) {
  return {
    id: r.id, code: r.code, job_id: r.job_id, reason: r.reason, detail: r.detail, question: r.question,
    options: r.options, state: r.state, created_at: r.created_at, updated_at: r.updated_at, resume_after: r.resume_after,
  };
}

/**
 * Create the store. Call AFTER migrate(db).
 * @param {Object} opts
 * @param {import('node:sqlite').DatabaseSync} opts.db
 * @param {(entry: { actor: string, action: string, repoId?: string|null, ip?: string|null, details?: object }) => void} [opts.insertAudit]
 *        repoStore.insertAudit (same database); needed by abandonRequest()
 * @param {() => string} [opts.now]
 * @param {((repoId: string, type: 'request.opened'|'request.closed', data: object) => void)|null} [opts.onEvent]
 *        project event hook (task 014); called after each change, errors are swallowed
 */
export function createRequestStore({ db, insertAudit, now = () => new Date().toISOString(), onEvent = null }) {
  const q = {
    supersede: db.prepare("UPDATE input_requests SET state='superseded', updated_at=? WHERE repo_id=? AND state='open'"),
    insert: db.prepare(
      `INSERT INTO input_requests (repo_id,job_id,session_id,cwd,prompt,reason,question,options,detail,resume_after,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ),
    setOptions: db.prepare("UPDATE input_requests SET options=?, updated_at=? WHERE id=? AND state='open'"),
    get: db.prepare('SELECT * FROM input_requests WHERE id = ?'),
    list: db.prepare(
      'SELECT * FROM input_requests WHERE (? IS NULL OR state = ?) AND (? IS NULL OR repo_id = ?) ORDER BY id DESC',
    ),
    openResumable: db.prepare("SELECT * FROM input_requests WHERE state = 'open' AND resume_after IS NOT NULL ORDER BY id"),
    dueReminder: db.prepare(
      `SELECT * FROM input_requests WHERE state='open' AND reminder_count < ? AND COALESCE(reminded_at, created_at) <= ?
         AND (resume_after IS NULL OR resume_after <= ?) ORDER BY id`,
    ),
    markReminded: db.prepare("UPDATE input_requests SET reminded_at=?, reminder_count=reminder_count+1 WHERE id=? AND state='open'"),
    clearResume: db.prepare("UPDATE input_requests SET resume_after=NULL, updated_at=? WHERE id=? AND state='open'"),
    byJob: db.prepare('SELECT * FROM input_requests WHERE job_id = ? ORDER BY id DESC LIMIT 1'),
    openAny: db.prepare("SELECT * FROM input_requests WHERE repo_id = ? AND state = 'open'"),
    pendingResume: db.prepare(
      "SELECT id, answer_job_id FROM input_requests WHERE repo_id = ? AND state = 'answered' AND updated_at >= ? ORDER BY id",
    ),
    abandon: db.prepare("UPDATE input_requests SET state='abandoned', answered_by=?, updated_at=? WHERE id=? AND state='open'"),
    answer: db.prepare(
      "UPDATE input_requests SET state='answered', answered_by=?, answer_job_id=?, updated_at=? WHERE id=? AND state='open'",
    ),
    reanswer: db.prepare(
      "UPDATE input_requests SET answered_by=?, answer_job_id=?, updated_at=? WHERE id=? AND state='answered' AND answer_job_id=?",
    ),
  };
  /** Events raised inside tx() wait here until it commits (a rolled-back write must not be announced). */
  let pending = null;
  const emit = (repoId, type, data) => {
    if (!onEvent) return;
    if (pending) { pending.push([repoId, type, data]); return; }
    try { onEvent(repoId, type, data); } catch { /* an event hook never breaks a store write */ }
  };
  const closed = (id, state) => {
    if (!onEvent) return;
    const row = q.get.get(id);
    if (row) emit(row.repo_id, 'request.closed', { request_id: id, state });
  };
  const list = ({ state = null, repoId = null } = {}) => q.list.all(state, state, repoId, repoId).map(toRequest);
  const openAny = (repoId) => {
    const row = q.openAny.get(repoId);
    return row ? toRequest(row) : null;
  };

  return {
    /**
     * Supersede the project's open request (if any) and insert a new open one. Call inside tx() so both happen
     * together.
     * @param {{ repoId: string, jobId: string, sessionId: string, cwd: string, prompt: string,
     *           reason: InputRequest['reason'], question?: string|null, options?: string[], detail?: string|null, resumeAfter?: string|null }} r
     * @returns {number} the new id (AUTOINCREMENT, never reused)
     */
    insert({ repoId, jobId, sessionId, cwd, prompt, reason, question = null, options = [], detail = null, resumeAfter = null }) {
      const t = now();
      const previous = onEvent ? q.openAny.get(repoId) : null;
      q.supersede.run(t, repoId);
      const res = q.insert.run(
        repoId, jobId, sessionId, cwd, clipBytes(prompt, MAX_PROMPT_BYTES), reason, question ?? '', JSON.stringify(options), detail, resumeAfter, t, t,
      );
      const id = Number(res.lastInsertRowid);
      if (onEvent) {
        if (previous) emit(repoId, 'request.closed', { request_id: Number(previous.id), state: 'superseded' });
        emit(repoId, 'request.opened', requestOpenedData(toRequest(q.get.get(id))));
      }
      return id;
    },
    /** @param {number} id @returns {InputRequest|null} */
    get(id) {
      const row = q.get.get(id);
      return row ? toRequest(row) : null;
    },
    /** The request the job created (the job that "needs attention"), whatever its state; null if it created none. */
    getByJob(jobId) {
      const row = q.byJob.get(jobId);
      return row ? toRequest(row) : null;
    },
    /** Newest first; null filters match everything. */
    list,
    /** @param {{ repoId?: string|null }} [o] */
    listOpen: ({ repoId = null } = {}) => list({ state: 'open', repoId }),
    /** Every open request with a `resume_after` time (task 023 re-arms their timers at startup), oldest first. */
    listOpenResumable: () => q.openResumable.all().map(toRequest),
    /**
     * Open requests that have waited since `cutoffIso` (opened or last reminded) with fewer than `max` reminders, and
     * no usage-limit timer in the future (task 024). Oldest first.
     */
    dueForReminder: (cutoffIso, max, nowIso = now()) => q.dueReminder.all(max, cutoffIso, nowIso).map(toRequest),
    /** Count one reminder; false if the request is no longer open (nothing changed). Call inside tx(). */
    markReminded: (id, at = now()) => Number(q.markReminded.run(at, id).changes) === 1,
    /** Drop the timer time of an open request (the timed resume was refused): it then waits for a person. */
    clearResumeAfter(id) { q.clearResume.run(now(), id); },
    /** The project's open request, whatever its reason. */
    openAny,
    /** The project's open request, only if it is blocking. */
    openBlocking(repoId) {
      const r = openAny(repoId);
      return r?.blocking ? r : null;
    },
    /**
     * Requests of a project answered at or after sinceIso (an inclusive prefilter for the dequeue guard).
     * @returns {{ id: number, answer_job_id: string|null }[]}
     */
    pendingResume(repoId, sinceIso) {
      return q.pendingResume.all(repoId, sinceIso).map((r) => ({ id: Number(r.id), answer_job_id: r.answer_job_id }));
    },
    /** Replace an open request's options. @returns {boolean} false if the request was not open (nothing changed) */
    setOptions(id, options) {
      return Number(q.setOptions.run(JSON.stringify(options), now(), id).changes) === 1;
    },
    /** @returns {boolean} false if the request was not open (nothing changed) */
    abandon(id, actor) {
      const ok = Number(q.abandon.run(actor, now(), id).changes) === 1;
      if (ok) closed(id, 'abandoned');
      return ok;
    },
    /** @returns {boolean} false if the request was not open (nothing changed) */
    markAnswered(id, { actor, answerJobId = null }) {
      const ok = Number(q.answer.run(actor, answerJobId, now(), id).changes) === 1;
      if (ok) closed(id, 'answered');
      return ok;
    },
    /**
     * Point an answered request at a new answer job (a fresh run after the previous one never started claude).
     * @returns {boolean} false if it is no longer answered by previousJobId (nothing changed)
     */
    reanswer(id, { actor, answerJobId, previousJobId }) {
      return Number(q.reanswer.run(actor, answerJobId, now(), id, previousJobId).changes) === 1;
    },
    insertAudit,
    /**
     * @template T
     * @param {() => T} fn
     * @returns {T}
     */
    tx(fn) {
      if (pending) return tx(db, fn); // nested: tx() throws; keep the outer buffer
      pending = [];
      let out;
      let events;
      try {
        out = tx(db, fn);
        events = pending;
      } finally {
        pending = null;
      }
      for (const [repoId, type, data] of events) emit(repoId, type, data); // committed: announce
      return out;
    },
  };
}

/** @typedef {ReturnType<typeof createRequestStore>} RequestStore */

/**
 * Abandon an open request and audit `request.abandon` in one transaction.
 * @param {RequestStore} requests
 * @param {number} id
 * @param {{ actor: string, ip?: string|null, details?: object, log?: { info: Function } }} ctx
 * @returns {boolean} false if the request was not open (nothing changed, nothing audited)
 */
export function abandonRequest(requests, id, { actor, ip = null, details = {}, log = console }) {
  const entry = requests.tx(() => {
    if (!requests.abandon(id, actor)) return null;
    const e = { actor, ip, action: 'request.abandon', repoId: requests.get(id).repo_id, details: { request: id, ...details } };
    requests.insertAudit(e);
    return e;
  });
  if (!entry) return false;
  log.info(`[audit] ${actor}${ip ? ` (${ip})` : ''} ${entry.action} ${entry.repoId} ${JSON.stringify(entry.details)}`);
  return true;
}
