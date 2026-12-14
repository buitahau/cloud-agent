// src/chat/answerReply.js
// Shared by the command handler (`#N <text>`, `/answer N <text>`) and the project agent handler (plain text): answer one
// open input request, or put the answer on a card for deploy projects. Returns a reply body for the chat.

import { parseAnswer } from '../jobs.js';

export const NOT_OPEN = 'already answered or abandoned';
const isNumber = (s) => /^\d{1,6}$/.test(s);

/**
 * @param {Object} deps
 * @param {(input: { id: number, body: object, actor: string }) => ReturnType<typeof import('../jobs.js').answerRequest>} deps.answer
 * @param {import('./actions.js').ChatActions} [deps.actions]   deploy projects get a pending `answer` card
 * @param {{ outOfRange?: boolean }} [opts]   `outOfRange`: a bare number outside the option range is reported as such
 *        (plain text); otherwise the validator's wording is used
 */
export function createAnswerReply({ answer, actions }, { outOfRange = false } = {}) {
  /**
   * @param {import('./core.js').InboundContext} ctx
   * @param {import('../requestStore.js').InputRequest} request
   * @param {string} rest   the answer text, or an option number when the request has options
   * @param {{ resumed?: boolean }} [o]   `resumed`: use the advisory wording for failed / timed-out jobs
   * @returns {string | { body: string, meta?: object, action?: object, actionState?: string }}
   */
  return (ctx, request, rest, { resumed = false } = {}) => {
    const id = request.id;
    const byOption = request.options.length > 0 && isNumber(rest);
    if (byOption && outOfRange && (Number(rest) < 1 || Number(rest) > request.options.length)) {
      return `#${id}: option ${Number(rest)} does not exist (1–${request.options.length})`;
    }
    if (actions?.projectType(request.repo_id) === 'deploy') {
      // Deploy projects: the exact text goes on a card; nothing runs until Confirm.
      if (request.state !== 'open') return `#${id}: ${NOT_OPEN}`;
      const picked = parseAnswer(byOption ? { option: Number(rest) } : { text: rest }, request.options);
      if (!picked.ok) return `#${id}: ${picked.error}`;
      return actions.card(ctx, { type: 'answer', project: request.repo_id, request_id: id, text: picked.prompt });
    }
    const out = answer({ id, body: byOption ? { option: Number(rest) } : { text: rest }, actor: ctx.author });
    if (out.ok) {
      const body = resumed && !request.blocking
        ? `#${id} (${request.reason === 'timeout' ? 'timed-out' : 'failed'} job) resumed with your text; use /run <prompt> for a fresh job`
        : `#${id} answered; resume job ${out.job.id} queued`;
      return { body, meta: { job_id: out.job.id } };
    }
    const hint = out.body.fallback === 'fresh-run' ? '; use fresh run on the job page' : '';
    return { body: `#${id}: ${out.body.error}${hint}`, meta: hint ? { job_id: request.job_id } : {} };
  };
}
