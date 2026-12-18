// src/lib/processRunner.js
// The ONLY place that spawns child processes. gitSync, claudeRunner and claudeAuth all receive
// a `run` function with this signature via dependency injection, so tests can either
//   (a) pass the real runProcess and point the binary at test-support/fake-claude.js, or
//   (b) pass a stub `run` that returns canned RunResult objects.

import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { LineSplitter } from './logBuffer.js';

/** Default cap on captured stdout/stderr (bytes each). Excess is dropped; `truncated` flag set. */
export const DEFAULT_MAX_CAPTURE_BYTES = 10 * 1024 * 1024;
/** Default delay between SIGTERM and SIGKILL when killing a process group. */
export const DEFAULT_KILL_GRACE_MS = 5000;
/**
 * After a SIGINT sent by handle.interrupt(), how long the leader may take to exit before the group is killed the way
 * a timeout does (SIGTERM, then SIGKILL after killGraceMs). Contract item 12 saw an exit within 1 s; this is the margin.
 */
export const DEFAULT_INTERRUPT_GRACE_MS = 10_000;
/** After SIGKILL, if 'close' still hasn't fired after this long, resolve anyway (destroy stdio). */
export const POST_KILL_RESOLVE_MS = 2000;

/**
 * @typedef {Object} RunOptions
 * @property {string}   cmd                 executable (no shell; never use shell:true)
 * @property {string[]} args
 * @property {string}   [cwd]
 * @property {NodeJS.ProcessEnv} [env]      full env for the child (caller builds it; default process.env)
 * @property {string}   [stdin]             written to child stdin then stdin is ended. If undefined, stdin is
 *                                          ended immediately (child sees EOF; never leave stdin open — claude -p
 *                                          waits on an open stdin).
 * @property {'end'|'open'} [stdinMode='end']  'open' (task 027): `stdin` is written but NOT ended; the handle gets write(line) / end(), and
 *                                          stdin is ended when the process is killed (timeout, idle, abort, interrupt grace) or exits.
 * @property {number}   [timeoutMs]         0/undefined = no timeout. On expiry: kill process GROUP, timedOut=true.
 * @property {number}   [idleTimeoutMs]     0/undefined = off. Kill the group (like timeoutMs) when stdout stays silent this long;
 *                                          every stdout chunk resets it, stderr does not. Sets idleTimedOut and timedOut.
 * @property {number}   [killGraceMs]       default DEFAULT_KILL_GRACE_MS
 * @property {number}   [interruptGraceMs]  default DEFAULT_INTERRUPT_GRACE_MS: time between handle.interrupt() (SIGINT) and the group kill
 * @property {(handle: RunHandle) => void} [onSpawn]  called once, right after the process was spawned (not on a spawn failure).
 *                                          Exceptions it throws are swallowed.
 * @property {AbortSignal} [signal]         abort -> kill process group the same way as a timeout, aborted=true
 * @property {(line: string, stream: 'stdout'|'stderr') => void} [onLine]  called per complete line (and the
 *                                          final partial line at exit). Exceptions thrown by onLine are swallowed.
 * @property {boolean}  [lineStdout=true]   if false, stdout is captured but not passed to onLine (claude's
 *                                          JSON blob is one huge line; we don't want it line-logged)
 * @property {number}   [maxCaptureBytes]   default DEFAULT_MAX_CAPTURE_BYTES
 */

/**
 * @typedef {Object} RunHandle
 * @property {() => boolean} interrupt  SIGINT to the leader pid ONLY (tool children in the group get no signal); if the leader has
 *           not exited after interruptGraceMs, escalate to SIGTERM and then SIGKILL on the group, as a timeout does. Returns false
 *           (and signals nothing) when the process has already exited or is being killed; true otherwise (also on a repeat call).
 *           The result then has `interrupted: true`, whatever the exit code.
 * @property {(line: string) => boolean} [write]  only with stdinMode 'open': write one line (a "\n" is added) to stdin. False (nothing
 *           written) once stdin was ended, the process is being killed or has exited.
 * @property {() => void} [end]  only with stdinMode 'open': end stdin (EOF); a repeat does nothing
 */

