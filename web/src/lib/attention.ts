// Wording of the input-request panel. Only type imports: test/attention.test.js loads this file in Node.
import type { AttentionReason, InputRequest } from '../api/types';

export const REASON_LABEL: Record<AttentionReason, string> = {
  asked: 'asked',
  max_turns: 'max turns',
  timeout: 'timeout',
  failed: 'failed',
};

/** Shown for a request with detail 'usage_limit' (src/worker.js planUsageLimit). */
export // Keep in sync with AUTO_CONTINUE_PROMPT in src/worker.js.
const USAGE_LIMIT_PROMPT = 'Continue where you stopped.';
export const isUsageLimit = (request: Pick<InputRequest, 'detail'>): boolean => request.detail === 'usage_limit';

/** The banner of an open usage-limit request: when it resumes by itself, or that the auto-resume limit was reached. */
export function usageLimitText(request: Pick<InputRequest, 'resume_after'>, format: (iso: string) => string = (iso) => new Date(iso).toLocaleString()): string {
  return request.resume_after ? `Usage limit reached: resumes at ${format(request.resume_after)}` : 'Usage limit reached: auto-resume limit reached';
}

export const FRESH_RUN_WARNING = 'clone projects are reset to the latest commit first';

/** Resuming a run that was killed is experimental. */
export const replyLabel = (reason: AttentionReason) => (reason === 'timeout' ? 'Resume (experimental)' : 'Send');

/** The exact project and text the agent will get: a resume sends the answer, a fresh run wraps it. */
export function outgoing(request: Pick<InputRequest, 'repo_id' | 'fresh_run_prefix'>, mode: 'resume' | 'fresh', answer: string) {
  return { project: request.repo_id, text: mode === 'fresh' ? request.fresh_run_prefix + answer : answer };
}

/** Heading of a request that can no longer be answered here. */
export function closedSummary(request: Pick<InputRequest, 'state' | 'answered_by'>): string {
  return request.answered_by ? `${request.state} by ${request.answered_by}` : request.state;
}

/** Shown for a request with detail 'interrupted' (src/interrupted.js). */
export const INTERRUPTED_LABEL = 'Interrupted by a service restart';
/** Ends option 1 when the server had to cut the pending message (src/interrupted.js CLIP_MARKER). */
export const CLIP_MARKER = '\n[…message clipped; full text in the request question]';
export const CLIPPED_WARNING = 'Pending message was clipped';

/** The one-click Resume of an interrupted request: option 1, sent as `{ option: 1 }`. Null for any other request. */
export function resumeOption(request: Pick<InputRequest, 'detail' | 'options'>): { number: 1; text: string } | null {
  return request.detail === 'interrupted' && request.options.length > 0 ? { number: 1, text: request.options[0] } : null;
}

/** Whether option 1 of an interrupted request is a pending message the server cut. */
export const pendingClipped = (request: Pick<InputRequest, 'detail' | 'options'>): boolean =>
  resumeOption(request)?.text.endsWith(CLIP_MARKER) ?? false;
