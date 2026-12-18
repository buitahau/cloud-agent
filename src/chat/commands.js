// src/chat/commands.js
// Deterministic slash commands (no LLM, no claude process): /status, /running, /stuck, /help. Answered from the
// digest. /answer, /abandon and `#<code>` act on input requests when the request deps are given (task 004); /run and
// the deploy-project cards need `actions` (src/chat/actions.js, task 005), without it /run is delegated.

import { TERMINAL_STATUSES } from '../jobStore.js';
import { renderDigestText, duration } from '../digest.js';
import { createAnswerReply, NOT_OPEN } from './answerReply.js';

/** Commands answered here. */
export const COMMANDS = Object.freeze([
  ['/status [project]', 'status of every project, or one project with its status file'],
  ['/running', 'running and queued jobs with elapsed and silent time'],
  ['/stuck', 'projects waiting for an answer'],
  ['/answer <code> <text>', 'answer an open request (also: #<code> <text>)'],
  ['/abandon <code>', 'abandon an open request'],
  ['/run <project> <prompt>', 'start a run on a project'],
  ['/cancel <job id>', 'cancel a queued or running job'],
  ['/help', 'this list'],
]);
/** `/help` inside a project conversation: the commands act on that project. */
export const PROJECT_COMMANDS = Object.freeze([
  ['/status [project]', 'status of this project with its status file (or of another project)'],
  ['/running', 'running and queued jobs of this project'],
  ['/stuck', 'whether this project waits for an answer'],
  ['/answer <code> <text>', 'answer an open request of this project (also: #<code> <text>)'],
  ['/abandon <code>', 'abandon an open request of this project'],
  ['/run <prompt>', 'start a run on this project'],
  ['/cancel [job id]', 'cancel the running job of this project (else its oldest queued job), or the given job'],
  ['/ask <question>', 'ask the assistant about this project (one turn, no tools)'],
  ['/help', 'this list'],
]);
const codeOf = (token) => {
  const m = /^#?(\d{1,16})$/.exec(token ?? '');
  return m ? Number(m[1]) : null;
};

/**
 * @param {string} text
 * @returns {{ name: string, args: string }|null}  `/Name args` -> {name: 'name', args}; `#12 ...` -> {name: '#12', args};
 *          null for free text
 */
