// src/chat/actions.js
// Pending chat actions: a `run`, `answer`, `abandon`, `cancel` or `message` that waits for a human click. Deploy projects always go through a
// card (stored assistant message with meta.action and action_state 'pending'); dev projects run /run at once. Confirm
// re-validates and executes through the same code paths as the REST routes (submitJob / answerRequest / abandonRequest),
// cancel and expiry only change the state. Every decision is audited (`chat.confirm`, `chat.cancel`).

import { isValidRepoId } from '../lib/validate.js';
import { MAX_TEXT_BYTES } from './core.js';

export const ACTION_TYPES = Object.freeze(['run', 'answer', 'abandon', 'cancel', 'message']);
/** A pending action older than this is expired on confirm. */
export const ACTION_TTL_MS = 24 * 3600 * 1000;
const NOT_OPEN = 'already answered or abandoned';

/** @param {unknown} a */
const isAction = (a) => a !== null && typeof a === 'object' && ACTION_TYPES.includes(/** @type {any} */ (a).type) && typeof /** @type {any} */ (a).project === 'string';
const failure = (status, error, extra = {}) => ({ ok: false, status, body: { error, ...extra } });

/**
 * @param {Object} deps
 * @param {import('../chatStore.js').ChatStore} deps.chatStore
 * @param {Pick<import('./core.js').ChatCore, 'post'|'authorize'>} deps.chat
 * @param {Pick<import('../repoRegistry.js').RepoRegistry, 'get'>} deps.repos
 * @param {Pick<import('../requestStore.js').RequestStore, 'get'>} deps.requests
 * @param {(input: { repo: object, body: object, ignoreBranch: boolean, actor: string }) => ReturnType<typeof import('../jobs.js').submitJob>} deps.submit
 * @param {(input: { id: number, body: object, actor: string }) => ReturnType<typeof import('../jobs.js').answerRequest>} deps.answer
 * @param {(id: number, ctx: { actor: string }) => boolean} deps.abandon
 * @param {(input: { id: string, actor: string }) => ReturnType<typeof import('../jobs.js').cancelJob>} [deps.cancel]   executes a `cancel` card
 * @param {(input: { id: string, body: { text: string }, actor: string, repoId?: string }) => ReturnType<typeof import('../jobs.js').sendToJobNow>} [deps.message]   executes a `message` card (task 021)
 * @param {(entry: { actor: string, action: string, repoId?: string|null, details?: object }) => void} [deps.insertAudit]
 * @param {() => number} [deps.now]   ms clock
 * @param {{ info: Function, error: Function }} [deps.logger]
 */
