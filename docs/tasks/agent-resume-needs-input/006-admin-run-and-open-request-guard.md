# 006. Admin run endpoint and the open-request guard

- **Feature:** [agent-resume-needs-input](../../features/agent-resume-needs-input.md)
- **Status:** Done
- **Assignee:** developer
- **Depends on:** 005
- **Branch / PR:** `feat/admin-run-and-request-guard`

## Description
Add one internal `submitJob()` used by the public API and a new admin run endpoint, block new runs while a project has an open blocking request (unless `force`) both at submit time and when the worker picks up an already-queued job (including jobs queued ahead of a resume job), auto-abandon advisory requests when a new run actually starts, and audit job creation. Backend only; the repo-page "Run" modal is task 011.

## Acceptance criteria
- [x] AC1: `POST /admin/api/repos/:id/run {prompt, force?}` returns 202 `{job_id}`; requires Basic auth and `X-Admin-Request: 1`; prompt required, ≤ 8 kB; disabled or unknown project → same errors as the public API.
- [x] AC2: While the project has an open **blocking** request (reason `asked` or `max_turns`), a new run from the admin endpoint or `POST /:repo/run-agent` returns 409 `{"error": "project waits for an answer to #12", "request": 12}` unless `force: true`. An open advisory request (`failed`/`timeout`) does not block submission.
- [x] AC3: With `force: true`, the request is set `abandoned` (actor recorded) and the audit row `request.abandon` with `forced: true` is written in one SQLite transaction; the job is created and queued immediately after; if queueing fails, the error is returned and logged (the request stays abandoned).
- [x] AC4: Every job creation is audited `job.create` with actor (`api` or the admin user), repo id and job id; the prompt text is not stored in the audit row.
- [x] AC5: When the worker dequeues a non-resume job J, no git command runs, claude is not started, and J ends `failed` with "project waits for an answer to #N" (no new request; `force` at submit time does not exempt it) if the project has (a) an open blocking request #N, or (b) an answered request #N whose `answer_job_id` job R is not terminal and was enqueued after J (`R.enqueue_seq > J.enqueue_seq`, i.e. J sits ahead of R in the FIFO). A request whose `answer_job_id` is J itself never refuses J under (b); this is what lets the fresh-run job of task 008 (`fresh_run_of: N`) run, and that job is still subject to (a). These refusal checks run on every pump pass, even while J only waits for a slot. Resume jobs (`resume_of` set) skip AC5 and AC6.
- [x] AC6: An open advisory request (`failed`/`timeout`) is set `abandoned` with actor `system` and audited (`request.abandon`, `auto: 'new run'`) only when a non-resume job of that project actually starts (it passed the busy/capacity skip), before the sync; it stays open while that job is still waiting for a slot.

## Implementation notes
- `src/jobs.js`: `submitJob({repo, prompt, branch?, force, actor, resume?})` wraps validation, the guard, `store.create`, `worker.enqueue` and audit; `src/server.js` and `src/admin.js` call it.
- Audit needs a repo-store `audit()` call inside the tx; reuse the existing audit writer. Jobs live in the in-memory store, so only the request update and audit row share the SQLite transaction.
- `src/jobStore.js`: `create()` assigns `enqueue_seq`, a monotonic in-process integer (FIFO order). It does not need to survive a restart, because `hydrate()` already fails every queued job at startup. No timestamp comparison is used for (b); same-millisecond events cannot confuse it.
- `src/worker.js` `pump()`, in this order:
  1. **Refusal checks (a)/(b) (AC5)** go next to the existing `enabled === false` branch, *before* the `running.size >= maxConcurrent || busyRepos.has(...)` skip, via `failQueued(id, 'project waits for an answer to #N')`. A refused job never takes a concurrency slot or the repo lock (`busyRepos`) and reuses the existing queued → failed path. (a) uses `requestStore.openBlocking(repoId)`. (b) uses `requestStore.pendingResume(repoId, job.created_at)` from task 005 only as an inclusive prefilter (`updated_at >= created_at`), then for each candidate looks up `answer_job_id` in the job store: skip it if it is this job, if it is missing (evicted = terminal) or terminal, or if its `enqueue_seq` is lower than this job's; otherwise refuse.
  2. The busy/capacity skip (unchanged).
  3. **Advisory auto-abandon (AC6)** goes *after* that skip, right before `start()`, so it fires only when the job actually starts.
