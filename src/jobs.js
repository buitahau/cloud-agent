// src/jobs.js
// The only places that create a job. submitJob (POST /<repo>/run-agent and POST /admin/api/repos/:id/run): validation,
// the open-request guard, store.create + worker.enqueue, and the `job.create` audit row. answerRequest
// (POST /admin/api/requests/:id/answer): the resume job of an input request, audited `job.resume`. freshRunFromRequest
// (POST /admin/api/requests/:id/fresh-run): a new run that carries the request's context, audited `job.create`.
// The worker repeats the guard when it picks the job up (src/worker.js), because a request can open in between.

import fs from 'node:fs';
import { validateRunAgentBody } from './lib/validate.js';
import { abandonRequest } from './requestStore.js';
import { clipBytes } from './lib/clip.js';
import { STATUS, TERMINAL_STATUSES } from './jobStore.js';

/** The 409 / job error text while a project has an unanswered request. */
export const waitsForAnswer = (requestId) => `project waits for an answer to #${requestId}`;

const refuse = (status, error, extra = {}) => ({ ok: false, status, body: { error, ...extra } });

/** Request reasons that are advisory (no question was asked): their resume run has continue_reason `resume`. */
export const ADVISORY_REASONS = new Set(['failed', 'timeout', 'interrupted']);
const CHAIN_REASONS = new Set(['answer', 'message', 'auto_continue', 'usage_limit', 'resume']);

/**
 * The one place that creates a run of a chain (ADR-0006): a job on the previous run's session, with the chain fields
 * and `resume_of` set. It does not enqueue. `handoff: true` marks a run the worker starts itself, so pump() skips it.
 * When the previous run is already terminal, `continued_by` is persisted here; when it is still running, the caller
 * puts the returned `prevPatch` into the previous run's final `store.transition`, so the terminal transition carries it.
 *
 * @param {import('./jobStore.js').JobStore} store
 * @param {Pick<import('./jobStore.js').Job, 'id'|'chain_id'|'run_index'|'repo_id'|'session_id'|'branch'|'status'>} prev
 * @param {{ prompt: string, reason: string, actor: string|null, handoff?: boolean, requestId?: number|null, branch?: string }} input
 * @returns {{ next: import('./jobStore.js').Job, prevPatch: { continued_by: string } }}
 */
export function createChainRun(store, prev, { prompt, reason, actor, handoff = false, requestId = null, branch }) {
  if (!CHAIN_REASONS.has(reason)) throw new Error(`unknown continue reason "${reason}"`);
  const next = store.create({
    prompt,
    branch: branch ?? prev.branch,
    repoId: prev.repo_id,
    actor,
    sessionId: /** @type {string} */ (prev.session_id),
    resumeOf: prev.id,
    requestId,
    chainOf: prev,
    continueReason: reason,
    handoff,
  });
  const prevPatch = { continued_by: next.id };
  if (TERMINAL_STATUSES.has(prev.status)) store.setContinuedBy(prev.id, next.id);
  return { next, prevPatch };
}

/** How long sendToJob() waits for the interrupt and the handoff before it answers without `next_job_id`. */
export const MESSAGE_HANDOFF_WAIT_MS = 2000;

/**
 * Deliver a message to a running job (task 018): the running claude is interrupted and the same session continues with the
 * message as the next prompt (a chain run, `continue_reason = 'message'`, no git sync, same repo lock). Durable before it
 * returns: the worker has stored the message on the job (AC1b). Audited `job.message` with `{ job, next_job, bytes }`, never the text.
 *
 * @param {Object} deps
 * @param {import('./jobStore.js').JobStore} deps.store
 * @param {Pick<import('./worker.js').Worker, 'interject'>} deps.worker
 * @param {import('./requestStore.js').RequestStore} [deps.requests]
 * @param {Pick<import('./repoRegistry.js').RepoRegistry, 'get'>} [deps.repos]
 * @param {number} [deps.messageHandoffWaitMs=MESSAGE_HANDOFF_WAIT_MS]
 * @param {{ info: Function, error: Function }} [deps.logger=console]
 * @param {Object} input
 * @param {string} input.id
 * @param {unknown} input.body    { text: string } (1 byte to 8 kB)
 * @param {string} input.actor
 * @param {string|null} [input.ip]
 * @param {string} [input.repoId]   when given, a job of another repo is "not found"
 * @returns {Promise<{ ok: true, id: string, status: string, delivered_via: 'interrupt'|'stream', next_job_id: string|null }
 *                  | { ok: false, status: number, body: { error: string, request?: number } }>}
 */
