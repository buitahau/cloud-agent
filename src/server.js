// src/server.js
// Express app: POST /<repo>/run-agent (202), GET /<repo>/run-agent[/:id[/events]], GET /repos, GET /health,
// and the optional /admin dashboard. x-api-key auth on the API; the dashboard has its own auth (src/admin.js).
// Covers T2 (non-blocking submit), T4 (404), plus auth/validation.

import express from 'express';
import { timingSafeEqual, createHash } from 'node:crypto';
import { validateJobListQuery } from './lib/validate.js';
import { submitJob, cancelJob, answerRequest, sendToJob, toMessageResponse } from './jobs.js';
import { toPublicRequest } from './requestStore.js';
import { STATUS, TERMINAL_STATUSES } from './jobStore.js';
import { createProjectEvents, ADMIN_ONLY_TYPES } from './projectEvents.js';

/** All x-api-key clients share one key, hence one identity (and one cap). */
const API_IDENTITY = 'api-key';

/**
 * One SSE frame. JSON.stringify never emits raw newlines, so a single `data:` line is always valid.
 * `id:` is omitted for synthetic events (gap) so Last-Event-ID keeps pointing at the last real event.
 * @param {{ seq?: number, type: string, data: object }} evt
 * @returns {string}
 */
export function formatSse(evt) {
  const id = evt.seq === undefined ? '' : `id: ${evt.seq}\n`;
  return `${id}event: ${evt.type}\ndata: ${JSON.stringify(evt.data)}\n\n`;
}

/**
 * @typedef {Object} AppDeps
 * @property {{ apiKey: string, trustProxy?: boolean }} config   (full Config is fine). trustProxy: honour
 *           X-Forwarded-For/-Proto from a loopback/private-network proxy (req.ip, req.protocol)
 * @property {import('./jobStore.js').JobStore} store
 * @property {Pick<import('./worker.js').Worker, 'enqueue'>} worker
 * @property {Pick<import('./repoRegistry.js').RepoRegistry, 'get'|'has'|'list'>} repos
 * @property {import('./requestStore.js').RequestStore} [requests]   open-request guard + job.create audit
 * @property {(makeSse: (findJob: (req: import('express').Request) => any, identity?: (req: import('express').Request) => string) => import('express').RequestHandler, makeProjectStream: (o: { admin: boolean, identity?: (req: import('express').Request) => string }) => import('express').RequestHandler) => import('express').Router} [adminRouter]
 *           builds the /admin router given an SSE-handler factory; omitted = no /admin (dashboard disabled)
 * @property {{ info: Function, warn: Function, error: Function }} [logger=console]
 * @property {import('./projectEvents.js').ProjectEvents} [events]   project event bus behind GET /<repo>/events and the admin stream
 * @property {number} [sseMaxStreams]   open SSE streams per client identity (default config.sseMaxStreams, then 20)
 * @property {number} [sseHeartbeatMs=15000]   interval of the ": ping" comment that keeps proxies from idling out
 * @property {number} [sseMaxBufferedBytes=1048576]  a client whose socket buffer exceeds this is dropped (it can
 *                                              reconnect with Last-Event-ID) so a slow reader never grows memory
 */

