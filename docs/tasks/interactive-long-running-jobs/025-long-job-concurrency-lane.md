# 025. Concurrency: more slots and a long-job lane

- **Feature:** [interactive-long-running-jobs](../../features/interactive-long-running-jobs.md)
- **Status:** Done
- **Assignee:**
- **Depends on:** 008 (chain root and summed chain time)
- **Branch / PR:** `feat/long-job-lane`

## Description
With `MAX_CONCURRENT_JOBS=1` (today's default) one 5-hour job blocks every project. Raise the default to 3 and add a long-job lane: at most `LONG_JOB_SLOTS` (default 1) long jobs run at once, short jobs can use any free slot. A job is long if it, or its chain root, was submitted with `long: true`, or once the chain's summed run time (finished runs plus the current run's elapsed time) exceeds `LONG_JOB_AFTER_SECONDS` (default 21600). Being a chain run (`run_index > 1`) alone does not make a job long, so a quick answer-resume never waits behind a long job. Still one job per project. Semantics and numbers are feature Q4 (Assumption).

## Acceptance criteria
- [x] AC1: Defaults: `MAX_CONCURRENT_JOBS=3`, `LONG_JOB_SLOTS=1`, `LONG_JOB_AFTER_SECONDS=21600`; `LONG_JOB_SLOTS` must be 1..`MAX_CONCURRENT_JOBS` (startup problem otherwise); startup prints the lane.
- [x] AC2: `POST /<repo>/run-agent` and `POST /admin/api/repos/:id/run` accept `long: boolean` (400 if not boolean); the job stores `long`; the Run modal has a "Long job" checkbox; the chat `/run` has no flag (Assumption: chat runs are short unless they become long by time).
- [x] AC3: Given `LONG_JOB_SLOTS` long jobs are running, when the next queued job is long, then it waits (keeps its FIFO place) while a later short job of another project starts if a slot is free.
- [x] AC4: A job becomes long when it or its chain root has `long: true`, or when its chain's summed run time crosses `LONG_JOB_AFTER_SECONDS` (counted from then on, never stopped); `run_index > 1` alone never makes a job long; interrupt and auto-continue handoffs (tasks 009, 018) keep their slot and are never refused by the lane. Running jobs are never stopped or preempted by the lane; it only decides whether a queued long job may start (it waits while running long jobs ≥ `LONG_JOB_SLOTS`, a count that can temporarily exceed the cap because of time-based promotion).
- [x] AC5: `GET /admin/api/summary` (worker stats) shows `max_concurrent`, `long_slots`, and per running job `long: true|false`; the overview shows "long" next to such jobs.
- [x] AC6: Given a long job on project A fills the long lane (`LONG_JOB_SLOTS=1`), when a needs-input request on project B (whose chain is short) is answered, then B's resume run starts at once in a free slot.

## Implementation notes
- `src/worker.js` `pump()`: `isLong(job)` = `job.long` or the chain root's `long`, or chain time (sum of finished runs' durations from `store.chain(chain_id)` plus the current entry's elapsed time) > threshold; compute `runningLong` from the running entries; skip a long queued job while `runningLong >= longSlots`; a handoff bypasses `pump()`.
- `src/config.js`, `src/lib/validate.js` (`long`), `src/jobs.js` (`submitJob`), `src/jobStore.js` (`long` field), `web/src/components/RunModal.tsx`, overview.
- `docker-compose.yml`: no change; README notes memory per claude process (plan ~0.5–1 GB per running job) when raising the limit.

## Unit tests
- `test/worker.test.js`: lane rules with fake clock (AC3, AC4); a chain run of a `long: true` root is long, a short chain's answer-resume is not, a chain whose summed time crosses the threshold is (AC4); handoff not refused (AC4); two running short jobs both cross the threshold with `LONG_JOB_SLOTS=1` → both keep running, a queued long job waits until running long jobs drop below 1, a queued short job still starts (AC4); answer-resume on B starts while A's long job fills the lane (AC6).
- `test/config.test.js`: defaults and validation (AC1).
- `test/server.test.js` / admin: `long` validation and storage (AC2); stats shape (AC5).

## E2E scenarios
- **E2E-1** (AC3): As an operator, I want a long job running on project A, a second long job queued on project C and a short job queued on project B, so that B's job starts while C's waits (feature E2E-15).
- **E2E-2** (AC2, AC5): As an admin, I want to tick "Long job" in the Run modal, so that the overview shows the job as long.
- **E2E-3** (AC6): As an operator, I want to answer a question on project B while a long job on A fills the long lane, so that B's resume run starts at once.

## Completion checklist
- [x] [developer] Every acceptance criterion (AC1–AC6) implemented and ticked in `## Acceptance criteria` — pass · `npm test` 1180/1180 · 2026-12-18
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — pass · `npm test` 1180/1180 · 2026-12-18
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — pass · `npm run test:web`, `npm run build` · 2026-12-18
- [x] [developer] `.env.example` and README (new defaults, lane rules, memory note) updated — done · 2026-12-18
- [x] [tester] Every E2E scenario (E2E-1 to E2E-3) automated and passing in headless Chrome (fake claude `slow`) — 3/3 scenarios passed (6/6 tests incl. gap tests G1–G3) · `E2E=1 node --test test/e2e-long-job-lane.test.js` · 2026-12-18
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