export async function sendToJob(deps, input) {
  const accepted = acceptMessage(deps, input);
  if (!accepted.ok) return accepted;
  const waitMs = deps.messageHandoffWaitMs ?? MESSAGE_HANDOFF_WAIT_MS;
  let timer;
  const nextJobId = await Promise.race([
    accepted.next,
    new Promise((resolve) => { timer = setTimeout(() => resolve(null), waitMs); }),
  ]);
  clearTimeout(timer);
  return accepted.finish(nextJobId);
}

/**
 * The synchronous part of sendToJob (validation, `worker.interject`), without waiting for the handoff: the chat's
 * confirmation cards (task 021) use it through `sendToJobNow`. `finish(nextJobId)` audits `job.message` and builds the result.
 */
function acceptMessage(deps, { id, body, actor, ip = null, repoId }) {
  const { store, worker, requests } = deps;
  const logger = deps.logger ?? console;
  const job = store.get(id);
  if (!job || (repoId !== undefined && job.repo_id !== repoId)) return refuse(404, 'job not found');
  const { text } = /** @type {Record<string, unknown>} */ (body ?? {});
  if (typeof text !== 'string' || text.trim() === '') return refuse(400, 'text must be a non-empty string');
  if (Buffer.byteLength(text) > MAX_ANSWER_BYTES) return refuse(400, `text exceeds ${MAX_ANSWER_BYTES} bytes`);
  const repo = deps.repos?.get(job.repo_id);
  if (repo && repo.config?.enabled === false) return refuse(409, 'project disabled');
  if (TERMINAL_STATUSES.has(job.status)) {
    let open = null;
    try { open = requests?.getByJob(id); } catch { /* the plain refusal still applies */ }
    return refuse(409, 'job is not running', open && open.state === 'open' ? { request: open.id } : {});
  }
  const notStarted = () => refuse(409, 'job has not started yet; send it when it runs or cancel it');
  const mergeable = job.continue_reason === 'message' && job.handoff;
  if ((job.status === STATUS.QUEUED || job.status === STATUS.PULLING) && !mergeable) return notStarted();

  const res = worker.interject(id, text, actor);
  if (!res.ok) {
    if (res.reason === 'claude has not started yet' || res.reason === 'job has not started yet') return notStarted();
    if (res.reason === 'job not found') return refuse(404, 'job not found');
    return refuse(409, res.reason);
  }
  const finish = (nextJobId) => {
    const bytes = Buffer.byteLength(text);
    if (requests) {
      // The message is accepted: a failed audit write is logged, not reported as a failed delivery.
      try {
        const details = { job: id, next_job: nextJobId, bytes };
        requests.insertAudit({ actor, ip, action: 'job.message', repoId: job.repo_id, details });
        logger.info(`[audit] ${actor}${ip ? ` (${ip})` : ''} job.message ${job.repo_id} ${JSON.stringify(details)}`);
      } catch (err) {
        logger.error(`[jobs] could not audit job.message for ${id}:`, err);
      }
    }
    return { ok: /** @type {const} */ (true), id, status: store.get(id)?.status ?? job.status, delivered_via: res.via ?? 'interrupt', next_job_id: nextJobId };
  };
  return { ok: /** @type {const} */ (true), next: res.next, finish };
}

