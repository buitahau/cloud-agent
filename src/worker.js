// src/worker.js
// Scheduler: one global FIFO, at most ONE job per repo at a time (each repo has a single working tree), and at most
// maxConcurrent jobs overall. With maxConcurrent = 1 (the default) this is a strict FIFO, one job at a time (T11).

import fs from 'node:fs';
import { STATUS, TERMINAL_STATUSES } from './jobStore.js';
import { detectAttention } from './stuckDetector.js';
import { abandonRequest } from './requestStore.js';
import { waitsForAnswer, createChainRun, ADVISORY_REASONS } from './jobs.js';
import { sweepRunProcesses } from './lib/sweep.js';
import { interruptJob, recoverPendingMessage, messageResumePrompt } from './interrupted.js';
import { userLine } from './claudeRunner.js';
import { createLiveInput, appendMessage, storedPending } from './liveInput.js';
import { MAX_EVENT_TEXT } from './claudeRunner.js';

/** Error of a run the worker interrupted on purpose to deliver a message (task 017); the job ends `cancelled` with it. */
export const INTERRUPT_MESSAGE_ERROR = 'Interrupted to deliver a message';

/**
 * @typedef {Object} Worker
 * @property {(id: string) => void} enqueue
 *           Push id onto the FIFO and schedule a pump (setImmediate). Returns synchronously — POST must not wait.
 * @property {(repoId?: string) => number} queueLength   ids waiting (excludes running ones), optionally for one repo
 * @property {() => string|null} currentJobId           first running job (compat with the single-lane worker)
 * @property {() => string[]} runningJobIds
 * @property {() => WorkerStats} stats
 * @property {() => Promise<void>} onIdle    resolves when queue is empty AND nothing is running (immediately if idle).
 *                                            Used by tests and graceful shutdown.
 * @property {(id: string, actor: string) => ('cancelled'|'pending'|false)} cancel
 *           Cancel one job for `actor`: a queued job leaves the FIFO and is `cancelled` at once; a pulling/running one has
 *           its abort signal fired (process group killed) and becomes `cancelled` when the run has ended and been swept.
 *           A second call while the kill is in progress is a no-op that returns 'pending' (this call started nothing). False: not cancellable
 *           (unknown or already finished).
 * @property {(id: string, opts?: { reason?: 'message' }) => Promise<{ ok: true, raced: boolean, outcome: string|null }|{ ok: false, reason: string }>} interrupt
 *           Internal (task 018 uses it; no route). Stop the running claude of a `running` job whose claude has started (init seen) with
 *           SIGINT to the leader, keeping its session resumable. The run ends `cancelled` with INTERRUPT_MESSAGE_ERROR and
 *           `interrupted_for: 'message'` (no `cancelled_by`, no input request, no audit, no notifier line), after the end-of-run steps
 *           (orphan sweep, workspace info). Resolves once the job has ended: { ok: true, raced: false, outcome: 'cancelled' }; if the run
 *           ended another way first (natural end, a user cancel), that outcome is kept: { ok: true, raced: true, outcome }. Refusals
 *           ({ ok: false, reason }) signal nothing: not running, claude not started, being cancelled, unknown reason. A repeat call while
 *           an interrupt is in progress returns the same promise.
 * @property {(id: string, text: string, actor: string) => ({ ok: true, via: 'interrupt'|'stream', next: Promise<string|null> }|{ ok: false, reason: string })} interject
 *           Internal (jobs.sendToJob uses it). Accept a message for a job (task 018): buffered in memory and written to the job's
 *           `pending_message` (JOBS_FILE) at once; the running claude is interrupted (task 017) and the run ends `cancelled` with
 *           `continued_by` = a chain run (`continue_reason 'message'`, prompt = the messages) that takes over the repo lock without a git
 *           sync or a new slot. A message for a chain run that was handed off but has not reached claude yet is merged into its prompt.
 *           `next` resolves, once the handoff happened, with the resume run's id (null if there is none: the job was cancelled, the
 *           service stopped, ...). Refusals ({ ok: false, reason }) store and signal nothing.
 * @property {() => void} poke   schedule a pump now (e.g. after a repo is disabled, so its queued jobs fail right away)
 * @property {(reason?: string) => Promise<void>} shutdown
 *           Stop accepting work: abort every running job's AbortController (claude/git process group gets killed by
 *           runProcess), wait for them, then end every job it stopped. A job with a session (claude reported init, or a
 *           resume/chain run, also a queued one) ends failed "Service restarted while job was running" with an open
 *           `interrupted` request (task 007); a new job that never reached init ends failed with `reason` (default
 *           'Service shutting down'), queued ones without a request. After shutdown, enqueue() ends the job at once the same way.
 */

/**
 * @typedef {Object} WorkerStats
 * @property {number} maxConcurrent
 * @property {number} queued
 * @property {Array<{ jobId: string, repoId: string }>} running
 */

/**
 * What the worker needs to run a job against one repo.
 * @typedef {Object} RepoRuntime
 * @property {import('./gitSync.js').GitSync} gitSync
 * @property {string} workspaceDir   cwd for claude
 * @property {{ enabled?: boolean }} [config]   registry entries carry it; enabled === false fails the repo's queued
 *           jobs ("repo disabled") when the worker next looks at them. A running job keeps the entry it started with.
 */

