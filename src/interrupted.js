// src/interrupted.js
// A job that a service restart stopped (SIGKILL found it unfinished at startup, or a graceful SIGTERM stopped it) ends
// `failed` "Service restarted while job was running" and, when it has a session to resume, gets an open advisory request
// with detail 'interrupted' (task 007, docs/features/interactive-long-running-jobs.md R5). Option 1 of that request is the
// prompt the job had not delivered yet (an answer, a message), so one click on Resume delivers it without retyping.

import { STATUS, TERMINAL_STATUSES } from './jobStore.js';
import { clipBytes } from './lib/clip.js';
import { MAX_ANSWER_BYTES } from './jobs.js';

export const INTERRUPTED_ERROR = 'Service restarted while job was running';
export const CONTINUE_OPTION = 'Continue where you stopped.';
/** Ends option 1 when the pending prompt had to be cut; the dashboard shows "Pending message was clipped" for it. */
export const CLIP_MARKER = '\n[…message clipped; full text in the request question]';
/** The question holds the pending text in full, up to this size. */
const MAX_QUESTION_PENDING_BYTES = 64 * 1024;
const QUESTION_HEAD = 'Interrupted by a service restart.';
/** Chain runs whose prompt is system text, not something a person typed. */
const SYSTEM_REASONS = new Set(['auto_continue', 'usage_limit']);

/** The prompt of the message resume run (task 018 AC1) for a pending_message { actor, texts[] }. */
export function messageResumePrompt(pending, stoppedTasks = []) {
  const base = `Message from ${pending.actor} while you were working:\n${pending.texts.join('\n\n')}\n\nTake this into account and continue the task.`;
  if (stoppedTasks.length === 0) return base;
  // AC8: background tasks the worker stopped before the handoff are named, so the agent can restart them.
  const names = stoppedTasks.join(', ');
  const line = stoppedTasks.length === 1
    ? `Your background task ${names} was stopped; restart it if still needed.`
    : `Your background tasks ${names} were stopped; restart them if still needed.`;
  return `${base}\n\n${line}`;
}

/** @returns {{ text: string, clipped: boolean }} the text within MAX_ANSWER_BYTES (the marker counts), cut on a character boundary */
export function clipOption(text) {
  if (Buffer.byteLength(text) <= MAX_ANSWER_BYTES) return { text, clipped: false };
  return { text: clipBytes(text, MAX_ANSWER_BYTES - Buffer.byteLength(CLIP_MARKER)) + CLIP_MARKER, clipped: true };
}

/**
 * The prompt the job had accepted but not delivered: the stored prompt of a resume run that has not reached claude (queued, pulling, or running before init) (an answer, a message, or
 * text typed for an advisory request), or the pending_message of a job that accepted a message before its handoff.
 * @returns {string|null}
 */
export function pendingPrompt(job) {
  // Undelivered: still queued or pulling, or running but claude never reported init (no cwd yet). At worst it is offered twice.
  const undelivered = job.status === STATUS.QUEUED || job.status === STATUS.PULLING || (job.status === STATUS.RUNNING && !job.cwd);
  if (undelivered && job.resume_of && !SYSTEM_REASONS.has(job.continue_reason)) return job.prompt;
  const pm = job.pending_message;
  if (pm && Array.isArray(pm.texts) && pm.texts.length > 0) return messageResumePrompt(pm);
  return null;
}

const isResumeRun = (job) => Boolean(job.resume_of) || (job.run_index ?? 1) > 1;

/** cwd of the job, else of the latest earlier run of its chain, else of the request it answers. */
function knownCwd(job, { store, requests }) {
  if (job.cwd) return job.cwd;
  const earlier = store.chain(job.id).filter((j) => j.run_index < job.run_index && j.cwd);
  if (earlier.length) return earlier[earlier.length - 1].cwd;
  if (job.request_id != null) {
    try { return requests?.get(job.request_id)?.cwd || null; } catch { return null; }
  }
  return null;
}

/**
 * What the job's interrupted request would hold, or null when it gets none (a new job that never reached init, or a
 * job whose session or folder is unknown).
 */
export function planInterrupted(job, deps) {
  if (!job.claude?.session_id && !isResumeRun(job)) return null;
  const sessionId = job.claude?.session_id ?? job.session_id;
  const cwd = knownCwd(job, deps);
  if (!sessionId || !cwd) return null;
  const pending = pendingPrompt(job);
  const option = pending === null ? null : clipOption(pending);
  const options = option && option.text !== CONTINUE_OPTION ? [option.text, CONTINUE_OPTION] : [CONTINUE_OPTION];
  const question = pending === null
    ? QUESTION_HEAD
    : `${QUESTION_HEAD} Pending prompt, delivered by Resume:\n${clipBytes(pending, MAX_QUESTION_PENDING_BYTES)}`;
  return { sessionId, cwd, options, question };
}