/**
 * Like sendToJob but synchronous: it does not wait for the resume run to exist (`next_job_id` is null). For the chat's
 * confirmation cards, whose confirm path is synchronous (task 021).
 * @returns {ReturnType<typeof refuse> | { ok: true, id: string, status: string, delivered_via: 'interrupt'|'stream', next_job_id: null }}
 */
export function sendToJobNow(deps, input) {
  const accepted = acceptMessage(deps, input);
  return accepted.ok ? accepted.finish(null) : accepted;
}

/** The 202 body of the messages routes, built in one place for the public and the admin route. */
export function toMessageResponse(out) {
  return { id: out.id, status: out.status, delivered_via: out.delivered_via, next_job_id: out.next_job_id };
}

/** Answer size limit of answerRequest(). */
export const MAX_ANSWER_BYTES = 8 * 1024;
const NOT_OPEN = 'already answered or abandoned';
/** Prompt size limits of freshRunFromRequest(). */
const MAX_ORIGINAL_PROMPT_BYTES = 4 * 1024;
const MAX_FRESH_PROMPT_BYTES = 16 * 1024;

/**
 * @param {Object} deps
 * @param {import('./jobStore.js').JobStore} deps.store
 * @param {Pick<import('./worker.js').Worker, 'enqueue'>} deps.worker
 * @param {import('./requestStore.js').RequestStore} [deps.requests]   omitted = no guard and no audit rows
 * @param {{ info: Function, error: Function }} [deps.logger=console]
 * @param {Object} input
 * @param {{ id: string, enabled?: boolean, defaultBranch: string, sourcePath?: string|null }} input.repo   an existing repo's config
 * @param {unknown} input.body      the raw request body { prompt, branch?, force? }; `force: true` abandons an open
 *                                  blocking request instead of refusing
 * @param {boolean} [input.ignoreBranch=false]   always use the default branch (admin run)
 * @param {string} input.actor       "api" or the admin user
 * @param {string|null} [input.ip]
 * @param {number} [input.maxPromptBytes]
 * @throws {Error} if the job cannot be created or queued (logged; an abandoned request stays abandoned)
 * @returns {{ ok: true, job: import('./jobStore.js').Job } | { ok: false, status: number, body: { error: string, request?: number } }}
 */
export function submitJob(deps, { repo, body, ignoreBranch = false, actor, ip = null, maxPromptBytes }) {
  const { store, worker, requests } = deps;
  const logger = deps.logger ?? console;
  if (repo.enabled === false) return refuse(409, 'repo disabled');
  const fields = /** @type {Record<string, unknown>} */ (body ?? {});
  const branch = ignoreBranch ? undefined : fields.branch;
  if (repo.sourcePath != null && branch !== undefined) return refuse(400, 'branch is not supported for in-place projects');
  // A body that is not an object is passed through unchanged, so the validator reports its shape.
  const isObject = typeof body === 'object' && body !== null && !Array.isArray(body);
  const v = validateRunAgentBody(isObject ? { ...fields, branch } : body);
  if (!v.ok) return refuse(400, v.error);
  const { force } = fields;
  if (force !== undefined && force !== null && typeof force !== 'boolean') return refuse(400, 'force must be a boolean');
  if (maxPromptBytes !== undefined && Buffer.byteLength(v.prompt) > maxPromptBytes) {
    return refuse(400, `prompt exceeds ${maxPromptBytes} bytes`);
  }

  const open = requests?.openBlocking(repo.id);
  if (open) {
    if (force !== true) return refuse(409, waitsForAnswer(open.id), { request: open.id });
    abandonRequest(requests, open.id, { actor, ip, details: { forced: true }, log: logger });
  }

  let job;
  try {
    job = store.create({ prompt: v.prompt, branch: v.branch ?? repo.defaultBranch, repoId: repo.id, actor, long: v.long });
    worker.enqueue(job.id);
  } catch (err) {
    logger.error(`[jobs] could not queue a job for ${repo.id}:`, err);
    if (job?.status === STATUS.QUEUED) store.transition(job.id, STATUS.FAILED, { error: 'could not queue the job' });
    throw err; // the app's error handler answers 500
  }
  if (requests) {
    // The job is already queued: a failed audit write is logged, not reported as a failed submission.
    try {
      requests.insertAudit({ actor, ip, action: 'job.create', repoId: repo.id, details: { job: job.id } });
      logger.info(`[audit] ${actor}${ip ? ` (${ip})` : ''} job.create ${repo.id} ${JSON.stringify({ job: job.id })}`);
    } catch (err) {
      logger.error(`[jobs] could not audit job.create for ${job.id}:`, err);
    }
  }
  return { ok: true, job };
}

