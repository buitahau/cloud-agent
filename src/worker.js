// src/worker.js
// Scheduler: one global FIFO, at most ONE job per repo at a time (each repo has a single working tree), and at most
// maxConcurrent jobs overall. With maxConcurrent = 1 (the default) this is a strict FIFO, one job at a time (T11).

import fs from 'node:fs';
import { STATUS, TERMINAL_STATUSES } from './jobStore.js';
import { detectAttention } from './stuckDetector.js';
import { abandonRequest } from './requestStore.js';
import { waitsForAnswer, createChainRun } from './jobs.js';
import { sweepRunProcesses } from './lib/sweep.js';
import { interruptJob, INTERRUPTED_ERROR } from './interrupted.js';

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
 * @property {number} [killGraceMs]   SIGTERM to SIGKILL delay of the orphan sweep (tests use small values)
 * @property {import('./requestStore.js').RequestStore} [requests]   records a job that needs attention as an input request,
 *           and guards the workspace while a request waits (see pump())
 * @property {number} [autoContinueOnMaxTurns=0]   AUTO_CONTINUE_ON_MAX_TURNS (task 009): how many times a chain may restart
 *           itself after a turn-limit stop before the blocking `max_turns` request opens. 0 = off.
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

  function pump() {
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
      queue.splice(i, 1);
      abandonAdvisory(job);
      start(id, job.repo_id, repo);
    }
  }

  /**
   * Start one job. The repo lock is owned per repo, not per job: a run that hands off to its chain run (task 009) keeps
   * it, so only a run that did not hand off frees it.
   */
  function start(id, repoId, repo) {
    const abort = new AbortController();
    /** @type {RunControl} */
    const ctl = { handle: null, started: false, interruptFor: null, interrupted: false, waiter: null };
    const entry = { repoId, abort, cancelledBy: /** @type {string|null} */ (null), handedOff: false, ctl };
    running.set(id, entry);
    busyRepos.add(repoId);
    const jobDeps = {
      store, claudeRunner: deps.claudeRunner, requests: deps.requests, logger, gitSync: repo.gitSync, workspaceDir: repo.workspaceDir,
      killGraceMs: deps.killGraceMs, autoContinueOnMaxTurns: deps.autoContinueOnMaxTurns ?? 0,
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
      })
      .then(() => {
        // In-place project: replace the cached git info so the status shows the job's changes. Fire and forget
        // (forced, so a read that started earlier is not reused): a slow git must not hold the slot or delay shutdown.
        if (repo.gitSync?.inPlace && !stopped) {
          Promise.resolve(repos.refreshGitInfo?.(repoId, true)).catch((err) => logger.error(`[worker] git info refresh for ${repoId} failed:`, err));
        }
      })
      .finally(() => {
        running.delete(id);
        if (!entry.handedOff) busyRepos.delete(repoId);
        if (queue.length && !stopped) schedulePump();
        notifyIdle();
      });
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
      const at = queue.indexOf(id);
      if (at !== -1) queue.splice(at, 1);
      store.transition(id, STATUS.CANCELLED, { error: cancelMessage(actor), cancelled_by: actor });
      notifyIdle();
      return 'cancelled';
    },
    interrupt(id, { reason = 'message' } = {}) {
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
    },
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
      queued: queue.length,
      running: [...running].map(([jobId, r]) => ({ jobId, repoId: r.repoId })),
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
 * @property {'message'|null} interruptFor   why interrupt() was called
 * @property {boolean} interrupted    the run ended `interrupted` and the job was ended for it
 * @property {{ promise: Promise<object>, resolve: (v: object) => void }|null} waiter   the pending interrupt() call
 */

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
export async function processJob(deps, id, signal, cancelledBy = () => null, ctl = { handle: null, started: false, interruptFor: null, interrupted: false, waiter: null }) {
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
    store.transition(id, STATUS.CANCELLED, { ...extra, error: cancelMessage(actor), cancelled_by: actor });
    return true;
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
    try {
      if (resume) {
        // The session continues on the tree it left: syncing would destroy its uncommitted work (docs/adr/0002).
        log('resume: workspace left as-is');
        commit = null;
        if (inPlace) cwd = gitSync.checkFolder();
        else if (gitSync.checkWorkspace) await gitSync.checkWorkspace(log, signal);
      } else {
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
    const usedCwd = realpath(cwd); // resolved before the run: the agent could move or replace the folder
    // The run's init event: what a resume needs (folder and session) is stored and written to JOBS_FILE at once, so a
    // kill during the run still leaves it behind (task 007).
    const onRunEvent = (type, data) => {
      onEvent(type, data);
      if (type === 'init') ctl.started = true;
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
      out = await claudeRunner.run({ prompt: job.prompt, cwd, log, onEvent: onRunEvent, signal, runId: id, onHandle: (h) => { ctl.handle = h; }, ...session });
    } finally {
      // Every end path: nothing the agent started outlives its run, before the job leaves running and the lock is freed.
      await sweepRunProcesses(job, { log, killGraceMs: deps.killGraceMs });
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
      interruptJob(deps, current, { patch: { result: out.result, claude: out.meta ?? current.claude } });
      return;
    }
    // Stopped on purpose by worker.interrupt (task 017): not a user cancel (no cancelled_by) and no input request. The
    // session stays resumable: it is already stored on the job (init), `claude` keeps it.
    if (out.outcome === 'interrupted') {
      ctl.interrupted = true;
      store.transition(id, STATUS.CANCELLED, {
        result: out.result, claude: out.meta ?? store.get(id)?.claude ?? null,
        error: INTERRUPT_MESSAGE_ERROR, interrupted_for: ctl.interruptFor ?? 'message',
      });
      return;
    }
    const reported = out.meta?.session_id;
    if (reported && reported !== job.session_id) {
      const msg = `session id mismatch: expected ${job.session_id}, claude reported ${reported}`;
      log(`[job] ${msg}`);
      logger.warn(`[worker] job ${id} ${msg}`);
    }
    const attention = detectAttention({ outcome: out.outcome, result: out.result, meta: out.meta });
    // A turn-limit stop continues by itself (no request, the chain run takes over the repo lock): `continued_by` goes
    // into this very transition, so a subscriber never sees the run terminal without it.
    const auto = attention?.reason === 'max_turns' ? planAutoContinue(deps, id, logger) : null;
    // No await between the insert and the transition: no other job of this project can start before the row exists.
    const requestId = attention && !auto && deps.requests ? recordRequest(deps.requests, job, usedCwd, attention, logger) : null;
    try {
      store.transition(id, out.outcome, {
        result: out.result, error: out.error, claude: out.meta, attention: auto ? null : attention,
        ...(requestId === null ? {} : { request_id: requestId }),
        ...(auto ? auto.prevPatch : {}),
      });
    } catch (err) {
      if (auto) failQueuedRun(store, auto.next.id, logger);
      throw err;
    }
    if (auto) {
      auditAutoContinue(deps, id, auto, logger);
      return auto.next.id;
    }
  } catch (err) {
    logger.error(`[worker] job ${id} internal error:`, err);
    try {
      const job = store.get(id);
      if (job && !TERMINAL_STATUSES.has(job.status)) {
        store.transition(id, STATUS.FAILED, { error: `Internal error: ${err?.message ?? err}` });
      }
    } catch (err2) {
      logger.error(`[worker] job ${id} could not be marked failed:`, err2);
    }
  }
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

function failQueuedRun(store, id, logger) {
  try {
    if (store.get(id)?.status === STATUS.QUEUED) store.transition(id, STATUS.FAILED, { error: 'could not start the auto-continue run' });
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
function recordRequest(requests, job, cwd, attention, logger) {
  try {
    // A resume job's prompt is only the answer, and a fresh run's wraps the original: a follow-up question keeps the
    // original task's prompt.
    let { prompt } = job;
    const answers = job.resume_of ? job.request_id : job.fresh_run_of;
    if (answers != null) {
      try { prompt = requests.get(answers)?.prompt || prompt; } catch { /* best-effort: keep job.prompt */ }
    }
    return requests.tx(() => requests.insert({
      repoId: job.repo_id, jobId: job.id, sessionId: job.session_id, cwd, prompt, ...attention,
    }));
  } catch (err) {
    logger.error(`[worker] job ${job.id} could not store its input request:`, err);
    return null;
  }
}