export function parseCommand(text) {
  const t = String(text ?? '').trim();
  // A slash-path such as `/etc/hosts` has a `/` inside the first word, so it is free text, not a command.
  const m = /^\/([^\s/]*)(?:\s+([\s\S]*))?$/.exec(t) ?? /^(#\d+)(?:\s+([\s\S]*))?$/.exec(t);
  if (!m) return null;
  return { name: m[1].toLowerCase(), args: (m[2] ?? '').trim() };
}

/** Names handled by the command handler; any other `/name` is an unknown command (plain text in a project chat). */
export const KNOWN_COMMANDS = Object.freeze(['status', 'running', 'stuck', 'answer', 'abandon', 'run', 'cancel', 'ask', 'help']);
export const isKnownCommand = (name) => name.startsWith('#') || KNOWN_COMMANDS.includes(name);
/** The last line of `/help` in a project conversation. */
export const PROJECT_PLAIN_TEXT_RULE = 'Plain text (and repo slash commands such as /implement-ticket …) goes to the agent: it answers the open question #N, or starts a new job. While a job runs, plain text goes to that job.';

const text = (t, command) => ({ text: t, author: 'commands', meta: { command } });

/**
 * @param {Object} deps
 * @param {(opts?: { project?: string|null }) => import('../digest.js').Digest} deps.getDigest
 * @param {Pick<import('../requestStore.js').RequestStore, 'get'>} [deps.requests]   with `answer` and `abandon`, enables
 *        /answer, /abandon and #<code>; without them those stay delegated
 * @param {(input: { id: number, body: object, actor: string }) => ReturnType<typeof import('../jobs.js').answerRequest>} [deps.answer]
 * @param {(id: number, ctx: { actor: string }) => boolean} [deps.abandon]   false when the request was not open
 * @param {import('./actions.js').ChatActions} [deps.actions]   enables /run; answers and abandons of deploy projects
 *        become pending action cards instead of executing
 * @param {Pick<import('../jobStore.js').JobStore, 'get'|'list'>} [deps.jobs]   with `cancel`, enables /cancel
 * @param {(input: { id: string, actor: string }) => ReturnType<typeof import('../jobs.js').cancelJob>} [deps.cancel]
 * @param {(ctx: import('./core.js').InboundContext) => boolean} [deps.ask]   `/ask <question>` in a project chat: queues
 *        one scoped assistant turn (orchestrator.ask); without it /ask is "not available yet"
 */
export function createCommandHandler({ getDigest, requests, answer, abandon, actions, ask, jobs, cancel }) {
  const cancelEnabled = Boolean(jobs && cancel);
  const requestsEnabled = Boolean(requests && answer && abandon);
  const answerReply = createAnswerReply({ answer, actions });
  const status = (ctx, args) => {
    const id = args.split(/\s+/)[0].toLowerCase() || ctx.project || '';
    if (!id) return renderDigestText(getDigest());
    const digest = getDigest({ project: id });
    if (digest.projects.length === 0) return `unknown project ${id}; try /status`;
    const [p] = digest.projects;
    const body = renderDigestText(digest);
    if (p.status_text == null) return body;
    return `${body}\n\n--- status file${p.status_truncated ? ' (truncated)' : ''} ---\n${p.status_text}`;
  };

  const running = (ctx) => {
    const lines = [];
    for (const p of getDigest(ctx.project ? { project: ctx.project } : undefined).projects) {
      const r = p.run;
      if (r.state === 'running') {
        lines.push(`${p.id} ${r.job_id} running ${duration(r.elapsed_seconds)}${r.turns != null ? `, ${r.turns} turn${r.turns === 1 ? '' : 's'}` : ''}${r.last_tool ? `, last tool ${r.last_tool}` : ''}, silent ${duration(r.silent_seconds)}${r.queued ? ` (+${r.queued} queued)` : ''}`);
      } else if (r.state === 'queued') {
        lines.push(`${p.id} ${r.count} queued (not started)`);
      }
    }
    return lines.length ? lines.join('\n') : 'nothing is running';
  };

  const stuck = (ctx) => {
    const open = getDigest(ctx.project ? { project: ctx.project } : undefined).projects.filter((p) => p.open_request);
    const lines = open.map((p) => `${p.open_request.code} ${p.id} — ${p.open_request.reason} — ${p.open_request.question}`);
    return {
      body: lines.length ? lines.join('\n') : 'no project needs an answer',
      meta: { request_ids: open.map((p) => codeOf(p.open_request.code)).filter((n) => n !== null) },
    };
  };

  const foreign = (id, request) => `request #${id} belongs to ${request.repo_id}; answer it in the global chat or in that project's chat`;

  /** `/answer <code> <text>` and `#<code> <text>`: `text` that is a number picks that option when the request has options. */
  const answerCmd = (ctx, codeToken, rest) => {
    const id = codeOf(codeToken);
    if (id === null || !rest) return 'usage: /answer <code> <text>  or  #<code> <text or option number>';
    const request = requests.get(id);
    if (!request) return `request #${id} not found`;
    if (ctx.project && request.repo_id !== ctx.project) return foreign(id, request);
    return answerReply(ctx, request, rest);
  };

  const abandonCmd = (ctx, args) => {
    const id = codeOf(args.split(/\s+/)[0]);
    if (id === null) return 'usage: /abandon <code>';
    const request = requests.get(id);
    if (!request) return `request #${id} not found`;
    if (ctx.project && request.repo_id !== ctx.project) return foreign(id, request);
    if (actions?.projectType(request.repo_id) === 'deploy') {
      if (request.state !== 'open') return `#${id}: ${NOT_OPEN}`;
      return actions.card(ctx, { type: 'abandon', project: request.repo_id, request_id: id, text: `abandon #${id}` });
    }
    return abandon(id, { actor: ctx.author }) ? `#${id} abandoned` : `#${id}: ${NOT_OPEN}`;
  };

  const cancelled = (id) => ({ body: `cancelled job ${id}`, meta: { job_id: id } });

  /** `/cancel [job id]` (task 006): the job to stop, or the reason there is none. */
  const cancelCmd = (ctx, args) => {
    const token = args.split(/\s+/)[0];
    let job;
    if (token) {
      job = jobs.get(token);
      if (!job) return `job ${token} not found`;
      if (ctx.project && job.repo_id !== ctx.project) return `job ${token} is not in this project`;
    } else if (!ctx.project) {
      return 'usage: /cancel <job id>';
    } else {
      const mine = jobs.list().filter((j) => j.repo_id === ctx.project);
      job = mine.find((j) => j.status === 'running' || j.status === 'pulling') ?? mine.find((j) => j.status === 'queued');
      if (!job) {
        const waiting = requests?.listOpen?.({ repoId: ctx.project }).find((r) => r.resume_after);
        if (waiting) {
          const at = new Date(waiting.resume_after).toLocaleString('en-GB', { timeZone: 'UTC', timeZoneName: 'short' });
          return { body: `nothing running on ${ctx.project}; request #${waiting.id} will auto-resume at ${at}, abandon it to stop`, meta: { request_id: waiting.id, resume_after: waiting.resume_after } };
        }
        return `nothing to cancel on ${ctx.project}`;
      }
    }
    if (TERMINAL_STATUSES.has(job.status)) return `job ${job.id}: job already finished`;
    if (actions?.projectType(job.repo_id) === 'deploy') {
      return actions.card(ctx, { type: 'cancel', project: job.repo_id, job_id: job.id, text: `cancel job ${job.id}` });
    }
    const out = cancel({ id: job.id, actor: ctx.author });
    return out.ok ? cancelled(job.id) : `job ${job.id}: ${out.body.error}`;
  };

  const help = (ctx) => {
    const lines = (ctx.project ? PROJECT_COMMANDS : COMMANDS).map(([usage, desc]) => `${usage} — ${desc}`);
    return (ctx.project ? [...lines, PROJECT_PLAIN_TEXT_RULE] : lines).join('\n');
  };

  /** @type {(ctx: import('./core.js').InboundContext) => boolean} */
  return (ctx) => {
    const cmd = parseCommand(ctx.text);
    if (!cmd) return false;
    // In a project chat an unknown /name is plain text for the project agent (task 012).
    if (ctx.project && !isKnownCommand(cmd.name)) return false;
    const isRequestCmd = cmd.name.startsWith('#') || cmd.name === 'answer' || cmd.name === 'abandon';
    if ((cmd.name === 'run' && !actions) || (cmd.name === 'cancel' && !cancelEnabled) || (isRequestCmd && !requestsEnabled)) return false;
    const reply = (body, name) => {
      const { body: t, meta, action, actionState } = typeof body === 'string' ? { body, meta: {} } : body;
      ctx.reply({ ...text(t, name), meta: { command: name, ...meta }, ...(action ? { action, actionState } : {}) });
      return true;
    };
    if (isRequestCmd) {
      const name = cmd.name === 'abandon' ? 'abandon' : 'answer';
      // The capability check runs before anything is read or changed.
      if (!ctx.authorize?.('answer')) return reply(`not allowed to ${name} requests`, name);
      if (name === 'abandon') return reply(abandonCmd(ctx, cmd.args), name);
      if (cmd.name === 'answer') {
        const [code, ...rest] = cmd.args.split(/\s+/);
        return reply(answerCmd(ctx, code, cmd.args.slice(code.length).trim()), name);
      }
      return reply(answerCmd(ctx, cmd.name, cmd.args), name);
    }
    switch (cmd.name) {
      case 'run':
        if (!ctx.authorize?.('run')) return reply('not allowed to run projects', 'run');
        if (ctx.project) return reply(cmd.args ? actions.runOn(ctx, ctx.project, cmd.args) : 'usage: /run <prompt>', 'run');
        return reply(actions.run(ctx, cmd.args), 'run');
      case 'cancel':
        if (!ctx.authorize?.('run')) return reply('not allowed to cancel jobs', 'cancel');
        return reply(cancelCmd(ctx, cmd.args), 'cancel');
      case 'status': return reply(status(ctx, cmd.args), 'status');
      case 'running': return reply(running(ctx), 'running');
      case 'stuck': return reply(stuck(ctx), 'stuck');
      case 'help': return reply(help(ctx), 'help');
      case 'ask':
        if (!ctx.project) return reply('use plain text in the global chat', 'ask');
        if (!cmd.args) return reply('usage: /ask <question>', 'ask');
        if (!ask) return reply('/ask is not available yet', 'ask');
        return ask(ctx); // the assistant replies later; the message stays pending until then
      default: return reply('unknown command, see /help', 'unknown');
    }
  };
}
