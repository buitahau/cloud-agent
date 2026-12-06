# 004. Run jobs in place with a read-only sync

- **Feature:** [existing-source-folder](../../features/existing-source-folder.md)
- **Status:** Done
- **Assignee:** developer
- **Depends on:** 003
- **Branch / PR:** `feat/in-place-safe-sync` (PR not opened yet)

## Description
Give in-place projects a sync object that never writes: it re-checks the folder, reads branch/HEAD, and lets claude run in the folder's realpath. Record the dirty count before and after each in-place job and reject a `branch` override on the public API. The cached git info for the repo status is task 005.

## Acceptance criteria
- [x] AC1: `createNoSync` (in `src/gitSync.js`) has the same interface as `createGitSync`; its `sync()` never passes `checkout`, `reset`, `clean`, `fetch`, `clone`, `merge`, `pull` or `push` to the injected `run`.
- [x] AC2: On every `sync()` it realpaths the folder and throws `GitSyncError` when the realpath differs from the stored path, is no longer inside a root, or is not a directory (job fails in `pulling`, claude not started).
- [x] AC3: For a git folder it returns the short HEAD as `commit` and the branch; for a non-git folder, or when git errors (e.g. "dubious ownership"), it returns `commit: null`, logs one line, and the job continues.
- [x] AC4: `buildEntry` uses `workspaceDir = rec.sourcePath ?? path.join(root, id)` and picks `createNoSync` for in-place rows (replacing the task-003 stub); claude is started with `cwd` = the realpath.
- [x] AC5: In-place jobs get `workspace: {in_place: true, dirty_before, dirty_after}` (porcelain line counts, `null` when unknown), visible in the public and admin job JSON; `dirty_after` is recorded for succeeded, failed and timed-out jobs.
- [x] AC6: `POST /:repo/run-agent` with any `branch` on an in-place project returns 400 `{"error":"branch is not supported for in-place projects"}` and queues nothing.

## Implementation notes
- `src/gitSync.js`: `createNoSync({workspaceDir, existingRoots, run, log})`, using `buildGitEnv` hardening for the read-only commands (`rev-parse --abbrev-ref HEAD`, `rev-parse --short HEAD`, `status --porcelain`). Export a small `readGitInfo(dir)` (`{branch, head, dirty}` or `null`) used here and by the status cache in task 005.
- `src/repoRegistry.js`: `buildEntry` factory selection only.
- `src/worker.js` `processJob`: after `sync`, store `dirty_before`; after claude, read the count again for in-place jobs only. `src/jobStore.js`: add `workspace` to `PATCH_KEYS`, `snapshot`, `hydrate`, `toPublic`, `toSummary`.
- `src/server.js`: 400 before `store.create`.
- `test-support/gitFixture.js`: helper to make a non-bare working folder.
- E2E knobs: `E2E_SOURCE_ROOT` (see [E2E harness and knobs](../../architecture/in-place-projects-and-orchestrator.md#e2e-harness-and-knobs)); the scenarios run against a second service instance started with `EXISTING_SOURCE_ROOTS=$E2E_SOURCE_ROOT`, and the test creates its fixture folders inside that root.
- Docs: `README.md` (path is a path on the server, uid 1000, `safe.directory`, the `E2E_SOURCE_ROOT` knob in "Tests"), commented bind mount in `docker-compose.yml`, `docs/architecture/ARCHITECTURE.md` (sync modes and wipe guard).

## Unit tests
- `test/gitSync.test.js`: argv recorded by an injected `run` never contains a write verb (AC1); symlink swap refused, folder deleted refused (AC2); non-git folder and failing git give `commit: null` (AC3).
- `test/worker.test.js`: in-place job runs fake claude with `cwd` = realpath and gets `workspace` counts; failed and timeout paths still record `dirty_after` (AC4, AC5).
- `test/server.test.js`: branch override 400 and no job created (AC6).

## E2E scenarios
- **E2E-1** (AC1, AC3, AC4, AC5): As an API caller, I want to run a prompt that writes a file on an in-place project, so that the job succeeds, `commit` equals the folder's HEAD, the file exists in the real folder, and `workspace.dirty_after` is at least 1.
- **E2E-2** (AC6): As an API caller, I want to post a run with `branch: "dev"` to an in-place project, so that I get 400 "branch is not supported for in-place projects".
- **E2E-3** (AC3): As an API caller, I want to run a prompt on an in-place folder that is not a git repo, so that the job still succeeds with `commit: null`.

## Completion checklist
- [x] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria` — AC1-AC6 · 2026-12-07
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — pass · `npm test` (296 pass, 0 fail) · 2026-12-07 (re-verified cycle 1)
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — pass · `npm run test:web`, `npm run build` · 2026-12-07
- [x] [tester] Every E2E scenario automated in `test/e2e.test.js` and passing against the real service (`npm run test:e2e`, second instance with `E2E_SOURCE_ROOT`) — 3/3 passed (E2E-1, E2E-2, E2E-3; plus the 003 in-place gap test, 4/4 passed) · `E2E=1 node --test --test-name-pattern="in-place" test/e2e.test.js` (T3–T8 not run: no `.env` or repo in this environment) · 2026-12-07
- [x] [developer] README (including the `E2E_SOURCE_ROOT` knob), `docker-compose.yml` and `docs/architecture/ARCHITECTURE.md` updated — done · 2026-12-07
- [x] [developer] README "Tests" section documents the E2E knob(s) `E2E_SECOND_PORT` and the second-instance setup (if not already documented) — done · README Tests · 2026-12-07
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
