// src/reminders.js
// Task 024: reminders for open requests. Every check interval, an open request that has waited N hours (since it was
// opened or last reminded) gets a chat line in `web` and `project:<repo>`, at most MAX_REMINDERS times. The counters live in
// the database (reminded_at, reminder_count), so a restart continues where it stopped. A request with a usage-limit timer
// still in the future is not reminded (the service resumes it itself).

import { describeRequestReason } from './notifier.js';

export const MAX_REMINDERS = 3;
/** Check interval (feature Q12): every 10 minutes. */
export const DEFAULT_INTERVAL_MS = 10 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const AUTHOR = 'notifier';

/** "5 min ago", "4 h ago", "1 d 2 h ago". */
export function formatSince(ms) {
  const min = Math.max(0, Math.floor(ms / 60000));
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} d ${h % 24} h ago` : `${d} d ago`;
}

/**
 * @param {Object} deps
 * @param {Pick<import('./requestStore.js').RequestStore, 'dueForReminder'|'markReminded'|'tx'>} deps.requests
 * @param {Pick<import('./chat/core.js').ChatCore, 'post'>} deps.chat
 * @param {{ get: (id: string) => unknown }} [deps.repos]   `project:<id>` gets the line only while the project exists
 * @param {number} deps.hours   REQUEST_REMINDER_HOURS (0 = off)
 * @param {() => number} [deps.now=Date.now]
 * @param {number} [deps.intervalMs=DEFAULT_INTERVAL_MS]
 * @param {{ error: Function }} [deps.logger=console]
 */
export function createReminders({ requests, chat, repos, hours, now = Date.now, intervalMs = DEFAULT_INTERVAL_MS, logger = console }) {
  let timer = null;

  const post = (conversationId, msg) => {
    try {
      chat.post(conversationId, { role: 'system', author: AUTHOR, ...msg });
    } catch (err) {
      logger.error(`[reminders] could not post to ${conversationId}: ${err?.message ?? err}`);
    }
  };

  /** One check. @returns {number} reminders posted */
  function tick() {
    if (!(hours > 0)) return 0;
    let due;
    const t = now();
    try {
      due = requests.dueForReminder(new Date(t - hours * HOUR_MS).toISOString(), MAX_REMINDERS, new Date(t).toISOString());
    } catch (err) {
      logger.error(`[reminders] could not look for due requests: ${err?.message ?? err}`);
      return 0;
    }
    let posted = 0;
    for (const r of due) {
      try {
        // At-most-once on purpose: the count is stored before posting, so a failed post is not retried.
        if (!requests.tx(() => requests.markReminded(r.id, new Date(t).toISOString()))) continue; // answered meanwhile
        const since = formatSince(t - Date.parse(r.created_at));
        const msg = {
          text: `Reminder: ${r.code} ${r.repo_id} is waiting for your answer since ${since}: ${describeRequestReason(r)}`,
          request_id: r.id, options: r.options, meta: { job_id: r.job_id },
        };
        post('web', msg);
        if (repos?.get(r.repo_id)) post(`project:${r.repo_id}`, msg);
        posted++;
      } catch (err) {
        logger.error(`[reminders] could not remind ${r?.code}: ${err?.message ?? err}`);
      }
    }
    return posted;
  }

  return {
    tick,
    /** Start the periodic check (no-op when off or already started). */
    start() {
      if (timer || !(hours > 0)) return;
      timer = setInterval(tick, intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
