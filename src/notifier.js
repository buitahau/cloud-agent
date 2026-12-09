// src/notifier.js
// Proactive chat notifications (orchestrator-chat 006): templated system messages, no LLM. Driven by LIVE job
// transitions only (index.js attaches the notifier after hydrate(), so a restart never replays old events), so each
// event is posted once. Posts through the chat core, so future channels get them via subscribeOutbound().

const MAX_ERROR_CHARS = 200;
const AUTHOR = 'notifier';

/** First `max` characters, with an ellipsis when cut. */
const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}…` : text);

const VERB = Object.freeze({ failed: 'failed', timeout: 'timed out' });

/**
 * @param {Object} deps
 * @param {Pick<import('./chat/core.js').ChatCore, 'post'>} deps.chat
 * @param {Pick<import('./requestStore.js').RequestStore, 'getByJob'>} deps.requests
 * @param {string[]} [deps.conversations=['web']]   every conversation that gets the messages
 * @param {{ error: Function }} [deps.logger=console]
 */
export function createNotifier({ chat, requests, conversations = ['web'], logger = console }) {
  const send = (msg) => {
    for (const conversationId of conversations) {
      try {
        chat.post(conversationId, { role: 'system', author: AUTHOR, ...msg });
      } catch (err) {
        logger.error(`[notifier] could not post to ${conversationId}: ${err?.message ?? err}`);
      }
    }
  };

  /** The message for a finished job, or null when nobody needs to hear about it. */
  function describe(job, to) {
    const request = requests.getByJob(job.id);
    if (request) {
      let detail;
      if (request.reason === 'asked') detail = ` needs your answer: ${request.question}`;
      else if (request.reason === 'max_turns') detail = ' needs your answer: it hit the turn limit, tell it how to continue';
      else detail = ` ${VERB[request.reason] ?? request.reason}: ${clip(job.error ?? '', MAX_ERROR_CHARS)} (resume possible)`;
      return { text: `${request.code} ${job.repo_id}${detail}`, request_id: request.id, options: request.options, meta: { job_id: job.id } };
    }
    if (to === 'failed' || to === 'timeout') {
      return { text: `${job.repo_id}: job ${job.id} ${VERB[to]}: ${clip(job.error ?? '', MAX_ERROR_CHARS)}`, meta: { job_id: job.id } };
    }
    if (to === 'succeeded' && job.resume_of && job.request_id != null && !job.attention) {
      return { text: `#${job.request_id} resolved (job ${job.id})`, meta: { job_id: job.id } };
    }
    return null;
  }

  return {
    /** Pass as the job store's onTransition. Never throws. */
    onTransition(job, _from, to) {
      if (to !== 'succeeded' && to !== 'failed' && to !== 'timeout') return;
      let msg;
      try {
        msg = describe(job, to);
      } catch (err) {
        logger.error(`[notifier] could not describe job ${job.id}: ${err?.message ?? err}`);
        return;
      }
      if (msg) send(msg);
    },
  };
}