/**
 * @typedef {Object} WorkerDeps
 * @property {import('./jobStore.js').JobStore} store
 * @property {import('./claudeRunner.js').ClaudeRunner} claudeRunner   shared by all repos (stateless per run)
 * @property {{ get(id: string): RepoRuntime|undefined }} [repos]     registry (a Map works). Required unless the
 *           single-repo form { gitSync, workspaceDir } is given, which becomes repo "default".
 * @property {import('./gitSync.js').GitSync} [gitSync]
 * @property {string} [workspaceDir]
 * @property {number} [maxConcurrent=1]
 * @property {number} [longJobSlots=maxConcurrent]   LONG_JOB_SLOTS (task 025): a queued long job waits while this many long jobs run
 * @property {number} [longJobAfterSeconds=21600]   LONG_JOB_AFTER_SECONDS (task 025): a chain whose summed run time passes this is long
 * @property {number} [killGraceMs]   SIGTERM to SIGKILL delay of the orphan sweep (tests use small values)
 * @property {import('./requestStore.js').RequestStore} [requests]   records a job that needs attention as an input request,
 *           and guards the workspace while a request waits (see pump())
 * @property {number} [autoContinueOnMaxTurns=0]   AUTO_CONTINUE_ON_MAX_TURNS (task 009): how many times a chain may restart
 *           itself after a turn-limit stop before the blocking `max_turns` request opens. 0 = off.
 * @property {number} [usageLimitRetryMinutes=60]   USAGE_LIMIT_RETRY_MINUTES (task 023): wait when the limit names no reset time
 * @property {number} [usageLimitMaxAutoResumes=0]   USAGE_LIMIT_MAX_AUTO_RESUMES (task 023): timed resumes per chain; 0 = no timer
 * @property {() => number} [now]   clock in ms (tests)
 * @property {{ publish: (repoId: string, type: string, data: object) => void }} [events]   project event bus: `message.delivered`
 * @property {{ add: Function, take: Function, clear: Function }} [liveInput]   message buffer (task 018; tests inject one)
 * @property {{ info: Function, warn: Function, error: Function }} [logger=console]
 */

/**
 * Factory. pump() walks the FIFO and starts every job whose repo is free while running < maxConcurrent; a job whose
 * repo is busy is skipped (it keeps its place), so per-repo order is FIFO and other repos are not blocked behind it.
 * With deps.requests, a non-resume job fails instead of starting while its project waits for an answer, and starting
 * one abandons the project's open advisory request.
 * processJob never throws (see below), but it is wrapped anyway — a bug must never kill the scheduler (T9).
 *
 * @param {WorkerDeps} deps
 * @returns {Worker}
 */
