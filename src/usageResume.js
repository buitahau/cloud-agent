// src/usageResume.js
// Task 023: the durable timer behind a usage-limit request. A request with detail 'usage_limit' and a `resume_after` time is
// answered with "Continue where you stopped." as actor `system` when that time comes, if it is still open. The timers live in
// memory only; armAll() rebuilds them at startup from the database (a time already past fires within STARTUP_FIRE_MS).
// No global queue pause: every stopped run has its own request and timer (feature Q11).

import { AUTO_CONTINUE_PROMPT } from './worker.js';

export const USAGE_RESUME_PROMPT = AUTO_CONTINUE_PROMPT;
/** A request whose time has already passed when the service starts fires this soon after startup. */
export const STARTUP_FIRE_MS = 2000;
/** setTimeout cannot wait longer than 2^31-1 ms: a longer wait re-arms itself in pieces. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * @param {Object} deps
 * @param {Pick<import('./requestStore.js').RequestStore, 'get'|'listOpenResumable'> & { clearResumeAfter?: (id: number) => void }} deps.requests
 * @param {(input: { id: number, body: { text: string }, actor: string, action: string }) =>
 *           { ok: true } | { ok: false, status: number, body: { error: string } }} deps.answer   answerRequest, bound to its deps
 * @param {() => number} [deps.now=Date.now]
 * @param {typeof setTimeout} [deps.setTimeout]
 * @param {typeof clearTimeout} [deps.clearTimeout]
 * @param {(request: import('./requestStore.js').InputRequest, error: string) => void} [deps.onRefused]   the answer was refused (project disabled, ...)
 * @param {{ info: Function, error: Function }} [deps.logger=console]
 */
export function createUsageResume({ requests, answer, now = Date.now, setTimeout: setTimer = setTimeout, clearTimeout: clearTimer = clearTimeout, onRefused, logger = console }) {
  /** @type {Map<number, unknown>} request id -> timer: at most one per request */
  const timers = new Map();

  const isArmable = (r) => r?.state === 'open' && r.detail === 'usage_limit' && typeof r.resume_after === 'string';

  function fire(id) {
    timers.delete(id);
    try {
      const r = requests.get(id);
      if (!isArmable(r)) return; // answered, abandoned or superseded meanwhile: leave it alone
      if (Date.parse(r.resume_after) > now()) { schedule(r, Date.parse(r.resume_after) - now()); return; } // a long wait woke early
      const out = answer({ id, body: { text: USAGE_RESUME_PROMPT }, actor: 'system', action: 'job.auto_resume' });
      if (out.ok) return;
      if (out.status === 409 && out.body?.error === 'already answered or abandoned') return; // lost a race with a human
      const error = out.body?.error ?? 'refused';
      logger.error(`[usage-resume] could not resume ${r.code} (${r.repo_id}): ${error}`); // the request stays open
      // The time has passed and the resume was refused: drop it so the request waits for a person and a restart does not retry.
      try { requests.clearResumeAfter?.(id); } catch (err) { logger.error(`[usage-resume] could not clear resume_after of ${id}: ${err?.message ?? err}`); }
      try { onRefused?.(r, error); } catch (err) { logger.error(`[usage-resume] onRefused failed: ${err?.message ?? err}`); }
    } catch (err) {
      logger.error(`[usage-resume] could not resume request ${id}: ${err?.message ?? err}`);
    }
  }

  function schedule(request, delayMs) {
    const old = timers.get(request.id);
    if (old !== undefined) clearTimer(old);
    const timer = setTimer(() => fire(request.id), Math.min(Math.max(0, delayMs), MAX_TIMER_MS));
    /** @type {any} */ (timer)?.unref?.();
    timers.set(request.id, timer);
  }

  return {
    /** Start the timer of one request (replacing its earlier one). A request that is not an open usage-limit one with a time is ignored. */
    arm(request, { startup = false } = {}) {
      if (!isArmable(request)) return false;
      const wait = Date.parse(request.resume_after) - now();
      schedule(request, Number.isFinite(wait) ? (startup && wait <= 0 ? STARTUP_FIRE_MS : wait) : STARTUP_FIRE_MS);
      return true;
    },
    /** Startup: a timer for every open usage-limit request. @returns {number} how many */
    armAll() {
      let n = 0;
      for (const r of requests.listOpenResumable()) if (this.arm(r, { startup: true })) n++;
      return n;
    },
    /** Stop a request's timer (answered, abandoned or superseded). */
    cancel(id) {
      const t = timers.get(id);
      if (t === undefined) return false;
      clearTimer(t);
      timers.delete(id);
      return true;
    },
    /** Stop every timer (shutdown). */
    cancelAll() {
      for (const t of timers.values()) clearTimer(t);
      timers.clear();
    },
    /** Ids with a pending timer (tests). */
    pending: () => [...timers.keys()],
  };
}