- Resume jobs are identified by `resume_of`; fresh-run jobs (task 008) carry `fresh_run_of` and pass (b) for their own request because its `answer_job_id` is the job itself.
- The guard relies on task 005 AC2: the request row is inserted synchronously inside A's terminal transition, before `processJob` resolves, so it exists before `start()`'s `finally` releases `busyRepos` and calls `schedulePump()`.
- Example of (b) with the default `MAX_CONCURRENT_JOBS=1`: A (project P) runs, C (project Q) is queued, B (project P) is queued; A ends with #N; C runs; the admin answers #N and R is queued behind B; when C ends, B must fail here or its `reset --hard` / `clean -fdx` destroys A's uncommitted work before R resumes.
- E2E: the blocking request comes from `E2E_NEEDS_INPUT_PROMPT`; E2E-4 submits job B right after job A, with `MAX_CONCURRENT_JOBS` irrelevant because the per-repo lock serializes them (see [E2E harness and knobs](../../architecture/in-place-projects-and-orchestrator.md#e2e-harness-and-knobs)).

## Unit tests
- `test/server.test.js`: admin run 202, CSRF missing → 403, prompt too long → 400 (AC1); 409 for API and admin with an open `asked` request, 202 with an open `timeout` request, force path abandons (AC2, AC3); audit rows (AC4).
- `test/worker.test.js`: queued job B after A asked → zero git calls, fake claude not spawned, B `failed` with the message, no request created for B; job queued with `force` still refused when a new blocking request opened after submit; B queued, A asks #N, #N answered before B is dequeued → B `failed`, R runs and makes zero git calls (same for an answered advisory request); a job created after the answer is not refused by (b); a refused job never enters `busyRepos`; resume job for the request still runs (AC5).
- `test/worker.test.js` (ordering, AC5): A asks; B already queued on the same repo; on the first pump after A ends, B is refused (no window where the request is missing); two events stamped in the same millisecond do not change the outcome (seq-based).
- `test/worker.test.js` (fresh run, AC5): the fresh-run job for #N (`fresh_run_of: N`, `answer_job_id` = itself) runs and is not refused; a job B queued before the fresh-run answer is refused while the fresh job is not terminal, and is accepted when submitted after it ends; a fresh-run job is still refused under (a) if a different blocking request opened meanwhile.
- `test/worker.test.js` (AC6): an advisory request stays open while B waits behind a full `MAX_CONCURRENT_JOBS` (another project's job running); it is abandoned with actor `system` and audited only when B starts.

## E2E scenarios
- **E2E-1** (AC1, AC4): As an admin, I want to post a prompt to `POST /admin/api/repos/:id/run`, so that I get 202 with a job id and the job JSON lists me as actor. (The UI path is task 011 E2E-1.)
- **E2E-2** (AC2): As an API caller, I want to post a run while the project has an open request, so that I receive 409 with the request code.
- **E2E-3** (AC3): As an API caller, I want to post a run with `force: true` while request #N is open, so that the job is accepted and request #N shows as `abandoned`. (The Force checkbox is task 011 E2E-2.)
- **E2E-4** (AC5): As an API caller, I want to queue job B right behind job A on the same project, where A ends with `NEEDS_INPUT`, so that B ends `failed` with "project waits for an answer to #N" and the workspace HEAD and files are unchanged.

AC5 branch (b) and AC6 (auto-abandon timing under a full `MAX_CONCURRENT_JOBS`) are verified by unit tests only; they need precise races that cannot be triggered deterministically against the real CLI.

## Completion checklist
- [x] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria` — AC1-AC6 implemented and covered · `npm test` · 2026-12-08
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 398/398 passed · `npm test` · 2026-12-08
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — type-check and build passed · `npm run test:web`, `npm run build` · 2026-12-08
- [x] [tester] Every E2E scenario automated and passing (`npm run test:e2e`) — 5/5 passed · `E2E=1 node --test --test-name-pattern="agent-resume-needs-input 006" test/e2e.test.js` · 2026-12-08
- [x] [developer] README API section documents the admin run endpoint, `force` and the 409 — API table, admin API table and "Open requests and new runs" in `README.md` · 2026-12-08
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