export function createWorker(deps) {
  const logger = deps.logger ?? console;
  const { store } = deps;
  const maxConcurrent = Math.max(1, deps.maxConcurrent ?? 1);
  const longSlots = Math.max(1, deps.longJobSlots ?? maxConcurrent);
  const longAfterMs = (deps.longJobAfterSeconds ?? 21600) * 1000;
  const clock = () => deps.now?.() ?? Date.now();
  const liveInput = deps.liveInput ?? createLiveInput();
  /** @type {Map<string, { pending: import('./liveInput.js').PendingMessage, background: string[] }>} message resume run id -> what its prompt is made of (until it starts claude) */
  const resumeParts = new Map();
  const repos = deps.repos ?? new Map([['default', { gitSync: deps.gitSync, workspaceDir: deps.workspaceDir }]]);
  /** @type {string[]} */
  const queue = [];
  /** @type {Map<string, { repoId: string, abort: AbortController, cancelledBy: string|null, handedOff: boolean, ctl: RunControl }>} jobId -> running entry (insertion = start order) */
  const running = new Map();
  /** @type {Set<string>} */
  const busyRepos = new Set();
  let stopped = false;
  let pumpScheduled = false;
  let shutdownReason = 'Service shutting down';
  /** @type {Array<() => void>} */
  let idleWaiters = [];

  const isIdle = () => !pumpScheduled && queue.length === 0 && running.size === 0;
  const notifyIdle = () => {
    if (!isIdle()) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const w of waiters) w();
  };

  /** Shutdown: a queued job ends like one a restart found unfinished (request included when it has a session). */
  const interruptQueued = (id, reason) => {
    try {
      const job = store.get(id);
      resumeParts.delete(id);
      if (job && job.status === STATUS.QUEUED) interruptJob({ store, requests: deps.requests, logger }, job);
    } catch (err) {
      logger.error(`[worker] could not interrupt job ${id}:`, err);
      failQueued(id, reason);
    }
  };

  const failQueued = (id, reason) => {
    try {
      const job = store.get(id);
      if (job && job.status === STATUS.QUEUED) store.transition(id, STATUS.FAILED, { error: reason });
    } catch (err) {
      logger.error(`[worker] could not fail job ${id}:`, err);
    }
  };

  const schedulePump = () => {
    if (pumpScheduled) return;
    pumpScheduled = true;
    setImmediate(() => {
      pumpScheduled = false;
      try { pump(); } catch (err) { logger.error('[worker] pump failed:', err); }
      notifyIdle();
    });
  };

  /**
   * Why a queued job must not run: running it would reset the workspace that an unanswered request (a), or a resume
   * job queued behind it (b), still needs. A request answered by this very job never refuses it under (b).
   * @returns {string|null}
   */
  function refusal(job) {
    if (!deps.requests || job.resume_of) return null;
    try {
      const open = deps.requests.openBlocking(job.repo_id);
      if (open) return waitsForAnswer(open.id);
      // The time filter is only an inclusive prefilter; FIFO order is decided by enqueue_seq.
      for (const r of deps.requests.pendingResume(job.repo_id, job.created_at)) {
        if (r.answer_job_id === job.id) continue;
        const resume = store.get(r.answer_job_id); // missing = evicted, so finished
        if (!resume || TERMINAL_STATUSES.has(resume.status)) continue;
        if (resume.enqueue_seq > job.enqueue_seq) return waitsForAnswer(r.id);
      }
      return null;
    } catch (err) {
      logger.error(`[worker] could not check input requests for job ${job.id}:`, err);
      // Fail closed: a sync could destroy uncommitted work. The job is failed rather than left queued, because the
      // pump has no retry timer: with nothing else enqueued or finishing, it would stay queued indefinitely.
      return 'could not check the project\'s input requests';
    }
  }

  /** A new run replaces an advisory (failed/timeout) request. Never stops the job from starting. */
  function abandonAdvisory(job) {
    if (!deps.requests || job.resume_of) return;
    try {
      const open = deps.requests.openAny(job.repo_id);
      if (open && !open.blocking) {
        abandonRequest(deps.requests, open.id, { actor: 'system', details: { auto: 'new run' }, log: logger });
      }
    } catch (err) {
      logger.error(`[worker] could not abandon the advisory request before job ${job.id}:`, err);
    }
  }

  /**
   * Task 025: a job is long when it or its chain (the field is copied to every run) was submitted with `long: true`, or when the
   * chain's summed run time (finished runs plus a running run's elapsed time) passes LONG_JOB_AFTER_SECONDS. Being a later
   * run of a chain does not make it long.
   */
  function isLong(job) {
    if (job.long || store.get(job.chain_id)?.long) return true;
    const t = clock();
    let total = 0;
    for (const j of store.chain(job.id)) {
      const from = j.started_at ? Date.parse(j.started_at) : NaN;
      if (!Number.isFinite(from)) continue;
      const to = j.finished_at ? Date.parse(j.finished_at) : t;
      if (to > from) total += to - from;
    }
    return total > longAfterMs;
  }
  const runningLongCount = () => {
    let n = 0;
    for (const id of running.keys()) { const j = store.get(id); if (j && isLong(j)) n++; }
    return n;
  };

  function pump() {
    let longRunning = -1; // computed lazily, only when a queued long job is looked at; bumped as long jobs start
    for (let i = 0; i < queue.length && !stopped;) {
      const id = queue[i];
      const job = store.get(id);
      if (!job || job.status !== STATUS.QUEUED) { // vanished (retention) or already handled: drop it
        queue.splice(i, 1);
        continue;
      }
      // Looked up at pick time, so a queued job uses the repo as it is NOW (it may have been edited, disabled or
      // deleted). Unknown/disabled jobs fail before the busy/capacity skips, so they fail even when every slot is full.
      if (job.handoff) { i++; continue; } // a chain run the worker starts itself (tasks 009, 018)
      const repo = repos.get(job.repo_id);
      if (!repo) { queue.splice(i, 1); failQueued(id, `unknown repo "${job.repo_id}"`); continue; }
      if (repo.config?.enabled === false) { queue.splice(i, 1); failQueued(id, 'repo disabled'); continue; }
      const waiting = refusal(job); // before the skip: a refused job takes no slot and no repo lock
      if (waiting) { queue.splice(i, 1); failQueued(id, waiting); continue; }
      if (running.size >= maxConcurrent || busyRepos.has(job.repo_id)) { i++; continue; }
      // A long job keeps its FIFO place while the long lane is full; later short jobs may pass it (task 025).
      const long = isLong(job);
      if (long) {
        if (longRunning < 0) longRunning = runningLongCount();
        if (longRunning >= longSlots) { i++; continue; }
      }
      queue.splice(i, 1);
      abandonAdvisory(job);
      start(id, job.repo_id, repo);
      if (long && longRunning >= 0) longRunning++;
    }
  }

  /**
   * Start one job. The repo lock is owned per repo, not per job: a run that hands off to its chain run (task 009) keeps
   * it, so only a run that did not hand off frees it.
   */
  function start(id, repoId, repo) {
    const abort = new AbortController();
    /** @type {RunControl} */
    const ctl = newRunControl();
    const entry = { repoId, abort, cancelledBy: /** @type {string|null} */ (null), handedOff: false, ctl };
    running.set(id, entry);
    busyRepos.add(repoId);
    const jobDeps = {
      store, claudeRunner: deps.claudeRunner, requests: deps.requests, logger, gitSync: repo.gitSync, workspaceDir: repo.workspaceDir, repoConfig: repo.config,
      liveInput, resumeParts, interruptRun, killGraceMs: deps.killGraceMs, autoContinueOnMaxTurns: deps.autoContinueOnMaxTurns ?? 0, autoCommitWip: deps.autoCommitWip !== false,
      usageLimitRetryMinutes: deps.usageLimitRetryMinutes ?? 60, usageLimitMaxAutoResumes: deps.usageLimitMaxAutoResumes ?? 0, now: deps.now,
      // A disabled or unknown repo does not auto-continue: it opens the normal max_turns request instead.
      canAutoContinue: () => { const r = repos.get(repoId); return !!r && r.config?.enabled !== false; },
    };
    /** @type {string|undefined} */
    let nextId;
    Promise.resolve()
      .then(async () => { nextId = await processJob(jobDeps, id, abort.signal, () => entry.cancelledBy, ctl); })
      .catch((err) => logger.error(`[worker] unexpected error processing ${id}:`, err))
      .then(() => settleInterrupt(store, id, ctl))
      .then(() => {
        if (!nextId) return;
        // The chain run was created queued with the stopped run's terminal transition. No new slot (this entry is
        // replaced by the next one) and no pump (the dequeue guard and the busy check do not apply).
        if (stopped) {
          interruptQueued(nextId, shutdownReason);
          return;
        }
        entry.handedOff = true;
        running.delete(id);
        start(nextId, repoId, repos.get(repoId) ?? repo); // re-read: the repo may have been edited meanwhile
        if (ctl.messageHandoff) {
          try { deps.events?.publish(repoId, 'message.delivered', { job_id: id, next_job_id: nextId, delivered_via: 'interrupt' }); } catch (err) { logger.error(`[worker] could not publish message.delivered for ${id}:`, err); }
        }
      })
      .then(() => {
        // In-place project: replace the cached git info so the status shows the job's changes. Fire and forget
        // (forced, so a read that started earlier is not reused): a slow git must not hold the slot or delay shutdown.
        if (repo.gitSync?.inPlace && !stopped) {
          Promise.resolve(repos.refreshGitInfo?.(repoId, true)).catch((err) => logger.error(`[worker] git info refresh for ${repoId} failed:`, err));
        }
      })
      .finally(() => {
        resumeParts.delete(id);
        // Whoever waits for the handoff learns its outcome: the resume run's id, or null when none started.
        const delivered = ctl.messageHandoff && nextId && !stopped ? nextId : null;
        for (const resolve of ctl.messageWaiters.splice(0)) resolve(delivered);
        running.delete(id);
        if (!entry.handedOff) busyRepos.delete(repoId);
        if (queue.length && !stopped) schedulePump();
        notifyIdle();
      });
  }

  function interruptRun(id, { reason = 'message' } = {}) {
    const entry = running.get(id);
    const job = store.get(id);
    if (reason !== 'message') return Promise.resolve({ ok: false, reason: `unsupported interrupt reason "${reason}"` });
    if (!entry || !job || job.status !== STATUS.RUNNING) return Promise.resolve({ ok: false, reason: 'job is not running' });
    const { ctl } = entry;
    if (ctl.waiter) return ctl.waiter.promise; // a repeat: the interrupt is already in progress
    if (!ctl.started || !ctl.handle) return Promise.resolve({ ok: false, reason: 'claude has not started yet' });
    if (entry.cancelledBy !== null || entry.abort.signal.aborted) return Promise.resolve({ ok: false, reason: 'job is being cancelled' });
    /** @type {(v: object) => void} */
    let resolve = () => {};
    const promise = new Promise((r) => { resolve = r; });
    ctl.waiter = { promise, resolve };
    ctl.interruptFor = reason;
    // false = the process had already exited: the natural outcome stands and the promise resolves with it.
    ctl.handle.interrupt();
    return promise;
  }

  /** Task 018: accept a message for a job (see the Worker typedef). */
  function interject(id, text, actor) {
    const job = store.get(id);
    if (!job) return { ok: false, reason: 'job not found' };
    const entry = running.get(id);
    if (stopped) return { ok: false, reason: 'service is shutting down' };

    // A chain run the worker is about to start (or has started, but not yet spawned claude): the message joins its prompt.
    if ((job.status === STATUS.QUEUED || job.status === STATUS.PULLING) && job.continue_reason === 'message' && job.handoff) {
      const parts = resumeParts.get(id);
      if (!parts) return { ok: false, reason: 'job has not started yet' };
      appendMessage(parts.pending, actor, text);
      store.amendPrompt(id, messageResumePrompt(parts.pending, parts.background));
      store.appendEvent(id, 'user_message', eventMessage(actor, text));
      return { ok: true, via: 'interrupt', next: Promise.resolve(id) };
    }

    if (!entry || job.status !== STATUS.RUNNING) return { ok: false, reason: 'job is not running' };
    const { ctl } = entry;
    if (entry.cancelledBy !== null || entry.abort.signal.aborted) return { ok: false, reason: 'job is being cancelled' };
    // Stream input mode (task 027): claude's stdin is open, so the message reaches the same run without an interrupt. The
    // handle has no write() in interrupt mode. After the result line stdin is closed and write() says false: the interrupt path below.
    if (!ctl.waiter && typeof ctl.handle?.write === 'function' && ctl.handle.write(userLine(`Message from ${actor}:\n${text}`))) {
      store.appendEvent(id, 'user_message', eventMessage(actor, text));
      try { deps.events?.publish(entry.repoId, 'message.delivered', { job_id: id, next_job_id: null, delivered_via: 'stream' }); } catch (err) { logger.error(`[worker] could not publish message.delivered for ${id}:`, err); }
      return { ok: true, via: 'stream', next: Promise.resolve(null) };
    }
    // Durable before the caller is told "accepted" (AC1b): the same persisted update() as the session id (task 007).
    const buffer = liveInput.add(id, actor, text);
    try {
      store.update(id, { pending_message: storedPending(buffer) });
    } catch (err) {
      liveInput.clear(id);
      logger.error(`[worker] job ${id} could not store its pending message:`, err);
      return { ok: false, reason: 'could not store the message' };
    }
    store.appendEvent(id, 'user_message', eventMessage(actor, text));
    const next = new Promise((resolve) => { ctl.messageWaiters.push(resolve); });
    // One interrupt serves every message that arrives before the run has ended; a message sent after it is buffered too.
    // Claude not started yet (running, but no init event): the interrupt is made once init arrives (see processJob).
    if (!ctl.waiter && ctl.started && ctl.handle) interruptRun(id, { reason: 'message' });
    else if (!ctl.waiter) ctl.interruptOnStart = true;
    return { ok: true, via: 'interrupt', next };
  }

  return {
    enqueue(id) {
      if (stopped) {
        interruptQueued(id, shutdownReason);
        return;
      }
      queue.push(id);
      schedulePump();
    },
    cancel(id, actor) {
      const job = store.get(id);
      if (!job || TERMINAL_STATUSES.has(job.status)) return false;
      const entry = running.get(id);
      if (entry) {
        if (entry.cancelledBy !== null) return 'pending'; // a repeat while the kill is in progress: nothing new started
        entry.cancelledBy = actor; // the first canceller wins; processJob ends the job once the run is killed and swept
        entry.abort.abort();
        return 'cancelled';
      }
      if (job.status !== STATUS.QUEUED) return false;
      resumeParts.delete(id);
      const at = queue.indexOf(id);
      if (at !== -1) queue.splice(at, 1);
      store.transition(id, STATUS.CANCELLED, { error: cancelMessage(actor), cancelled_by: actor });
      notifyIdle();
      return 'cancelled';
    },
    interrupt: interruptRun,
    interject,
    poke() {
      if (!stopped) schedulePump();
    },
    queueLength(repoId) {
      if (repoId === undefined) return queue.length;
      return queue.filter((id) => store.get(id)?.repo_id === repoId).length;
    },
    currentJobId: () => running.keys().next().value ?? null,
    runningJobIds: () => [...running.keys()],
    stats: () => ({
      maxConcurrent,
      longSlots,
      queued: queue.length,
      running: [...running].map(([jobId, r]) => { const j = store.get(jobId); return { jobId, repoId: r.repoId, long: j ? isLong(j) : false }; }),
    }),
    onIdle() {
      if (isIdle()) return Promise.resolve();
      return new Promise((resolve) => idleWaiters.push(resolve));
    },
    async shutdown(reason) {
      stopped = true;
      shutdownReason = reason ?? 'Service shutting down';
      const pending = queue.splice(0, queue.length);
      for (const r of running.values()) r.abort.abort();
      notifyIdle();
      await this.onIdle();
      // After the running jobs ended: with several interrupted jobs in one project, the newest keeps the open request.
      const created = (id) => String(store.get(id)?.created_at ?? '');
      for (const id of [...pending].sort((a, b) => created(a).localeCompare(created(b)))) interruptQueued(id, shutdownReason);
    },
  };
}

