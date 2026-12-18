// src/claudeRunner.js
// Run `claude -p` headless inside the workspace, enforce the job timeout, parse the JSON result.
// Output is `--output-format stream-json --verbose` (NDJSON): each line is mapped to a live event via onEvent
// (see toEvents) and the final `type: "result"` line is the same object `--output-format json` used to print.
// Covers T3/T5/T7/T8 (happy path), T9 (failure), T10 (timeout kill).

import { runProcess } from './lib/processRunner.js';
import { withoutSecrets } from './lib/secretEnv.js';
import { PROTOCOL, PROTOCOL_VERSION } from './protocol.js';
import { detectAttention } from './stuckDetector.js';
import { RUN_ID_ENV } from './lib/sweep.js';

/** Env vars removed from the child env (see buildClaudeEnv). */
export const STRIPPED_ENV_VARS = Object.freeze([
  'ANTHROPIC_API_KEY',      // would silently switch billing from the subscription to the API
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDECODE',             // set when the service itself is launched from a Claude Code session; makes
  'CLAUDE_CODE_ENTRYPOINT', //   the child think it's nested
  'CLAUDE_CODE_OAUTH_TOKEN', // would override the subscription login stored in ~/.claude on this machine
]);

/**
 * Parsed `--output-format json` payload (only the fields we use; claude emits many more).
 * Verified against claude 2.1.x: a single JSON object on stdout with type === "result".
 * NOTE: an auth failure exits 1 with subtype "success" but is_error: true — so ALWAYS check is_error.
 * @typedef {Object} ClaudeJsonResult
 * @property {'result'} type
 * @property {string}   subtype         "success" | "error_max_turns" | "error_during_execution" | ...
 * @property {boolean}  is_error
 * @property {string}   [result]        final assistant text (may be absent on some error subtypes)
 * @property {string}   [session_id]
 * @property {number}   [total_cost_usd]
 * @property {number}   [num_turns]
 * @property {number}   [duration_ms]
 */

/**
 * @typedef {Object} ClaudeOutcome
 * @property {'succeeded'|'failed'|'timeout'|'interrupted'} outcome   'interrupted': the run ended after handle.interrupt() (task 017)
 * @property {string|null} result     parsed.result if parsed (even on failure), else null
 * @property {string|null} error      null iff outcome === 'succeeded'
 * @property {import('./jobStore.js').ClaudeMeta|null} meta   null if claude reported neither a result nor a session
 * @property {string[]} [background_tasks]   names of the background tasks still open when the run ended (absent when none, task 018)
 */

/**
 * @typedef {Object} ClaudeRunnerOptions
 * @property {string}      claudeBin
 * @property {string}      permissionMode
 * @property {number}      maxTurns
 * @property {number}      timeoutMs              JOB_TIMEOUT_SECONDS * 1000 (hard cap); applies to the claude step only
 * @property {number}      [idleTimeoutMs]        JOB_IDLE_TIMEOUT_SECONDS * 1000; 0/undefined = off; claude step only
 * @property {number}      [killGraceMs]          passed to run (tests use small values)
 * @property {number}      [interruptGraceMs]     passed to run: SIGINT to group kill delay of handle.interrupt() (default 10 s)
 * @property {import('./lib/processRunner.js').RunFn} [run=runProcess]
 * @property {NodeJS.ProcessEnv} [baseEnv=process.env]
 * @property {string[]} [secretEnvNames=[]]   env var names to hide from claude (env vars holding a stored repo token)
 * @property {'interrupt'|'stream'} [liveInputMode='interrupt']   LIVE_INPUT_MODE (task 027): 'stream' runs claude with
 *           `--input-format stream-json`, writes the prompt as the first NDJSON user line and keeps stdin open until the result line
 * @property {number}      [progressIntervalMs=30000]   period of the `progress` event while claude runs (task 013)
 */

