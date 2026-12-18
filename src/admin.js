// src/admin.js
// Admin dashboard: React single-page app (built from web/ into web/dist by `npm run build:web`) + JSON API under
// /admin/api, behind HTTP Basic auth with its own credentials (ADMIN_USER / ADMIN_PASSWORD). Not mounted at all when
// ADMIN_PASSWORD is unset.
//
// Basic auth is used because the browser shows its own prompt and resends the credentials automatically on
// same-origin requests — including EventSource, so the live job view needs no fetch-stream workaround.
// GET routes are read-only. Writes (POST/PATCH/PUT/DELETE under /admin/api/repos) — in fact every non-GET/HEAD
// request under /admin — must pass the CSRF checks in src/lib/csrf.js (application/json + X-Admin-Request: 1 +
// same-origin Origin/Sec-Fetch-Site), because browsers attach Basic credentials automatically. basicAuth runs
// first (cross-site requests without credentials still get 401) and bodies are parsed only after the CSRF check.
//
// CSP vs CSRF: `form-action 'none'` and `default-src 'self'` (which also sets connect-src) only restrict OUR pages
// (no form posts, no fetches to other origins); they do nothing against another site targeting us — that is what
// csrf.js is for. A form can't send custom headers or application/json; a cross-origin fetch with them triggers a
// preflight, which we never answer with Access-Control-Allow-*, so the real request is never sent.
// XSS: script injected into our origin would pass CSRF; that is mitigated by script-src 'self' (no unsafe-inline)
// and the "no innerHTML" test. Keep the CSP unchanged. ADMIN_PASSWORD is a write credential.

import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual, createHash } from 'node:crypto';
import { STATUS } from './jobStore.js';
import { isValidRepoId, validateJobListQuery, MAX_LIST_LIMIT } from './lib/validate.js';
import { csrfGuard } from './lib/csrf.js';
import { RepoMutationError } from './repoRegistry.js';
import { abandonRequest } from './requestStore.js';
import { buildDigest } from './digest.js';
import { ChatError } from './chat/core.js';
import { parseConversation } from './chat/conversations.js';
import { MAX_LIST_LIMIT as CHAT_MAX_LIMIT } from './chatStore.js';
import { readStatusFile } from './lib/statusFile.js';
import { submitJob, cancelJob, sendToJob, toMessageResponse, answerRequest, freshRunFromRequest, freshRunPromptPrefix } from './jobs.js';

/** Prompt size limit of POST /admin/api/repos/:id/run. */
const MAX_ADMIN_PROMPT_BYTES = 8 * 1024;

const DEFAULT_PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'dist');

/**
 * @param {Object} deps
 * @param {{ adminUser: string, adminPassword: string, trustProxy?: boolean, maxConcurrentJobs?: number, existingSourceRoots?: string[] }} deps.config
 * @param {import('./jobStore.js').JobStore} deps.store
 * @param {Pick<import('./worker.js').Worker, 'stats'|'queueLength'|'poke'|'enqueue'>} deps.worker
 * @param {import('./repoRegistry.js').RepoRegistry} deps.repos
 * @param {boolean} [deps.persistence=false]   whether JOBS_FILE is on (shown on the overview)
 * @param {import('./requestStore.js').RequestStore} [deps.requests]   input requests; omitted = no /api/requests routes, no run guard
 * @param {import('./chat/core.js').ChatCore} [deps.chat]   chat core; omitted = no /api/chat routes
 * @param {import('./chatStore.js').ChatStore} [deps.chatStore]   chat message store (with deps.chat)
 * @param {import('./chat/actions.js').ChatActions} [deps.chatActions]   pending chat actions; omitted = no /api/chat/actions routes
 * @param {{ info: Function, error: Function }} [deps.logger=console]   [audit] lines
 * @param {() => number} [deps.now]            ms clock (tests)
 * @param {() => object[]} [deps.listOpenRequests]  open input requests of the digest (default none)
 * @param {(id: string) => object|null} [deps.gitInfo]  cached git info of the digest (default null)
 * @param {string} [deps.publicDir]            built SPA directory (default web/dist)
 * @returns {(makeSse: (findJob: (req: import('express').Request) => any) => import('express').RequestHandler) => import('express').Router}
 */
