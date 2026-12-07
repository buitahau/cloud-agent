# 006. Guard edit, delete, token and wipe for in-place projects

- **Feature:** [existing-source-folder](../../features/existing-source-folder.md)
- **Status:** Done
- **Assignee:** developer
- **Depends on:** 003
- **Branch / PR:** `feat/in-place-lifecycle-guards` (PR not opened yet)

## Description
Make every registry mutation safe for a real folder: a central `wipe()` guard that only deletes inside `WORKSPACE_ROOT`, delete keeps in-place folders, the mode cannot be switched, the path can change only when idle, and tokens cannot be set on in-place projects.

## Acceptance criteria
- [x] AC1: `wipe(dir)` deletes only when `realpath(dir)` is strictly inside `realpath(WORKSPACE_ROOT)`; otherwise it logs a refusal and deletes nothing. This applies to clone projects too. — pass · `npm test` (310/310) · 2026-12-07
- [x] AC2: `DELETE /admin/api/repos/:id` on an in-place project removes the row and secrets but leaves the folder and its files; the audit row has `workspace: 'kept (external)'`. — pass · `npm test` (310/310) · 2026-12-07
- [x] AC3: `PATCH` that adds `sourcePath` to a clone project, or sends `url`/`sshKeyPath` (or `sourcePath: null`) for an in-place project, returns 400 "mode cannot be changed; delete and recreate the project". — pass · `npm test` (310/310) · 2026-12-07
- [x] AC4: `PATCH {sourcePath}` on an in-place project re-runs the task-003 validation and overlap check; it returns 409 while the project has a queued or running job; on success the entry is swapped and the change audited with old and new path. — pass · `npm test` (310/310) · 2026-12-07
- [x] AC5: `PUT /admin/api/repos/:id/token` on an in-place project returns 400 "in-place projects have no token". — pass · `npm test` (310/310) · 2026-12-07

## Implementation notes
- `src/repoRegistry.js`: guard inside the single `wipe` helper so no caller can bypass it; realpath both sides (`WORKSPACE_ROOT` may be a symlink); a missing dir is a no-op.
- `UPDATE_FIELDS` adds `sourcePath`; use `activity(id)` for the 409 (queued + running). The open-input-request 409 is added later by `agent-resume-needs-input` task 009.
- No folder move or copy on path change: the old folder is simply no longer used.

## Unit tests
- `test/repoRegistry.test.js`: wipe refuses `/tmp/x`, a symlink inside the root pointing out, and `WORKSPACE_ROOT` itself; deletes a real clone dir (AC1); remove keeps files and audits (AC2); mode switch both ways 400 (AC3); path change ok, 409 with a queued job, overlap rejected (AC4); setToken 400 (AC5).

## E2E scenarios
- **E2E-1** (AC2): As an admin, I want to delete an in-place project, so that it is gone from the dashboard while the folder and its files are still on disk.
- **E2E-2** (AC3, AC5): As an admin, I want to try to turn an in-place project into a clone project and to set a token on it, so that both requests are rejected with a clear 400.

## Completion checklist
- [x] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria` — pass · `npm test` (310/310) · 2026-12-07
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — pass · `npm test` (310/310) · 2026-12-07
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — pass · `npm run test:web`, `npm run build` · 2026-12-07
- [x] [tester] Every E2E scenario automated in `test/e2e.test.js` and passing against the real service — 2/2 passed · `E2E=1 node --test --test-name-pattern="in-place projects through the admin API" test/e2e.test.js` · 2026-12-07
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