/**
 * @typedef {Object} ClaudeRunner
 * @property {(p: { prompt: string, cwd: string, log?: (line: string) => void,
 *                  onEvent?: (type: string, data: object) => void, signal?: AbortSignal,
 *                  sessionId?: string|null, resumeSessionId?: string|null, runId?: string|null,
 *                  onHandle?: (handle: import('./lib/processRunner.js').RunHandle) => void,
 *                  timeoutMs?: number|null, idleTimeoutMs?: number|null, maxTurns?: number|null }) => Promise<ClaudeOutcome>} run
 *           timeoutMs / idleTimeoutMs / maxTurns override the factory values for this call (per-project limits, task 004); null = factory value.
 *           sessionId starts a new session with that id; resumeSessionId continues one (it wins). runId (the job id)
 *           is exported to claude as CLOUD_AGENT_RUN_ID for the orphan sweep. onHandle receives the process handle right after
 *           the spawn; handle.interrupt() makes the run end `interrupted` (task 017). Never rejects.
 */

/**
 * Factory.
 *
 * run({ prompt, cwd, log, signal, sessionId, resumeSessionId }):
 *  1. log("[claude] $ <claudeBin> <args joined by space>")  (prompt is NOT in args; see buildClaudeArgs.
 *     The protocol text is abbreviated to "<needs-input protocol vN>" in this line.)
 *  2. r = await run({ cmd: claudeBin, args: buildClaudeArgs(...), cwd, env: buildClaudeEnv(baseEnv, secretEnvNames, runId),
 *                     stdin: prompt, timeoutMs, killGraceMs, signal, lineStdout: true,
 *                     onLine: stderr -> log(`[claude:stderr] ${l}`); stdout -> JSON.parse, onEvent(...toEvents) })
 *  3. parsed = the `result` line seen while streaming (immune to the capture cap) ?? parseClaudeJson(r.stdout)
 *  4. if !parsed && r.stdout.trim(): log last 20 lines of r.stdout prefixed "[claude:stdout] "
 *  5. log summary: "[claude] exit=<code|signal> subtype=<..> turns=<..> cost_usd=<..> duration_ms=<..>"
 *  6. return classifyClaudeRun(r, parsed, timeoutMs, idleTimeoutMs); meta.session_id falls back to the init event's
 *
 * @param {ClaudeRunnerOptions} opts
 * @returns {ClaudeRunner}
 */
