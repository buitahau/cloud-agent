// src/chat/projectAgent.js
// Plain text in a project conversation goes to that project's agent: it answers the project's open input request, or
// (no open request) becomes the prompt of a new run. Registered after the command handler, before the orchestrator.
// A `/name` that is not a chat command is plain text too, so the repo's own `.claude/` commands work from the chat.

import { createAnswerReply } from './answerReply.js';

/**
 * @param {Object} deps
 * @param {Pick<import('../requestStore.js').RequestStore, 'openAny'>} deps.requests
 * @param {(input: { id: number, body: object, actor: string }) => ReturnType<typeof import('../jobs.js').answerRequest>} deps.answer
 * @param {import('./actions.js').ChatActions} deps.actions
 * @param {Pick<import('../repoRegistry.js').RepoRegistry, 'get'>} deps.repos
 * @param {(projectId: string) => number} [deps.getQueueInfo]   jobs of the project running or queued right now
 */
export function createProjectAgentHandler({ requests, answer, actions, repos, getQueueInfo = () => 0 }) {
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
