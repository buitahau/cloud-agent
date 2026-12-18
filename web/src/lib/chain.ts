// Pure helpers of the chain panel (task 016). Only type imports: test/chainView.test.js loads this file in Node.
import type { ChainEntry } from '../api/types';

const TERMINAL_STATUSES = ['succeeded', 'failed', 'timeout', 'cancelled'];

const REASON_LABELS: Record<string, string> = {
  answer: 'answer',
  message: 'message',
  auto_continue: 'auto-continue',
  usage_limit: 'usage limit',
  resume: 'resume',
};

/** Label of why a run continues the previous one; the first run has none. */
export function reasonLabel(reason: string | null | undefined): string {
  if (!reason) return 'first run';
  return REASON_LABELS[reason] ?? reason.replaceAll('_', ' ');
}

const isDone = (e: ChainEntry) => TERMINAL_STATUSES.includes(e.status);

/** Run time of one run: start to end, or to `now` while it runs; null if it never started. */
export function runMs(e: ChainEntry, now: number): number | null {
  if (!e.started_at) return null;
  const end = e.finished_at ? Date.parse(e.finished_at) : isDone(e) ? Date.parse(e.started_at) : now;
  return Math.max(0, end - Date.parse(e.started_at));
}

export interface ChainTotals { wallMs: number | null; runMs: number; turns: number }

/** Wall time from the first start to the last end (or now), summed run time and summed turns. */
export function chainTotals(chain: ChainEntry[], now: number): ChainTotals {
  const first = chain.find((e) => e.started_at);
  const last = chain[chain.length - 1];
  let wallMs: number | null = null;
  if (first?.started_at && last) {
    const ends = chain.flatMap((e) => (e.finished_at ? [Date.parse(e.finished_at)] : []));
    const fallback = ends.length ? Math.max(...ends) : Date.parse(first.started_at);
    const end = last.finished_at ? Date.parse(last.finished_at) : isDone(last) ? fallback : now;
    wallMs = Math.max(0, end - Date.parse(first.started_at));
  }
  return {
    wallMs,
    runMs: chain.reduce((a, e) => a + (runMs(e, now) ?? 0), 0),
    turns: chain.reduce((a, e) => a + (e.num_turns ?? 0), 0),
  };
}

export interface NextRun { id: string; runIndex: number; live: boolean }

/** The run this one continued as, for the banner; null when it has no `continued_by`. */
export function nextRun(continuedBy: string | null | undefined, currentIndex: number, chain: ChainEntry[]): NextRun | null {
  if (!continuedBy) return null;
  const next = chain.find((e) => e.id === continuedBy);
  return { id: continuedBy, runIndex: next?.run_index ?? currentIndex + 1, live: next ? !isDone(next) : false };
}

/** The newest run of the chain, for the "follow" link; null when the current run is the newest or the chain is a single run. */
export function newestRun(chain: ChainEntry[], currentId: string): ChainEntry | null {
  const last = chain[chain.length - 1];
  return last && chain.length > 1 && last.id !== currentId ? last : null;
}

/** Whether a job list shows "run n" next to the id. */
export const showRunIndex = (runIndex: number | null | undefined): runIndex is number => (runIndex ?? 1) > 1;

/** Project-channel events after which a job's chain or `continued_by` may have changed, so its page refetches. */
export const jobRefreshOn = (type: string): boolean =>
  type === 'job.status' || type === 'job.finished' || type === 'request.closed' || type === 'message.delivered';