export function createClaudeRunner(opts) {
  const {
    claudeBin,
    permissionMode,
    maxTurns: defaultMaxTurns,
    timeoutMs: defaultTimeoutMs,
    idleTimeoutMs: defaultIdleMs = 0,
    killGraceMs,
    interruptGraceMs,
    run = runProcess,
    baseEnv = process.env,
    secretEnvNames = [],
    progressIntervalMs = PROGRESS_INTERVAL_MS,
    liveInputMode = 'interrupt',
  } = opts;
  const streamInput = liveInputMode === 'stream';

  return {
    async run({ prompt, cwd, log = () => {}, onEvent = () => {}, signal, sessionId = null, resumeSessionId = null, runId = null, onHandle, timeoutMs: callTimeoutMs, idleTimeoutMs: callIdleMs, maxTurns: callMaxTurns }) {
      const safeLog = (line) => { try { log(line); } catch { /* never throw from logging */ } };
      // Per-call (per-project) values win over the factory (global) ones; null/undefined = global.
      const timeoutMs = callTimeoutMs ?? defaultTimeoutMs;
      const maxTurns = callMaxTurns ?? defaultMaxTurns;
      let idleTimeoutMs = callIdleMs ?? defaultIdleMs;
      if (idleTimeoutMs > 0 && timeoutMs > 0 && idleTimeoutMs > timeoutMs) {
        safeLog(`[claude] idle timeout ${idleTimeoutMs / 1000}s is above the hard cap ${timeoutMs / 1000}s; using ${timeoutMs / 1000}s`);
        idleTimeoutMs = timeoutMs;
      }
      /** @type {ClaudeJsonResult|null} */
      let streamResult = null;
      /** session id from the init event: all we know about a run that is killed before its result line */
      let initSessionId = null;
      /** `rate_limit_info` of the last rate_limit_event (supporting signal for the usage-limit reset time, contract item 13) */
      let lastRateLimit = null;
      let stderrTail = '';
      /** @type {import('./lib/processRunner.js').RunHandle|null} */
      let handle = null;
      /** background tasks the run reports as open (task_id -> description), see trackBackground */
      const openTasks = new Map();
      const startedAt = Date.now();
      const tally = newProgressTally(startedAt);
      const emitProgress = () => {
        try { onEvent('progress', progressSnapshot(tally, Date.now())); } catch { /* never throw from event delivery */ }
      };
      const ticker = setInterval(emitProgress, progressIntervalMs);
      ticker.unref?.();
      const onStdoutLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) return;
        let obj;
        try { obj = JSON.parse(trimmed); } catch { return; }
        tally.lastOutputAt = Date.now();
        try { trackProgress(obj, tally); } catch { /* unknown shape: ignore */ }
        if (isResult(obj)) {
          streamResult = obj;
          if (streamInput) handle?.end?.(); // stream mode: the run is over, say "no more input" (EOF never cuts a background task off, contract item 11)
        }
        if (obj.type === 'rate_limit_event' && obj.rate_limit_info && typeof obj.rate_limit_info === 'object') lastRateLimit = obj.rate_limit_info;
        try { trackBackground(obj, openTasks); } catch { /* unknown shape: ignore */ }
        let events = [];
        try { events = toEvents(obj); } catch { /* unknown shape: ignore */ }
        for (const [type, data] of events) {
          if (type === 'init') initSessionId = data.session_id ?? initSessionId;
          try { onEvent(type, data); } catch { /* never throw from event delivery */ }
        }
      };
      try {
        const args = buildClaudeArgs({ permissionMode, maxTurns, sessionId, resumeSessionId, streamInput });
        const shown = args.map((a) => (a === PROTOCOL ? `<needs-input protocol v${PROTOCOL_VERSION}>` : a));
        safeLog(`[claude] $ ${claudeBin} ${shown.join(' ')}`);
        const r = await run({
          cmd: claudeBin,
          args,
          cwd,
          env: buildClaudeEnv(baseEnv, secretEnvNames, runId),
          stdin: streamInput ? userLine(prompt) : prompt,
          stdinMode: streamInput ? 'open' : 'end',
          timeoutMs,
          idleTimeoutMs,
          killGraceMs,
          interruptGraceMs,
          onSpawn: (h) => { handle = h; onHandle?.(h); },
          signal,
          lineStdout: true,
          onLine: (l, s) => { if (s === 'stderr') { stderrTail = l; safeLog(`[claude:stderr] ${l}`); } else onStdoutLine(l); },
        });
        const parsed = streamResult ?? parseClaudeJson(r.stdout);
        if (!parsed && r.stdout.trim()) {
          const lines = r.stdout.split(/\r?\n/).filter((l) => l.length > 0).slice(-20);
          for (const l of lines) safeLog(`[claude:stdout] ${l}`);
        }
        const exit = r.code ?? r.signal ?? 'none';
        safeLog(
          `[claude] exit=${exit} subtype=${parsed?.subtype ?? '-'} turns=${parsed?.num_turns ?? '-'}`
          + ` cost_usd=${parsed?.total_cost_usd ?? '-'} duration_ms=${parsed?.duration_ms ?? r.durationMs}`,
        );
        const out = classifyClaudeRun(r, parsed, timeoutMs, idleTimeoutMs);
        // Task 023: the outcome stays `failed`; meta.usage_limit tells the worker to open the timed usage-limit request.
        if (out.outcome === 'failed' && out.meta && isUsageLimit(parsed, stderrTail)) {
          const resetsAt = usageLimitReset(parsed, lastRateLimit);
          out.meta = { ...out.meta, usage_limit: { resets_at: resetsAt } };
          safeLog(`[claude] usage limit reached; resets_at=${resetsAt ?? 'unknown'}`);
        }
        if (openTasks.size) {
          for (const [id, desc] of openTasks) safeLog(`[claude] background task still running at the end of the run: ${id}${desc ? ` (${desc})` : ''}`);
          // Marker wins (stays 'asked'); otherwise a "success" with an open background task was cut off.
          if (out.outcome === 'succeeded' && detectAttention(out)?.reason !== 'asked') {
            out.outcome = 'failed';
            out.error = BACKGROUND_CUT_ERROR;
          }
        }
        // Names of the background tasks still open when the run ended (task 018 AC8); only present when there were any.
        if (openTasks.size) out.background_tasks = [...openTasks].map(([id, desc]) => desc || id);
        if (initSessionId && !out.meta?.session_id) out.meta = { ...(out.meta ?? toMeta({})), session_id: initSessionId };
        emitProgress(); // the final snapshot of the run
        return out;
      } catch (err) {
        // `run` must never reject, but a buggy injected stub might; keep the contract.
        return { outcome: 'failed', result: null, error: `Internal error: ${err?.message ?? err}`, meta: null };
      } finally {
        clearInterval(ticker);
      }
    },
  };
}