/**
 * What the worker keeps about one running claude process (task 017).
 * @typedef {Object} RunControl
 * @property {import('./lib/processRunner.js').RunHandle|null} handle   set when the process is spawned
 * @property {boolean} started        claude reported its init event
 * @property {boolean} interruptOnStart   a message arrived before init: interrupt as soon as claude has started
 * @property {'message'|null} interruptFor   why interrupt() was called
 * @property {boolean} interrupted    the run ended `interrupted` and the job was ended for it
 * @property {{ promise: Promise<object>, resolve: (v: object) => void }|null} waiter   the pending interrupt() call
 * @property {boolean} messageHandoff   the run ended by handing its accepted message(s) to a chain run (task 018)
 * @property {Array<(nextId: string|null) => void>} messageWaiters   interject() calls waiting for that handoff
 */

/** Per-project run limits of a repo config as run() arguments; a missing (null) value is left out so the runner's global one applies.
 * @param {any} config @returns {{timeoutMs?: number, idleTimeoutMs?: number, maxTurns?: number}} */
function runLimitsOf(config) {
  const out = {};
  if (config?.jobTimeoutSeconds != null) out.timeoutMs = config.jobTimeoutSeconds * 1000;
  if (config?.idleTimeoutSeconds != null) out.idleTimeoutMs = config.idleTimeoutSeconds * 1000;
  if (config?.maxTurns != null) out.maxTurns = config.maxTurns;
  return out;
}