/**
 * Answer an open input request: queue a job that resumes its session in the same folder, with the answer as prompt
 * (docs/adr/0002). Fully synchronous on purpose: the dequeue guard (worker.js) relies on the resume job being created
 * after every job already queued, and on no pump pass seeing the request `answered` before that job exists.
 *
 * @param {Object} deps
 * @param {import('./jobStore.js').JobStore} deps.store
 * @param {Pick<import('./worker.js').Worker, 'enqueue'>} deps.worker
 * @param {import('./requestStore.js').RequestStore} deps.requests
 * @param {Pick<import('./repoRegistry.js').RepoRegistry, 'get'>} deps.repos
 * @param {{ info: Function, error: Function }} [deps.logger=console]
 * @param {Object} input
 * @param {number|null} input.id     request id
 * @param {unknown} input.body       { text: string } or { option: n } (1-based index into the request's options)
 * @param {string} input.actor
 * @param {string|null} [input.ip]
 * @param {string} [input.action='job.resume']   audit action (`job.auto_resume` for the usage-limit timer, task 023)
 * @throws {Error} if the answer cannot be stored or queued (logged; the resume job is failed)
 * @returns {{ ok: true, job: import('./jobStore.js').Job } | { ok: false, status: number, body: { error: string, fallback?: 'fresh-run' } }}
 */
export function answerRequest(deps, { id, body, actor, ip = null, action = 'job.resume' }) {
  const { store, requests, repos } = deps;
  const request = id === null ? null : requests.get(id);
  if (!request) return refuse(404, 'request not found');
  if (request.state !== 'open') return refuse(409, NOT_OPEN);
  const answer = parseAnswer(body, request.options);
  if (!answer.ok) return refuse(400, answer.error);

  const repo = repos.get(request.repo_id);
  const freshRun = (error) => refuse(409, error, { fallback: 'fresh-run' });
  if (!repo) return freshRun('project was deleted');
  if (repo.config.enabled === false) return freshRun('project is disabled');
  if (realpathOrNull(repo.workspaceDir) !== request.cwd) return freshRun('project workspace is not the folder this session ran in');

  return queueAnswerJob(deps, {
    request,
    actor,
    ip,
    action,
    details: { request: request.id },
    job: {
      prompt: answer.prompt,
      requestId: request.id,
      // An evicted asking job is unknown: its stub starts the chain at the asking run.
      prev: store.get(request.job_id) ?? {
        id: request.job_id, chain_id: request.job_id, run_index: 1, repo_id: request.repo_id,
        session_id: request.session_id, branch: repo.config.defaultBranch, status: STATUS.SUCCEEDED,
      },
      reason: request.detail === 'usage_limit' ? 'usage_limit' : ADVISORY_REASONS.has(request.reason) ? 'resume' : 'answer',
    },
    claim: (jobId) => requests.markAnswered(request.id, { actor, answerJobId: jobId }),
  });
}

/**
 * Answer an input request with a NEW run (new session, normal git sync) whose prompt carries the original prompt, the
 * question and the answer, for when the session cannot be resumed. Accepts an open request, or an answered one whose
 * answer job failed before claude started (docs/adr/0002). Synchronous for the same reason as answerRequest().
 *
 * @param {Parameters<typeof answerRequest>[0]} deps
 * @param {Parameters<typeof answerRequest>[1]} input
 * @throws {Error} if the answer cannot be stored or queued (logged; the new job is failed)
 * @returns {{ ok: true, job: import('./jobStore.js').Job } | { ok: false, status: number, body: { error: string, request?: number } }}
 */