/** Period of the `progress` event (task 013 AC1). */
export const PROGRESS_INTERVAL_MS = 30_000;

/** Running totals of a claude run, kept by trackProgress and read by progressSnapshot. */
function newProgressTally(now) {
  return { startedAt: now, lastOutputAt: now, turns: 0, inputTokens: 0, outputTokens: 0, lastTool: null, seen: new Set() };
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/**
 * Update the tally from one stream line: an assistant line is one turn (a message split over several lines, same
 * message.id, counts once), its `usage` adds to the tokens, its last tool_use names the last tool. Never throws on odd shapes.
 * @param {any} obj
 * @param {ReturnType<typeof newProgressTally>} t
 */
export function trackProgress(obj, t) {
  if (obj === null || typeof obj !== 'object' || obj.type !== 'assistant') return;
  const m = obj.message;
  const id = typeof m?.id === 'string' ? m.id : null;
  if (id === null || !t.seen.has(id)) {
    if (id !== null) t.seen.add(id);
    t.turns += 1;
    // context use: cache reads and cache writes count as input
    t.inputTokens += num(m?.usage?.input_tokens) + num(m?.usage?.cache_read_input_tokens) + num(m?.usage?.cache_creation_input_tokens);
    t.outputTokens += num(m?.usage?.output_tokens);
  }
  if (Array.isArray(m?.content)) {
    for (const b of m.content) if (b?.type === 'tool_use' && typeof b.name === 'string') t.lastTool = b.name;
  }
}

/** The `progress` event data. */
function progressSnapshot(t, now) {
  return {
    elapsed_ms: Math.max(0, now - t.startedAt),
    turns: t.turns,
    input_tokens: t.inputTokens,
    output_tokens: t.outputTokens,
    last_tool: t.lastTool,
    silent_ms: Math.max(0, now - t.lastOutputAt),
  };
}

/**
 * Argument vector. The prompt is delivered on STDIN (not argv): avoids argv size limits and prompts that
 * start with "-" being parsed as flags. `claude -p` reads the prompt from stdin when no positional is given.
 *
 * Always: ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', permissionMode]
 * then '--max-turns', String(maxTurns) unless maxTurns is 0 (no limit)
 * then, for a resume run (resumeSessionId): '--resume', id   (no protocol: the session snapshot already holds it)
 * or, for a new run (sessionId):           '--session-id', id, '--append-system-prompt', PROTOCOL
 * with streamInput (task 027): '--input-format', 'stream-json' (the prompt is then an NDJSON user line, see userLine)
 * Never -c/--continue: it would pick whatever session was last used in the folder.
 * (stream-json requires --verbose in print mode.)
 * (--max-turns is accepted by claude 2.x even though it's hidden from --help.)
 *
 * @param {{ permissionMode: string, maxTurns: number, sessionId?: string|null, resumeSessionId?: string|null, streamInput?: boolean }} p
 * @returns {string[]}
 */
export function buildClaudeArgs(p) {
  const args = [
    '-p', '--output-format', 'stream-json', '--verbose',
    '--permission-mode', p.permissionMode,
  ];
  if (p.streamInput) args.push('--input-format', 'stream-json');
  if (p.maxTurns !== 0) args.push('--max-turns', String(p.maxTurns)); // 0 = no limit
  if (p.resumeSessionId) args.push('--resume', p.resumeSessionId);
  else if (p.sessionId) args.push('--session-id', p.sessionId, '--append-system-prompt', PROTOCOL);
  return args;
}

/**
 * One NDJSON user line for `--input-format stream-json` (contract item 11, array form), with its newline.
 * @param {string} text
 */
export function userLine(text) {
  return `${JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } })}\n`;
}

/**
 * Child env: baseEnv minus service secrets (withoutSecrets: API_KEY, ADMIN_PASSWORD, MASTER_KEY*, GIT_TOKEN*,
 * secretEnvNames) and minus STRIPPED_ENV_VARS (so the ~/.claude subscription login is used). Never mutates baseEnv.
 * @param {NodeJS.ProcessEnv} baseEnv
 * @param {Iterable<string>} [secretEnvNames=[]]  env vars holding a stored repo token (any name)
 * @param {string|null} [runId]  job id, set as CLOUD_AGENT_RUN_ID (visible in /proc to the same OS user)
 * @returns {NodeJS.ProcessEnv}
 */
export function buildClaudeEnv(baseEnv, secretEnvNames = [], runId = null) {
  const env = withoutSecrets(baseEnv, secretEnvNames);
  for (const k of STRIPPED_ENV_VARS) delete env[k];
  if (runId) env[RUN_ID_ENV] = String(runId); // not a secret; marks every process of the run for the orphan sweep
  return env;
}

/**
 * Parse claude's stdout. Strategy:
 *  1. JSON.parse(stdout.trim()) — the normal case (single object).
 *  2. Fallback: scan lines from the end; first line that starts with "{" and JSON.parses to an object with
 *     type === "result" wins (handles stray warnings printed before the JSON).
 *  3. Otherwise null. Also null if the parsed value isn't an object with type === "result" and a boolean is_error.
 * Never throws.
 * @param {string} stdout
 * @returns {ClaudeJsonResult|null}
 */
const isResult = (v) =>
  v !== null && typeof v === 'object' && !Array.isArray(v) && v.type === 'result' && typeof v.is_error === 'boolean';

export function parseClaudeJson(stdout) {
  if (typeof stdout !== 'string') return null;
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const v = JSON.parse(trimmed);
    if (isResult(v)) return v;
  } catch { /* fall through to line scan */ }
  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith('{')) continue;
    try {
      const v = JSON.parse(line);
      if (isResult(v)) return v;
    } catch { /* keep scanning */ }
  }
  return null;
}

