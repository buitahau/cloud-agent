// src/notifier.js
// Proactive chat notifications (orchestrator-chat 006): templated system messages, no LLM. Driven by LIVE job
// transitions only (index.js attaches the notifier after hydrate(), so a restart never replays old events), so each
// event is posted once. Posts through the chat core, so future channels get them via subscribeOutbound().

import { clipBytes } from './lib/clip.js';

const MAX_ERROR_CHARS = 200;
const MAX_RESULT_BYTES = 8 * 1024;
const TRUNCATED = '… (truncated; open the job for the full result)';
const NO_RESULT = '(no result text)';
const AUTHOR = 'notifier';

/** First `max` characters, with an ellipsis when cut. */
const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}…` : text);

/** The result cut at 8 kB (UTF-8, on a character boundary); null or empty gives "(no result text)". */
export function formatResult(result) {
  if (typeof result !== 'string' || result.trim() === '') return NO_RESULT;
  return Buffer.byteLength(result) > MAX_RESULT_BYTES ? `${clipBytes(result, MAX_RESULT_BYTES)}${TRUNCATED}` : result;
}

/**
 * The result without its NEEDS_INPUT block (and the OPTIONS line after it) when that block repeats `question`.
 * Anything else is kept as is.
 */
function stripQuestion(result, question) {
  const lines = result.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trimEnd();
    if (line.startsWith('NEEDS_INPUT:') && line.slice('NEEDS_INPUT:'.length).trim() === (question ?? '').trim()) {
      const drop = lines[i + 1]?.trimStart().startsWith('OPTIONS:') ? 2 : 1;
      lines.splice(i, drop);
      return lines.join('\n');
    }
  }
  return result;
}

/** Local date and time of a reset, as the chat shows it. */
export const formatLocalTime = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' }) + ` (${new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' }).formatToParts(d).find((p) => p.type === 'timeZoneName')?.value ?? 'local'})`;
};

/** What a request is waiting for, in one line: the question, or the reason it stopped (task 024 reminders). */
export function describeRequestReason(request) {
  if (request.reason === 'asked') return request.question;
  if (request.detail === 'usage_limit') return 'it hit the usage limit; answer to continue';
  if (request.detail === 'interrupted') return 'it was interrupted by a service restart (resume possible)';
  if (request.reason === 'max_turns') return 'it hit the turn limit, tell it how to continue';
  return `the job ${VERB[request.reason] ?? request.reason} (resume possible)`;
}

const VERB = Object.freeze({ failed: 'failed', timeout: 'timed out' });

/**
 * @param {Object} deps
 * @param {Pick<import('./chat/core.js').ChatCore, 'post'>} deps.chat
 * @param {Pick<import('./requestStore.js').RequestStore, 'getByJob'>} deps.requests
 * @param {string[]} [deps.conversations=['web']]   the global conversations that get the existing events
 * @param {{ get: (id: string) => unknown }} [deps.repos]   when given, `project:<id>` conversations get the messages too (skipped when the repo is gone)
 * @param {Pick<import('./jobStore.js').JobStore, 'get'|'chain'>} [deps.store]   to word the auto-continue line (task 009)
 * @param {number} [deps.autoContinueMax]   AUTO_CONTINUE_ON_MAX_TURNS, shown as the N of "auto-continue k/N"
 * @param {{ error: Function }} [deps.logger=console]
 */
export function createNotifier({ chat, requests, conversations = ['web'], repos, store, autoContinueMax, logger = console }) {
  const post = (conversationId, msg) => {
    try {
      chat.post(conversationId, { role: 'system', author: AUTHOR, ...msg });
    } catch (err) {
      logger.error(`[notifier] could not post to ${conversationId}: ${err?.message ?? err}`);
    }
  };

  /**
   * The messages for a finished job: `global` goes to `conversations`, `project` to `project:<repo>`. Either may be null.
   * @returns {{ global: object|null, project: object|null }}
   */
  function describe(job, to) {
    const request = requests.getByJob(job.id);
    let global = null;
    if (request?.detail === 'interrupted') {
      // A service restart stopped the job (task 007): no result or error text, just the one-click resume.
      const tail = `job ${job.id} was interrupted by a service restart (resume possible)`;
      global = { text: `${request.code} ${job.repo_id} ${tail}`, request_id: request.id, options: request.options, meta: { job_id: job.id } };
      return { global, project: { ...global, text: `${request.code} ${tail}` } };
    }
    if (request?.detail === 'usage_limit') {
      // Task 023: no result or error text; when it resumes (or that the auto-resume limit was reached).
      const when = request.resume_after ? `resumes at ${formatLocalTime(request.resume_after)} (or answer now)` : 'auto-resume limit reached (answer to continue)';
      const msg = { text: `${request.code} ${job.repo_id} hit the usage limit; ${when}`, request_id: request.id, options: request.options, meta: { job_id: job.id } };
      return { global: msg, project: msg };
    }
    if (request) {
      let detail;
      if (request.reason === 'asked' || request.reason === 'max_turns') detail = ` needs your answer: ${describeRequestReason(request)}`;
      else detail = ` ${VERB[request.reason] ?? request.reason}: ${clip(job.error ?? '', MAX_ERROR_CHARS)} (resume possible)`;
      global = { text: `${request.code} ${job.repo_id}${detail}`, request_id: request.id, options: request.options, meta: { job_id: job.id } };
    } else if (to === 'failed' || to === 'timeout') {
      global = { text: `${job.repo_id}: job ${job.id} ${VERB[to]}: ${clip(job.error ?? '', MAX_ERROR_CHARS)}`, meta: { job_id: job.id } };
    }
    if (global) {
      let rest = typeof job.result === 'string' ? job.result : '';
      if (request?.reason === 'asked') rest = stripQuestion(rest, request.question);
      const project = rest.trim() === '' ? global : { ...global, text: `${global.text}\n\n${formatResult(rest)}` };
      return { global, project };
    }
    if (to === 'succeeded' && !job.attention) {
      const resolved = job.resume_of && job.request_id != null;
      const head = resolved ? `#${job.request_id} resolved (job ${job.id})` : `job ${job.id} succeeded`;
      return {
        global: resolved ? { text: head, meta: { job_id: job.id } } : null,
        project: { text: `${head}\n\n${formatResult(job.result)}`, meta: { job_id: job.id } },
      };
    }
    return { global: null, project: null };
  }

  /** Posts the "continuing as run n" line and returns true when `job` ended by handing off to an auto-continue run. */
  function autoContinueLine(job) {
    try {
      const next = job.continued_by && store?.get(job.continued_by);
      if (!next || next.continue_reason !== 'auto_continue') return false;
      const k = store.chain(next.id).filter((j) => j.continue_reason === 'auto_continue' && j.run_index <= next.run_index).length;
      const of = autoContinueMax ? `${k}/${autoContinueMax}` : String(k);
      if (repos?.get(job.repo_id)) {
        post(`project:${job.repo_id}`, { text: `job ${job.id} hit the turn limit; continuing as run ${next.run_index} (auto-continue ${of})`, meta: { job_id: job.id } });
      }
      return true;
    } catch (err) {
      logger.error(`[notifier] could not describe auto-continue of ${job.id}: ${err?.message ?? err}`);
      return false;
    }
  }

  return {
    /**
     * Task 023: the usage-limit timer could not answer a request (project disabled, ...): say so in the project chat. Never throws.
     */
    announceResumeRefused(request, error) {
      try {
        if (repos?.get(request.repo_id)) post(`project:${request.repo_id}`, { text: `${request.code} could not resume: ${error}`, meta: { job_id: request.job_id } });
      } catch (err) {
        logger.error(`[notifier] could not announce the refused resume of ${request?.id}: ${err?.message ?? err}`);
      }
    },
    /**
     * Startup (task 007): tell the chat about a job a restart interrupted, once. Only when its interrupted request is
     * still open (a newer interrupted job of the same project supersedes older ones). Never throws.
     * @returns {boolean} whether a message was posted
     */
    announceInterrupted(job) {
      try {
        const request = requests.getByJob(job.id);
        if (request?.detail !== 'interrupted' || request.state !== 'open') return false;
        const msgs = describe(job, 'failed');
        if (msgs.global) for (const c of conversations) post(c, msgs.global);
        if (msgs.project && repos?.get(job.repo_id)) post(`project:${job.repo_id}`, msgs.project);
        return Boolean(msgs.project);
      } catch (err) {
        logger.error(`[notifier] could not announce interrupted job ${job.id}: ${err?.message ?? err}`);
        return false;
      }
    },
    /** Pass as the job store's onTransition. Never throws. */
    onTransition(job, _from, to) {
      if (to === 'cancelled') {
        // Project chat only. No cancelled_by = an internal interrupt, which is not a user cancel: no line.
        if (job.interrupted_for) return; // an interrupt to deliver a message (task 017)
        if (job.cancelled_by && repos?.get(job.repo_id)) post(`project:${job.repo_id}`, { text: `job ${job.id} cancelled by ${job.cancelled_by}`, meta: { job_id: job.id } });
        return;
      }
      if (to !== 'succeeded' && to !== 'failed' && to !== 'timeout') return;
      // A run that ended by itself while a message was waiting hands over to the message's run (task 018 AC4, AC7): no line.
      try {
        const next = job.continued_by && store?.get(job.continued_by);
        if (next) {
          if (next.continue_reason === 'message') return;
          // A raced run that opened a request the message already answered: nothing is waiting for an answer.
          if (next.request_id != null && next.request_id === job.request_id && requests?.getByJob(job.id)?.state === 'answered') return;
        }
      } catch { /* describe() below reports what it can */ }
      // A turn-limit stop that continues by itself (task 009): no result or failure message, one line in the project chat.
      if (to === 'failed' && autoContinueLine(job)) return;
      // An interrupted job is announced by announceInterrupted (once the project's newest one is known), not here.
      try { if (to === 'failed' && requests.getByJob(job.id)?.detail === 'interrupted') return; } catch { /* describe() below reports it */ }
      let msgs;
      try {
        msgs = describe(job, to);
        if (msgs.project && !(repos && repos.get(job.repo_id))) msgs.project = null;
      } catch (err) {
        logger.error(`[notifier] could not describe job ${job.id}: ${err?.message ?? err}`);
        return;
      }
      if (msgs.global) for (const c of conversations) post(c, msgs.global);
      if (msgs.project) post(`project:${job.repo_id}`, msgs.project);
    },
  };
}