/** The slice of the service config the admin router reads (index.js passes this, not the whole config). */
export function adminConfigFrom(config) {
  return {
    adminUser: config.adminUser,
    adminPassword: config.adminPassword,
    trustProxy: config.trustProxy,
    maxConcurrentJobs: config.maxConcurrentJobs,
    existingSourceRoots: config.existingSourceRoots,
    workspaceRoot: config.workspaceRoot,
    claudePermissionMode: config.claudePermissionMode,
    liveInputMode: config.liveInputMode ?? 'interrupt',
    runLimits: config.jobTimeoutMs === undefined ? null
      : { job_timeout_seconds: config.jobTimeoutMs / 1000, idle_timeout_seconds: (config.jobIdleTimeoutMs ?? 0) / 1000, max_turns: config.claudeMaxTurns },
  };
}

export function createAdminRouter(deps) {
  const { config, store, worker, repos, requests } = deps;
  const logger = deps.logger ?? console;
  const now = deps.now ?? Date.now;
  const startedAt = now();

  /** Listing rows plus `needs_input`: the job asked the question of a request that is still open. */
  const summaries = (jobs) => {
    const asking = new Set(requests?.listOpen().map((r) => r.job_id));
    return jobs.map((j) => ({ ...store.toSummary(j), needs_input: asking.has(j.id) }));
  };

  /**
   * The request this job opened (not one it merely answers), and the job that resumed it. A fresh run answers a
   * request too, but is a new session, so it is not `resumed_by`.
   */
  const attentionOf = (job) => {
    const r = requests && job.request_id != null ? requests.get(job.request_id) : null;
    if (!r || r.job_id !== job.id) return { input_request: null, resumed_by: null };
    const answer = r.answer_job_id;
    return {
      input_request: { ...r, fresh_run_prefix: freshRunPromptPrefix(r) },
      resumed_by: answer && store.get(answer)?.fresh_run_of == null ? answer : null,
    };
  };

  return (makeSse, makeProjectStream, makeEventsPage) => {
    const adminIdentity = () => `admin:${config.adminUser}`;
    const sse = makeSse((req) => store.get(req.params.id), adminIdentity);
    const router = express.Router();
    router.use(securityHeaders);
    router.use(basicAuth(config.adminUser, config.adminPassword));
    router.use(csrfGuard({ trustProxy: Boolean(config.trustProxy) })); // every non-GET/HEAD admin request

    // ---- JSON API ----
    const api = express.Router();
    api.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
    api.use(express.json({ limit: '64kb' }));

    api.get('/summary', (_req, res) => {
      const counts = Object.fromEntries(Object.values(STATUS).map((s) => [s, 0]));
      const last24h = Object.fromEntries(Object.values(STATUS).map((s) => [s, 0]));
      const since = now() - 24 * 3600 * 1000;
      for (const j of store.list()) {
        counts[j.status]++;
        if (Date.parse(j.created_at) >= since) last24h[j.status]++;
      }
      const stats = worker.stats();
      res.json({
        uptime_s: Math.round((now() - startedAt) / 1000),
        max_concurrent: stats.maxConcurrent,
        long_slots: stats.longSlots,
        queued: stats.queued,
        running: stats.running.map((r) => ({ job_id: r.jobId, repo_id: r.repoId, long: r.long })),
        counts,
        last_24h: last24h,
        repos: repos.ids().length,
        persistence: Boolean(deps.persistence),
        existing_source_roots: config.existingSourceRoots ?? [],
        workspace_root: config.workspaceRoot,
        claude_permission_mode: config.claudePermissionMode ?? null,
        live_input_mode: config.liveInputMode ?? 'interrupt',
        run_limits: config.runLimits ?? null,
      });
    });

    api.get('/digest', (req, res) => {
      const { project = '' } = req.query;
      if (project !== '' && !(isValidRepoId(project) && repos.has(project))) {
        res.status(404).json({ error: 'repo not found' });
        return;
      }
      res.json(buildDigest(
        {
          repos, store, worker, now,
          jobsPersisted: Boolean(deps.persistence),
          listOpenRequests: deps.listOpenRequests,
          gitInfo: deps.gitInfo,
          readStatusFile: (repo) => readStatusFile(repo, logger),
        },
        { view: 'admin', project: project || null },
      ));
    });

    api.get('/repos', (_req, res) => {
      res.json(repos.ids().map((id) => repos.status(id, store, worker)));
    });

    api.get('/repos/:id', (req, res) => {
      const st = isValidRepoId(req.params.id) ? repos.status(req.params.id, store, worker) : null;
      if (!st) {
        res.status(404).json({ error: 'repo not found' });
        return;
      }
      const recent = summaries(store.query({ repoId: req.params.id, limit: 20 }).jobs);
      res.json({ ...st, recent_jobs: recent });
    });

    api.get('/jobs', (req, res) => {
      const q = validateJobListQuery(/** @type {any} */ (req.query), Object.values(STATUS));
      if (!q.ok) {
        res.status(400).json({ error: q.error });
        return;
      }
      let repoId = null;
      // Any valid id, so a deleted repo's job history can still be filtered.
      if (typeof req.query.repo === 'string' && req.query.repo !== '') {
        if (!isValidRepoId(req.query.repo)) {
          res.status(400).json({ error: 'repo must be a valid repo id' });
          return;
        }
        repoId = req.query.repo;
      }
      const page = store.query({ repoId, statuses: q.statuses, limit: q.limit, before: q.before });
      res.json({ jobs: summaries(page.jobs), next: page.next });
    });

    api.get('/jobs/:id', (req, res) => {
      const job = store.get(req.params.id);
      if (!job) {
        res.status(404).json({ error: 'job not found' });
        return;
      }
      const events = store.readEvents(job.id);
      res.json({
        ...store.toPublic(job),
        ...store.chainView(job),
        ...attentionOf(job),
        history: job.history.map((h) => ({ ...h })),
        log: store.readLog(job.id) ?? [],
        events_buffered: events ? events.events.length : 0,
      });
    });

    if (makeEventsPage) api.get('/jobs/:id/events/page', makeEventsPage((req) => store.get(req.params.id)));

    api.get('/jobs/:id/events', (req, res, next) => {
      res.removeHeader('Cache-Control'); // SSE sets its own
      next();
    }, sse);

    // Project event stream (task 014): same events as GET /<repo>/events plus chat.message.
    if (makeProjectStream) api.get('/repos/:repo/stream', (req, res, next) => {
      res.removeHeader('Cache-Control'); // SSE sets its own
      next();
    }, makeProjectStream({ admin: true, identity: adminIdentity }));

    // ---- repo writes (CSRF-checked above) ----
    /** @param {import('express').Request} req @returns {import('./repoRegistry.js').MutationContext} */
    const ctx = (req) => ({ actor: config.adminUser, ip: req.ip ?? null });
    /** RepoMutationError -> its status + { error, problems? }; anything else -> the app error handler. */
    const fail = (err, res, next) => {
      if (!(err instanceof RepoMutationError)) { next(err); return; }
      res.status(err.status).json(err.problems ? { error: err.message, problems: err.problems } : { error: err.message });
    };

    api.post('/repos', async (req, res, next) => {
      try {
        // async folder check first; create() itself stays synchronous (see repoRegistry.js)
        await repos.checkCreateFolder(req.body);
        const c = repos.create(req.body, ctx(req));
        res.status(201).json(repos.status(c.id, store, worker));
      } catch (err) { fail(err, res, next); }
    });

    api.patch('/repos/:id', async (req, res, next) => {
      try {
        // async folder check first (custom-path repos only); update() itself stays synchronous
        const folder = await repos.checkUpdateFolder(req.params.id, req.body);
        repos.update(req.params.id, req.body, ctx(req), folder);
        worker.poke(); // a disabled repo's queued jobs fail right away
        res.json(repos.status(req.params.id, store, worker));
      } catch (err) { fail(err, res, next); }
    });

    api.put('/repos/:id/token', (req, res, next) => {
      try {
        const body = req.body !== null && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
        repos.setToken(req.params.id, body.token, ctx(req));
        res.status(204).end();
      } catch (err) { fail(err, res, next); }
    });

    api.delete('/repos/:id', (req, res, next) => {
      try {
        repos.remove(req.params.id, ctx(req));
        try {
          deps.chatStore?.deleteConversation(`project:${req.params.id}`);
        } catch (err) {
          logger.error(`[chat] could not delete the conversation of ${req.params.id}: ${err?.message ?? err}`);
        }
        res.status(204).end();
      } catch (err) { fail(err, res, next); }
    });

    api.post('/jobs/:id/cancel', (req, res) => {
      const out = cancelJob({ store, worker, requests, logger }, { id: req.params.id, ...ctx(req) });
      if (!out.ok) {
        res.status(out.status).json(out.body);
        return;
      }
      res.status(202).json({ id: out.job.id, status: out.job.status });
    });

    api.post('/jobs/:id/messages', async (req, res, next) => {
      try {
        const out = await sendToJob(
          { store, worker, requests, repos, logger, messageHandoffWaitMs: deps.messageHandoffWaitMs },
          { id: req.params.id, body: req.body, ...ctx(req) },
        );
        if (!out.ok) {
          res.status(out.status).json(out.body);
          return;
        }
        res.status(202).json(toMessageResponse(out));
      } catch (err) { next(err); }
    });

    api.post('/repos/:id/run', (req, res) => {
      const repo = isValidRepoId(req.params.id) ? repos.get(req.params.id)?.config : null;
      if (!repo) {
        res.status(404).json({ error: 'repo not found' });
        return;
      }
      const out = submitJob({ store, worker, requests, logger }, { repo, body: req.body, ignoreBranch: true, ...ctx(req), maxPromptBytes: MAX_ADMIN_PROMPT_BYTES });
      if (!out.ok) {
        res.status(out.status).json(out.body);
        return;
      }
      res.status(202).json({ job_id: out.job.id });
    });

    // ---- input requests ----
    if (requests) {
      api.get('/requests', (req, res) => {
        const q = validateRequestListQuery(/** @type {any} */ (req.query));
        if (!q.ok) {
          res.status(400).json({ error: q.error });
          return;
        }
        res.json({ requests: requests.list({ state: q.state, repoId: q.repoId }) });
      });

      const requestId = (req) => (/^[1-9]\d{0,15}$/.test(req.params.id) ? Number(req.params.id) : null);

      api.post('/requests/:id/answer', (req, res) => {
        const out = answerRequest({ store, worker, requests, repos, logger }, { id: requestId(req), body: req.body, ...ctx(req) });
        if (!out.ok) {
          res.status(out.status).json(out.body);
          return;
        }
        res.status(202).json({ job_id: out.job.id });
      });

      api.post('/requests/:id/fresh-run', (req, res) => {
        const out = freshRunFromRequest({ store, worker, requests, repos, logger }, { id: requestId(req), body: req.body, ...ctx(req) });
        if (!out.ok) {
          res.status(out.status).json(out.body);
          return;
        }
        res.status(202).json({ job_id: out.job.id });
      });

      api.post('/requests/:id/abandon', (req, res) => {
        const id = requestId(req);
        if (id === null || !requests.get(id)) {
          res.status(404).json({ error: 'request not found' });
          return;
        }
        if (!abandonRequest(requests, id, { ...ctx(req), log: logger })) {
          res.status(409).json({ error: `request #${id} is not open` });
          return;
        }
        res.json(requests.get(id));
      });
    }

    // ---- chat ----
    if (deps.chat && deps.chatStore) {
      const { chat, chatStore } = deps;

      api.post('/chat/messages', async (req, res, next) => {
        try {
          const raw = req.body?.conversation;
          const conversation = raw === undefined ? { kind: 'web' } : parseConversation(raw);
          if (!conversation) {
            res.status(400).json({ error: 'conversation is invalid' });
            return;
          }
          if (conversation.kind === 'project' && !repos.has(conversation.repoId)) {
            res.status(404).json({ error: 'project not found' });
            return;
          }
          const { id } = await chat.handleInbound({ conversationId: conversation.kind === 'web' ? 'web' : raw, channel: 'web', author: config.adminUser, text: req.body?.text });
          res.status(202).json({ id });
        } catch (err) {
          if (err instanceof ChatError) {
            res.status(err.status).json({ error: err.message });
            return;
          }
          next(err);
        }
      });

      api.get('/chat/messages', (req, res) => {
        const { conversation = 'web', after = '0', limit = '100' } = /** @type {Record<string, any>} */ (req.query);
        if (typeof conversation !== 'string' || !/^[A-Za-z0-9:_-]{1,128}$/.test(conversation)) {
          res.status(400).json({ error: 'conversation is invalid' });
          return;
        }
        if (typeof after !== 'string' || !/^\d{1,15}$/.test(after)) {
          res.status(400).json({ error: 'after must be a non-negative integer' });
          return;
        }
        if (typeof limit !== 'string' || !/^[1-9]\d{0,5}$/.test(limit) || Number(limit) > CHAT_MAX_LIMIT) {
          res.status(400).json({ error: `limit must be an integer 1..${CHAT_MAX_LIMIT}` });
          return;
        }
        res.json({ messages: chatStore.listAfter(conversation, Number(after), Number(limit)) });
      });

      if (deps.chatActions) {
        const { chatActions } = deps;
        for (const verb of /** @type {const} */ (['confirm', 'cancel'])) {
          api.post(`/chat/actions/:id/${verb}`, (req, res) => {
            if (!/^[1-9]\d{0,15}$/.test(req.params.id)) {
              res.status(404).json({ error: 'action not found' });
              return;
            }
            const out = chatActions[verb](Number(req.params.id), { actor: config.adminUser, channel: 'web' });
            res.status(out.status).json(out.body);
          });
        }
      }
    }

    api.get('/audit', (req, res) => {
      const q = validateAuditQuery(/** @type {any} */ (req.query));
      if (!q.ok) {
        res.status(400).json({ error: q.error });
        return;
      }
      res.json(repos.listAudit({ repoId: q.repoId, limit: q.limit, before: q.before }));
    });

    api.use((_req, res) => { res.status(404).json({ error: 'not found' }); });

    router.use('/api', api);
    mountSpa(router, deps.publicDir ?? DEFAULT_PUBLIC_DIR);
    router.use((_req, res) => { res.status(404).json({ error: 'not found' }); });
    return router;
  };
}