export function freshRunFromRequest(deps, { id, body, actor, ip = null }) {
  const { store, requests, repos } = deps;
  const request = id === null ? null : requests.get(id);
  if (!request) return refuse(404, 'request not found');
  const retry = request.state === 'answered' && failedBeforeClaude(store.get(request.answer_job_id));
  if (request.state !== 'open' && !retry) return refuse(409, NOT_OPEN);
  const answer = parseAnswer(body, request.options);
  if (!answer.ok) return refuse(400, answer.error);

  const repo = repos.get(request.repo_id)?.config;
  if (!repo) return refuse(409, 'project was deleted');
  if (repo.enabled === false) return refuse(409, 'repo disabled');
  // The submit-time guard, skipped only for the request being answered.
  const other = requests.openBlocking(request.repo_id);
  if (other && other.id !== request.id) return refuse(409, waitsForAnswer(other.id), { request: other.id });

  return queueAnswerJob(deps, {
    request,
    actor,
    ip,
    action: 'job.create',
    details: { fresh_run_of: request.id },
    job: {
      prompt: freshPrompt(request, answer.prompt),
      // The branch the asking job ran on; in-place projects have no branch to pick.
      branch: (repo.sourcePath == null && store.get(request.job_id)?.branch) || repo.defaultBranch,
      freshRunOf: request.id,
    },
    claim: (jobId) => (retry
      ? requests.reanswer(request.id, { actor, answerJobId: jobId, previousJobId: request.answer_job_id })
      : requests.markAnswered(request.id, { actor, answerJobId: jobId })),
  });
}

/**
 * Create the job that answers a request, then claim the request and audit in one transaction, then enqueue.
 * A claim that changes nothing fails the job and returns 409, so it is never left queued.
 */
function queueAnswerJob(deps, { request, actor, ip, action, details, job: input, claim }) {
  const { store, worker, requests } = deps;
  const logger = deps.logger ?? console;
  let job;
  const linkBefore = input.prev ? store.get(input.prev.id)?.continued_by ?? null : null;
  const failJob = (error) => {
    if (job?.status === STATUS.QUEUED) store.transition(job.id, STATUS.FAILED, { error });
    // the chain does not continue into a failed queueing; only undo our own link, restoring what was there
    if (input.prev && job && store.get(input.prev.id)?.continued_by === job.id) store.setContinuedBy(input.prev.id, linkBefore);
  };
  try {
    if (input.prev) {
      // branch: informational, a resume never syncs
      job = createChainRun(store, input.prev, { prompt: input.prompt, reason: input.reason, actor, requestId: input.requestId }).next;
    } else {
      job = store.create({ ...input, repoId: request.repo_id, actor });
    }
    details.job = job.id;
    const claimed = requests.tx(() => {
      if (!claim(job.id)) return false;
      requests.insertAudit({ actor, ip, action, repoId: request.repo_id, details });
      return true;
    });
    if (!claimed) {
      failJob('request no longer open');
      return refuse(409, NOT_OPEN);
    }
    worker.enqueue(job.id);
  } catch (err) {
    logger.error(`[jobs] could not queue the answer to #${request.id}:`, err);
    failJob('could not queue the job');
    throw err; // the app's error handler answers 500
  }
  logger.info(`[audit] ${actor}${ip ? ` (${ip})` : ''} ${action} ${request.repo_id} ${JSON.stringify(details)}`);
  return { ok: true, job };
}

