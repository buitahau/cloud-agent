// src/digest.js
// One deterministic, LLM-free summary of every project, and the one place that decides what project data may leave
// the server (view 'external'). Pure: every input, including the clock, is injected; no I/O of its own.

import { STATUS, TERMINAL_STATUSES } from './jobStore.js';
import { clipBytes } from './lib/clip.js';

const MAX_TEXT_CHARS = 200;
/** Byte cap of one project line: 20 lines plus the header stay under 4 kB. */
const MAX_LINE_BYTES = 180;

const oneLine = (s) => String(s).replace(/\s+/g, ' ').trim();
/** At most `max` characters (code points), the last one "…" when something was cut. */
const clipChars = (s, max) => {
  const chars = [...s];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : s;
};

// Order matters: URLs go whole (they may carry tokens), then `Bearer x` and `secret=x` values (so one holding "/" is
// not half-eaten by the path rules), then paths (so a long path is not half-eaten by the token rules), then
// token-like strings.
const REDACTIONS = [
  [/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"`<>]+/gi, '[url]'],
  [/\b[\w.-]+@[\w.-]+:[^\s'"`<>]+/g, '[url]'], // scp-like git remote
  [/\bwww\.[^\s'"`<>]+/gi, '[url]'],
  [/\bBearer\s+[^\s'"`<>]+/gi, 'Bearer [token]'],
  // Also matches prefixed names (GIT_TOKEN=, client_secret:) and quoted JSON keys and values.
  [/(?<![A-Za-z])((?:password|passwd|secret|token|api[_-]?key)["']?\s*[=:]\s*["']?)[^\s'"`<>]+/gi, '$1[token]'],
  [/(?<![\w.+-])~?\/(?=[\w.~-])[^\s'"`<>()[\]{},;]*/g, '[path]'],
  [/\/(?:home|root|etc|var|srv|opt|tmp|mnt)\/[^\s'"`<>()[\]{},;]*/g, '[path]'], // glued to a word, e.g. -I/etc/x
  [/gh[pousr]_[A-Za-z0-9]{4,}/g, '[token]'],
  [/github_pat_\w{4,}/g, '[token]'],
  [/(?<![A-Za-z0-9])sk-[\w-]{8,}/g, '[token]'],
  [/\beyJ[\w-]{8,}\.[\w-]{4,}\.[\w-]*/g, '[token]'], // JWT
  [/(?<![A-Za-z0-9])(?:xox[abposr]-|glpat-)[\w-]{8,}/g, '[token]'], // Slack, GitLab
  [/(?<![A-Za-z0-9])npm_[A-Za-z0-9]{16,}/g, '[token]'],
  [/(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g, '[token]'], // AWS access key id
  [/[A-Za-z0-9+/]{32,}={0,2}/g, '[token]'], // long base64 / hex run
  [/(?<![\w-])(?=[\w-]*[a-z])(?=[\w-]*[A-Z])(?=[\w-]*\d)[\w-]{32,}/g, '[token]'], // base64url
];

const redactText = (s) => (s == null ? s : REDACTIONS.reduce((out, [re, to]) => out.replace(re, to), s));
/** Redact first, then clip, so a token is never cut into a piece the rules no longer recognise. */
const redactClipped = (s) => clipChars(redactText(s), MAX_TEXT_CHARS);

/**
 * The view that may leave the server: no paths, URLs, result text, status-file text or dirty counts; free text is masked.
 * Masking is pattern-based. Known limit: a path with spaces is masked only up to the first space, so the rest of it
 * (a relative fragment) stays.
 * @param {Digest} digest
 * @returns {Digest}
 */
export function redactExternal(digest) {
  return {
    ...digest,
    view: 'external',
    projects: digest.projects.map((p) => {
      const { status_text: _text, status_truncated: _cut, ...shared } = p;
      const out = { ...shared, description: redactText(p.description) };
      if (p.last_job) {
        const { result: _result, ...rest } = p.last_job;
        out.last_job = rest;
      }
      if (p.open_request) {
        const r = p.open_request;
        out.open_request = { ...r, question: redactClipped(r.question), options: r.options.map(redactClipped) };
      }
      if (p.git) out.git = { branch: redactText(p.git.branch), head: p.git.head };
      return out;
    }),
  };
}

/**
 * @typedef {Object} DigestDeps
 * @property {{ ids: () => string[], status: Function, hasStatusFile?: (id: string) => boolean }} repos
 * @property {Pick<import('./jobStore.js').JobStore, 'list'|'get'|'lastEventAt'>} store
 * @property {Pick<import('./worker.js').Worker, 'stats'|'queueLength'>} worker
 * @property {boolean} jobsPersisted   whether JOBS_FILE is set
 * @property {() => Array<import('./requestStore.js').InputRequest>} [listOpenRequests]
 * @property {(id: string) => { branch: string, head: string, dirty: number }|null} [gitInfo]
 * @property {() => number} [now]      ms clock
 * @property {(repo: object) => { text: string, truncated: boolean }|null} [readStatusFile]  head of a repo's status
 *           file, given its repos.status(); called only for a single-project admin digest
 */

/**
 * @typedef {Object} Digest
 * @property {'admin'|'external'} view
 * @property {{ running: number, queued: number, cost_today_usd: number, jobs_persisted: boolean,
 *              orchestrator_turns_left: number|null }} global
 * @property {object[]} projects
 */

// Costs are summed in whole micro-dollars so the global and per-project figures never differ by float noise.
const microUsd = (job) => Math.round((job.claude?.total_cost_usd ?? 0) * 1e6);
const secondsSince = (iso, nowMs) => (iso ? Math.max(0, Math.floor((nowMs - Date.parse(iso)) / 1000)) : 0);

/**
 * @param {DigestDeps} deps
 * @param {{ view?: 'admin'|'external', project?: string|null }} [opts]  anything but 'admin' is redacted
 * @returns {Digest}
 */
export function buildDigest(deps, { view = 'admin', project = null } = {}) {
  const { repos, store, worker } = deps;
  const listOpenRequests = deps.listOpenRequests ?? (() => []);
  const gitInfo = deps.gitInfo ?? (() => null);
  const nowMs = (deps.now ?? Date.now)();
  const midnight = new Date(nowMs).setUTCHours(0, 0, 0, 0);

  const stats = worker.stats();
  const running = new Map(stats.running.map((r) => [r.repoId, r.jobId]));
  const requests = new Map(listOpenRequests().map((r) => [r.repo_id, r]));

  let costToday = 0;
  /** @type {Map<string, { any: boolean, cost: number, last: import('./jobStore.js').Job|null }>} */
  const byRepo = new Map();
  for (const job of store.list()) {
    let agg = byRepo.get(job.repo_id);
    if (!agg) byRepo.set(job.repo_id, (agg = { any: true, cost: 0, last: null }));
    if (!TERMINAL_STATUSES.has(job.status)) continue;
    if (!agg.last || Date.parse(job.finished_at) >= Date.parse(agg.last.finished_at)) agg.last = job;
    if (Date.parse(job.finished_at) >= midnight) {
      agg.cost += microUsd(job);
      costToday += microUsd(job);
    }
  }

  const runState = (id, queued) => {
    const jobId = running.get(id);
    if (jobId !== undefined) {
      const job = store.get(jobId);
      return {
        state: 'running',
        job_id: jobId,
        elapsed_seconds: secondsSince(job?.started_at, nowMs),
        silent_seconds: secondsSince(store.lastEventAt(jobId), nowMs),
        ...(job?.progress ? { turns: job.progress.turns ?? null, last_tool: job.progress.last_tool ?? null } : {}),
        ...(queued > 0 ? { queued } : {}),
      };
    }
    return queued > 0 ? { state: 'queued', count: queued } : { state: 'idle' };
  };

  const lastJob = (job) => (job ? {
    status: job.status,
    finished_at: job.finished_at,
    total_cost_usd: job.claude?.total_cost_usd ?? null,
    result: job.result == null ? null : clipChars(oneLine(job.result), MAX_TEXT_CHARS),
    edited_tree: job.workspace?.in_place === true
      && (job.status === STATUS.FAILED || job.status === STATUS.TIMEOUT)
      && job.workspace.dirty_after > 0,
  } : null);

  // File content only when one project is asked for, and never for a view that leaves the server.
  const withStatusText = project !== null && view === 'admin' && Boolean(deps.readStatusFile);
  const statusText = (st) => {
    const head = deps.readStatusFile(st);
    return { status_text: head?.text ?? null, status_truncated: head?.truncated ?? false };
  };

  const ids = repos.ids().filter((id) => project === null || id === project);
  const projects = ids.map((id) => {
    const st = repos.status(id, store, worker);
    const agg = byRepo.get(id);
    const request = requests.get(id);
    const git = st.in_place ? gitInfo(id) : null;
    return {
      id,
      type: st.project_type,
      description: st.description,
      enabled: st.enabled,
      health: st.health,
      run: runState(id, st.queued),
      last_job: lastJob(agg?.last),
      cost_today_usd: (agg?.cost ?? 0) / 1e6,
      open_request: request ? {
        code: request.code,
        job_id: request.job_id,
        reason: request.reason,
        blocking: request.blocking,
        question: request.question,
        options: [...request.options],
      } : null,
      // Commits only count for in-place projects (a clone's history says nothing about work done here).
      started: Boolean(agg?.any || git?.head || repos.hasStatusFile?.(id)),
      ...(st.in_place ? { git: git ? { ...git } : null } : {}),
      ...(withStatusText && st.status_file ? statusText(st) : {}),
    };
  });

  /** @type {Digest} */
  const digest = {
    view: 'admin',
    global: {
      running: stats.running.length,
      queued: stats.queued,
      cost_today_usd: costToday / 1e6,
      jobs_persisted: Boolean(deps.jobsPersisted),
      orchestrator_turns_left: deps.orchestratorTurnsLeft ? deps.orchestratorTurnsLeft() : null,
    },
    projects,
  };
  return view === 'admin' ? digest : redactExternal(digest);
}

const rank = (p) => {
  if (p.open_request) return 0;
  if (p.run.state === 'running') return 1;
  return p.run.state === 'queued' ? 2 : 3;
};
export const duration = (s) => (s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`);
const usd = (n) => `$${n.toFixed(2)}`;

/** One line; the parts that matter most come first because the end is what gets clipped. */
function projectLine(p) {
  const r = p.open_request;
  const run = p.run.state === 'running'
    ? `running ${duration(p.run.elapsed_seconds)}, silent ${duration(p.run.silent_seconds)}${p.run.queued ? ` (+${p.run.queued} queued)` : ''}`
    : p.run.state === 'queued' ? `queued ${p.run.count}` : 'idle';
  const flags = [p.type === 'deploy' && 'deploy', !p.enabled && 'disabled', p.health === 'sync_error' && 'sync error'].filter(Boolean);
  const parts = [
    `${p.id}${flags.length ? ` [${flags.join(', ')}]` : ''}: ${run}`,
    p.last_job?.edited_tree && 'edited tree, check it',
    r && `needs answer ${r.code} (${r.reason})`,
    r?.question && `Q: ${r.question}`,
    p.last_job ? `last ${p.last_job.status}` : !p.started && 'not started',
    p.cost_today_usd > 0 && `today ${usd(p.cost_today_usd)}`,
    p.git && `${p.git.branch}@${p.git.head}${p.git.dirty ? ` dirty ${p.git.dirty}` : ''}`,
    r?.options.length && `options: ${r.options.join(' / ')}`,
    p.description,
  ];
  const line = oneLine(parts.filter(Boolean).join(' | '));
  return Buffer.byteLength(line) > MAX_LINE_BYTES ? `${clipBytes(line, MAX_LINE_BYTES - Buffer.byteLength('…'))}…` : line;
}

/**
 * Plain-text block for /status and the orchestrator prompt: projects needing an answer first, then running, then
 * queued, then idle, each group by id.
 * @param {Digest} digest
 * @returns {string}
 */
export function renderDigestText(digest) {
  const g = digest.global;
  const label = g.jobs_persisted ? 'cost today' : 'cost today (jobs in memory)';
  const turns = g.orchestrator_turns_left == null ? '' : ` | orchestrator turns left ${g.orchestrator_turns_left}`;
  const header = `running ${g.running} | queued ${g.queued} | ${label} ${usd(g.cost_today_usd)}${turns}`;
  const sorted = [...digest.projects].sort((a, b) => rank(a) - rank(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return [header, ...sorted.map(projectLine)].join('\n');
}
