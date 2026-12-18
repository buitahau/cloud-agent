// src/jobStore.js
// In-memory job records + the ONLY code allowed to change a job's status.
// Synchronous API (no awaits) so there are no interleaving issues.

import { randomUUID } from 'node:crypto';
import { LogBuffer } from './lib/logBuffer.js';

/** @typedef {'queued'|'pulling'|'running'|'succeeded'|'failed'|'timeout'|'cancelled'} JobStatus */

export const STATUS = Object.freeze({
  QUEUED: 'queued',
  PULLING: 'pulling',
  RUNNING: 'running',
  SUCCEEDED: 'succeeded',
  FAILED: 'failed',
  TIMEOUT: 'timeout',
  CANCELLED: 'cancelled',
});

/** Terminal statuses: no transitions out of these. */
export const TERMINAL_STATUSES = Object.freeze(new Set(['succeeded', 'failed', 'timeout', 'cancelled']));

/**
 * Allowed transitions (spec §6). queued->failed exists for jobs that can't start
 * (e.g. service shutting down / unexpected worker error before pulling).
 * @type {Readonly<Record<JobStatus, readonly JobStatus[]>>}
 */
export const TRANSITIONS = Object.freeze({
  queued: Object.freeze(['pulling', 'failed', 'cancelled']),
  pulling: Object.freeze(['running', 'failed', 'cancelled']),
  running: Object.freeze(['succeeded', 'failed', 'timeout', 'cancelled']),
  succeeded: Object.freeze([]),
  failed: Object.freeze([]),
  timeout: Object.freeze([]),
  cancelled: Object.freeze([]),
});

/**
 * Claude run metadata parsed from `--output-format json` (null until the claude step finishes,
 * and stays null if claude reported nothing; with only an `init` event, every field but session_id is null).
 * @typedef {Object} ClaudeMeta
 * @property {string|null}  session_id
 * @property {number|null}  total_cost_usd
 * @property {number|null}  num_turns
 * @property {number|null}  duration_ms
 * @property {string|null}  subtype       e.g. "success", "error_max_turns", "error_during_execution"
 * @property {boolean|null} is_error
 * @property {{ resets_at: string|null }} [usage_limit]  set when the run stopped at the subscription usage limit (task 023); resets_at ISO or null
 */

/**
 * One live event of a job (SSE payload). `seq` is monotonic per job, starting at 1.
 * @typedef {Object} JobEvent
 * @property {number} seq
 * @property {string} type    status | log | init | assistant_text | thinking | tool_use | tool_result | result | ...
 * @property {string} at      ISO-8601
 * @property {object} data
 */

/**
 * Internal job record. Field names match the API contract (spec §5) exactly.
 * @typedef {Object} Job
 * @property {string}          id           "job_" + 32 lowercase hex chars (randomUUID without dashes)
 * @property {string}          repo_id      id of the target repo (a repo in the database)
 * @property {JobStatus}       status
 * @property {string}          prompt
 * @property {string}          branch       effective branch (payload override, else the repo's defaultBranch) — set at creation
 * @property {string|null}     commit       short HEAD sha (git rev-parse --short HEAD) once pulled
 * @property {string}          created_at   ISO-8601 (Date#toISOString)
 * @property {string|null}     started_at   set when entering "pulling"
 * @property {string|null}     finished_at  set when entering a terminal status
 * @property {string|null}     result       Claude's final text (parsed JSON `.result`), whenever available
 * @property {string|null}     error        non-null iff status is "failed", "timeout" or "cancelled" ("Cancelled by <actor>")
 * @property {ClaudeMeta|null} claude       extra (additive) field, not in spec §5 example
 * @property {{ in_place: true, dirty_before: number|null, dirty_after: number|null }|null} workspace  in-place jobs only (porcelain line counts)
 * @property {{ head_after: string|null, dirty_after: number|null }|null} git  clone-project jobs only: short HEAD and porcelain line count after the claude step (task 010)
 * @property {import('./stuckDetector.js').Attention|null} attention  set with the terminal status if a human is needed
 * @property {string|null}     cwd          realpath claude runs in; set with the run's `init` event (task 007), null before
 * @property {{ actor: string, texts: string[] }|null} [pending_message]  a message accepted but not yet handed to a resume
 *           run (task 018); only read here: hydrate turns a leftover one into a resumable request. Present only on records that carry it.
 * @property {{ elapsed_ms: number, turns: number, input_tokens: number, output_tokens: number, last_tool: string|null, silent_ms: number }|null} [progress]
 *           last `progress` snapshot of the run (task 013); kept in memory while running, written with the next persist (status change)
 * @property {'message'|null} [interrupted_for]  set with status "cancelled" when the worker interrupted the run on purpose (task 017) rather
 *           than a user cancelling it: `cancelled_by` stays null. Present only on records that carry it.
 * @property {string|null}     session_id   claude session id, assigned at creation (null only for jobs persisted before it existed)
 * @property {string|null}     resume_of    id of the job whose session this one resumes; null for a new run
 * @property {number|null}     fresh_run_of id of the input request this new run answers; null otherwise
 * @property {string}          chain_id     id of the root job of the run chain (this job's own id for a root run)
 * @property {number}          run_index    position in the chain, 1 for the root; taken from the previous run, not counted
 * @property {string|null}     continued_by id of the next run of the chain; null while none
 * @property {string|null}     continue_reason  why this run continues the previous one ('answer', 'message',
 *           'auto_continue', 'usage_limit', 'resume'); null for a root run
 * @property {boolean}         [long]       task 025: submitted with `long: true` (copied to every run of the chain); present only when true
 * @property {boolean}         [handoff]    internal, not persisted; a run the worker starts itself, so pump() skips it
 * @property {number|null}     request_id   input request this job opened (set with its terminal status). A resume job
 *           starts with the request it answers, and keeps it unless it opens a new one. null if none
 * @property {string|null}     actor        who created the job ("api" for the public API)
 * @property {string|null}     cancelled_by who cancelled the job ("api" or the admin user); set with status "cancelled"
 * @property {number}          [enqueue_seq] internal; creation (= FIFO) order within this process, not persisted
 * @property {LogBuffer}       log          internal; exposed only as logs_tail
 * @property {Array<{status: JobStatus, at: string}>} history  every status entered, in order (admin API only)
 */

