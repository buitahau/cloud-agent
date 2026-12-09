# 002. Build the digest and expose `GET /admin/api/digest`

- **Feature:** [project-status-digest](../../features/project-status-digest.md)
- **Status:** Done
- **Assignee:** developer
- **Depends on:** 001; [existing-source-folder](../../features/existing-source-folder.md) 004 (for E2E-2 only)
- **Branch / PR:** `feat/project-digest` ([#41](https://github.com/buitahau/cloud-agent/pull/41))

## Description
Implement the pure `buildDigest` (admin and external views), `renderDigestText`, and the admin digest endpoint. Status-file content is task 003.

## Acceptance criteria
- [x] AC1: Per project the digest has `id`, `type`, `description`, `enabled`, `health`, `run` (`idle` | `queued` + count | `running` + job id, `elapsed_seconds`, `silent_seconds`), `last_job` (status, finished_at, cost, result clipped to 200 chars, `edited_tree`: true when the job is in place, ended `failed`/`timeout` and `workspace.dirty_after > 0`), `cost_today_usd` (sum of `total_cost_usd` of this project's jobs finished since UTC midnight), `open_request` (code, reason, `blocking`, question, options) or null, `started`, and `git` for in-place projects.
- [x] AC2: The global section has running and queued totals, today's cost (sum of `total_cost_usd` of all jobs in the job store finished since UTC midnight, including jobs of deleted projects; it is ≥ the sum of the per-project `cost_today_usd` and equal when no project with jobs today was deleted; both are computed from jobs still in the job store, so after a restart without `JOBS_FILE`, or after eviction beyond the store's 1000-job cap, they under-report), `jobs_persisted` (boolean, true when `JOBS_FILE` is set; the admin text digest labels the figure "cost today (jobs in memory)" when it is false and "cost today" otherwise) and `orchestrator_turns_left` (null until the orchestrator feature sets it).
- [x] AC3: `silent_seconds` is computed from the job's last event time (status changes count as events).
- [x] AC4: `view: 'external'` removes paths, URLs and `last_job.result`, clips the question to 200 chars and masks token-like strings (`ghp_…`, `github_pat_…`, `sk-…`, long base64/hex runs); it keeps `last_job.edited_tree` but drops the dirty counts.
- [x] AC5: `renderDigestText` orders projects: open request first, then running, then queued, then idle by id; one line per idle project; a project with `last_job.edited_tree` gets "edited tree, check it" on its line; output for 20 projects ≤ 4 kB.
- [x] AC6: `GET /admin/api/digest[?project=<id>]` returns the admin view (Basic auth); unknown project → 404.

## Implementation notes
- `src/digest.js` pure: inject `now()` and `jobsPersisted` (boolean, passed from `src/index.js` as `Boolean(config.jobsFile)`; exposed as `global.jobs_persisted` so `renderDigestText` reads it from the digest and stays pure); inputs from `repoRegistry.status()`, `jobStore.query`, `worker.stats()`, `listOpenRequests()`, `gitInfo(id)`.
- `listOpenRequests` and `gitInfo` are injected and default to `() => []` / `() => null` when [agent-resume-needs-input](../../features/agent-resume-needs-input.md) task 005 or [existing-source-folder](../../features/existing-source-folder.md) task 005 is not merged yet; the task that delivers each input wires it in `src/index.js`. `edited_tree` reads `job.workspace` (existing-source-folder task 004) and is `false` when the field is absent. Unit tests use fixtures, so this task does not wait for either feature.
- `jobStore` may need `lastEventAt(jobId)`; keep it O(1) (store it on append).
- `src/admin.js` route; `src/index.js` wiring.

## Unit tests
- `test/digest.test.js`: fixture with running/queued/idle/stuck/in-place projects (AC1); `edited_tree` true for an in-place timeout with `dirty_after = 3`, false for succeeded or `dirty_after = 0`, false when `workspace` is absent; defaults when `listOpenRequests`/`gitInfo` are not injected; `open_request.blocking` true for `asked` and false for `timeout`; per-project `cost_today_usd` excludes jobs finished before UTC midnight (AC1); totals and UTC-day cost (AC2); a job whose `repo_id` is not in the registry counts in the global cost but has no per-project row, so the global cost exceeds the per-project sum (AC2); text digest uses "cost today (jobs in memory)" when `jobsPersisted` is false and "cost today" otherwise (AC2); silence with fake clock (AC3); external view has no `/`-rooted paths, URLs or result text, masking (AC4); ordering, "edited tree, check it" line and size budget (AC5).
- `test/server.test.js`: route auth, 404 (AC6).

## E2E scenarios
- **E2E-1** (AC1, AC3, AC6): As an admin, I want to fetch the digest while a job runs, so that the running project shows elapsed and silent seconds and idle projects show their last job.
- **E2E-2** (AC1, AC4, AC5): As an admin, I want to fetch the digest after an in-place job timed out having written a file (second instance with `EXISTING_SOURCE_ROOTS=$E2E_SOURCE_ROOT`, `JOB_TIMEOUT_SECONDS=$E2E_TIMEOUT_SECONDS`, prompt `E2E_TIMEOUT_PROMPT`), so that `last_job.edited_tree` is `true` and the text digest line says "edited tree, check it". Runs once existing-source-folder task 004 is merged; the task is not `Done` until it passes.

## Completion checklist
- [x] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria` — AC1–AC6 covered by `test/digest.test.js` (15/15) and the digest route test in `test/server.test.js` · `npm test` · 2026-12-09
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 475/475 passed · `npm test` · 2026-12-09
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — both passed · `npm run test:web`, `npm run build` · 2026-12-09
- [x] [tester] Every E2E scenario automated in `test/e2e.test.js` and passing against the real service (`npm run test:e2e`) — 2/2 passed (digest E2E-1, E2E-2; the `npm run test:e2e` T3–T8 block needs `.env` and a repo, so the filtered run was used) · `E2E=1 node --test --test-name-pattern="project-status-digest 002" test/e2e.test.js` · 2026-12-09
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