/**
 * @typedef {Object} RunResult
 * @property {number|null}  code        exit code (null if killed by signal or failed to spawn)
 * @property {string|null}  signal      terminating signal name, if any
 * @property {string}       stdout      captured (possibly truncated) utf8
 * @property {string}       stderr      captured (possibly truncated) utf8
 * @property {boolean}      timedOut     hard cap or idle timeout reached
 * @property {boolean}      idleTimedOut true when the kill came from idleTimeoutMs (timedOut is then also true)
 * @property {boolean}      aborted
 * @property {boolean}      interrupted  handle.interrupt() signalled the process (it may still have ended by itself first)
 * @property {boolean}      truncated   true if stdout or stderr hit maxCaptureBytes
 * @property {Error|null}   spawnError  e.g. ENOENT when the binary doesn't exist
 * @property {number}       durationMs
 */

/**
 * @callback RunFn
 * @param {RunOptions} opts
 * @returns {Promise<RunResult>}
 */

/**
 * Spawn a process and collect its output. NEVER rejects: every failure is expressed in RunResult.
 *
 * Process-tree kill design (T10):
 *  - spawn with { detached: true, stdio: ['pipe','pipe','pipe'] } so the child leads a NEW process group
 *    (pgid === child.pid). claude spawns subprocesses (bash tools, test runners, subagents); they inherit
 *    the group.
 *  - To kill: killGroup(child.pid, 'SIGTERM'); after killGraceMs, killGroup(child.pid, 'SIGKILL') if not
 *    yet exited. killGroup = process.kill(-pid, sig) wrapped in try/catch (ESRCH = already gone).
 *  - Do NOT call child.unref(); we want to wait for it.
 *  - Resolve on the child's 'close' event (all stdio closed). Safety net: if 'close' hasn't fired
 *    POST_KILL_RESOLVE_MS after SIGKILL, destroy the stdio streams and resolve with what we have.
 *  - Handle 'error' event (spawn failure, e.g. ENOENT): resolve with spawnError set, code null.
 *    Guard against resolving twice ('error' and 'close' may both fire).
 *  - Clear all timers on exit.
 *
 * Output capture:
 *  - Decode with setEncoding('utf8') on both streams.
 *  - Append to stdout/stderr strings until maxCaptureBytes (approximate via string length is fine),
 *    then stop appending and set truncated=true.
 *  - Feed stderr (always) and stdout (if lineStdout) into a LineSplitter per stream -> onLine.
 *    flush() both splitters on close.
 *
 * @type {RunFn}
 */
