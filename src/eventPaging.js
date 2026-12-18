// src/eventPaging.js
// Older events of a job, one page at a time (interactive-long-running-jobs task 012, AC3): from the in-memory ring and,
// for what the ring no longer holds, the persistent event log. Used by GET .../events/page.

export const PAGE_DEFAULT_LIMIT = 500;
export const PAGE_MAX_LIMIT = 1000;

/**
 * @param {import('express').Request} req
 * @returns {{ ok: true, before: number, limit: number } | { ok: false, error: string }}
 */
export function parsePageQuery(req) {
  const parse = (raw, name, min, max) => {
    if (raw === undefined) return null;
    if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return `${name} must be an integer`;
    const n = Number(raw);
    if (n < min || n > max) return `${name} must be between ${min} and ${max}`;
    return n;
  };
  const before = parse(req.query.before, 'before', 1, Number.MAX_SAFE_INTEGER);
  const limit = parse(req.query.limit, 'limit', 1, PAGE_MAX_LIMIT);
  if (typeof before === 'string') return { ok: false, error: before };
  if (typeof limit === 'string') return { ok: false, error: limit };
  return { ok: true, before: before ?? Infinity, limit: limit ?? PAGE_DEFAULT_LIMIT };
}

/**
 * The newest `limit` events with seq < before, in ascending seq order, plus the cursor for the next (older) page.
 * Memory is bounded by `limit` plus the ring: the log is scanned line by line.
 * @returns {Promise<{ events: object[], next_before: number|null }>}
 */
export async function readPage({ store, eventLog, id, before = Infinity, limit = PAGE_DEFAULT_LIMIT }) {
  const ring = store.readRing(id);
  /** @type {Map<number, object>} */
  const bySeq = new Map();
  let window = [];
  let fromLog = false;
  if (eventLog?.has(id)) {
    for await (const evt of eventLog.read(id, { beforeSeq: before })) {
      fromLog = true;
      window.push(evt);
      if (window.length > limit * 2) window = window.slice(-limit);
    }
  }
  // the log's `truncated` size-cap marker reuses the seq of the first dropped event: it is not an event for clients
  for (const evt of window) if (evt.type !== 'truncated') bySeq.set(evt.seq, evt);
  // a job loaded after a restart has a synthetic result in its ring: the log holds the real history
  if (ring && !(ring.restored && fromLog)) {
    for (const evt of ring.events) if (evt.seq < before) bySeq.set(evt.seq, evt); // the ring is authoritative for what it holds
  }
  // Cost note: every page scans the log from seq 1 (a gz file cannot be seeked): fine for a PoC, cache a seq->offset index if it hurts.
  const events = [...bySeq.values()].sort((a, b) => a.seq - b.seq).slice(-limit);
  return { events, next_before: events.length && events[0].seq > 1 ? events[0].seq : null };
}

/**
 * GET handler for `events/page`. `findJob(req)` picks the job (null -> 404). 400 on a bad `before` / `limit`.
 * @param {{ store: object, eventLog?: object|null, findJob: (req: import('express').Request) => object|null|undefined }} o
 * @returns {import('express').RequestHandler}
 */
export function createEventsPageHandler({ store, eventLog, findJob }) {
  return async (req, res, next) => {
    try {
      const job = findJob(req);
      if (!job) {
        res.status(404).json({ error: 'job not found' });
        return;
      }
      const q = parsePageQuery(req);
      if (!q.ok) {
        res.status(400).json({ error: q.error });
        return;
      }
      res.status(200).json(await readPage({ store, eventLog, id: job.id, before: q.before, limit: q.limit }));
    } catch (err) { next(err); }
  };
}
