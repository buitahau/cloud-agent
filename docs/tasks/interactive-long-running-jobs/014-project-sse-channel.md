# 014. Project-level SSE channel (server)

- **Feature:** [interactive-long-running-jobs](../../features/interactive-long-running-jobs.md)
- **Status:** Done
- **Assignee:**
- **Depends on:** none (005 and 007 add event sources when present)
- **Branch / PR:** `feat/project-event-channel`

## Description
Decision 7: one project-level SSE stream carries small events so clients stop polling. Add an in-process project event bus fed by job transitions, request changes, message delivery and chat messages, and two stream routes: `GET /admin/api/repos/:id/stream` (Basic auth) and `GET /<repo>/events` (x-api-key). The stream has no replay: clients refetch state on (re)connect. Cap open streams per client. The dashboard switch is task 015.

## Acceptance criteria
- [x] AC1: The stream sends, for that project only: `job.status { job_id, status, from }`, `job.finished { job_id, status, error_preview }`, `request.opened { request_id, code, job_id, reason, detail, question, options }`, `request.closed { request_id, state }`, `message.delivered { job_id, next_job_id }` (emitted by task 018), and on the admin route only `chat.message { conversation_id, id }`; every frame's data is under 2 kB (question clipped to 1 kB). Chain rule (defined here once; tasks 009 and 018 reference it): `job.finished` is **not** published for a run that hands off to a chain run, i.e. its terminal transition carries `continued_by` set in the same handoff (auto-continue, task 009) or `interrupted_for = 'message'` (task 018); such a run publishes only `job.status { job_id, status, from, continued_by }`. The chain's last run (no handoff) publishes `job.finished`. A run that ends with an open request (asked, interrupted, usage limit waiting) is the chain's last run for now and publishes `job.finished`.
- [x] AC2: On connect the stream sends `retry: 3000` and a `hello { at }` event; a `: ping` comment every 15 s; headers `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`; it ends on service shutdown (`closeStreams`).
- [x] AC3: An unknown project gives 404; a missing or wrong key / admin auth gives 401; a disabled project still streams.
- [x] AC4: At most `SSE_MAX_STREAMS` (default 20) open SSE streams (job and project streams together) per client identity (the API key, or the admin user; there is a single shared `API_KEY`, so all x-api-key clients share one identity and the cap is service-wide for the public API, Assumption); the next one gets 429 `{ error: 'too many open streams' }`; closing one frees a place.
- [x] AC5: Slow readers are dropped as in the job stream (buffer over 1 MB); a throwing listener never breaks a job transition.

## Implementation notes
- New `src/projectEvents.js`: `createProjectEvents()` with `publish(repoId, type, data)` and `subscribe(repoId, fn)`. Publish from `onTransition` in `src/index.js` (job.status/job.finished; the handoff fields must be on the job before or in the same terminal transition, so the check is a pure function `isHandoff(job)` reused by the notifier), from request insert/answer/abandon/supersede (wrap in `src/requestStore.js` callers or a hook), and from `chatStore` inserts for `project:<id>` only (the global `web` chat page keeps its own polling in this feature).
- Reuse the SSE header/heartbeat code of `createSseHandler` (extract a small helper in `src/server.js`); count streams per identity in a `Map`.
- README: proxy note (Caddy `flush_interval -1` / nginx `proxy_buffering off` for `/admin/api/*/stream`, `/*/events`, `/*/run-agent/*/events`).
- Request events raised inside `requests.tx()` are buffered and published after the commit (a rolled-back write announces nothing). The chat hook is `chatAppendPublisher` in `src/projectEvents.js`.
- Deferred to task 015: a deleted project's open streams keep pinging until the client closes them; the dashboard handles the removed project.

## Unit tests
- `test/projectEvents.test.js` (new): publish/subscribe per project, isolation between projects, throwing listener (AC1, AC5); chain rule: a terminal transition with `continued_by` set or `interrupted_for = 'message'` publishes `job.status` with `continued_by` and no `job.finished`, and the chain's last run publishes `job.finished` (AC1).
- `test/server.test.js` + admin: each event type arrives on the right stream, `chat.message` only on admin, frame size clipping (AC1); hello, ping, headers, shutdown (AC2); 404/401/disabled (AC3); 429 at the cap and freed after close (AC4); slow reader drop (AC5).

## E2E scenarios
- **E2E-1** (AC1, AC2): As an API client, I want to open `GET /<repo>/events` and start a job on that project, so that I receive `job.status` events and a `job.finished` event without polling.
- **E2E-2** (AC4): As an API client, I want to open more than `SSE_MAX_STREAMS` streams, so that the extra one gets 429 "too many open streams".

## Completion checklist
- [x] [developer] Every acceptance criterion (AC1–AC5) implemented and ticked in `## Acceptance criteria` — `src/projectEvents.js`, `src/server.js`, `src/admin.js`, `src/index.js` · 2026-12-16
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 934 pass, 0 fail · `npm test` · re-run 2026-12-16
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — both passed again after the review fixes · `npm run test:web`, `npm run build` · 2026-12-16
- [x] [developer] README: stream routes, event list, `SSE_MAX_STREAMS`, reverse-proxy buffering note — README "Project event stream (SSE)" + proxy note · 2026-12-16
- [x] [tester] Every E2E scenario (E2E-1, E2E-2) automated and passing against the running service (API-level) — 4/4 passed (E2E-1, E2E-2, two AC3 gap tests; `test/e2e-project-event-channel.test.js`) · `E2E=1 node --test test/e2e-project-event-channel.test.js` · 2026-12-16
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