export async function runProcess(opts) {
  const {
    cmd,
    args = [],
    cwd,
    env = process.env,
    stdin,
    stdinMode = 'end',
    timeoutMs = 0,
    idleTimeoutMs = 0,
    killGraceMs = DEFAULT_KILL_GRACE_MS,
    interruptGraceMs = DEFAULT_INTERRUPT_GRACE_MS,
    onSpawn,
    signal,
    onLine,
    lineStdout = true,
    maxCaptureBytes = DEFAULT_MAX_CAPTURE_BYTES,
  } = opts;
  const started = Date.now();

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let truncated = false;
    let timedOut = false;
    let idleTimedOut = false;
    let aborted = false;
    let interrupted = false;
    let settled = false;
    let exited = false;
    /** @type {NodeJS.Timeout|null} */ let timeoutTimer = null;
    /** @type {NodeJS.Timeout|null} */ let idleTimer = null;
    /** @type {NodeJS.Timeout|null} */ let killTimer = null;
    /** @type {NodeJS.Timeout|null} */ let resolveTimer = null;
    /** @type {NodeJS.Timeout|null} */ let interruptTimer = null;
    /** @type {import('node:child_process').ChildProcess|null} */ let child = null;

    const safeLine = (line, stream) => {
      if (!onLine) return;
      try { onLine(line, stream); } catch { /* swallowed by contract */ }
    };
    const outSplitter = new LineSplitter((l) => safeLine(l, 'stdout'));
    const errSplitter = new LineSplitter((l) => safeLine(l, 'stderr'));

    const clearTimers = () => {
      for (const t of [timeoutTimer, idleTimer, killTimer, resolveTimer, interruptTimer]) if (t) clearTimeout(t);
      timeoutTimer = idleTimer = killTimer = resolveTimer = interruptTimer = null;
    };
    const onAbort = () => startKill('abort');

    const finish = (code, sig, spawnError = null) => {
      if (settled) return;
      settled = true;
      clearTimers();
      if (signal) signal.removeEventListener('abort', onAbort);
      try { outSplitter.flush(); } catch { /* ignore */ }
      try { errSplitter.flush(); } catch { /* ignore */ }
      resolve({
        code: spawnError ? null : code,
        signal: sig ?? null,
        stdout,
        stderr,
        timedOut,
        idleTimedOut,
        aborted,
        interrupted,
        truncated,
        spawnError,
        durationMs: Date.now() - started,
      });
    };

    let killing = false;
    let stdinEnded = false;
    const endStdin = () => {
      if (stdinEnded) return;
      stdinEnded = true;
      try { child?.stdin?.end(); } catch { /* already closed */ }
    };
    function startKill(reason) {
      if (killing || settled || !child || child.pid === undefined) return;
      killing = true;
      endStdin();
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      if (interruptTimer) { clearTimeout(interruptTimer); interruptTimer = null; }
      if (reason === 'timeout') timedOut = true;
      else if (reason === 'idle') { timedOut = true; idleTimedOut = true; } else if (reason === 'abort') aborted = true;
      // reason 'interrupt': the SIGINT grace ran out; the result keeps `interrupted` and no other flag
      killGroup(child.pid, 'SIGTERM');
      killTimer = setTimeout(() => {
        killGroup(/** @type {number} */ (child?.pid), 'SIGKILL');
        resolveTimer = setTimeout(() => {
          // Safety net: something (e.g. an escaped grandchild) holds stdio open.
          child?.stdout?.destroy();
          child?.stderr?.destroy();
          finish(child?.exitCode ?? null, child?.signalCode ?? 'SIGKILL');
        }, POST_KILL_RESOLVE_MS);
      }, killGraceMs);
    }

    try {
      child = spawn(cmd, args, { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      finish(null, null, /** @type {Error} */ (err));
      return;
    }

    child.on('error', (err) => {
      // Spawn failure (ENOENT, EACCES...). If the process already exited this is some other error; ignore.
      if (!exited) finish(null, null, err);
    });

    const capture = (which, chunk) => {
      const cur = which === 'stdout' ? stdout : stderr;
      if (cur.length >= maxCaptureBytes) { truncated = true; return; }
      let add = chunk;
      if (cur.length + add.length > maxCaptureBytes) {
        add = add.slice(0, maxCaptureBytes - cur.length);
        truncated = true;
      }
      if (which === 'stdout') stdout += add; else stderr += add;
    };

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    const armIdle = () => {
      if (!(idleTimeoutMs > 0) || killing || settled) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => startKill('idle'), idleTimeoutMs);
    };
    child.stdout?.on('data', (chunk) => {
      armIdle();
      capture('stdout', chunk);
      if (lineStdout) outSplitter.write(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      capture('stderr', chunk);
      errSplitter.write(chunk);
    });
    // Avoid EPIPE crashes if the child exits before reading stdin.
    child.stdin?.on('error', () => {});
    child.stdout?.on('error', () => {});
    child.stderr?.on('error', () => {});

    child.on('exit', () => {
      exited = true;
      stdinEnded = true;
      // The leader is gone; if we were killing, make sure the rest of the group is gone too.
      if (killing && child?.pid !== undefined) killGroup(child.pid, 'SIGKILL');
    });
    child.on('close', (code, sig) => finish(code, sig));

    if (onSpawn) {
      /** @type {RunHandle} */
      const handle = {
        interrupt() {
          if (settled || exited || killing || !child || child.pid === undefined) return false;
          if (interrupted) return true;
          interrupted = true;
          try { process.kill(child.pid, 'SIGINT'); } catch { /* ESRCH: it just exited */ }
          interruptTimer = setTimeout(() => startKill('interrupt'), interruptGraceMs);
          return true;
        },
      };
      if (stdinMode === 'open') {
        handle.write = (line) => {
          if (stdinEnded || settled || exited || killing || !child?.stdin || child.stdin.destroyed || !child.stdin.writable) return false;
          child.stdin.write(line.endsWith('\n') ? line : `${line}\n`);
          return true;
        };
        handle.end = endStdin;
      }
      try { onSpawn(handle); } catch { /* swallowed by contract */ }
    }

    if (child.stdin) {
      if (stdinMode === 'open') {
        if (stdin !== undefined) child.stdin.write(stdin);
      } else {
        stdinEnded = true;
        if (stdin !== undefined) child.stdin.end(stdin);
        else child.stdin.end();
      }
    }

    if (timeoutMs && timeoutMs > 0) {
      timeoutTimer = setTimeout(() => startKill('timeout'), timeoutMs);
    }
    armIdle();
    if (signal) {
      if (signal.aborted) startKill('abort');
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * Send a signal to an entire process group. Never throws.
 * @param {number} pid   group leader pid (child.pid of a detached spawn)
 * @param {NodeJS.Signals} sig
 */
export function killGroup(pid, sig) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try { process.kill(-pid, sig); } catch { /* ESRCH etc. */ }
}

/** Signal several process groups. Never throws. @param {Iterable<number>} pgids @param {NodeJS.Signals} sig */
export function killGroups(pgids, sig) {
  for (const pgid of pgids) killGroup(pgid, sig);
}

/** @returns {{ pgid: number, comm: string, state: string }|null} from /proc/<pid>/stat; null if the process is gone or unreadable */
function procStat(pid) {
  try {
    const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    // "<pid> (<comm>) <state> <ppid> <pgrp> ..." ; comm may contain spaces and parentheses
    const close = s.lastIndexOf(')');
    const rest = s.slice(close + 2).split(' ');
    return { pgid: Number(rest[2]), comm: s.slice(s.indexOf('(') + 1, close), state: rest[0] };
  } catch { return null; }
}

/**
 * Processes whose environment carries `marker` (e.g. "CLOUD_AGENT_RUN_ID=<id>"): reads /proc/<pid>/environ of every
 * process this user can read (others are skipped), ignoring the service's own pid and zombies.
 * @param {string} marker
 * @returns {Array<{ pid: number, pgid: number, comm: string }>}
 */
export function markedProcesses(marker) {
  const found = [];
  let pids = [];
  try { pids = fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n)).map(Number); } catch { return found; }
  const needle = `\0${marker}\0`;
  for (const pid of pids) {
    if (pid === process.pid) continue;
    let env;
    try { env = fs.readFileSync(`/proc/${pid}/environ`, 'latin1'); } catch { continue; }
    if (!`\0${env}\0`.includes(needle)) continue;
    const st = procStat(pid);
    if (st && st.state !== 'Z') found.push({ pid, pgid: st.pgid, comm: st.comm });
  }
  return found;
}

/** Process group of a pid, or undefined when it is gone. @param {number} pid */
export function procGroupOf(pid) { return procStat(pid)?.pgid; }

/** Distinct process groups of markedProcesses(marker), never the service's own group. @returns {number[]} */
export function markedGroups(marker) {
  const own = procGroupOf(process.pid);
  return [...new Set(markedProcesses(marker).map((p) => p.pgid).filter((g) => g > 1 && g !== own))];
}

/** True if any process of the group is still running (not a zombie). */
export function groupAlive(pgid) {
  try { process.kill(-pgid, 0); } catch { return false; }
  // a group of zombies only (not reaped by init) counts as gone
  return groupHasLiveMember(pgid);
}
function groupHasLiveMember(pgid) {
  try {
    for (const n of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(n)) continue;
      const st = procStat(Number(n));
      if (st && st.pgid === pgid && st.state !== 'Z') return true;
    }
  } catch { return true; }
  return false;
}