/**
 * Decide the outcome. Order matters:
 * -1. r.interrupted                -> 'interrupted', error 'Interrupted'; whatever the exit code and with or without a
 *                                      result line (contract item 12: exit 0 with error_during_execution or success). Keeps result and meta.
 *  0. r.idleTimedOut                 -> 'timeout', error `No output for ${idleTimeoutMs/1000}s; claude process killed`
 *  1. r.timedOut                     -> 'timeout', error `Timed out after ${timeoutMs/1000}s; claude process killed`
 *  2. r.aborted                      -> 'failed',  error 'Aborted: service shutting down'
 *  3. r.spawnError                   -> 'failed',  error `Failed to start claude: ${r.spawnError.message}`
 *  4. parsed && !parsed.is_error && r.code === 0 -> 'succeeded', error null
 *  5. parsed (is_error or code != 0) -> 'failed',  error `claude reported an error (${parsed.subtype}): ${parsed.result ?? 'no result text'}`
 *                                                  (truncate to 2000 chars)
 *  6. !parsed                        -> 'failed',  error `claude exited with ${code|signal}; unparseable output: <last non-empty stderr line or 'no stderr'>`
 * result = parsed?.result ?? null in every case. meta = toMeta(parsed) (null if !parsed).
 *
 * @param {import('./lib/processRunner.js').RunResult} r
 * @param {ClaudeJsonResult|null} parsed
 * @param {number} timeoutMs
 * @param {number} idleTimeoutMs required when r.idleTimedOut may be set; used for the message when r.idleTimedOut
 * @returns {ClaudeOutcome}
 */