/**
 * Build the express app (does NOT listen — tests call startServer(app, 0)).
 *
 * Every job endpoint names its repo in the path; <repo> is a repo id (repos are managed through the admin API).
 *
 *  - GET  /health                         -> 200 { ok: true }                (NO auth; liveness only, lists nothing)
 *  - /admin/...                           -> admin dashboard + API (own auth; only if deps.adminRouter)
 *  - GET  /repos                          -> 200 [{ id, default_branch }]   (x-api-key)
 *  - /<repo>/run-agent...                 (x-api-key checked first, then the repo: unknown -> 404 { error: 'repo not found' })
 *    - POST /<repo>/run-agent  { prompt, branch?, force? }   -> submitJob() (src/jobs.js)
 *          repo disabled -> 409 { error: 'repo disabled' }   (GETs on a disabled repo still work)
 *          invalid body -> 400 { error }
 *          open blocking request #N and force !== true -> 409 { error, request: N }
 *          worker.enqueue(job.id)      // synchronous; MUST NOT await the run (T2: < 1s)
 *          -> 202 { id, status }       // exactly these two keys, status === "queued"
 *    - GET  /<repo>/run-agent?status=&limit=&before=   -> 200 { jobs: JobSummary[], next: string|null }
 *    - GET  /<repo>/run-agent/:id      -> 200 store.toPublic(job); 404 { error: 'job not found' } if unknown OR the
 *                                         job belongs to another repo
 *    - POST /<repo>/run-agent/:id/cancel -> 202 { id, status }; 409 { error: 'job already finished' }; 404 unknown job / other repo
 *    - POST /<repo>/run-agent/:id/messages { text } -> 202 { id, status, delivered_via, next_job_id } (sendToJob; actor `api`);
 *          400 bad text, 404 unknown job / other repo, 409 not started / not running / project disabled
 *    - GET  /<repo>/run-agent/:id/events   Server-Sent Events (see createSseHandler)
 *  - /<repo>/requests...                  (x-api-key, then repo check as above; only when deps.requests)
 *    - GET  /<repo>/requests?state=      -> 200 { requests: PublicRequest[] } newest first, max 100; bad state -> 400
 *    - GET  /<repo>/requests/:id         -> 200 PublicRequest; 404 { error: 'request not found' } if unknown or another repo's
 *    - POST /<repo>/requests/:id/answer  { text } | { option } -> 202 { id, status } of the resume job (actor `api`; no
 *          card even for deploy projects); 400 / 404 / 409 (+ fallback: 'fresh-run') exactly like the admin route
 *  - GET  /<repo>/events                  project-level SSE (see createProjectStreamHandler); x-api-key
 *  - 404 fallthrough -> 404 { error: 'not found' }
 *  - error handler: invalid JSON -> 400, too large -> 413, otherwise 500 { error: 'internal error' }
 *
 * All error responses are JSON `{ error: string }`. app.closeStreams() ends every open SSE stream (shutdown).
 *
 * @param {AppDeps} deps
 * @returns {import('express').Express & { closeStreams: () => Promise<void> }}
 */