/**
 * ?state=open|all&repoId= of GET /admin/api/requests. state defaults to open; repoId = any valid id.
 * @param {Record<string, unknown>} query
 * @returns {{ ok: true, state: 'open'|null, repoId: string|null } | { ok: false, error: string }}
 */
function validateRequestListQuery(query) {
  const { state = 'open', repoId = '' } = query ?? {};
  if (state !== 'open' && state !== 'all' && state !== '') return { ok: false, error: 'state must be "open" or "all"' };
  if (repoId !== '' && !isValidRepoId(repoId)) return { ok: false, error: 'repoId must be a valid repo id' };
  return { ok: true, state: state === 'all' ? null : 'open', repoId: repoId === '' ? null : /** @type {string} */ (repoId) };
}

/**
 * ?repo=&limit=&before= of GET /admin/api/audit. repo = any valid id (deleted repos included), before = audit id
 * (exclusive cursor).
 * @param {Record<string, unknown>} query
 * @returns {{ ok: true, repoId: string|null, limit: number, before: number|null } | { ok: false, error: string }}
 */
export function validateAuditQuery(query) {
  const q = query ?? {};
  let repoId = null;
  if (q.repo !== undefined && q.repo !== '') {
    if (!isValidRepoId(q.repo)) return { ok: false, error: 'repo must be a valid repo id' };
    repoId = /** @type {string} */ (q.repo);
  }
  let limit = 50;
  if (q.limit !== undefined && q.limit !== '') {
    const n = Number(q.limit);
    if (!Number.isInteger(n) || n < 1 || n > MAX_LIST_LIMIT) {
      return { ok: false, error: `limit must be an integer between 1 and ${MAX_LIST_LIMIT}` };
    }
    limit = n;
  }
  let before = null;
  if (q.before !== undefined && q.before !== '') {
    if (typeof q.before !== 'string' || !/^[1-9]\d{0,15}$/.test(q.before)) return { ok: false, error: 'before must be an audit entry id' };
    before = Number(q.before);
  }
  return { ok: true, repoId, limit, before };
}