/** @returns {RunControl} */
function newRunControl() {
  return { handle: null, started: false, interruptOnStart: false, interruptFor: null, interrupted: false, waiter: null, messageHandoff: false, messageWaiters: [] };
}

/** The `user_message` event of a message a person sent (task 018 AC5): text clipped like other event text. */
function eventMessage(actor, text) {
  const clipped = text.length > MAX_EVENT_TEXT;
  return { actor, text: clipped ? text.slice(0, MAX_EVENT_TEXT) : text, truncated: clipped };
}

/** Resolves a pending interrupt() once the job has ended: the interrupt took effect, or another outcome got there first. */
function settleInterrupt(store, id, ctl) {
  if (!ctl.waiter) return;
  const outcome = store.get(id)?.status ?? null;
  ctl.waiter.resolve(ctl.interrupted ? { ok: true, raced: false, outcome } : { ok: true, raced: true, outcome });
}

/**
 * Run ONE job end-to-end. Never throws. Exported for unit tests.
 *
 *  1. store.transition(id, 'pulling')
 *  2. try { { commit } = await gitSync.sync(job.branch, line => store.appendLog(id, line), signal) }
 *     catch (e) { store.transition(id, 'failed', { error: e.message }); return }
 *     store.update(id, { commit })
 *     (if aborted during pulling -> 'failed' with error 'Service shutting down')
 *  A resume job (job.resume_of) skips step 2: no sync and no git write, it only logs "resume: workspace left as-is" and
 *  runs the folder check: gitSync.checkFolder() for an in-place project, gitSync.checkWorkspace() for a custom
 *  workspace path (path guard, then read-only git: rev-parse and config --get-all). A failure ends the job 'failed' in
 *  'pulling'. Its commit stays null.
 *  3. store.transition(id, 'running')
 *  4. out = await claudeRunner.run({ sessionId: job.session_id (resumeSessionId instead when job.resume_of is set),
 *                                   prompt: job.prompt, cwd: (sync's cwd, i.e. the realpath, for in-place) ?? workspaceDir, log: line => store.appendLog(id, line),
 *                                   onEvent: (type, data) => store.appendEvent(id, type, data), signal })
 *     A session id reported by claude that differs from job.session_id is logged (job log + logger.warn).
 *  5. store.transition(id, out.outcome, { result: out.result, error: out.error, claude: out.meta,
 *                                         attention: detectAttention(out), request_id? })
 *     With attention and deps.requests, an open input request is inserted first (superseding the project's older open
 *     one, in one tx), synchronously with the transition, so it exists before the repo lock is released.
 *     Failures before claude starts (steps 1-3) leave attention null.
 *  Any unexpected exception anywhere: if job not terminal -> transition to 'failed' with
 *  error `Internal error: ${e.message}`; log stack via logger.error.
 *
 * @param {WorkerDeps} deps
 * @param {string} id
 * @param {AbortSignal} [signal]
 * @param {() => string|null} [cancelledBy]   who cancelled the job, once someone has. A cancelled run always ends
 *        `cancelled` (also during shutdown), and never creates an input request.
 * @param {RunControl} [ctl]   filled in while the run goes (process handle, claude started) and read by worker.interrupt (task 017)
 * @returns {Promise<string|undefined>}   the id of the chain run the worker must start next (auto-continue, task 009), if any
 */
