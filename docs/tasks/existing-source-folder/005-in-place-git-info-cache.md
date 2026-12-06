# 005. Cached git info for in-place repo status

- **Feature:** [existing-source-folder](../../features/existing-source-folder.md)
- **Status:** Done
- **Assignee:** developer
- **Depends on:** 004
- **Branch / PR:** `feat/in-place-git-info-cache` (PR not opened yet)

## Description
Show the branch, HEAD and uncommitted-change count of each in-place folder in the repo status without running git on every dashboard poll: a per-project cache with a 30 s TTL, refreshed after each in-place job. The digest feature reads the same cache.

## Acceptance criteria
- [x] AC1: Repo status (`GET /admin/api/repos[/:id]`) for in-place projects adds `git: {branch, head, dirty}`, or `null` when the folder is not a git repo or git errors; clone projects have no `git` field.
- [x] AC2: The value comes from a per-project cache with a 30 s TTL: repeated `status()` calls within 30 s run git at most once per project.
- [x] AC3: The cache entry is refreshed (not just invalidated) when an in-place job reaches a terminal state, so the status after a job shows the new dirty count without waiting for the TTL.
- [x] AC4: The registry exposes `gitInfo(id)` (cached value or `null`) for other consumers (the project digest); it never triggers more than one git read per project per 30 s.
- [x] AC5: Removing or editing the project's path drops its cache entry.

## Implementation notes
- Implemented as stale-while-revalidate: `readGitInfo` is async but `status()` is sync, so `status()`/`gitInfo(id)` return the cached value (`null` until the first read lands) and start a single-flight background refresh when the entry is missing or older than 30 s. `refreshGitInfo(id)` (awaitable) is called by the worker after an in-place job.
- `src/repoRegistry.js`: `Map<id, {at, info}>`; uses `readGitInfo(dir)` from task 004; inject `now()` for tests. Refresh hook: the worker calls `registry.refreshGitInfo(id)` after the terminal transition of an in-place job (or the registry subscribes to the job store's `onTransition` once it exists).
- Git errors are logged once per refresh, never per `status()` call.
- No web change here; the dashboard display is task 007.

## Unit tests
- `test/repoRegistry.test.js`: `git` field present for in-place, absent for clone (AC1); fake clock: two calls in 10 s run git once, a call after 31 s runs it again (AC2); job end refreshes the entry (AC3); `gitInfo(id)` returns the cached value (AC4); remove and path change clear the entry (AC5).

## E2E scenarios
N/A — no user-visible flow on its own; the repo page display of branch, HEAD and dirty count (which reads this cache) is covered by task 007 E2E-4.

## Completion checklist
- [x] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria` — pass · `npm test` (305/305) · 2026-12-07
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — pass · `npm test` (305/305) · 2026-12-07
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — `npm run test:web` tsc ok, `npm run build` ok · 2026-12-07
- [x] [tester] Every E2E scenario automated and passing — N/A — no user-facing flow of its own; the dashboard display that reads this cache is covered by task 007's E2E scenarios · 2026-12-07
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