export function createApp(deps) {
  const { config, store, worker, repos } = deps;
  const logger = deps.logger ?? console;
  /** @type {Set<import('express').Response>} */
  const openStreams = new Set();
  /** SSE handlers share openStreams so closeStreams() ends all of them. */
  const streamLimiter = createStreamLimiter(deps.sseMaxStreams ?? config.sseMaxStreams ?? 20);
  const sseOpts = { openStreams, heartbeatMs: deps.sseHeartbeatMs ?? 15_000, maxBuffered: deps.sseMaxBufferedBytes ?? 1024 * 1024, limiter: streamLimiter };
  /** `identity` names the client the stream counts against (default: the shared API key). */
  const makeSse = (findJob, identity = () => API_IDENTITY) => createSseHandler({ store, ...sseOpts, findJob, identity });
  const events = deps.events ?? createProjectEvents({ logger });
  /** Project stream handler factory; `admin` adds chat.message events. */
  const makeProjectStream = ({ admin, identity }) => createProjectStreamHandler({
    events, repos, ...sseOpts, admin, identity, findRepo: (req) => req.params.repo,
  });
  const sse = makeSse((req) => findRepoJob(store, req));
  const app = /** @type {any} */ (express());
  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', 'loopback, linklocal, uniquelocal');

  app.get('/health', (_req, res) => {
    res.status(200).json({ ok: true });
  });

  if (deps.adminRouter) app.use('/admin', deps.adminRouter(makeSse, makeProjectStream));

  app.use(express.json({ limit: '1mb' }));
  const auth = apiKeyAuth(config.apiKey);

  app.get('/repos', auth, (_req, res) => {
    res.status(200).json(repos.list().map((r) => ({ id: r.id, default_branch: r.defaultBranch })));
  });

  // Project-level event stream (no replay: clients refetch on connect). Unknown project -> 404; a disabled one still streams.
  app.get('/:repo/events', auth, makeProjectStream({ admin: false, identity: () => API_IDENTITY }));

  const repoRouter = express.Router({ mergeParams: true });
  app.use('/:repo/run-agent', auth, (req, res, next) => {
    if (!repos.has(req.params.repo)) {
      res.status(404).json({ error: 'repo not found' });
      return;
    }
    next();
  }, repoRouter);

  repoRouter.post('/', (req, res) => {
    const repo = /** @type {any} */ (repos.get(req.params.repo)).config;
    const out = submitJob({ store, worker, requests: deps.requests, logger }, { repo, body: req.body, actor: 'api', ip: req.ip ?? null });
    if (!out.ok) {
      res.status(out.status).json(out.body);
      return;
    }
    res.status(202).json({ id: out.job.id, status: out.job.status });
  });

  repoRouter.get('/', (req, res) => {
    const q = validateJobListQuery(/** @type {any} */ (req.query), Object.values(STATUS));
    if (!q.ok) {
      res.status(400).json({ error: q.error });
      return;
    }
    const page = store.query({ repoId: req.params.repo, statuses: q.statuses, limit: q.limit, before: q.before });
    res.status(200).json({ jobs: page.jobs.map((j) => store.toSummary(j)), next: page.next });
  });

  repoRouter.get('/:id', (req, res) => {
    const job = findRepoJob(store, req);
    if (!job) {
      res.status(404).json({ error: 'job not found' });
      return;
    }
    res.status(200).json({ ...store.toPublic(job), ...store.chainView(job) });
  });

  repoRouter.post('/:id/cancel', (req, res) => {
    const out = cancelJob({ store, worker, requests: deps.requests, logger }, { id: req.params.id, repoId: req.params.repo, actor: 'api', ip: req.ip ?? null });
    if (!out.ok) {
      res.status(out.status).json(out.body);
      return;
    }
    res.status(202).json({ id: out.job.id, status: out.job.status });
  });

  repoRouter.post('/:id/messages', async (req, res, next) => {
    try {
      const out = await sendToJob(
        { store, worker, requests: deps.requests, repos, logger, messageHandoffWaitMs: deps.messageHandoffWaitMs },
        { id: req.params.id, repoId: req.params.repo, body: req.body, actor: 'api', ip: req.ip ?? null },
      );
      if (!out.ok) {
        res.status(out.status).json(out.body);
        return;
      }
      res.status(202).json(toMessageResponse(out));
    } catch (err) { next(err); }
  });

  repoRouter.get('/:id/events', sse);

  if (deps.requests) mountRequestRoutes(app, { auth, deps, logger });

  /** End every open SSE stream (called on shutdown so server.close() isn't held open). */
  app.closeStreams = () => {
    const pending = [...openStreams].map((res) => new Promise((resolve) => {
      res.once('close', resolve);
      res.end();
      setTimeout(resolve, 1000).unref?.();
    }));
    return Promise.all(pending).then(() => undefined);
  };

  app.use((_req, res) => {
    res.status(404).json({ error: 'not found' });
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err?.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'invalid JSON body' });
      return;
    }
    if (err?.type === 'entity.too.large') {
      res.status(413).json({ error: 'body too large' });
      return;
    }
    logger.error(err);
    res.status(500).json({ error: 'internal error' });
  });

  return app;
}

const REQUEST_STATES = ['open', 'answered', 'abandoned', 'superseded'];
const MAX_PUBLIC_REQUESTS = 100;

/** GET /<repo>/requests, GET /<repo>/requests/:id and POST /<repo>/requests/:id/answer (abandon and fresh-run stay admin-only). */
function mountRequestRoutes(app, { auth, deps, logger }) {
  const { store, worker, repos, requests } = deps;
  const router = express.Router({ mergeParams: true });
  app.use('/:repo/requests', auth, (req, res, next) => {
    if (!repos.has(req.params.repo)) {
      res.status(404).json({ error: 'repo not found' });
      return;
    }
    next();
  }, router);

  const notFound = (res) => res.status(404).json({ error: 'request not found' });
  /** The request named by :id, only if it belongs to the repo in the path. */
  const findRequest = (req) => {
    const id = /^[1-9]\d{0,15}$/.test(req.params.id) ? Number(req.params.id) : null;
    const r = id === null ? null : requests.get(id);
    return r && r.repo_id === req.params.repo ? r : null;
  };

  router.get('/', (req, res) => {
    const { state } = /** @type {any} */ (req.query);
    if (state !== undefined && state !== '' && !REQUEST_STATES.includes(state)) {
      res.status(400).json({ error: `state must be one of ${REQUEST_STATES.join(', ')}` });
      return;
    }
    const list = requests.list({ state: state || null, repoId: req.params.repo }).slice(0, MAX_PUBLIC_REQUESTS);
    res.status(200).json({ requests: list.map(toPublicRequest) });
  });

  router.get('/:id', (req, res) => {
    const r = findRequest(req);
    if (!r) return notFound(res);
    res.status(200).json(toPublicRequest(r));
  });

  router.post('/:id/answer', (req, res) => {
    // Repo check first: another repo's request is indistinguishable from an unknown one.
    const r = findRequest(req);
    if (!r) return notFound(res);
    const out = answerRequest({ store, worker, requests, repos, logger }, { id: r.id, body: req.body, actor: 'api', ip: req.ip ?? null });
    if (!out.ok) {
      res.status(out.status).json(out.body);
      return;
    }
    res.status(202).json({ id: out.job.id, status: out.job.status });
  });
}

