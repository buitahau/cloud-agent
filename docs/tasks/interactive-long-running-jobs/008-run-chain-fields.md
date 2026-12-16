# 008. Run chains: link the runs of one long job

- **Feature:** [interactive-long-running-jobs](../../features/interactive-long-running-jobs.md)
- **Status:** Done
- **Assignee:**
- **Depends on:** none (007 recommended first; 009, 016, 018, 023 build on it)
- **Branch / PR:** `feat/run-chains`

## Description
A long job is a chain of runs on one session (ADR-0006, drafted by task 001). Give every job `chain_id` (the root job's id), `run_index` (1 for the root), `continued_by` (the next run) and `continue_reason` (why this run continues the previous one: `answer`, `message`, `auto_continue`, `usage_limit`, `resume`). Every resume path sets them. The job APIs return the whole chain. The chain view UI is task 016.

## Acceptance criteria
- [x] AC1: A new run gets `chain_id = id`, `run_index = 1`, `continue_reason = null`; a resume run created by `answerRequest` gets the asking job's `chain_id`, `run_index + 1`, `continue_reason = 'answer'` (or `'resume'` when the request is advisory: `failed`/`timeout`/`interrupted`), and the asking job gets `continued_by = <resume id>`, persisted.
- [x] AC2: A fresh run with context (`freshRunFromRequest`) starts a new chain (new session) but stores `fresh_run_of` as today; it is not part of the old chain.
- [x] AC3: `GET /<repo>/run-agent/:id` and `GET /admin/api/jobs/:id` return `chain: [{ id, status, run_index, continue_reason, started_at, finished_at, num_turns, cost_usd }]` in run order, also for jobs loaded from `JOBS_FILE`; runs evicted by retention are left out and `chain_truncated: true` is set.
- [x] AC4: Jobs persisted before this change (no chain fields) load with `chain_id = id`, `run_index = 1`, or are linked through `resume_of` when that job is still known.
- [x] AC5: One helper, `createChainRun(store, prev, { prompt, reason, actor, handoff })` (`handoff: true` marks a run the worker starts itself, so `pump()` skips it; tasks 009 and 018) in `src/jobs.js`, creates every chain run (it sets the chain fields on the new run, persists it, and returns `{ next, prevPatch: { continued_by: next.id } }`), so tasks 009, 018 and 023 reuse it; every chain run also sets `resume_of` to the previous run. When the previous run is still running (task 009 auto-continue, task 018 message), the caller puts `prevPatch` into the previous run's final `store.transition`, never a later `update`, so the chain rule of task 014 AC1 sees `continued_by` in the terminal transition; when the previous run is already terminal (answer paths, task 023), the helper applies `prevPatch` with a persisted `update`.

## Implementation notes
- `src/jobStore.js`: fields, `create({ chainOf })`, `setContinuedBy(prevId, nextId)` (persisted), snapshot, hydrate fallback via `resume_of`, `chain(id)` reader (walk by `chain_id`, sort by `run_index`).
- `src/jobs.js`: `queueAnswerJob` passes the chain; new `createChainRun` used by answer paths now, by 009/018/023 later.
- `toSummary` gets `chain_id` and `run_index` so lists can group later.
- Edge: a resume of a resume keeps the root `chain_id`; `run_index` comes from the previous run, not from counting.

## Unit tests
- `test/jobStore.test.js`: new run fields; `chain()` order; hydrate of old snapshots (AC1, AC4).
- `test/jobs.test.js`: answer of `asked` → `answer`, of advisory → `resume`, `continued_by` persisted; fresh run starts a new chain (AC1, AC2); `createChainRun` (AC5): returns `prevPatch` without touching a running previous run, and persists `continued_by` on an already-terminal previous run.
- `test/server.test.js` + admin: `chain` in both GETs, `chain_truncated` after eviction (AC3).

## E2E scenarios
- **E2E-1** (AC1, AC3): As an API client, I want to answer a needs-input job and then GET the resume job, so that its `chain` lists both runs with `run_index` 1 and 2 and `continue_reason` `answer`.

## Completion checklist
- [x] [developer] Every acceptance criterion (AC1–AC5) implemented and ticked in `## Acceptance criteria` — `src/jobStore.js`, `src/jobs.js`, `src/worker.js`, `src/server.js`, `src/admin.js` · 2026-12-16
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 837/837 pass (incl. rollback tests for lost claim and enqueue failure) · `npm test` · 2026-12-16
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — both passed · `npm run test:web`, `npm run build` · 2026-12-16
- [x] [developer] README job fields (`chain_id`, `run_index`, `continued_by`, `continue_reason`, `chain`) documented — README "Run chains" paragraph · 2026-12-16
- [x] [tester] Every E2E scenario (E2E-1) automated and passing against the running service (API-level, fake claude `needs_input`) — 3/3 passed (E2E-1 plus gap tests G1, G2) · `E2E=1 node --test test/e2e-run-chains.test.js` · 2026-12-16
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
