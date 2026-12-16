# 005. Cancel a job (status `cancelled`, worker and API)

- **Feature:** [interactive-long-running-jobs](../../features/interactive-long-running-jobs.md)
- **Status:** Done
- **Assignee:**
- **Depends on:** none
- **Branch / PR:** `feat/cancel-jobs`

## Description
Add the terminal status `cancelled` and a way to cancel one job. `worker.cancel(id)` removes a queued job from the FIFO, or aborts a pulling/running job by killing its process group (same path as a timeout). Two routes: `POST /<repo>/run-agent/:id/cancel` (x-api-key) and `POST /admin/api/jobs/:id/cancel` (Basic auth + `X-Admin-Request: 1`). A cancelled run creates no input request (feature Q9). The chat command and the button are task 006.

## Acceptance criteria
- [x] AC1: `STATUS.CANCELLED = 'cancelled'` is terminal; transitions `queued|pulling|running → cancelled` are allowed; `cancelled_by` (actor) is stored and persisted; `GET` list filters accept `status=cancelled`; hydrate keeps `cancelled` jobs as finished.
- [x] AC2: Given a queued job, when it is cancelled, then it leaves the FIFO and is `cancelled` at once with error "Cancelled by <actor>"; given a pulling or running job, then its abort signal kills the git or claude process group and the job is `cancelled` (not `failed`/`timeout`) within the kill grace period, and the repo lock is released so the next queued job of the project can start; when task 002 has landed, the run-end orphan sweep (`sweepRunProcesses`, task 002 AC6) runs before the lock is released, so no process started by the cancelled run survives.
- [x] AC3: A cancelled run creates no input request even when claude had reported a session; an open request of the project is not changed.
- [x] AC4: `POST /<repo>/run-agent/:id/cancel` and `POST /admin/api/jobs/:id/cancel` answer 202 `{ id, status }` for a cancellable job, 409 `{ error: 'job already finished' }` for a terminal one, 404 for an unknown job or a job of another repo; the admin route needs `X-Admin-Request: 1`.
- [x] AC5: Every cancel is audited `job.cancel` with actor (`api` or the admin user), ip and `{ job, from }`; the notifier posts "job <id> cancelled by <actor>" to the project chat only. Runs ended by an internal interrupt to deliver a message (tasks 017/018) are not user cancels: no audit, no `cancelled_by`, no notifier line.

## Implementation notes
- `src/jobStore.js`: status, `TERMINAL_STATUSES`, `TRANSITIONS`, `cancelled_by` in patch keys, snapshot, `toPublic`, `toSummary`.
- `src/worker.js`: `cancel(id, actor)`; keep a per-job `cancelReason` next to the AbortController in `running`; `processJob` checks it after the git step and after the claude step and transitions `cancelled`. `classifyClaudeRun` currently maps `aborted` to "service shutting down": pass the cancel reason through so a cancel is not reported as shutdown.
- `src/jobs.js`: `cancelJob(deps, { id, actor, ip })` with the audit; routes in `src/server.js` and `src/admin.js` (CSRF header as other writes).
- `src/notifier.js`: handle `cancelled` (project chat only). `web/src/components/StatusTag.tsx`: grey `cancelled` tag (UI button is task 006).
- Edge: cancel while the worker is shutting down → still `cancelled`; double cancel → second gets 409 once terminal, 202 while the kill is in progress (idempotent).

## Unit tests
- `test/jobStore.test.js`: transitions, terminal, snapshot/hydrate of `cancelled` (AC1).
- `test/worker.test.js`: queued cancel; running cancel with fake `sleep=30` kills the group (pid file) and frees the repo lock for the next job; pulling cancel (AC2); with fake `background=open-orphan` (task 002), the re-parented sleeper pid is gone before the next same-project job starts (AC2, task 002 AC6); no request created (AC3).
- `test/server.test.js` / admin tests: 202, 409, 404, other repo, missing `X-Admin-Request` (AC4); audit row and notifier message (AC5).

## E2E scenarios
- **E2E-1** (AC2, AC4): As an API client, I want to cancel a running job with `POST /<repo>/run-agent/:id/cancel`, so that I get 202 and polling the job shows `cancelled` within seconds.
- **E2E-2** (AC4): As an API client, I want to cancel a finished job, so that I get 409 "job already finished" and the job is unchanged (feature E2E-4).
- **E2E-3** (AC2): As an API client, I want to cancel a queued job behind a running one of the same project, so that it is `cancelled` at once and never starts.

## Completion checklist
- [x] [developer] Every acceptance criterion (AC1–AC5) implemented and ticked in `## Acceptance criteria` — each covered by a passing test · `npm test` · 2026-12-16
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 812/812 pass (round 2: cancel keeps run result and cost; repeat cancel writes one audit row) · `npm test` · 2026-12-16
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — tsc clean, vite build ok · `npm run test:web`, `npm run build` · 2026-12-16
- [x] [developer] README: `cancelled` status, cancel routes, audit action — README.md API table, admin API list, audit list · 2026-12-16
- [x] [tester] Every E2E scenario (E2E-1 to E2E-3) automated and passing against the running service (API-level) — 6/6 passed (E2E-1..3 plus gap tests G1..G3, `test/e2e-cancel-jobs.test.js`) · `E2E=1 node --test test/e2e-cancel-jobs.test.js` · 2026-12-16
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
