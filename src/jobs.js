// src/jobs.js
// The one way to create a job, shared by POST /<repo>/run-agent and POST /admin/api/repos/:id/run: validation, the
// open-request guard, store.create + worker.enqueue, and the `job.create` audit row.
// The worker repeats the guard when it picks the job up (src/worker.js), because a request can open in between.

import { validateRunAgentBody } from './lib/validate.js';
import { abandonRequest } from './requestStore.js';
import { STATUS } from './jobStore.js';

/** The 409 / job error text while a project has an unanswered request. */
export const waitsForAnswer = (requestId) => `project waits for an answer to #${requestId}`;

const refuse = (status, error, extra = {}) => ({ ok: false, status, body: { error, ...extra } });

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