export async function processJob(deps, id, signal, cancelledBy = () => null, ctl = newRunControl()) {
  const { store, gitSync, claudeRunner, workspaceDir } = deps;
  const logger = deps.logger ?? console;
  const log = (line) => store.appendLog(id, line);
  const onEvent = (type, data) => store.appendEvent(id, type, data);
  /** The service is stopping (the abort was not a cancel): the job ends like one a restart found unfinished. */
  const endForShutdown = () => {
    if (endIfCancelled()) return;
    const job = store.get(id);
    if (!job || TERMINAL_STATUSES.has(job.status)) return;
    interruptJob(deps, job);
  };
  /** Ends the job as cancelled when someone cancelled it; false when it was not. */
  const endIfCancelled = (extra = {}) => {
    const actor = cancelledBy();
    if (actor === null) return false;
    // A cancel drops a message that was waiting for its handoff (task 018 AC1b).
    deps.liveInput?.clear(id);
    const dropped = store.get(id)?.pending_message ? { pending_message: null } : {};
    store.transition(id, STATUS.CANCELLED, { ...extra, ...dropped, error: cancelMessage(actor), cancelled_by: actor });
    return true;
  };
  /**
   * The terminal transition of a run that accepted a message. With `run` the chain run takes the message (continued_by and
   * the cleared pending_message are in this very patch); without it a message that could not be handed over stays on the job
   * and is moved into a resumable request.
   */
  const endRun = (patch, run, to = STATUS.CANCELLED) => {
    const pendingBefore = store.get(id)?.pending_message;
    try {
      store.transition(id, to, { ...patch, ...(run ? { ...run.prevPatch, pending_message: null } : {}) });
    } catch (err) {
      if (run) failQueuedRun(store, run.next.id, logger, 'could not start the message run');
      throw err;
    }
    if (run) {
      ctl.messageHandoff = true;
      for (const item of run.pending.items) store.appendEvent(run.next.id, 'user_message', eventMessage(item.actor, item.text));
      deps.resumeParts?.set(run.next.id, { pending: run.pending, background: run.background });
    } else if (pendingBefore) {
      // No chain run could be made: the message is not lost, it becomes option 1 of the job's request (task 007 AC3b).
      try { recoverPendingMessage(deps, store.get(id)); } catch (err) { logger.error(`[worker] job ${id} could not keep its pending message:`, err); }
    }
  };
  try {
    const job = store.get(id);
    if (!job) {
      logger.warn(`[worker] job ${id} not found; skipping`);
      return;
    }
    if (job.status !== STATUS.QUEUED) {
      logger.warn(`[worker] job ${id} is ${job.status}, not queued; skipping`);
      return;
    }
    if (signal?.aborted) {
      endForShutdown();
      return;
    }

    store.transition(id, STATUS.PULLING);
    let commit;
    let cwd = workspaceDir;
    let dirtyBefore = null;
    const resume = Boolean(job.resume_of);
    const inPlace = gitSync.inPlace === true;
    const wipEnabled = !inPlace && deps.autoCommitWip !== false && typeof gitSync.snapshotWip === 'function';
    try {
      if (resume) {
        // The session continues on the tree it left: syncing would destroy its uncommitted work (docs/adr/0002).
        log('resume: workspace left as-is');
        commit = null;
        if (inPlace) cwd = gitSync.checkFolder();
        else {
          if (gitSync.checkWorkspace) await gitSync.checkWorkspace(log, signal);
          // Task 026: warn when the branch moved since the chain started; never changes the tree and never fails the run.
          const since = store.chain(id)[0]?.commit ?? null;
          if (gitSync.checkDrift && since) {
            const d = await gitSync.checkDrift(job.branch, since, log, signal);
            if (d?.moved) onEvent('warning', { kind: 'drift', message: `origin/${job.branch} moved from ${d.from} to ${d.to} (${d.commits} commits) since this task started; continuing on the session's tree`, from: d.from, to: d.to, commits: d.commits });
          }
        }
      } else {
        if (wipEnabled) await saveWorkBeforeSync(deps, job, log, signal);
        ({ commit, cwd = workspaceDir, dirty: dirtyBefore = null } = await gitSync.sync(job.branch, log, signal));
      }
    } catch (err) {
      if (endIfCancelled()) return;
      if (signal?.aborted) {
        endForShutdown();
        return;
      }
      const error = err?.name === 'GitSyncError' ? err.message : `Internal error: ${err?.message ?? err}`;
      if (err?.name !== 'GitSyncError') logger.error(`[worker] job ${id} git step:`, err);
      store.transition(id, STATUS.FAILED, { error });
      return;
    }
    store.update(id, inPlace ? { commit, workspace: { in_place: true, dirty_before: dirtyBefore, dirty_after: null } } : { commit });
    if (signal?.aborted) {
      endForShutdown();
      return;
    }

    store.transition(id, STATUS.RUNNING);
    deps.resumeParts?.delete(id); // no longer mergeable: the prompt is final
    const usedCwd = realpath(cwd); // resolved before the run: the agent could move or replace the folder
    // The run's init event: what a resume needs (folder and session) is stored and written to JOBS_FILE at once, so a
    // kill during the run still leaves it behind (task 007).
    const onRunEvent = (type, data) => {
      onEvent(type, data);
      if (type === 'progress') {
        try { store.update(id, { progress: data }); } catch (err) { logger.error(`[worker] job ${id} could not store its progress:`, err); }
        return;
      }
      if (type === 'init') {
        ctl.started = true;
        if (ctl.interruptOnStart && ctl.handle && deps.interruptRun) { ctl.interruptOnStart = false; deps.interruptRun(id, { reason: 'message' }); }
      }
      if (type !== 'init' || !data?.session_id) return;
      try {
        store.update(id, { cwd: usedCwd, claude: { session_id: data.session_id, total_cost_usd: null, num_turns: null, duration_ms: null, subtype: null, is_error: null } });
      } catch (err) {
        logger.error(`[worker] job ${id} could not store its session:`, err);
      }
    };
    let out;
    try {
      const session = resume ? { resumeSessionId: job.session_id } : { sessionId: job.session_id };
      out = await claudeRunner.run({ prompt: job.prompt, cwd, log, onEvent: onRunEvent, signal, runId: id, onHandle: (h) => { ctl.handle = h; }, ...session, ...runLimitsOf(deps.repoConfig) });
    } finally {
      // Every end path: nothing the agent started outlives its run, before the job leaves running and the lock is freed.
      await sweepRunProcesses(job, { log, killGraceMs: deps.killGraceMs });
      if (!inPlace) await recordCloneEnd(deps, job, wipEnabled, log, logger);
      if (inPlace) {
        let dirtyAfter = null;
        try { if (!resume) dirtyAfter = await gitSync.dirtyCount(); } catch { /* unknown */ }
        store.update(id, { workspace: { in_place: true, dirty_before: dirtyBefore, dirty_after: dirtyAfter } });
      }
    }
    // A cancelled run opens no input request, even when claude reported a session; an open request is left alone.
    // Keep what the run produced (cost, turns, result): only the status and error change.
    if (endIfCancelled({ result: out.result, claude: out.meta })) return;
    // Killed because the service is stopping (not cancelled, and not finished on its own): resumable after the restart.
    if (signal?.aborted && out.outcome !== 'succeeded') {
      const current = store.get(id);
      deps.liveInput?.clear(id); // interruptJob moves job.pending_message into the interrupted request
      interruptJob(deps, current, { patch: { result: out.result, claude: out.meta ?? current.claude } });
      return;
    }
    const background = out.background_tasks ?? [];
    /** Messages the run accepted before it ended; they become the next run's prompt (task 018). */
    const pending = deps.liveInput?.take(id) ?? null;
    // AC8: the sweep above already stopped what the run left open; the interrupted run says so, the resume prompt names it.
    const warnStopped = () => {
      for (const name of background) onEvent('warning', { message: `background task ${name} was stopped to deliver your message` });
    };
    // Stopped on purpose by worker.interrupt (task 017): not a user cancel (no cancelled_by) and no input request. The
    // session stays resumable: it is already stored on the job (init), `claude` keeps it.
    if (out.outcome === 'interrupted') {
      ctl.interrupted = true;
      const patch = {
        result: out.result, claude: out.meta ?? store.get(id)?.claude ?? null,
        error: INTERRUPT_MESSAGE_ERROR, interrupted_for: ctl.interruptFor ?? 'message',
      };
      if (pending) warnStopped();
      const run = pending ? planMessageRun(deps, id, pending, background, null, logger) : null;
      endRun(patch, run);
      return run?.next.id;
    }
    const reported = out.meta?.session_id;
    if (reported && reported !== job.session_id) {
      const msg = `session id mismatch: expected ${job.session_id}, claude reported ${reported}`;
      log(`[job] ${msg}`);
      logger.warn(`[worker] job ${id} ${msg}`);
    }
    const attention = detectAttention({ outcome: out.outcome, result: out.result, meta: out.meta });
    // A turn-limit stop continues by itself (no request, the chain run takes over the repo lock): `continued_by` goes
    // into this very transition, so a subscriber never sees the run terminal without it. A message that raced with the
    // end of the run takes the continuation instead: it answers the turn-limit request (task 018 AC4).
    const auto = !pending && attention?.reason === 'max_turns' ? planAutoContinue(deps, id, logger) : null;
    // No await between the insert and the transition: no other job of this project can start before the row exists.
    // A usage-limit stop (task 023) keeps outcome `failed` but opens an advisory request with a resume time.
    const usage = attention?.reason === 'failed' && out.meta?.usage_limit ? planUsageLimit(deps, job, out.meta.usage_limit.resets_at) : null;
    const requestId = attention && !auto && deps.requests ? recordRequest(deps.requests, job, usedCwd, attention, logger, usage?.request) : null;
    // Raced path (AC4): the run's own outcome stays, and the message is delivered as an answer to the request it opened,
    // or as a plain message run. The chain run is created and persisted before the terminal transition (AC1b).
    let run = null;
    // Claude never came up (no init): there is no session to resume, so the message cannot become a resume run. It stays
    // on the job and endRun turns it into option 1 of a request (recoverPendingMessage).
    if (pending && ctl.started) {
      warnStopped();
      run = planMessageRun(deps, id, pending, background, requestId === null ? null : { id: requestId, reason: attention.reason }, logger);
    }
    const patch = {
      result: out.result, error: usage?.error ?? out.error, claude: out.meta, attention: auto ? null : attention,
      ...(requestId === null ? {} : { request_id: requestId }),
      ...(auto ? auto.prevPatch : {}),
    };
    try {
      endRun(patch, run, out.outcome);
    } catch (err) {
      if (auto) failQueuedRun(store, auto.next.id, logger);
      throw err;
    }
    if (auto) {
      auditAutoContinue(deps, id, auto, logger);
      return auto.next.id;
    }
    return run?.next.id;
  } catch (err) {
    logger.error(`[worker] job ${id} internal error:`, err);
    deps.liveInput?.clear(id);
    try {
      const job = store.get(id);
      if (job && !TERMINAL_STATUSES.has(job.status)) {
        store.transition(id, STATUS.FAILED, { error: `Internal error: ${err?.message ?? err}` });
      }
      const ended = store.get(id);
      if (ended?.pending_message) recoverPendingMessage(deps, ended);
    } catch (err2) {
      logger.error(`[worker] job ${id} could not be marked failed:`, err2);
    }
  }
}