export function createChatActions({ chatStore, chat, repos, requests, submit, answer, abandon, cancel, message, insertAudit, now = Date.now, logger = console }) {
  const projectOf = (id) => (isValidRepoId(id) ? repos.get(id)?.config ?? null : null);

  function audit(actor, action, a, details) {
    try {
      insertAudit?.({ actor, action, repoId: a.project, details: { type: a.type, project: a.project, ...details } });
      logger.info(`[audit] ${actor} ${action} ${a.project} ${JSON.stringify({ type: a.type, ...details })}`);
    } catch (err) {
      logger.error(`[chat] could not audit ${action}: ${err.message}`);
    }
  }

  /** Re-check what the action needs; null when it can run. */
  function problem(a) {
    const project = projectOf(a.project);
    if (!project) return 'project not found';
    if (project.enabled === false && a.type !== 'cancel') return 'project is disabled';
    if (a.type !== 'abandon' && a.type !== 'cancel' && Buffer.byteLength(String(a.text ?? '')) > MAX_TEXT_BYTES) return `text exceeds ${MAX_TEXT_BYTES} bytes`;
    return null;
  }

  /** @returns {{ ok: true, job?: { id: string }, text: string } | { ok: false, error: string }} */
  function execute(a, actor) {
    if (a.type === 'run') {
      const out = submit({ repo: /** @type {object} */ (projectOf(a.project)), body: { prompt: a.text }, ignoreBranch: true, actor });
      return out.ok ? { ok: true, job: out.job, text: `started job ${out.job.id} on ${a.project}` } : { ok: false, error: out.body.error };
    }
    if (a.type === 'answer') {
      const out = answer({ id: a.request_id, body: { text: a.text }, actor });
      return out.ok ? { ok: true, job: out.job, text: `#${a.request_id} answered; resume job ${out.job.id} queued` } : { ok: false, error: out.body.error };
    }
    if (a.type === 'message') {
      // Re-validated here: the job may have ended since the card was proposed ("job is not running").
      const out = message({ id: a.job_id, body: { text: a.text }, actor, repoId: a.project });
      return out.ok ? { ok: true, text: `sent to job ${a.job_id}; the agent continues with your message`, jobId: a.job_id } : { ok: false, error: out.body.error };
    }
    if (a.type === 'cancel') {
      const out = cancel({ id: a.job_id, actor });
      return out.ok ? { ok: true, text: `cancelled job ${a.job_id}`, jobId: a.job_id } : { ok: false, error: out.body.error };
    }
    return abandon(a.request_id, { actor }) ? { ok: true, text: `#${a.request_id} abandoned` } : { ok: false, error: NOT_OPEN };
  }

  /**
   * The reply that stores a pending action card for `ctx` (a command handler returns it; nothing is executed).
   * @param {import('./core.js').InboundContext} ctx
   * @param {{ type: 'run'|'answer'|'abandon'|'cancel'|'message', project: string, text: string, request_id?: number, job_id?: string }} action
   */
  function card(ctx, action) {
    const deploy = projectOf(action.project)?.projectType === 'deploy';
    return {
      body: action.job_id ? `Proposed: ${action.type} job ${action.job_id} on ${action.project}` : `Proposed: ${action.type} on ${action.project}`,
      action: { ...action, ...(deploy ? { deploy: true } : {}) },
      actionState: 'pending',
      meta: { proposed_for: { message_id: ctx.message.id, author: ctx.author } },
    };
  }

  /**
   * Validate an LLM proposal (orchestrator-chat 008 AC2). Unknown fields are dropped. Nothing is executed or stored.
   * @param {unknown} raw
   * @returns {{ ok: true, action: { type: 'run'|'answer'|'abandon', project: string, text: string, request_id?: number } } | { ok: false, reason: string }}
   */
  function validateProposal(raw) {
    const a = /** @type {any} */ (raw);
    if (a === null || typeof a !== 'object' || Array.isArray(a)) return { ok: false, reason: 'not an object' };
    // `cancel` and `message` cards come only from the commands / the project agent, never from an LLM proposal.
    if (!ACTION_TYPES.includes(a.type) || a.type === 'cancel' || a.type === 'message') return { ok: false, reason: 'unknown action type' };
    if (typeof a.project !== 'string') return { ok: false, reason: 'missing project' };
    const id = a.project.trim().toLowerCase();
    const project = projectOf(id);
    if (!project) return { ok: false, reason: `unknown project ${id.slice(0, 40)}` };
    if (project.enabled === false) return { ok: false, reason: `${id} is disabled` };
    const action = { type: a.type, project: id };
    if (a.type !== 'run') {
      const req = Number.isInteger(a.request_id) ? requests.get(a.request_id) : null;
      if (!req || req.repo_id !== id) return { ok: false, reason: `request #${Number.isInteger(a.request_id) ? a.request_id : '?'} not found on ${id}` };
      if (req.state !== 'open') return { ok: false, reason: `request #${a.request_id} is ${NOT_OPEN}` };
      action.request_id = a.request_id;
    }
    // An abandon card carries a fixed text, like task 005's /abandon, because the dashboard's ActionCard needs a string `text`.
    if (a.type === 'abandon') action.text = `abandon #${a.request_id}`;
    else {
      if (typeof a.text !== 'string' || a.text.trim() === '') return { ok: false, reason: 'text is empty' };
      if (Buffer.byteLength(a.text) > MAX_TEXT_BYTES) return { ok: false, reason: `text exceeds ${MAX_TEXT_BYTES} bytes` };
      action.text = a.text;
    }
    return { ok: true, action };
  }

  return {
    card,
    validateProposal,
    /** 'dev' | 'deploy' of a project, null when it does not exist. */
    projectType: (id) => projectOf(id)?.projectType ?? null,

    /**
     * `/run <project> <prompt>`: a dev project starts a job now, a deploy project gets a pending card.
     * @param {import('./core.js').InboundContext} ctx
     * @returns {string | { body: string, meta?: object, action?: object, actionState?: string }}
     */
    run(ctx, args) {
      const m = /^(\S+)\s+([\s\S]+)$/.exec(args);
      if (!m) return 'usage: /run <project> <prompt>';
      return this.runOn(ctx, m[1].toLowerCase(), m[2]);
    },

    /**
     * Run `prompt` on a known project id (the project chat's `/run <prompt>`): same rules as `run`.
     * @param {import('./core.js').InboundContext} ctx
     * @param {string} id @param {string} prompt
     */
    runOn(ctx, id, prompt) {
      const project = projectOf(id);
      if (!project) return `unknown project ${id}`;
      if (project.enabled === false) return `${id} is disabled`;
      if (project.projectType === 'deploy') return card(ctx, { type: 'run', project: id, text: prompt });
      const out = submit({ repo: project, body: { prompt }, ignoreBranch: true, actor: ctx.author });
      if (out.ok) return { body: `started job ${out.job.id} on ${id}`, meta: { job_id: out.job.id } };
      const open = /** @type {any} */ (out.body).request;
      if (open != null) return { body: `${id} waits for an answer to #${open}; answer it (#${open} <text>) or abandon it (/abandon ${open})`, meta: { request_id: open } };
      return `${id}: ${out.body.error}`;
    },

    /**
     * Confirm a pending action. Only `pending` can be confirmed (409 otherwise); an action older than 24 h, or whose
     * request is no longer open, becomes `expired` (409).
     * @returns {{ ok: true, status: 200, body: { state: 'confirmed', job_id?: string } } | { ok: false, status: number, body: { error: string, state?: string } }}
     */
    confirm(id, { actor, channel = 'web' }) {
      const msg = chatStore.get(id);
      const a = msg?.meta?.action;
      if (!msg || !isAction(a)) return failure(404, 'action not found');
      const deploy = a.deploy === true || projectOf(a.project)?.projectType === 'deploy';
      // The capability check runs before anything is read or changed.
      if (!chat.authorize(channel, actor, 'confirm') || (deploy && !chat.authorize(channel, actor, 'confirm_deploy'))) {
        return failure(403, 'not allowed to confirm this action');
      }
      if (msg.action_state !== 'pending') return failure(409, `action is ${msg.action_state ?? 'not pending'}`, { state: msg.action_state });
      const stale = now() - Date.parse(msg.at) > ACTION_TTL_MS;
      if (stale || ((a.type === 'answer' || a.type === 'abandon') && requests.get(a.request_id)?.state !== 'open')) {
        chatStore.setActionState(id, 'pending', 'expired');
        audit(actor, 'chat.confirm', a, { message_id: id, result: 'expired' });
        return failure(409, stale ? 'action expired' : NOT_OPEN, { state: 'expired' });
      }
      if (!chatStore.setActionState(id, 'pending', 'confirmed')) return failure(409, 'action is no longer pending');
      const details = { message_id: id, proposed_for: msg.meta.proposed_for ?? null, ...(a.request_id != null ? { request: a.request_id } : {}) };

      let result;
      try {
        const bad = problem(a);
        result = bad ? { ok: false, error: bad } : execute(a, actor);
      } catch (err) {
        logger.error(`[chat] executing action ${id} failed:`, err);
        result = { ok: false, error: 'internal error' };
      }
      audit(actor, 'chat.confirm', a, { ...details, result: result.ok ? 'ok' : 'failed' });
      if (!result.ok) {
        chatStore.setActionState(id, 'confirmed', 'failed');
        chat.post(msg.conversation_id, { role: 'system', author: 'system', text: `${a.type} on ${a.project} failed: ${result.error}`, meta: { action_id: id } });
        return failure(409, result.error, { state: 'failed' });
      }
      try {
        chat.post(msg.conversation_id, {
          text: result.text, author: 'commands', meta: { command: 'confirm', action_id: id, ...(result.job || result.jobId ? { job_id: result.job?.id ?? result.jobId } : {}) },
        });
      } catch (err) {
        // The action already ran; a failed result message must not turn it into an error response.
        logger.error(`[chat] posting the result of action ${id} failed:`, err);
      }
      return { ok: true, status: 200, body: { state: 'confirmed', ...(result.job ? { job_id: result.job.id } : {}) } };
    },

    /** Cancel a pending action (409 unless `pending`). */
    cancel(id, { actor, channel = 'web' }) {
      const msg = chatStore.get(id);
      const a = msg?.meta?.action;
      if (!msg || !isAction(a)) return failure(404, 'action not found');
      if (!chat.authorize(channel, actor, 'chat')) return failure(403, 'not allowed to cancel this action');
      if (!chatStore.setActionState(id, 'pending', 'cancelled')) return failure(409, `action is ${msg.action_state ?? 'not pending'}`, { state: msg.action_state });
      audit(actor, 'chat.cancel', a, { message_id: id, proposed_for: msg.meta.proposed_for ?? null });
      return { ok: true, status: 200, body: { state: 'cancelled' } };
    },
  };
}

/** @typedef {ReturnType<typeof createChatActions>} ChatActions */
