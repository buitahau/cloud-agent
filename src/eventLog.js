// src/eventLog.js
// Persistent per-job event log (interactive-long-running-jobs task 011).
// Every event of a job is appended as one JSON line {seq, type, at, data} to <dir>/<jobId>.ndjson. When the job ends
// the file is gzipped to <jobId>.ndjson.gz; when the job leaves retention the file is deleted. Reading it is task 012.
// Nothing here ever throws into the caller: a failing disk must not fail a job or its live event delivery.
// read() (task 012) streams a job's log back line by line. Notes for the reader: the 'truncated' marker carries the seq of the first dropped event (its data holds
// dropped_after_seq); after a hard restart the seq continues from the last line on disk (lastSeq), so seq strictly increases.

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';

export const DEFAULT_EVENTS_MAX_BYTES = 50 * 1024 * 1024;

const TERMINAL = new Set(['succeeded', 'failed', 'timeout', 'cancelled']);
/** Terminal events are always written, even past the size cap. */
const isTerminalEvent = (evt) => evt.type === 'result' || (evt.type === 'status' && TERMINAL.has(evt.data?.status));
/** read(): yield to the event loop after this many lines or milliseconds (task 012 AC4). */
export const READ_YIELD_LINES = 500;
export const READ_YIELD_MS = 10;
const FILE_RE = /^(.+?)\.ndjson(\.gz|\.gz\.tmp)?$/;

/**
 * @param {Object} opts
 * @param {string} opts.dir                  events directory (created with mode 700)
 * @param {number} [opts.maxBytes]           per-file cap (default 50 MB)
 * @param {{ error: Function }} [opts.logger] default console
 */
