// src/chat/commands.js
// Deterministic slash commands (no LLM, no claude process): /status, /running, /stuck, /help. Answered from the
// digest. /answer, /abandon, /run and `#<code>` are recognised here but delegated to later handlers (tasks 004, 005).

import { renderDigestText, duration } from '../digest.js';

/** Commands answered here. */
export const COMMANDS = Object.freeze([
  ['/status [project]', 'status of every project, or one project with its status file'],
  ['/running', 'running and queued jobs with elapsed and silent time'],
  ['/stuck', 'projects waiting for an answer'],
  ['/answer <code> <text>', 'answer an open request (also: #<code> <text>)'],
  ['/abandon <code>', 'abandon an open request'],
  ['/run <project> <prompt>', 'start a run on a project'],
  ['/help', 'this list'],
]);
/** Recognised command names that other handlers answer; this module returns falsy for them. */
const DELEGATED = new Set(['answer', 'abandon', 'run']);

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

const text = (t, command) => ({ text: t, author: 'commands', meta: { command } });

/**
 * @param {{ getDigest: (opts?: { project?: string|null }) => import('../digest.js').Digest }} deps
 */
export function createCommandHandler({ getDigest }) {
  const status = (args) => {
    const id = args.split(/\s+/)[0].toLowerCase();
    if (!id) return renderDigestText(getDigest());
    const digest = getDigest({ project: id });
    if (digest.projects.length === 0) return `unknown project ${id}; try /status`;
    const [p] = digest.projects;
    const body = renderDigestText(digest);
    if (p.status_text == null) return body;
    return `${body}\n\n--- status file${p.status_truncated ? ' (truncated)' : ''} ---\n${p.status_text}`;
  };

  const running = () => {
    const lines = [];
    for (const p of getDigest().projects) {
      const r = p.run;
      if (r.state === 'running') {
        lines.push(`${p.id} ${r.job_id} running ${duration(r.elapsed_seconds)}, silent ${duration(r.silent_seconds)}${r.queued ? ` (+${r.queued} queued)` : ''}`);
      } else if (r.state === 'queued') {
        lines.push(`${p.id} ${r.count} queued (not started)`);
      }
    }
    return lines.length ? lines.join('\n') : 'nothing is running';
  };

  const stuck = () => {
    const lines = getDigest().projects
      .filter((p) => p.open_request)
      .map((p) => `${p.open_request.code} ${p.id} — ${p.open_request.reason} — ${p.open_request.question}`);
    return lines.length ? lines.join('\n') : 'no project needs an answer';
  };

  const help = () => COMMANDS.map(([usage, desc]) => `${usage} — ${desc}`).join('\n');

  /** @type {(ctx: import('./core.js').InboundContext) => boolean} */
  return (ctx) => {
    const cmd = parseCommand(ctx.text);
    if (!cmd) return false;
    if (cmd.name.startsWith('#') || DELEGATED.has(cmd.name)) return false;
    const reply = (body, name) => { ctx.reply(text(body, name)); return true; };
    switch (cmd.name) {
      case 'status': return reply(status(cmd.args), 'status');
      case 'running': return reply(running(), 'running');
      case 'stuck': return reply(stuck(), 'stuck');
      case 'help': return reply(help(), 'help');
      default: return reply('unknown command, see /help', 'unknown');
    }
  };
}