/**
 * Public JSON shape for GET /run-agent/:id. Key order as listed.
 * @typedef {Object} PublicJob
 * @property {string} id
 * @property {JobStatus} status
 * @property {string} prompt
 * @property {string} repo_id
 * @property {string} branch
 * @property {string|null} commit
 * @property {string} created_at
 * @property {string|null} started_at
 * @property {string|null} finished_at
 * @property {string|null} result
 * @property {string|null} error
 * @property {string} logs_tail     last N log lines joined by "\n" ("" if none)
 * @property {ClaudeMeta|null} claude
 * @property {{ in_place: true, dirty_before: number|null, dirty_after: number|null }|null} workspace
 * @property {string|null} session_id
 * @property {string|null} resume_of
 * @property {number|null} fresh_run_of
 * @property {string} chain_id
 * @property {number} run_index
 * @property {string|null} continued_by
 * @property {string|null} continue_reason
 * @property {number|null} request_id
 * @property {string|null} actor
 * @property {string|null} cancelled_by
 * @property {import('./stuckDetector.js').Attention|null} attention
 */

/**
 * One run of a chain, as returned in `chain` by the job APIs.
 * @typedef {Object} ChainEntry
 * @property {string} id
 * @property {JobStatus} status
 * @property {number} run_index
 * @property {string|null} continue_reason
 * @property {string|null} started_at
 * @property {string|null} finished_at
 * @property {number|null} num_turns
 * @property {number|null} cost_usd
 */

export class JobNotFoundError extends Error {
  /** @param {string} id */
  constructor(id) { super(`job not found: ${id}`); this.name = 'JobNotFoundError'; this.id = id; }
}

export class IllegalTransitionError extends Error {
  /** @param {string} id @param {JobStatus} from @param {JobStatus} to */
  constructor(id, from, to) {
    super(`illegal transition for ${id}: ${from} -> ${to}`);
    this.name = 'IllegalTransitionError';
    Object.assign(this, { id, from, to });
  }
}