/**
 * Task 010 AC3: right before a new job's sync resets the workspace, save work the end-of-run snapshot did not (skipped,
 * failed, killed): the newest commit on the last using job's cloud-agent branch must hold the same tree. Never throws.
 */
async function saveWorkBeforeSync(deps, job, log, signal) {
  try {
    // only jobs whose run reached the workspace (not cancelled while queued, not failed before/at sync), by start time
    const last = deps.store.list()
      .filter((j) => j.id !== job.id && j.repo_id === job.repo_id && j.chain_id && j.started_at && (j.cwd || j.git || j.claude))
      .sort((a, b) => String(a.started_at).localeCompare(String(b.started_at)))
      .at(-1);
    if (!last) return;
    const r = await deps.gitSync.snapshotWip({
      chainId: last.chain_id, branch: last.branch, unlessSameAsChain: last.chain_id, message: wipMessage(last),
    }, log, signal);
    if (r.written) log(`[git] saved work of ${last.id} to cloud-agent/${last.chain_id}`);
  } catch (err) {
    log(`[git] warning: could not save the work left in the workspace: ${err?.message ?? err}`);
  }
}

const wipMessage = (job) => `cloud-agent WIP ${job.id} (${job.run_index})`;

/** Task 010 AC1, AC5: end-of-run snapshot (when enabled) and the job's `git` facts. A failure is only a warning. */
async function recordCloneEnd(deps, job, wipEnabled, log, logger) {
  const { gitSync, store } = deps;
  if (wipEnabled) {
    try {
      const r = await gitSync.snapshotWip({ chainId: job.chain_id, branch: job.branch, message: wipMessage(job) }, log);
      if (r.written) log(`[job] saved work to cloud-agent/${job.chain_id}`);
    } catch (err) {
      log(`[git] warning: could not save work to cloud-agent/${job.chain_id}: ${err?.message ?? err}`);
    }
  }
  if (typeof gitSync.headInfo !== 'function') return;
  try {
    const info = await gitSync.headInfo();
    store.update(job.id, { git: { head_after: info?.head ?? null, dirty_after: info?.dirty ?? null } });
  } catch (err) {
    logger.error(`[worker] job ${job.id} could not record its git state:`, err);
  }
}