/**
 * Serve the built SPA: hashed /assets cached forever, index.html never cached, and every extension-less GET
 * (client-side routes like /admin/jobs/<id>) falls back to index.html. Missing files with an extension -> 404.
 * If the app was never built, page requests get a 503 that says how to build it.
 * @param {import('express').Router} router
 * @param {string} dir
 */
function mountSpa(router, dir) {
  const index = path.join(dir, 'index.html');
  const built = fs.existsSync(index);
  router.use('/assets', express.static(path.join(dir, 'assets'), { immutable: true, maxAge: '1y', index: false }));
  router.use(express.static(dir, { index: false, maxAge: 0 }));
  router.get('*', (req, res, next) => {
    if (path.extname(req.path)) { next(); return; }
    if (!built) {
      res.status(503).type('text/plain').send('admin dashboard not built: run `npm run build:web`\n');
      return;
    }
    res.sendFile(index, { headers: { 'Cache-Control': 'no-cache' } });
  });
}

/** @type {import('express').RequestHandler} */
function securityHeaders(_req, res, next) {
  res.set({
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
  });
  next();
}

/**
 * HTTP Basic auth, constant-time (sha256 + timingSafeEqual over "user:password").
 * Missing/wrong -> 401 { error: 'unauthorized' } + WWW-Authenticate so the browser prompts.
 * @param {string} user
 * @param {string} password
 * @returns {import('express').RequestHandler}
 */
export function basicAuth(user, password) {
  const sha = (s) => createHash('sha256').update(s, 'utf8').digest();
  const expected = sha(`${user}:${password}`);
  return (req, res, next) => {
    const h = req.get('authorization') ?? '';
    const m = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(h.trim());
    const given = m ? Buffer.from(m[1], 'base64').toString('utf8') : null;
    if (given === null || !timingSafeEqual(sha(given), expected)) {
      res.set('WWW-Authenticate', 'Basic realm="cloud-agent admin", charset="UTF-8"');
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    next();
  };
}