/**
 * @typedef {Object} JobStore
 * @property {(input: { prompt: string, branch: string, repoId?: string, actor?: string|null, sessionId?: string,
 *                      resumeOf?: string|null, requestId?: number|null, freshRunOf?: number|null,
 *                      chainOf?: { id?: string, chain_id: string, run_index: number }|null, continueReason?: string|null,
 *                      handoff?: boolean, long?: boolean }) => Job} create
 *           `chainOf` (the previous run) makes this run its successor: same chain_id, run_index + 1.
 *           New job with status "queued", created_at = now, a fresh session_id (unless sessionId is given, for a
 *           resume), the other nullable fields null, fresh LogBuffer.
 * @property {(id: string) => Job|undefined} get
 * @property {(id: string, to: JobStatus, patch?: Partial<Pick<Job,'commit'|'result'|'error'|'claude'|'workspace'|'attention'|'request_id'|'cancelled_by'>>) => Job} transition
 *           Validates `to` against TRANSITIONS[current] (throw IllegalTransitionError), applies patch,
 *           sets started_at when to === "pulling", finished_at when `to` is terminal. Throws JobNotFoundError.
 *           Also appends a log line "[job] <from> -> <to>".
 * @property {(id: string, patch: Partial<Pick<Job,'commit'|'result'|'error'|'claude'|'workspace'|'attention'|'request_id'|'cancelled_by'>>) => Job} update
 *           Patch non-status fields. Throws if patch contains `status` or any key outside PATCH_KEYS.
 * @property {(id: string, text: string) => void} appendLog
 *           Push text into the job's LogBuffer. Unknown id -> silently ignore (logging must never throw).
 * @property {(id: string, type: string, data?: object) => JobEvent|null} appendEvent
 *           Record a live event (assistant_text, tool_use, ...) in the job's bounded event ring and push it to
 *           subscribers. Unknown id -> null. Never throws. appendLog / transition also emit 'log' / 'status' (+ 'result').
 * @property {(id: string, afterSeq?: number) => { events: JobEvent[], dropped: number }|null} readEvents
 *           Buffered events with seq > afterSeq, plus how many were already evicted from the ring. null if no such job.
 * @property {(id: string) => { events: JobEvent[], nextSeq: number, restored: boolean }|null} readRing
 *           Copy of the in-memory ring and the next seq (task 012). restored: the job was loaded by hydrate() as finished, so its
 *           ring holds one synthetic result whose seq is not the one in the event log. null if no such job.
 * @property {(id: string, prompt: string) => void} amendPrompt
 *           Replace the prompt of a queued or pulling job and persist it (task 018: a message merged into a resume run that has not
 *           reached claude). Throws once the job is running.
 * @property {(prevId: string, nextId: string|null) => void} setContinuedBy
 *           Set the previous run's `continued_by` and persist it (null undoes it). Unknown id -> ignored.
 * @property {(id: string) => Job[]} chain   every known run of the job's chain, in run order ([] for an unknown job)
 * @property {(job: Job) => { chain: ChainEntry[], chain_truncated?: true }} chainView
 *           The `chain` list of the job APIs; `chain_truncated: true` when runs were evicted by retention.
 * @property {(id: string) => string|null} lastEventAt
 *           ISO time of the job's newest event (status changes and log lines included); null if none or no such job. O(1).
 * @property {(id: string, fn: (evt: JobEvent) => void) => (() => void)|null} subscribe
 *           Live events appended after this call. Returns an unsubscribe fn (null if no such job).
 * @property {(job: Job) => PublicJob} toPublic
 * @property {(job: Job) => JobSummary} toSummary   compact row for listings
 * @property {(id: string) => string[]|null} readLog  every buffered log line (up to logCapacity)
 * @property {(q?: { repoId?: string|null, statuses?: string[]|null, limit?: number, before?: string|null }) => { jobs: Job[], next: string|null }} query
 *           Newest first. `before` is a job id cursor (exclusive); `next` is the cursor for the following page.
 * @property {() => Job[]} list    all jobs, creation order
 * @property {(records: object[], hooks?: { interrupt?: (job: Job, was: JobStatus) => boolean, recoverPending?: (job: Job) => void }) => { loaded: number, interrupted: number }} hydrate
 *           Load persisted snapshots (see snapshot()) at startup. Jobs that were not finished become "failed"
 *           ("Service restarted while job was running", whatever its status). Each gets a stream holding only its result event.
 *           With hooks.interrupt (task 007), the unfinished jobs are handed to it after every record is loaded, oldest
 *           first; it ends the job itself (transition to failed) and returns true, or returns false to get the default.
 *           hooks.recoverPending(job) is called for each finished job that still has a pending_message.
 * @property {(job: Job) => object} snapshot   JSON-safe copy for persistence (full log included once finished)
 */

