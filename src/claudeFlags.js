// src/claudeFlags.js
// Startup flag self-check: `claude --help` must list every flag the service relies on, so a CLI upgrade that drops
// or renames one stops the service at startup instead of failing jobs later.
// Keep REQUIRED_CLAUDE_FLAGS equal to "Listed in `--help`" in docs/architecture/claude-cli-contract.md. Hidden
// flags (e.g. --max-turns) never appear in --help and must not be added here.

import os from 'node:os';
import { runProcess } from './lib/processRunner.js';
import { buildClaudeEnv } from './claudeRunner.js';

export const REQUIRED_CLAUDE_FLAGS = Object.freeze([
  '--print', '--output-format', '--verbose', '--permission-mode', '--session-id', '--resume',
  '--append-system-prompt', '--tools', '--safe-mode', '--no-session-persistence', '--strict-mcp-config',
  '--json-schema', '--model', '--max-budget-usd', '--restricted', '--input-format',
]);
export const HELP_TIMEOUT_MS = 10_000;

export class ClaudeFlagsError extends Error {
  /**
   * @param {'help'|'flags'} step
   * @param {string} message
   */
  constructor(step, message) {
    super(`Claude flag check failed at ${step}: ${message}`);
    this.name = 'ClaudeFlagsError';
    this.step = step;
  }
}

/**
 * Flags declared by the option lines of `claude --help`. Option lines are indented by a few spaces and start with
 * "-"; flags merely mentioned in a (deeper indented) description do not count.
 * @param {string} help
 * @returns {Set<string>}
 */
export function listedFlags(help) {
  const flags = new Set();
  for (const line of help.split(/\r?\n/)) {
    const m = /^ {1,4}(-.*?)(?: {2,}|$)/.exec(line); // the names column ends at the first run of spaces
    for (const f of m?.[1].match(/--[A-Za-z0-9][\w-]*/g) ?? []) flags.add(f);
  }
  return flags;
}

/**
 * @param {Object} opts
 * @param {string} opts.claudeBin
 * @param {import('./lib/processRunner.js').RunFn} [opts.run=runProcess]
 * @param {NodeJS.ProcessEnv} [opts.baseEnv=process.env]
 * @param {string[]} [opts.secretEnvNames=[]]  env vars holding a stored repo token, hidden from claude
 * @returns {Promise<void>}
 * @throws {ClaudeFlagsError}
 */
export async function checkClaudeFlags(opts) {
  const { claudeBin, run = runProcess, baseEnv = process.env, secretEnvNames = [] } = opts;
  const r = await run({
    cmd: claudeBin,
    args: ['--help'],
    cwd: os.tmpdir(),
    env: buildClaudeEnv(baseEnv, secretEnvNames),
    timeoutMs: HELP_TIMEOUT_MS,
    lineStdout: false,
  });
  if (r.spawnError || r.timedOut || r.code !== 0) {
    const why = r.spawnError?.message ?? (r.timedOut ? 'timed out'
      : r.stderr.trim().split(/\r?\n/).pop() || `exit ${r.code ?? r.signal}`);
    throw new ClaudeFlagsError('help', `cannot run ${claudeBin} --help: ${why} (is Claude Code installed? set CLAUDE_BIN)`);
  }
  const listed = listedFlags(r.stdout);
  const missing = REQUIRED_CLAUDE_FLAGS.filter((f) => !listed.has(f));
  if (missing.length) {
    throw new ClaudeFlagsError('flags', `\`${claudeBin} --help\` does not list ${missing.join(', ')}; install the Claude Code version pinned in the Dockerfile (see README)`);
  }
}