const MAX_ERROR_LENGTH = 2000;
export const BACKGROUND_CUT_ERROR = 'Run ended while a background task was still running';
const lastNonEmptyLine = (text) => {
  const lines = String(text ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1] : null;
};

export function classifyClaudeRun(r, parsed, timeoutMs, idleTimeoutMs = 0) {
  const result = parsed?.result ?? null;
  const meta = toMeta(parsed);
  const fail = (outcome, error) => ({ outcome, result, error, meta });

  if (r.interrupted) return fail('interrupted', 'Interrupted');
  if (r.idleTimedOut) return fail('timeout', `No output for ${idleTimeoutMs / 1000}s; claude process killed`);
  if (r.timedOut) return fail('timeout', `Timed out after ${timeoutMs / 1000}s; claude process killed`);
  if (r.aborted) return fail('failed', 'Aborted: service shutting down');
  if (r.spawnError) return fail('failed', `Failed to start claude: ${r.spawnError.message}`);
  if (parsed && parsed.is_error === false && r.code === 0) return { outcome: 'succeeded', result, error: null, meta };
  if (parsed) {
    const msg = `claude reported an error (${parsed.subtype}): ${parsed.result ?? 'no result text'}`;
    return fail('failed', msg.length > MAX_ERROR_LENGTH ? msg.slice(0, MAX_ERROR_LENGTH) : msg);
  }
  return fail(
    'failed',
    `claude exited with ${r.code ?? r.signal}; unparseable output: ${lastNonEmptyLine(r.stderr) ?? 'no stderr'}`,
  );
}

const USAGE_LIMIT_TEXT = /usage limit|rate limit|limit reached|limit resets/i;
const NOT_A_LIMIT_SUBTYPES = new Set(['error_max_turns', 'error_max_budget_usd']);

/**
 * Whether a result line is a subscription usage-limit stop (contract item 13, fallback shape): an error that is not a
 * turn or budget stop, and either HTTP 429 or limit wording in the result text (stderr's last line when there is no text).
 * @param {ClaudeJsonResult|null} parsed
 * @param {string} [stderrTail]
 */
export function isUsageLimit(parsed, stderrTail = '') {
  if (!parsed || parsed.is_error !== true || NOT_A_LIMIT_SUBTYPES.has(parsed.subtype)) return false;
  if (parsed.api_error_status === 429) return true;
  const text = typeof parsed.result === 'string' && parsed.result.trim() ? parsed.result : String(stderrTail ?? '');
  return USAGE_LIMIT_TEXT.test(text);
}