/** The original task prompt for the request: a resume run's prompt is only the answer. */
function originalPrompt(job, { store, requests }) {
  if (!job.resume_of) return job.prompt;
  try {
    return (job.request_id != null && requests.get(job.request_id)?.prompt) || store.get(job.chain_id)?.prompt || job.prompt;
  } catch { return job.prompt; }
}

/**
 * End an unfinished job `failed` and give it its interrupted request, in one synchronous step (no await), so the request
 * exists before the repo lock is released. Never throws on request errors: the job still ends (logged).
 *
 * @param {{ store: import('./jobStore.js').JobStore, requests?: import('./requestStore.js').RequestStore, logger?: { error: Function } }} deps
 * @param {import('./jobStore.js').Job} job   queued, pulling or running
 * @param {{ patch?: object }} [opts]   patch: extra fields for the failed transition
 * @returns {number|null} the request id
 */
export function interruptJob(deps, job, { patch = {} } = {}) {
  const logger = deps.logger ?? console;
  const { store, requests } = deps;
  if (TERMINAL_STATUSES.has(job.status)) return null;
  let requestId = null;
  let plan = null;
  try { plan = requests ? planInterrupted(job, deps) : null; } catch (err) { logger.error(`[interrupted] could not plan ${job.id}:`, err); }
  if (plan) {
    try {
      requestId = requests.tx(() => requests.insert({
        repoId: job.repo_id, jobId: job.id, sessionId: plan.sessionId, cwd: plan.cwd, prompt: originalPrompt(job, deps),
        reason: 'failed', question: plan.question, options: plan.options, detail: 'interrupted',
      }));
    } catch (err) {
      logger.error(`[interrupted] job ${job.id} could not store its request:`, err);
    }
  }
  store.transition(job.id, STATUS.FAILED, {
    ...patch,
    error: INTERRUPTED_ERROR, // same text with or without a request (AC3, AC4)
    ...(requestId === null ? {} : { request_id: requestId, attention: { reason: 'failed', question: null, options: plan.options } }),
    // The accepted message now lives in the request's option 1: the field must not be offered a second time (task 018 AC1b).
    ...(requestId !== null && job.pending_message ? { pending_message: null } : {}),
  });
  return requestId;
}

/**
 * Safety net (task 007 AC3b): a finished job that still carries a pending_message. The message becomes option 1 of the
 * job's open request (prepended), or of a new interrupted request when none is open; the field is then cleared.
 * @returns {number|null} the request id it ended up in
 */
export function recoverPendingMessage(deps, job) {
  const logger = deps.logger ?? console;
  const { store, requests } = deps;
  const pm = job.pending_message;
  if (!pm || !Array.isArray(pm.texts) || pm.texts.length === 0) {
    store.update(job.id, { pending_message: null });
    return null;
  }
  const option = clipOption(messageResumePrompt(pm));
  let id = null;
  if (requests) {
    try {
      id = requests.tx(() => {
        const open = requests.getByJob(job.id);
        if (open && open.state === 'open') {
          const options = [option.text, ...open.options.filter((o) => o !== option.text)];
          requests.setOptions(open.id, options);
          if (job.attention) store.update(job.id, { attention: { ...job.attention, options } }); // keep job.attention in step
          return open.id;
        }
        const sessionId = job.claude?.session_id ?? job.session_id;
        const cwd = knownCwd(job, deps);
        if (!sessionId || !cwd) return null;
        return requests.insert({
          repoId: job.repo_id, jobId: job.id, sessionId, cwd, prompt: originalPrompt(job, deps), reason: 'failed',
          question: `${QUESTION_HEAD} Pending prompt, delivered by Resume:\n${clipBytes(messageResumePrompt(pm), MAX_QUESTION_PENDING_BYTES)}`,
          options: option.text === CONTINUE_OPTION ? [CONTINUE_OPTION] : [option.text, CONTINUE_OPTION], detail: 'interrupted',
        });
      });
    } catch (err) {
      logger.error(`[interrupted] job ${job.id} could not store its pending message:`, err);
      return null; // the message stays on the job: the next start tries again
    }
  }
  if (requests && id === null) {
    logger.error(`[interrupted] job ${job.id} has a pending message but no session or folder to resume: kept on the job`);
    return null;
  }
  store.update(job.id, { pending_message: null });
  return id;
}

/**
 * Startup: load the persisted jobs; every unfinished one ends `failed` (with an interrupted request when it has a
 * session), and a finished job that still has a pending_message hands it to its request (task 007 AC3, AC3b).
 * @returns {{ loaded: number, interrupted: number, interruptedJobs: import('./jobStore.js').Job[] }} interruptedJobs: oldest first
 */
export function hydrateWithRestarts({ store, requests, logger = console }, records) {
  const interruptedJobs = [];
  const deps = { store, requests, logger };
  const { loaded, interrupted } = store.hydrate(records, {
    interrupt(job) {
      interruptedJobs.push(job);
      interruptJob(deps, job);
      return true;
    },
    recoverPending(job) {
      if (recoverPendingMessage(deps, job) !== null) interruptedJobs.push(job);
    },
  });
  return { loaded, interrupted, interruptedJobs };
}
