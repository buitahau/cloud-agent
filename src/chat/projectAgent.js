// src/chat/projectAgent.js
// Plain text in a project conversation goes to that project's agent: while a job of the project runs it is sent to that
// job (task 021, deploy projects: confirmation card first); else it answers the project's open input request, or
// (no open request) becomes the prompt of a new run. Registered after the command handler, before the orchestrator.
// A `/name` that is not a chat command is plain text too, so the repo's own `.claude/` commands work from the chat.

import { createAnswerReply } from './answerReply.js';

/**
 * The job plain text goes to: the project's running job, else a pulling/queued one (`mergeable` when it is a message
 * hand-off run that still takes messages). Null when the project has no unfinished job.
 * @param {Array<{ id: string, repo_id: string, status: string, continue_reason?: string|null, handoff?: unknown }>} jobs
 * @param {string} projectId
 */
export function activeJobOf(jobs, projectId) {
  const mine = jobs.filter((j) => j.repo_id === projectId);
  const pick = mine.find((j) => j.status === 'running') ?? mine.find((j) => j.status === 'pulling') ?? mine.find((j) => j.status === 'queued');
  if (!pick) return null;
  return { id: pick.id, status: pick.status, mergeable: pick.continue_reason === 'message' && Boolean(pick.handoff) };
}

/**
 * @param {Object} deps
 * @param {Pick<import('../requestStore.js').RequestStore, 'openAny'>} deps.requests
 * @param {(input: { id: number, body: object, actor: string }) => ReturnType<typeof import('../jobs.js').answerRequest>} deps.answer
 * @param {import('./actions.js').ChatActions} deps.actions
 * @param {Pick<import('../repoRegistry.js').RepoRegistry, 'get'>} deps.repos
 * @param {(input: { id: string, body: { text: string }, actor: string, repoId?: string }) => ReturnType<typeof import('../jobs.js').sendToJobNow>} [deps.sendMessage]   enables the running-job branch
 * @param {(projectId: string) => ({ id: string, status: string, mergeable?: boolean }|null)} [deps.getActiveJob]   the project's running job, else its pulling/queued one
 * @param {(projectId: string) => number} [deps.getQueueInfo]   jobs of the project running or queued right now
 */
export function createProjectAgentHandler({ requests, answer, actions, repos, sendMessage, getActiveJob = () => null, getQueueInfo = () => 0 }) {
  const answerReply = createAnswerReply({ answer, actions }, { outOfRange: true });

  /** @type {(ctx: import('./core.js').InboundContext) => boolean} */
  return (ctx) => {
    const project = ctx.project;
    if (!project) return false;
    const reply = (body) => {
      const { body: t, meta, action, actionState } = typeof body === 'string' ? { body, meta: {} } : body;
      ctx.reply({ text: t, author: 'commands', meta: { command: 'agent', ...meta }, ...(action ? { action, actionState } : {}) });
      return true;
    };
    const text = ctx.text.trim();
    if (text === '') return false;
    const cfg = repos.get(project)?.config;
    if (!cfg) return reply(`unknown project ${project}`);
    const active = sendMessage ? getActiveJob(project) : null;
    if (active) {
      if (!ctx.authorize?.('run')) return reply('not allowed to run projects');
      if (cfg.enabled === false) return reply('project is disabled');
      if (active.status !== 'running' && !active.mergeable) {
        return reply({ body: `job ${active.id} has not started yet; send it when it runs, or /cancel it`, meta: { job_id: active.id } });
      }
      if (cfg.projectType === 'deploy') return reply(actions.card(ctx, { type: 'message', project, job_id: active.id, text }));
      const out = sendMessage({ id: active.id, body: { text }, actor: ctx.author, repoId: project });
      if (!out.ok) return reply({ body: `job ${active.id}: ${out.body.error}`, meta: { job_id: active.id } });
      return reply({ body: `sent to job ${active.id}; the agent continues with your message`, meta: { job_id: active.id } });
    }
    const open = requests.openAny(project);
    const capability = open ? 'answer' : 'run';
    if (!ctx.authorize?.(capability)) return reply(capability === 'answer' ? 'not allowed to answer requests' : 'not allowed to run projects');
    if (cfg.enabled === false) return reply('project is disabled');
    // The answer-or-run decision is taken once, from the request read here; a lost race is reported, never run.
    if (open) return reply(answerReply(ctx, open, text, { resumed: true }));
    const ahead = getQueueInfo(project);
    const out = actions.runOn(ctx, project, text);
    if (typeof out !== 'string' && out.meta?.job_id && ahead > 0) return reply({ ...out, body: `${out.body} (queued behind ${ahead} job(s))` });
    return reply(out);
  };
}