/**
 * Task 023: what a usage-limit stop records. `resume_after` is the reset time (when it is a valid future time), else now +
 * USAGE_LIMIT_RETRY_MINUTES; none when the chain already used USAGE_LIMIT_MAX_AUTO_RESUMES timed resumes (the request then
 * waits for a human). The runs counted are this chain's usage-limit resumes (timed or "Resume now") up to and including this one, taken from the
 * job store: a very long chain whose old runs were pruned counts low (acceptable for a PoC).
 * @returns {{ error: string, request: { detail: 'usage_limit', resumeAfter: string|null } }}
 */
function planUsageLimit(deps, job, resetsAt) {
  const now = deps.now?.() ?? Date.now();
  const used = deps.store.chain(job.id).filter((j) => j.continue_reason === 'usage_limit' && j.run_index <= job.run_index).length;
  if (used >= (deps.usageLimitMaxAutoResumes ?? 0)) {
    return { error: 'Usage limit reached; auto-resume limit reached', request: { detail: 'usage_limit', resumeAfter: null } };
  }
  const reset = resetsAt ? Date.parse(resetsAt) : NaN;
  const at = Number.isFinite(reset) && reset > now ? reset : now + (deps.usageLimitRetryMinutes ?? 60) * 60_000;
  const iso = new Date(at).toISOString();
  return { error: `Usage limit reached; resumes at ${iso}`, request: { detail: 'usage_limit', resumeAfter: iso } };
}

/** Prompt of the auto-continue run (task 009). */
export const AUTO_CONTINUE_PROMPT = 'Continue where you stopped.';

/**
 * Task 009: when the chain still has auto-continues left, create its next run (queued, `handoff`, not in the FIFO).
 * @returns {{ next: import('./jobStore.js').Job, prevPatch: { continued_by: string }, k: number, limit: number }|null}
 */
function planAutoContinue(deps, id, logger) {
  const limit = deps.autoContinueOnMaxTurns ?? 0;
  if (limit <= 0 || deps.canAutoContinue?.() === false) return null;
  try {
    const { store } = deps;
    const prev = store.get(id);
    // Counted from the runs the in-memory store still holds: the 'at most N per chain' limit assumes retention keeps the chain.
    const used = store.chain(id).filter((j) => j.continue_reason === 'auto_continue').length;
    if (!prev || !prev.session_id || used >= limit) return null;
    const made = createChainRun(store, prev, { prompt: AUTO_CONTINUE_PROMPT, reason: 'auto_continue', actor: 'system', handoff: true });
    return { ...made, k: used + 1, limit };
  } catch (err) {
    logger.error(`[worker] job ${id} could not auto-continue (a request opens instead):`, err);
    return null;
  }
}

/**
 * Task 018: create the chain run that carries the accepted message(s). Not enqueued: the worker starts it itself (`handoff`),
 * keeping the repo lock. With an open `request` (a run that raced with its natural end and asked something) it answers it, in
 * one transaction with the audit row, exactly as answerRequest does; otherwise it is a plain `message` run.
 * The caller puts `prevPatch` into the previous run's terminal transition.
 * @returns {{ next: import('./jobStore.js').Job, prevPatch: { continued_by: string }, pending: object, background: string[] }|null}
 *          null when the run could not be made (logged): the message stays on the job
 */
function planMessageRun(deps, id, pending, background, request, logger) {
  const { store, requests } = deps;
  try {
    const prev = store.get(id);
    const prompt = messageResumePrompt(pending, background);
    const reason = request ? (ADVISORY_REASONS.has(request.reason) ? 'resume' : 'answer') : 'message';
    const made = createChainRun(store, prev, { prompt, reason, actor: pending.actor, handoff: true, requestId: request?.id ?? null });
    if (request) {
      try {
        const claimed = requests.tx(() => {
          if (!requests.markAnswered(request.id, { actor: pending.actor, answerJobId: made.next.id })) return false;
          requests.insertAudit({ actor: pending.actor, action: 'job.resume', repoId: prev.repo_id, details: { request: request.id, job: made.next.id } });
          return true;
        });
        if (!claimed) throw new Error('request no longer open');
      } catch (err) {
        failQueuedRun(store, made.next.id, logger, 'could not start the message run');
        throw err;
      }
    }
    return { ...made, pending, background };
  } catch (err) {
    logger.error(`[worker] job ${id} could not start the message run:`, err);
    return null;
  }
}

function failQueuedRun(store, id, logger, error = 'could not start the auto-continue run') {
  try {
    if (store.get(id)?.status === STATUS.QUEUED) store.transition(id, STATUS.FAILED, { error });
  } catch (err) {
    logger.error(`[worker] could not fail job ${id}:`, err);
  }
}

/** `job.auto_continue` audit row, actor `system`. Best-effort: the chain already continues. */
function auditAutoContinue(deps, id, auto, logger) {
  const job = deps.store.get(id);
  const details = { job: id, next: auto.next.id, run: auto.next.run_index, auto_continue: `${auto.k}/${auto.limit}` };
  try {
    deps.requests?.insertAudit?.({ actor: 'system', action: 'job.auto_continue', repoId: job?.repo_id ?? null, details });
    logger.info(`[audit] system job.auto_continue ${job?.repo_id} ${JSON.stringify(details)}`);
  } catch (err) {
    logger.error(`[worker] could not audit job.auto_continue for ${id}:`, err);
  }
}

const cancelMessage = (actor) => `Cancelled by ${actor}`;

function realpath(dir) {
  try { return fs.realpathSync(dir); } catch { return dir; }
}

/** @returns {number|null} the new request's id; null (logged) if it could not be stored, so the job still finishes */
function recordRequest(requests, job, cwd, attention, logger, extra = {}) {
  try {
    // A resume job's prompt is only the answer, and a fresh run's wraps the original: a follow-up question keeps the
    // original task's prompt.
    let { prompt } = job;
    const answers = job.resume_of ? job.request_id : job.fresh_run_of;
    if (answers != null) {
      try { prompt = requests.get(answers)?.prompt || prompt; } catch { /* best-effort: keep job.prompt */ }
    }
    return requests.tx(() => requests.insert({
      repoId: job.repo_id, jobId: job.id, sessionId: job.session_id, cwd, prompt, ...attention, ...extra,
    }));
  } catch (err) {
    logger.error(`[worker] job ${job.id} could not store its input request:`, err);
    return null;
  }
}
