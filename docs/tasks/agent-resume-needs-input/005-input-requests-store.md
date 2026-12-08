# 005. Durable input requests

- **Feature:** [agent-resume-needs-input](../../features/agent-resume-needs-input.md)
- **Status:** Done
- **Assignee:** developer
- **Depends on:** 004
- **Branch / PR:** `feat/input-requests` (PR not opened yet)

## Description
Persist every job that needs attention as an `input_requests` row with a short code, so the open question survives restarts and job eviction. Expose list and abandon in the admin API.

## Acceptance criteria
- [x] AC1: An appended migration creates `input_requests` (columns, CHECKs and the partial unique index `input_requests_open ON (repo_id) WHERE state='open'` as in the feature spec, including `prompt` clipped to 4 kB).
- [x] AC2: When a job ends with non-null `attention`, the worker inserts an open request with `repo_id`, `job_id`, `session_id`, `cwd` (realpath used), `prompt`, `reason`, `question`, `options`; if the project already has an open request, it is set `superseded` and the new one inserted in one transaction. The job gets `request_id`. The row is inserted synchronously inside the job's terminal transition (node:sqlite is synchronous), before `processJob` resolves, so it exists before the worker releases `busyRepos` and pumps.
- [x] AC3: `GET /admin/api/requests?state=open|all&repoId=` returns requests newest first with `code` (`#<id>`), project, reason, `blocking` (true for `asked`/`max_turns`), question, options, state, job id, created/updated times.
- [x] AC4: `POST /admin/api/requests/:id/abandon` sets `abandoned` only if `open` (else 409), records the actor, and audits `request.abandon`.
- [x] AC5: After a restart, open requests are still returned by AC3 even if the job was not persisted (`JOBS_FILE` unset) or was evicted.
- [x] AC6: At startup with `JOBS_FILE` unset, the service logs one warning that job history is lost on restart while input requests survive.

## Implementation notes
- `src/requestStore.js` (`insert`, `get`, `listOpen`, `list`, `abandon`, `markAnswered` (used by task 007) with `WHERE state='open'` optimistic updates). Callers wrap writes in `store.tx()` as `repoStore` does.
- Wire into `src/worker.js` synchronously at the terminal transition (directly, or via a synchronous `onTransition` hook); never defer it (`setImmediate`, promise, listener after `finally`), or a queued job of the same project could start before the request exists; `src/index.js` wiring; `src/admin.js` routes behind Basic auth + `csrfGuard` on POST.
- Request ids are SQLite AUTOINCREMENT, never reused.
- `attention.question` is `null` for `max_turns`, `timeout` and `failed` (task 004), but the `question` column is `NOT NULL`: store `''` for those.
- Export `isBlocking(reason)` (`asked`, `max_turns` → true; `failed`, `timeout` → false) `openBlocking(repoId)` / `openAny(repoId)`, and `pendingResume(repoId, sinceIso)` (requests in state `answered` with `updated_at >= sinceIso`, an inclusive prefilter, returning `id` and `answer_job_id`; the authoritative ordering test is the `enqueue_seq` comparison in task 006) for the guards in tasks 006 and 009; list responses include `blocking: boolean`.
- E2E: requests are created with `E2E_NEEDS_INPUT_PROMPT`; the restart scenario stops and restarts the service process from the test (see [E2E harness and knobs](../../architecture/in-place-projects-and-orchestrator.md#e2e-harness-and-knobs)).

## Unit tests
- `test/db.test.js`: migration on a populated DB keeps `repo_secrets` (AC1).
- `test/requestStore.test.js`: insert, supersede in one tx, unique-open index, abandon optimistic (AC2, AC4).
- `test/worker.test.js`: job with attention creates a row and sets `request_id`; the row exists by the time `processJob` resolves, before the next pump (AC2).
- `test/server.test.js`: list and abandon routes, CSRF required, 409 on non-open (AC3, AC4); restart with a fresh job store still lists the request (AC5); startup warning (AC6).

## E2E scenarios
- **E2E-1** (AC2, AC3): As an admin, I want to list open requests after a job asked for input, so that I see its code, question and options.
- **E2E-2** (AC4): As an admin, I want to abandon an open request, so that it shows as abandoned and abandoning it again returns 409.
- **E2E-3** (AC5): As an admin, I want to restart the service while a request is open, so that it is still listed.

## Completion checklist
- [x] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria` — AC1-AC6 implemented, each with a passing test · `npm test` · 2026-12-08
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 373/373 passed (db, requestStore, worker, server; AC6 in startup.test.js) · `npm test` · 2026-12-08; re-run in cycle 1, passed
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — both exit 0 · `npm run test:web`, `npm run build` · 2026-12-08; re-run in cycle 1, passed
- [x] [developer] Migration applied on a copy of a real DB with tokens intact — v2 DB created by the `develop` code (1 https repo + dummy token), copied with `node src/cli.js backup`, migrated on this branch: schema 2 -> 3, repo_secrets count 1 unchanged, token decrypts, no problems/warnings · 2026-12-08
- [x] [tester] Every E2E scenario automated in `test/e2e.test.js` and passing against the real service — 3/3 passed (6/6 tests, incl. 3 gap tests) · `E2E=1 node --test --test-name-pattern="agent-resume-needs-input 005" test/e2e.test.js` · 2026-12-08
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