/** The job named by req.params.id, only if it belongs to req.params.repo. */
function findRepoJob(store, req) {
  const job = store.get(req.params.id);
  return job && job.repo_id === req.params.repo ? job : null;
}

const TOO_MANY_STREAMS = 'too many open streams';

/** Send the SSE response headers and the reconnect hint. */
function openSse(res) {
  res.status(200).set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no', // tell nginx not to buffer the stream
  });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
}

/**
 * Per-identity cap on open SSE streams (job and project streams together).
 * @param {number} max
 * @returns {{ acquire: (identity: string) => (() => void)|null }}  acquire returns the release function, or null at the cap
 */
export function createStreamLimiter(max) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  return {
    acquire(identity) {
      const n = counts.get(identity) ?? 0;
      if (n >= max) return null;
      counts.set(identity, n + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const left = (counts.get(identity) ?? 1) - 1;
        if (left <= 0) counts.delete(identity); else counts.set(identity, left);
      };
    },
  };
}

/**
 * GET handler streaming one job's events as Server-Sent Events. Shared by /<repo>/run-agent/:id/events and the
 * admin dashboard. `findJob(req)` picks the job (null -> 404 JSON { error: 'job not found' }).
 *
 * 200 text/event-stream: replays buffered events with seq > Last-Event-ID (or ?since=), then streams live ones.
 * Frames: `id: <seq>\nevent: <type>\ndata: <json>`. If events were evicted from the ring, a `gap { dropped }`
 * event precedes the replay. The stream ends right after the terminal `result` event (or immediately after replay
 * if the job is already finished). `: ping` comments every heartbeatMs. Slow readers are dropped.
 *
 * @param {{ store: import('./jobStore.js').JobStore, openStreams: Set<import('express').Response>,
 *           heartbeatMs: number, maxBuffered: number,
 *           limiter?: ReturnType<typeof createStreamLimiter>, identity?: (req: import('express').Request) => string,
 *           findJob: (req: import('express').Request) => import('./jobStore.js').Job|null|undefined }} o
 * @returns {import('express').RequestHandler}
 */
export function createSseHandler(o) {
  const { store, openStreams, heartbeatMs, maxBuffered, findJob, limiter, identity } = o;
  return (req, res) => {
    const job = findJob(req);
    if (!job) {
      res.status(404).json({ error: 'job not found' });
      return;
    }
    const release = limiter ? limiter.acquire(identity ? identity(req) : API_IDENTITY) : () => {};
    if (!release) {
      res.status(429).json({ error: TOO_MANY_STREAMS });
      return;
    }
    const id = job.id;
    const rawLast = req.get('last-event-id') ?? (typeof req.query.since === 'string' ? req.query.since : '0');
    const lastSeq = Number.parseInt(rawLast, 10);
    const after = Number.isFinite(lastSeq) && lastSeq > 0 ? lastSeq : 0;

    openSse(res);
    openStreams.add(res);

    let unsubscribe = null;
    let heartbeat = null;
    let done = false;
    const cleanup = () => {
      if (done) return;
      done = true;
      if (unsubscribe) unsubscribe();
      if (heartbeat) clearInterval(heartbeat);
      openStreams.delete(res);
      release();
    };
    const finish = () => { cleanup(); if (!res.writableEnded) res.end(); };
    const send = (evt) => {
      if (done) return;
      res.write(formatSse(evt));
      if (evt.type === 'result') { finish(); return; }
      if (res.writableLength > maxBuffered) finish(); // slow reader: drop; it resumes via Last-Event-ID
    };
    res.on('close', cleanup);

    // Subscribe BEFORE replay; both are synchronous so no event can slip between them.
    unsubscribe = store.subscribe(id, send);
    const replay = store.readEvents(id, after);
    if (replay) {
      if (replay.dropped > 0) res.write(formatSse({ type: 'gap', data: { dropped: replay.dropped } }));
      for (const evt of replay.events) send(evt);
    }
    if (done) return;
    if (TERMINAL_STATUSES.has(job.status)) { finish(); return; } // result event was evicted/never replayed
    heartbeat = setInterval(() => { if (!done) res.write(': ping\n\n'); }, heartbeatMs);
    heartbeat.unref?.();
  };
}

