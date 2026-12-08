// src/jobs.js
// The only places that create a job. submitJob (POST /<repo>/run-agent and POST /admin/api/repos/:id/run): validation,
// the open-request guard, store.create + worker.enqueue, and the `job.create` audit row. answerRequest
// (POST /admin/api/requests/:id/answer): the resume job of an input request, audited `job.resume`.
// The worker repeats the guard when it picks the job up (src/worker.js), because a request can open in between.

import fs from 'node:fs';
import { validateRunAgentBody } from './lib/validate.js';
import { abandonRequest } from './requestStore.js';
import { STATUS } from './jobStore.js';

/** The 409 / job error text while a project has an unanswered request. */
export const waitsForAnswer = (requestId) => `project waits for an answer to #${requestId}`;

const refuse = (status, error, extra = {}) => ({ ok: false, status, body: { error, ...extra } });

/** Answer size limit of answerRequest(). */
const MAX_ANSWER_BYTES = 8 * 1024;
const NOT_OPEN = 'already answered or abandoned';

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
    job = store.create({ prompt: v.prompt, branch: v.branch ?? repo.defaultBranch, repoId: repo.id, actor });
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
 * @throws {Error} if the answer cannot be stored or queued (logged; the resume job is failed)
 * @returns {{ ok: true, job: import('./jobStore.js').Job } | { ok: false, status: number, body: { error: string, fallback?: 'fresh-run' } }}
 */
export function answerRequest(deps, { id, body, actor, ip = null }) {
  const { store, worker, requests, repos } = deps;
  const logger = deps.logger ?? console;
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

  let job;
  const failJob = (error) => {
    if (job?.status === STATUS.QUEUED) store.transition(job.id, STATUS.FAILED, { error });
  };
  const details = { request: request.id };
  try {
    job = store.create({
      prompt: answer.prompt,
      branch: store.get(request.job_id)?.branch ?? repo.config.defaultBranch, // informational: a resume never syncs
      repoId: request.repo_id,
      actor,
      sessionId: request.session_id,
      resumeOf: request.job_id,
      requestId: request.id,
    });
    details.job = job.id;
    const answered = requests.tx(() => {
      if (!requests.markAnswered(request.id, { actor, answerJobId: job.id })) return false;
      requests.insertAudit({ actor, ip, action: 'job.resume', repoId: request.repo_id, details });
      return true;
    });
    if (!answered) {
      failJob('request no longer open');
      return refuse(409, NOT_OPEN);
    }
    worker.enqueue(job.id);
  } catch (err) {
    logger.error(`[jobs] could not queue the answer to #${request.id}:`, err);
    failJob('could not queue the job');
    throw err; // the app's error handler answers 500
  }
  logger.info(`[audit] ${actor}${ip ? ` (${ip})` : ''} job.resume ${request.repo_id} ${JSON.stringify(details)}`);
  return { ok: true, job };
}

/** @returns {{ ok: true, prompt: string } | { ok: false, error: string }} */
function parseAnswer(body, options) {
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