/**
 * The reset instant (ISO) of a usage-limit stop, or null when unknown. A blocked `rate_limit_event` (status not
 * `allowed*`) is trusted first (`resetsAt`, epoch seconds, of the window named by `rateLimitType`); otherwise the time in the result text.
 * An `allowed*` event is not used: its window is usually the weekly one, days away.
 * @param {ClaudeJsonResult|null} parsed
 * @param {{ status?: string, resetsAt?: number, rateLimitType?: string, unifiedWindows?: Record<string, { resetsAt?: number }> }|null} [rateLimit]
 * @param {number} [nowMs]
 * @returns {string|null}
 */
export function usageLimitReset(parsed, rateLimit = null, nowMs = Date.now()) {
  if (rateLimit && typeof rateLimit.status === 'string' && !rateLimit.status.startsWith('allowed')) {
    const window = rateLimit.rateLimitType ? rateLimit.unifiedWindows?.[rateLimit.rateLimitType] : null;
    const epoch = [window?.resetsAt, rateLimit.resetsAt].find((v) => typeof v === 'number' && Number.isFinite(v) && v > 0);
    if (epoch !== undefined) return new Date(epoch * 1000).toISOString();
  }
  return parseResetTime(parsed?.result, nowMs);
}

/**
 * The reset time named in a limit message: an ISO timestamp, or "resets 3pm" / "resets at 3:30 pm" (next occurrence of that
 * local time). Null when the text has neither.
 * @param {unknown} text
 * @param {number} [nowMs]
 * @returns {string|null}
 */
export function parseResetTime(text, nowMs = Date.now()) {
  if (typeof text !== 'string') return null;
  const iso = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/.exec(text);
  if (iso) {
    const t = new Date(iso[0]).getTime();
    if (Number.isFinite(t)) return new Date(t).toISOString();
  }
  const clock = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i.exec(text);
  if (clock) {
    let h = Number(clock[1]);
    const m = Number(clock[2] ?? 0);
    if (h < 1 || h > 12 || m > 59) return null;
    h = (h % 12) + (clock[3].toLowerCase() === 'pm' ? 12 : 0);
    const d = new Date(nowMs);
    d.setHours(h, m, 0, 0);
    if (d.getTime() <= nowMs) d.setDate(d.getDate() + 1);
    return d.toISOString();
  }
  return null;
}

/**
 * Pick ClaudeMeta fields from parsed output; missing fields -> null.
 * @param {ClaudeJsonResult|null} parsed
 * @returns {import('./jobStore.js').ClaudeMeta|null}
 */
export function toMeta(parsed) {
  if (!parsed) return null;
  const pick = (k) => (parsed[k] === undefined ? null : parsed[k]);
  return {
    session_id: pick('session_id'),
    total_cost_usd: pick('total_cost_usd'),
    num_turns: pick('num_turns'),
    duration_ms: pick('duration_ms'),
    subtype: pick('subtype'),
    is_error: pick('is_error'),
  };
}

// ---------------------------------------------------------------------------------------------------------
// stream-json -> live events
// ---------------------------------------------------------------------------------------------------------

/** Max chars of any text field sent in a live event (tool output can be huge and may contain secrets). */
export const MAX_EVENT_TEXT = 4000;
/** Max serialized size of a tool_use input kept as an object; larger inputs become { _truncated, preview }. */
export const MAX_EVENT_INPUT = 4000;

const clip = (v, max = MAX_EVENT_TEXT) => {
  const s = typeof v === 'string' ? v : JSON.stringify(v ?? '');
  return s.length > max ? { text: s.slice(0, max), truncated: true, length: s.length } : { text: s, truncated: false, length: s.length };
};