/**
 * GET handler streaming a project's events (job.status, job.finished, request.*, message.delivered and, when
 * `admin`, chat.message) as SSE. No replay: `retry: 3000`, a `hello { at }` event, then live events; `: ping` every
 * heartbeatMs. Unknown project -> 404; a disabled one still streams. Over the per-identity cap -> 429.
 *
 * @param {{ events: import('./projectEvents.js').ProjectEvents, repos: { has: (id: string) => boolean },
 *           openStreams: Set<import('express').Response>, heartbeatMs: number, maxBuffered: number,
 *           limiter: ReturnType<typeof createStreamLimiter>, admin: boolean,
 *           identity: (req: import('express').Request) => string,
 *           findRepo: (req: import('express').Request) => string }} o
 * @returns {import('express').RequestHandler}
 */
export function createProjectStreamHandler(o) {
  const { events, repos, openStreams, heartbeatMs, maxBuffered, limiter, admin, identity, findRepo } = o;
  return (req, res) => {
    const repoId = findRepo(req);
    if (!repos.has(repoId)) {
      res.status(404).json({ error: 'repo not found' });
      return;
    }
    const release = limiter.acquire(identity(req));
    if (!release) {
      res.status(429).json({ error: TOO_MANY_STREAMS });
      return;
    }
    openSse(res);
    openStreams.add(res);
    let unsubscribe = null;
    let heartbeat = null;
    let done = false;
    const cleanup = () => {
      if (done) return;
      done = true;
      unsubscribe?.();
      if (heartbeat) clearInterval(heartbeat);
      openStreams.delete(res);
      release();
    };
    const finish = () => { cleanup(); if (!res.writableEnded) res.end(); };
    const send = (evt) => {
      if (done) return;
      res.write(formatSse(evt));
      if (res.writableLength > maxBuffered) finish(); // slow reader: drop; it refetches on reconnect
    };
    res.on('close', cleanup);
    send({ type: 'hello', data: { at: new Date().toISOString() } });
    if (done) return;
    unsubscribe = events.subscribe(repoId, (evt) => {
      if (!admin && ADMIN_ONLY_TYPES.has(evt.type)) return;
      send(evt);
    });
    if (done) return;
    heartbeat = setInterval(() => { if (!done) res.write(': ping\n\n'); }, heartbeatMs);
    heartbeat.unref?.();
  };
}

/**
 * Middleware: require header `x-api-key` equal to expectedKey.
 * Compare in constant time: hash both with sha256 and timingSafeEqual the digests (handles length mismatch).
 * Missing or wrong -> 401 { error: 'unauthorized' }.
 * @param {string} expectedKey
 * @returns {import('express').RequestHandler}
 */
export function apiKeyAuth(expectedKey) {
  const sha = (s) => createHash('sha256').update(String(s), 'utf8').digest();
  const expected = sha(expectedKey);
  return (req, res, next) => {
    const given = req.get('x-api-key');
    if (typeof given !== 'string' || given.length === 0 || !timingSafeEqual(sha(given), expected)) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    next();
  };
}

/**
 * Listen on port (0 = ephemeral). Resolves with the http.Server once listening; rejects on 'error'
 * (e.g. EADDRINUSE). Callers read the real port from server.address().port.
 * @param {import('express').Express} app
 * @param {number} port
 * @param {string} [host]  default undefined (all interfaces)
 * @returns {Promise<import('node:http').Server>}
 */
export function startServer(app, port, host) {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host);
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.once('listening', () => {
      server.off('error', onError);
      resolve(server);
    });
  });
}
