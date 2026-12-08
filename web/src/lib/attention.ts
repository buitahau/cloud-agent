// Wording of the input-request panel. Only type imports: test/attention.test.js loads this file in Node.
import type { AttentionReason, InputRequest } from '../api/types';

export const REASON_LABEL: Record<AttentionReason, string> = {
  asked: 'asked',
  max_turns: 'max turns',
  timeout: 'timeout',
  failed: 'failed',
};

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