export function createEventLog({ dir, maxBytes = DEFAULT_EVENTS_MAX_BYTES, logger = console }) {
  /** @type {Map<string, { stream: fs.WriteStream, bytes: number, lastSeq: number, truncated: boolean, failed: boolean }>} */
  const open = new Map();
  /** @type {Map<string, Promise<void>>} */
  const finishing = new Map();
  /** jobs that already logged a write error */
  const warned = new Set();
  /** ids whose log is complete (finish() ran in this process): later appends are ignored */
  const done = new Set();
  let dirReady = false;
  let dirError = null;

  const plainPath = (id) => path.join(dir, `${id}.ndjson`);
  const gzPath = (id) => `${plainPath(id)}.gz`;

  const warnOnce = (id, err) => {
    if (warned.has(id)) return;
    warned.add(id);
    try { logger.error(`[events] cannot write the event log of ${id}: ${err?.message ?? err}`); } catch { /* ignore */ }
  };

  const ensureDir = () => {
    if (dirReady) return;
    if (dirError) throw dirError; // do not retry a failing mkdir on every event
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (err) {
      dirError = err;
      throw err;
    }
    try { fs.chmodSync(dir, 0o700); } catch { /* not ours to change */ }
    dirReady = true;
  };

  const endsWithNewline = (file, size) => {
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      const b = Buffer.alloc(1);
      fs.readSync(fd, b, 0, 1, size - 1);
      return b[0] === 0x0a;
    } catch { return true; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ } }
  };

  /** Highest seq of the complete lines already on disk for a job (0 if none), read from the tail of the plain file. */
  function lastSeq(id) {
    let fd;
    try {
      fd = fs.openSync(plainPath(id), 'r');
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 256 * 1024);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      const lines = buf.toString('utf8').split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i]) continue;
        try {
          const seq = JSON.parse(lines[i]).seq;
          if (Number.isFinite(seq)) return seq;
        } catch { /* partial line */ }
      }
    } catch { /* no file */ } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ } }
    return 0;
  }

  const rmQuiet = (file) => { try { fs.rmSync(file, { force: true }); } catch { /* ignore */ } };

  const openFor = (id) => {
    let st = open.get(id);
    if (st) return st;
    ensureDir();
    let bytes = 0;
    try { bytes = fs.statSync(plainPath(id)).size; } catch { /* new file */ }
    if (bytes > 0 && !endsWithNewline(plainPath(id), bytes)) { // a hard kill left a partial last line: do not glue onto it
      fs.appendFileSync(plainPath(id), '\n');
      bytes += 1;
    }
    const stream = fs.createWriteStream(plainPath(id), { flags: 'a', mode: 0o600 });
    st = { stream, bytes, lastSeq: 0, truncated: false, failed: false };
    const state = st;
    stream.on('error', (err) => { state.failed = true; warnOnce(id, err); });
    open.set(id, st);
    return st;
  };

  const writeLine = (st, line) => {
    if (st.failed) return;
    st.bytes += Buffer.byteLength(line);
    st.stream.write(line);
  };

  /** Append one event. Never throws. */
  function append(id, evt) {
    try {
      if (finishing.has(id) || done.has(id)) return;
      const st = openFor(id);
      if (st.failed) return;
      const line = JSON.stringify({ seq: evt.seq, type: evt.type, at: evt.at, data: evt.data }) + '\n';
      const terminal = isTerminalEvent(evt);
      if (!terminal) {
        if (st.truncated) return;
        if (st.bytes + Buffer.byteLength(line) > maxBytes) {
          st.truncated = true;
          writeLine(st, JSON.stringify({ seq: evt.seq, type: 'truncated', at: evt.at, data: { dropped_after_seq: st.lastSeq } }) + '\n');
          return;
        }
      }
      writeLine(st, line);
      st.lastSeq = evt.seq;
    } catch (err) {
      warnOnce(id, err);
    }
  }

  /** End the stream, then gzip <id>.ndjson to <id>.ndjson.gz and delete the plain file. Never rejects. */
  function finish(id) {
    const running = finishing.get(id);
    if (running) return running;
    const st = open.get(id);
    open.delete(id);
    done.add(id);
    const job = (async () => {
      await null; // run after finishing.set below, so the finally always sees its own entry
      try {
        if (st) await new Promise((resolve) => { st.stream.once('close', resolve); st.stream.end(); });
        if (!fs.existsSync(plainPath(id))) return;
        if (!st && fs.existsSync(gzPath(id))) { // a stray plain file next to a finished log: never overwrite the real history
          warnOnce(id, new Error('stray plain event file next to an existing .gz, removed'));
          rmQuiet(plainPath(id));
          return;
        }
        const tmp = `${gzPath(id)}.tmp`;
        await pipeline(
          fs.createReadStream(plainPath(id)),
          zlib.createGzip(),
          fs.createWriteStream(tmp, { mode: 0o600 }),
        );
        fs.renameSync(tmp, gzPath(id));
        rmQuiet(plainPath(id));
      } catch (err) {
        rmQuiet(`${gzPath(id)}.tmp`);
        warnOnce(id, err);
      } finally {
        finishing.delete(id);
      }
    })();
    finishing.set(id, job);
    return job;
  }

  /** Delete the files of a job (it left retention). Never throws. */
  function remove(id) {
    const st = open.get(id);
    open.delete(id);
    done.delete(id);
    const rmAll = () => { for (const f of [plainPath(id), gzPath(id), `${gzPath(id)}.tmp`]) rmQuiet(f); };
    // a stream that is still opening creates the file after destroy(): remove again once it is closed
    if (st) st.stream.once('close', rmAll);
    try { st?.stream.destroy(); } catch { /* ignore */ }
    rmAll();
    finishing.get(id)?.then(rmAll);
    warned.delete(id);
  }

  /**
   * Startup sweep: delete files of jobs that are not in `knownIds`, gzip the plain file of a job that is now terminal.
   * @param {Set<string>|Map<string, unknown>} knownIds
   * @param {{ isTerminal?: (id: string) => boolean }} [opts]
   * @returns {Promise<{ deleted: number, gzipped: number }>}
   */
  async function sweep(knownIds, { isTerminal = () => false } = {}) {
    let deleted = 0;
    let gzipped = 0;
    let names;
    try { names = fs.readdirSync(dir); } catch { return { deleted, gzipped }; }
    const toGzip = new Set();
    for (const name of names) {
      const m = FILE_RE.exec(name);
      if (!m) continue;
      const id = m[1];
      if (open.has(id) || finishing.has(id)) continue;
      if (!knownIds.has(id)) {
        rmQuiet(path.join(dir, name));
        deleted++;
      } else if (!m[2] && isTerminal(id)) {
        toGzip.add(id);
      } else if (m[2] === '.gz.tmp') {
        rmQuiet(path.join(dir, name));
      }
    }
    for (const id of toGzip) {
      await finish(id);
      if (fs.existsSync(gzPath(id))) gzipped++;
    }
    return { deleted, gzipped };
  }

  /** Flush on shutdown: end every open stream and wait for running gzips. Never rejects. */
  async function close() {
    const pending = [...finishing.values()];
    for (const [id, st] of open) {
      open.delete(id);
      pending.push(new Promise((resolve) => { st.stream.once('close', resolve); st.stream.once('error', resolve); st.stream.end(); }));
    }
    await Promise.allSettled(pending);
  }

  /** Resolve once every line appended so far is written (a no-op for a closed log). Never rejects. */
  function flush(id) {
    const st = open.get(id);
    if (!st || st.failed) return Promise.resolve();
    return new Promise((resolve) => {
      try { st.stream.write('', () => resolve()); } catch { resolve(); }
    });
  }

  /** True when the job has a log file (plain or gz) on disk. */
  function has(id) {
    return open.has(id) || fs.existsSync(gzPath(id)) || fs.existsSync(plainPath(id));
  }

  /**
   * Stream the events of a job's log in seq order (plain or gz), those with afterSeq < seq < beforeSeq, at most `limit`.
   * Reads line by line (never the whole file) and yields to the event loop every READ_YIELD_LINES lines or READ_YIELD_MS,
   * so replaying a huge log does not block other requests. A missing file, a corrupt/partial line or a broken gz ends
   * the iteration quietly (the caller treats what is missing as a gap). Never throws.
   * @param {string} id
   * @param {{ afterSeq?: number, beforeSeq?: number, limit?: number }} [opts]
   * @returns {AsyncGenerator<{ seq: number, type: string, at: string, data: any }>}
   */
  async function* read(id, { afterSeq = 0, beforeSeq = Infinity, limit = Infinity } = {}) {
    if (limit <= 0) return;
    await finishing.get(id)?.catch(() => {}); // gzip in progress: wait, or the plain file could vanish under us
    await flush(id); // lines still queued on the write stream must be on disk before we read
    // the gz exists only once complete (written to .tmp, renamed, then the plain file is removed): prefer it
    const file = fs.existsSync(gzPath(id)) ? gzPath(id) : plainPath(id);
    const isGz = file === gzPath(id);
    const input = fs.createReadStream(file);
    let source = input;
    let gunzip = null;
    if (isGz) {
      gunzip = zlib.createGunzip();
      input.on('error', (err) => gunzip.destroy(err));
      source = input.pipe(gunzip);
    }
    const rl = readline.createInterface({ input: source, crlfDelay: Infinity });
    let sinceYield = 0;
    let yieldedAt = Date.now();
    let count = 0;
    try {
      for await (const line of rl) {
        if (++sinceYield >= READ_YIELD_LINES || Date.now() - yieldedAt >= READ_YIELD_MS) {
          await new Promise((resolve) => setImmediate(resolve));
          sinceYield = 0;
          yieldedAt = Date.now();
        }
        if (!line) continue;
        let evt;
        try { evt = JSON.parse(line); } catch { continue; } // partial last line of a live file
        if (!evt || !Number.isFinite(evt.seq)) continue;
        if (evt.seq <= afterSeq) continue;
        if (evt.seq >= beforeSeq) return;
        yield evt;
        if (++count >= limit) return;
      }
    } catch { /* unreadable file: end of what we have */ } finally {
      rl.close();
      gunzip?.destroy();
      input.destroy();
    }
  }

  return { append, finish, remove, sweep, close, lastSeq, has, read, dir };
}

/** The jobStore hooks for an event log: append every event, gzip on the terminal `result`, delete on eviction. */
export function wireEventLog(eventLog) {
  return {
    onEvent: (id, evt) => {
      eventLog.append(id, evt);
      if (evt.type === 'result') void eventLog.finish(id);
    },
    onEvict: (id) => eventLog.remove(id),
  };
}