/**
 * Row shape for job listings (admin dashboard, GET /<repo>/run-agent).
 * @typedef {Object} JobSummary
 * @property {string} id
 * @property {string} repo_id
 * @property {JobStatus} status
 * @property {string} branch
 * @property {string|null} commit
 * @property {string} created_at
 * @property {string|null} started_at
 * @property {string|null} finished_at
 * @property {number|null} queue_ms   queued -> pulling
 * @property {number|null} sync_ms    pulling -> running (or -> failed)
 * @property {number|null} run_ms     running -> terminal
 * @property {string} prompt_preview  first 200 chars
 * @property {string|null} error_preview  first 300 chars
 * @property {number|null} cost_usd
 * @property {number|null} num_turns
 * @property {{ in_place: true, dirty_before: number|null, dirty_after: number|null }|null} workspace
 * @property {string|null} session_id
 * @property {string|null} resume_of
 * @property {number|null} fresh_run_of
 * @property {number|null} request_id
 * @property {string|null} actor
 */

/**
 * @param {Object} [opts]
 * @param {() => Date}   [opts.now]           default () => new Date()
 * @param {() => string} [opts.genId]         default () => 'job_' + randomUUID().replace(/-/g, '')
 * @param {number}       [opts.logsTailLines] default 50 — lines returned in logs_tail
 * @param {number}       [opts.logCapacity]   default 500 — lines kept per job
 * @param {number}       [opts.eventCapacity] default 2000 — live events kept per job (for SSE replay)
 * @param {number}       [opts.retentionMax]  default 1000 — finished jobs kept; older finished ones are dropped
 *                                            (queued/running jobs are never dropped)
 * @param {number}       [opts.eventRetentionJobs] default 50 — finished jobs whose full event history is kept;
 *                                            older ones keep only their terminal result event
 * @param {(snapshot: object) => void} [opts.onPersist]  called on create and on every status change
 * @param {(job: Job, from: JobStatus, to: JobStatus) => void} [opts.onTransition]  called after every successful
 *                                            transition; a throwing listener is logged and ignored
 * @param {(id: string, evt: JobEvent) => void} [opts.onEvent]  called for every event emitted for a job (not for the
 *                                            result event hydrate() restores for already finished jobs); a throwing hook is logged and ignored
 * @param {(id: string) => number} [opts.initialSeq]  last seq already persisted for an interrupted job, so hydrate()
 *                                            continues the sequence instead of restarting at 1
 * @param {(id: string) => void} [opts.onEvict]  called when a finished job is dropped by retention
 * @param {{ error: Function }}  [opts.logger] default console
 * @returns {JobStore}
 */
const PATCH_KEYS = Object.freeze(['commit', 'result', 'error', 'claude', 'workspace', 'git', 'attention', 'request_id', 'cancelled_by', 'continued_by', 'cwd', 'pending_message', 'interrupted_for', 'progress']);
/** update() writes the job to the persistence file at once when it changes one of these (what a resume needs). */
const PERSISTED_UPDATE_KEYS = Object.freeze(['cwd', 'claude', 'pending_message']);