/**
 * Cancel one job (task 005). A queued job is `cancelled` at once; a pulling or running one is killed and ends
 * `cancelled` shortly after (the answer still shows its current status). Idempotent while the kill is in progress.
 * Audited `job.cancel` with `{ job, from }`.
 *
 * @param {Object} deps
 * @param {import('./jobStore.js').JobStore} deps.store
 * @param {Pick<import('./worker.js').Worker, 'cancel'>} deps.worker
 * @param {import('./requestStore.js').RequestStore} [deps.requests]   omitted = no audit row
 * @param {{ info: Function, error: Function }} [deps.logger=console]
 * @param {Object} input
 * @param {string} input.id
 * @param {string} [input.repoId]   when given, a job of another repo is "not found"
 * @param {string} input.actor      "api" or the admin user
 * @param {string|null} [input.ip]
 * @returns {{ ok: true, job: import('./jobStore.js').Job } | { ok: false, status: number, body: { error: string } }}
 */
export function cancelJob(deps, { id, repoId, actor, ip = null }) {
  const { store, worker, requests } = deps;
  const logger = deps.logger ?? console;
  const job = store.get(id);
  if (!job || (repoId !== undefined && job.repo_id !== repoId)) return refuse(404, 'job not found');
  const finished = () => refuse(409, 'job already finished');
  if (TERMINAL_STATUSES.has(job.status)) return finished();
  const from = job.status;
  const outcome = worker.cancel(id, actor);
  if (!outcome) return finished();
  // A repeat while the kill is in progress answers 202 but leaves no second audit row: this call started nothing.
  if (requests && outcome !== 'pending') {
    // The cancel is done: a failed audit write is logged, not reported as a failed cancel.
    try {
      requests.insertAudit({ actor, ip, action: 'job.cancel', repoId: job.repo_id, details: { job: id, from } });
      logger.info(`[audit] ${actor}${ip ? ` (${ip})` : ''} job.cancel ${job.repo_id} ${JSON.stringify({ job: id, from })}`);
    } catch (err) {
      logger.error(`[jobs] could not audit job.cancel for ${id}:`, err);
    }
  }
  // A message that was waiting for its handoff is dropped with the job (task 018): the reply says so.
  return { ok: true, job, ...(job.pending_message ? { dropped_pending_message: true } : {}) };
}

/** An evicted job (undefined) is unknown, so it does not count. */
const failedBeforeClaude = (job) => job?.status === STATUS.FAILED && !job.claude?.session_id;

/**
 * What a fresh run's prompt holds before the answer text, so the dashboard can show the exact text before sending.
 * @param {import('./requestStore.js').InputRequest} request
 */
export const freshRunPromptPrefix = (request) => freshPrompt(request, '');

/** Only the question is clipped to fit: the original prompt and the answer have their own, smaller limits. */
function freshPrompt(request, answer) {
  const head = `${clipBytes(request.prompt, MAX_ORIGINAL_PROMPT_BYTES)}\n\n---\n\nThe previous run stopped with: `;
  const tail = `\nAnswer: ${answer}`;
  const room = MAX_FRESH_PROMPT_BYTES - Buffer.byteLength(head) - Buffer.byteLength(tail);
  // Only `asked` requests have a question; the others are described by their reason.
  return head + clipBytes(request.question || request.reason, room) + tail;
}

/** @returns {{ ok: true, prompt: string } | { ok: false, error: string }} */
export function parseAnswer(body, options) {
  const { text, option } = /** @type {Record<string, unknown>} */ (body ?? {});
  const has = (v) => v !== undefined && v !== null; // form clients send unset fields as null
  if (has(text) === has(option)) return { ok: false, error: 'send either "text" or "option"' };
  if (has(option)) {
    if (!Number.isInteger(option) || option < 1 || option > options.length) {
      return { ok: false, error: options.length ? `option must be an integer between 1 and ${options.length}` : 'this request has no options' };
    }
    return { ok: true, prompt: options[option - 1] };
  }
  if (typeof text !== 'string' || text.trim() === '') return { ok: false, error: 'text must be a non-empty string' };
  if (Buffer.byteLength(text) > MAX_ANSWER_BYTES) return { ok: false, error: `text exceeds ${MAX_ANSWER_BYTES} bytes` };
  return { ok: true, prompt: text };
}

function realpathOrNull(dir) {
  try { return fs.realpathSync(dir); } catch { return null; }
}