/**
 * Map ONE parsed stream-json line to zero or more live events `[type, data]`.
 * The format is not formally versioned, so this is deliberately defensive: unknown line types / content
 * blocks yield no events and never throw.
 *
 *  system/init            -> init { session_id, model, tools }
 *  assistant text block   -> assistant_text { text, truncated }
 *  assistant thinking     -> thinking { text, truncated, redacted }   (only present when extended thinking is on;
 *                                                                      may be summarized / redacted by the API)
 *  assistant tool_use     -> tool_use { id, name, input }              (input truncated, see MAX_EVENT_INPUT)
 *  user tool_result       -> tool_result { tool_use_id, is_error, text, truncated }
 *  system/compact_boundary -> compact { trigger, pre_tokens, post_tokens }   (fields present only when claude sent them; contract item 14)
 *  result                 -> (none; the job store emits the terminal `result` event on the status transition)
 *
 * @param {any} obj
 * @returns {Array<[string, object]>}
 */
export function toEvents(obj) {
  if (obj === null || typeof obj !== 'object') return [];
  if (obj.type === 'system' && obj.subtype === 'init') {
    return [['init', { session_id: obj.session_id ?? null, model: obj.model ?? null, tools: Array.isArray(obj.tools) ? obj.tools : [] }]];
  }
  if (obj.type === 'system' && obj.subtype === 'compact_boundary') {
    const meta = obj.compact_metadata;
    if (meta === null || typeof meta !== 'object') return [];
    const data = {};
    if (typeof meta.trigger === 'string') data.trigger = meta.trigger;
    if (typeof meta.pre_tokens === 'number') data.pre_tokens = meta.pre_tokens;
    if (typeof meta.post_tokens === 'number') data.post_tokens = meta.post_tokens;
    return [['compact', data]];
  }
  const content = obj.message?.content;
  if ((obj.type !== 'assistant' && obj.type !== 'user') || !Array.isArray(content)) return [];
  /** @type {Array<[string, object]>} */
  const out = [];
  for (const b of content) {
    if (b === null || typeof b !== 'object') continue;
    if (obj.type === 'assistant') {
      if (b.type === 'text' && typeof b.text === 'string') {
        const c = clip(b.text);
        out.push(['assistant_text', { text: c.text, truncated: c.truncated }]);
      } else if (b.type === 'thinking') {
        const c = clip(typeof b.thinking === 'string' ? b.thinking : '');
        out.push(['thinking', { text: c.text, truncated: c.truncated, redacted: c.text === '' }]);
      } else if (b.type === 'redacted_thinking') {
        out.push(['thinking', { text: '', truncated: false, redacted: true }]);
      } else if (b.type === 'tool_use') {
        const raw = JSON.stringify(b.input ?? {});
        const input = raw.length <= MAX_EVENT_INPUT ? (b.input ?? {}) : { _truncated: true, preview: raw.slice(0, MAX_EVENT_INPUT) };
        out.push(['tool_use', { id: b.id ?? null, name: b.name ?? null, input }]);
      }
    } else if (b.type === 'tool_result') {
      const body = Array.isArray(b.content)
        ? b.content.map((x) => (typeof x?.text === 'string' ? x.text : '')).join('')
        : (b.content ?? '');
      const c = clip(body);
      out.push(['tool_result', { tool_use_id: b.tool_use_id ?? null, is_error: b.is_error === true, text: c.text, truncated: c.truncated }]);
    }
  }
  return out;
}

/**
 * Keep `open` (task_id -> description) in step with the background tasks the stream reports (contract item 15).
 * Only `system/background_tasks_changed` is the source of truth: it carries the full list of background tasks (empty
 * when all are done). `task_started` is also emitted for ordinary foreground tool calls (item 11) and workflow
 * subtasks end through `task_updated`, so neither is used to decide whether a background task is open.
 * @param {any} obj
 * @param {Map<string, string>} open
 */
export function trackBackground(obj, open) {
  if (obj === null || typeof obj !== 'object' || obj.type !== 'system') return;
  if (obj.subtype === 'background_tasks_changed' && Array.isArray(obj.tasks)) {
    open.clear();
    for (const t of obj.tasks) if (t?.task_id) open.set(String(t.task_id), String(t.description ?? t.workflow_name ?? ''));
  }
}