export function createJobStore(opts = {}) {
  const now = opts.now ?? (() => new Date());
  const genId = opts.genId ?? (() => 'job_' + randomUUID().replace(/-/g, ''));
  const logsTailLines = opts.logsTailLines ?? 50;
  const logCapacity = opts.logCapacity ?? 500;
  const eventCapacity = opts.eventCapacity ?? 2000;
  const retentionMax = opts.retentionMax ?? 1000;
  const eventRetentionJobs = opts.eventRetentionJobs ?? 50;
  const onPersist = opts.onPersist ?? null;
  const onTransition = opts.onTransition ?? null;
  const onEvent = opts.onEvent ?? null;
  const onEvict = opts.onEvict ?? null;
  const initialSeq = opts.initialSeq ?? null;
  const logger = opts.logger ?? console;
  let lastSeq = 0;
  /** ids of finished jobs, oldest finish first */
  const finishedOrder = [];
  /** @type {Map<string, { events: JobEvent[], nextSeq: number, subs: Set<(e: JobEvent) => void>, restored?: boolean }>} */
  const streams = new Map();

  const emit = (id, type, data = {}, { record = true } = {}) => {
    const st = streams.get(id);
    if (!st) return null;
    /** @type {JobEvent} */
    // wall clock, not the injected now(): job timestamps stay deterministic under test clocks
    const evt = { seq: st.nextSeq++, type, at: new Date().toISOString(), data };
    // progress ticks are live-only: job.progress holds the latest, and they are not activity (silence tracking)
    const transient = type === 'progress';
    if (!transient) {
      st.events.push(evt);
      st.lastEventAt = evt.at;
      if (st.events.length > eventCapacity) st.events.shift();
    }
    if (onEvent && record && !transient) {
      try { onEvent(id, evt); } catch (err) { logger.error(`[jobs] onEvent hook failed for ${id}:`, err); }
    }
    for (const fn of [...st.subs]) {
      try { fn(evt); } catch { /* a bad subscriber must never break the job */ }
    }
    return evt;
  };
  /** @type {Map<string, Job>} */
  const jobs = new Map();

  const mustGet = (id) => {
    const job = jobs.get(id);
    if (!job) throw new JobNotFoundError(id);
    return job;
  };
  const persist = (job) => {
    if (!onPersist) return;
    try { onPersist(snapshot(job)); } catch { /* persistence must never break a job */ }
  };
  const copyAttention = (a) => (a ? { ...a, options: [...(a.options ?? [])] } : null);
  const notify = (job, from, to) => {
    if (!onTransition) return;
    const failed = (err) => logger.error(`[jobs] onTransition listener failed for ${job.id} (${from} -> ${to}):`, err);
    try {
      // an async listener must not end as an unhandled rejection either
      onTransition(job, from, to)?.then?.(undefined, failed);
    } catch (err) {
      failed(err);
    }
  };
  const snapshot = (job) => {
    const terminal = TERMINAL_STATUSES.has(job.status);
  return {
      id: job.id,
      repo_id: job.repo_id,
      status: job.status,
      prompt: job.prompt,
      branch: job.branch,
      commit: job.commit,
      created_at: job.created_at,
      started_at: job.started_at,
      finished_at: job.finished_at,
      result: job.result,
      error: job.error,
      claude: job.claude ? { ...job.claude } : null,
      workspace: job.workspace ? { ...job.workspace } : null,
      git: job.git ? { ...job.git } : null,
      cwd: job.cwd ?? null,
      ...(job.pending_message !== undefined ? { pending_message: job.pending_message } : {}),
      ...(job.interrupted_for ? { interrupted_for: job.interrupted_for } : {}),
      ...(job.long ? { long: true } : {}),
      ...(job.progress ? { progress: { ...job.progress } } : {}),
      session_id: job.session_id,
      resume_of: job.resume_of,
      fresh_run_of: job.fresh_run_of,
      chain_id: job.chain_id,
      run_index: job.run_index,
      continued_by: job.continued_by,
      continue_reason: job.continue_reason,
      request_id: job.request_id,
      actor: job.actor,
      cancelled_by: job.cancelled_by,
      attention: copyAttention(job.attention),
      history: job.history.map((h) => ({ ...h })),
      ...(terminal ? { log: [...job.log.lines] } : {}),
    };
  };
  /** Replace a finished job's event ring with just its terminal result event (keeps SSE replay working). */
  const trimEvents = (id) => {
    const st = streams.get(id);
    if (!st) return;
    const last = st.events.findLast?.((e) => e.type === 'result') ?? [...st.events].reverse().find((e) => e.type === 'result');
    st.events = last ? [last] : [];
  };
  const onFinished = (id) => {
    finishedOrder.push(id);
    if (finishedOrder.length > eventRetentionJobs) {
      const older = finishedOrder[finishedOrder.length - 1 - eventRetentionJobs];
      trimEvents(older);
    }
    while (finishedOrder.length > retentionMax) {
      const old = /** @type {string} */ (finishedOrder.shift());
      jobs.delete(old);
      streams.delete(old);
      if (onEvict) {
        try { onEvict(old); } catch (err) { logger.error(`[jobs] onEvict hook failed for ${old}:`, err); }
      }
    }
  };
  const ms = (a, b) => (a && b ? Date.parse(b) - Date.parse(a) : null);
  const historyAt = (job, status) => job.history.find((h) => h.status === status)?.at ?? null;
  const applyPatch = (job, patch) => {
    if (!patch) return;
    for (const key of Object.keys(patch)) {
      if (!PATCH_KEYS.includes(key)) throw new Error(`cannot patch job field "${key}"`);
    }
    for (const key of PATCH_KEYS) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) job[key] = patch[key];
    }
  };

  function chainRuns(id) {
    const job = jobs.get(id);
    if (!job) return [];
    // A run whose parent continues into a different job lost the claim race (its queueing failed): not part of the chain.
    const inChain = (j) => {
      const parent = j.resume_of ? jobs.get(j.resume_of) : undefined;
      return !(parent && parent.continued_by && parent.continued_by !== j.id);
    };
    return [...jobs.values()].filter((j) => j.chain_id === job.chain_id && (j.id === id || inChain(j))).sort((a, b) => a.run_index - b.run_index);
  }

  return {
    create({ prompt, branch, repoId = 'default', actor = null, sessionId = randomUUID(), resumeOf = null, requestId = null, freshRunOf = null, chainOf = null, continueReason = null, handoff = false, long = false }) {
      const id = genId();
      const createdAt = now().toISOString();
      /** @type {Job} */
      const job = {
        id,
        repo_id: repoId,
        status: STATUS.QUEUED,
        prompt,
        branch,
        commit: null,
        created_at: createdAt,
        started_at: null,
        finished_at: null,
        result: null,
        error: null,
        claude: null,
        workspace: null,
        git: null,
        cwd: null,
        session_id: sessionId,
        resume_of: resumeOf,
        fresh_run_of: freshRunOf,
        chain_id: chainOf ? chainOf.chain_id : id,
        run_index: chainOf ? chainOf.run_index + 1 : 1,
        continued_by: null,
        continue_reason: chainOf ? continueReason : null,
        request_id: requestId,
        actor,
        cancelled_by: null,
        attention: null,
        ...(handoff ? { handoff: true } : {}),
        ...(long || chainOf?.long ? { long: true } : {}),
        enqueue_seq: ++lastSeq,
        log: new LogBuffer(logCapacity),
        history: [{ status: STATUS.QUEUED, at: createdAt }],
      };
      jobs.set(id, job);
      streams.set(id, { events: [], nextSeq: 1, subs: new Set() });
      persist(job);
      return job;
    },

    get(id) {
      return jobs.get(id);
    },

    transition(id, to, patch) {
      const job = mustGet(id);
      const from = job.status;
      const allowed = TRANSITIONS[from] ?? [];
      if (!allowed.includes(to)) throw new IllegalTransitionError(id, from, to);
      applyPatch(job, patch);
      job.status = to;
      const at = now().toISOString();
      job.history.push({ status: to, at });
      if (to === STATUS.PULLING) job.started_at = at;
      if (TERMINAL_STATUSES.has(to)) job.finished_at = at;
      job.log.push(`[job] ${from} -> ${to}`);
      emit(id, 'status', { status: to, from });
      if (TERMINAL_STATUSES.has(to)) {
        // Terminal marker: SSE streams close after this event.
        emit(id, 'result', { status: to, result: job.result, error: job.error, claude: job.claude ? { ...job.claude } : null });
        streams.get(id)?.subs.clear();
      }
      persist(job);
      if (TERMINAL_STATUSES.has(to)) onFinished(id);
      notify(job, from, to);
      return job;
    },

    update(id, patch) {
      const job = mustGet(id);
      applyPatch(job, patch ?? {});
      if (patch && PERSISTED_UPDATE_KEYS.some((k) => Object.prototype.hasOwnProperty.call(patch, k))) persist(job);
      return job;
    },

    appendLog(id, text) {
      const job = jobs.get(id);
      if (!job) return;
      try { job.log.push(text); } catch { /* logging must never throw */ }
      try { emit(id, 'log', { line: String(text) }); } catch { /* ditto */ }
    },

    appendEvent(id, type, data) {
      try { return emit(id, type, data ?? {}); } catch { return null; }
    },

    readEvents(id, afterSeq = 0) {
      const st = streams.get(id);
      if (!st) return null;
      const after = Number.isFinite(afterSeq) && afterSeq > 0 ? Math.floor(afterSeq) : 0;
      const firstSeq = st.events.length ? st.events[0].seq : st.nextSeq;
      return {
        events: st.events.filter((e) => e.seq > after),
        dropped: Math.max(0, firstSeq - after - 1),
      };
    },

    readRing(id) {
      const st = streams.get(id);
      if (!st) return null;
      return { events: [...st.events], nextSeq: st.nextSeq, restored: st.restored === true };
    },

    amendPrompt(id, prompt) {
      const job = mustGet(id);
      if (job.status !== STATUS.QUEUED && job.status !== STATUS.PULLING) throw new Error(`job ${id} has started: its prompt cannot change`);
      job.prompt = prompt;
      persist(job);
    },

    setContinuedBy(prevId, nextId) {
      const job = jobs.get(prevId);
      if (!job) return;
      job.continued_by = nextId;
      persist(job);
    },

    chain: chainRuns,

    chainView(job) {
      const runs = chainRuns(job.id);
      const known = new Set(runs.map((j) => j.id));
      const truncated = runs[0].run_index !== 1 || runs.some((j) => j.continued_by !== null && !known.has(j.continued_by));
      return {
        chain: runs.map((j) => ({
          id: j.id,
          status: j.status,
          run_index: j.run_index,
          continue_reason: j.continue_reason,
          started_at: j.started_at,
          finished_at: j.finished_at,
          num_turns: j.claude?.num_turns ?? null,
          cost_usd: j.claude?.total_cost_usd ?? null,
        })),
        ...(truncated ? { chain_truncated: /** @type {const} */ (true) } : {}),
      };
    },

    lastEventAt(id) {
      return streams.get(id)?.lastEventAt ?? null;
    },

    subscribe(id, fn) {
      const st = streams.get(id);
      if (!st) return null;
      st.subs.add(fn);
      return () => { st.subs.delete(fn); };
    },

    toPublic(job) {
      return {
        id: job.id,
        status: job.status,
        prompt: job.prompt,
        repo_id: job.repo_id,
        branch: job.branch,
        commit: job.commit,
        created_at: job.created_at,
        started_at: job.started_at,
        finished_at: job.finished_at,
        result: job.result,
        error: job.error,
        logs_tail: job.log.tail(logsTailLines),
        claude: job.claude ? { ...job.claude } : null,
        workspace: job.workspace ? { ...job.workspace } : null,
        git: job.git ? { ...job.git } : null,
        session_id: job.session_id,
        resume_of: job.resume_of,
        fresh_run_of: job.fresh_run_of,
        chain_id: job.chain_id,
        run_index: job.run_index,
        continued_by: job.continued_by,
        continue_reason: job.continue_reason,
        request_id: job.request_id,
        actor: job.actor,
        cancelled_by: job.cancelled_by,
        ...(job.interrupted_for ? { interrupted_for: job.interrupted_for } : {}),
        ...(job.long ? { long: true } : {}),
        progress: job.progress ? { ...job.progress } : null,
        attention: copyAttention(job.attention),
      };
    },

    toSummary(job) {
      const pulling = historyAt(job, STATUS.PULLING);
      const running = historyAt(job, STATUS.RUNNING);
      const syncEnd = running ?? (pulling && !running ? job.finished_at : null);
      return {
        id: job.id,
        repo_id: job.repo_id,
        status: job.status,
        branch: job.branch,
        commit: job.commit,
        created_at: job.created_at,
        started_at: job.started_at,
        finished_at: job.finished_at,
        queue_ms: ms(job.created_at, pulling),
        sync_ms: ms(pulling, syncEnd),
        run_ms: ms(running, running ? job.finished_at : null),
        prompt_preview: job.prompt.length > 200 ? `${job.prompt.slice(0, 200)}…` : job.prompt,
        error_preview: job.error === null ? null : (job.error.length > 300 ? `${job.error.slice(0, 300)}…` : job.error),
        cost_usd: job.claude?.total_cost_usd ?? null,
        num_turns: job.claude?.num_turns ?? null,
        workspace: job.workspace ? { ...job.workspace } : null,
        git: job.git ? { ...job.git } : null,
        session_id: job.session_id,
        resume_of: job.resume_of,
        fresh_run_of: job.fresh_run_of,
        chain_id: job.chain_id,
        run_index: job.run_index,
        request_id: job.request_id,
        actor: job.actor,
        cancelled_by: job.cancelled_by,
        ...(job.interrupted_for ? { interrupted_for: job.interrupted_for } : {}),
      };
    },

    readLog(id) {
      const job = jobs.get(id);
      return job ? [...job.log.lines] : null;
    },

    query({ repoId = null, statuses = null, limit = 50, before = null } = {}) {
      const all = [...jobs.values()];
      let end = all.length;
      if (before !== null) {
        const i = all.findIndex((j) => j.id === before);
        end = i < 0 ? 0 : i;
      }
      const out = [];
      let i = end - 1;
      for (; i >= 0 && out.length < limit; i--) {
        const j = all[i];
        if (repoId !== null && j.repo_id !== repoId) continue;
        if (statuses !== null && !statuses.includes(j.status)) continue;
        out.push(j);
      }
      // there is a next page iff an older matching job exists
      let more = false;
      for (; i >= 0; i--) {
        const j = all[i];
        if ((repoId === null || j.repo_id === repoId) && (statuses === null || statuses.includes(j.status))) { more = true; break; }
      }
      return { jobs: out, next: more && out.length ? out[out.length - 1].id : null };
    },

    list() {
      return [...jobs.values()];
    },

    snapshot,

    hydrate(records, hooks = {}) {
      let loaded = 0;
      let interrupted = 0;
      /** Unfinished jobs and finished jobs with a leftover pending_message, in created_at order (one pass, so the newest wins). */
      /** @type {Array<{ job: Job, was?: JobStatus, pending?: boolean }>} */
      const work = [];
      const sorted = [...records]
        .filter((r) => r && typeof r.id === 'string' && !jobs.has(r.id) && STATUS[String(r.status).toUpperCase()] === r.status)
        .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
      for (const r of sorted) {
        const log = new LogBuffer(logCapacity);
        for (const line of Array.isArray(r.log) ? r.log : []) log.push(String(line));
        // Snapshots from before run chains have no chain fields: link through resume_of when that job is still known.
        const id0 = r.id;
        const parent = typeof r.resume_of === 'string' ? jobs.get(r.resume_of) : undefined;
        /** @type {Job} */
        const job = {
          id: r.id,
          repo_id: typeof r.repo_id === 'string' ? r.repo_id : 'default',
          status: r.status,
          prompt: String(r.prompt ?? ''),
          branch: String(r.branch ?? ''),
          commit: r.commit ?? null,
          created_at: String(r.created_at),
          started_at: r.started_at ?? null,
          finished_at: r.finished_at ?? null,
          result: r.result ?? null,
          error: r.error ?? null,
          claude: r.claude ?? null,
          workspace: r.workspace ?? null,
          git: r.git ?? null,
          cwd: typeof r.cwd === 'string' ? r.cwd : null,
          ...(r.pending_message != null || 'pending_message' in r ? { pending_message: r.pending_message ?? null } : {}),
          ...(r.interrupted_for ? { interrupted_for: r.interrupted_for } : {}),
          ...(r.long === true ? { long: true } : {}),
          ...(r.progress && typeof r.progress === 'object' ? { progress: { ...r.progress } } : {}),
          session_id: r.session_id ?? null,
          resume_of: r.resume_of ?? null,
          fresh_run_of: r.fresh_run_of ?? null,
          chain_id: id0,
          run_index: 1,
          continued_by: r.continued_by ?? null,
          continue_reason: r.continue_reason ?? null,
          request_id: r.request_id ?? null,
          actor: r.actor ?? null,
          cancelled_by: r.cancelled_by ?? null,
          attention: r.attention ?? null,
          log,
          history: Array.isArray(r.history) ? r.history.map((h) => ({ status: h.status, at: h.at })) : [],
        };
        if (typeof r.chain_id === 'string' && Number.isInteger(r.run_index)) {
          job.chain_id = r.chain_id;
          job.run_index = r.run_index;
        } else if (parent) {
          job.chain_id = parent.chain_id;
          job.run_index = parent.run_index + 1;
          job.continue_reason ??= 'answer'; // the reason is unknown for old snapshots: default to 'answer'
          parent.continued_by ??= job.id;
        }
        jobs.set(job.id, job);
        streams.set(job.id, { events: [], nextSeq: 1, subs: new Set() });
        loaded++;
        if (!TERMINAL_STATUSES.has(job.status)) {
          interrupted++;
          if (initialSeq) {
            try { streams.get(job.id).nextSeq = (Number(initialSeq(job.id)) || 0) + 1; } catch { /* keep 1 */ }
          }
          // With hooks.interrupt the jobs are ended after the whole file is loaded (it needs the chain of each job).
          if (hooks.interrupt) work.push({ job, was: job.status });
          else this.transition(job.id, STATUS.FAILED, { error: 'Service restarted while job was running' }); // same text as the AC3 wording whatever the status; all legal from queued/pulling/running
        } else {
          // record: false, the event log already holds this job's events from before the restart
          streams.get(job.id).restored = true; // its ring holds a synthetic result (seq 1), not the numbered one in the event log
          emit(job.id, 'result', { status: job.status, result: job.result, error: job.error, claude: job.claude ? { ...job.claude } : null }, { record: false });
          onFinished(job.id);
          if (job.pending_message && hooks.recoverPending) work.push({ job, pending: true });
        }
      }
      // Oldest first, so with several jobs of one project the newest request is the one that stays open.
      for (const { job, was, pending } of work) {
        if (pending) {
          try { hooks.recoverPending(job); } catch (err) { logger.error(`[jobs] could not recover the pending message of ${job.id}:`, err); }
          continue;
        }
        let ended = false;
        try { ended = hooks.interrupt(job, was) === true; } catch (err) { logger.error(`[jobs] could not interrupt ${job.id}:`, err); }
        if (!ended && !TERMINAL_STATUSES.has(job.status)) {
          this.transition(job.id, STATUS.FAILED, { error: 'Service restarted while job was running' });
        }
      }
      // restored jobs only need their result event
      for (const id of finishedOrder) trimEvents(id);
      return { loaded, interrupted };
    },
  };
}
