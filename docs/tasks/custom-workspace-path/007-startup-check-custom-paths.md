# 007. Re-check stored custom paths at startup

- **Feature:** [custom-workspace-path](../../features/custom-workspace-path.md)
- **Status:** Done
- **Assignee:** unassigned
- **Depends on:** 001
- **Branch / PR:** `feat/custom-path-startup-check`

## Description
At startup, re-check every stored custom path against the format and deny-list rules of task 001 and the overlap rule, so a config change (for example a new `WORKSPACE_ROOT` or `SSH_KEYS_DIR` that now contains a stored folder) cannot leave a repo whose jobs would reset a protected folder. Existence and writability are not checked here: they can change at run time and are checked at create, update and by the job-time guard (task 003). One missing folder, for example a forgotten Docker bind mount, must not stop the service; it logs one warning line instead. Split out of task 003 so the job path and the startup path ship as separate PRs. It is Must (MVP) and must be merged before 005.

## Acceptance criteria
- [x] AC1: Given a stored custom path that now breaks a format or deny-list rule (`validateWorkspacePath(..., { checkFs: false })`, task 001 AC6), for example because `WORKSPACE_ROOT` was changed so the path lies inside it, when the service starts, then startup fails with the single startup error (the existing "one error listing every problem" format) and the problem names the repo id and the rule.
- [x] AC2: Given two stored rows whose custom paths, or a custom path and an in-place `source_path`, are equal, nested or contain each other, when the service starts, then startup fails with a problem naming both repos.
- [x] AC3: Given a stored custom path whose folder is missing, when the service starts, then startup continues and exactly one line is logged for that repo: `[startup] repo <id>: custom folder <path> does not exist; it will be cloned on the next job (in Docker, check the bind mount)`; no line is logged for a folder that exists.
- [x] AC4: Given a stored custom path whose folder (or deepest existing ancestor) is not writable, when the service starts, then startup continues with no fatal problem for that repo (the job-time guard of task 003 reports it).
- [x] AC5: Given a custom-path row, then the normal clone checks of `checkStoredRepos` apply exactly as to a default-workspace row: a `validateRepoInput` problem (e.g. a local URL with `ALLOW_LOCAL_REPOS` unset) or a kind mismatch is fatal; a missing ssh key file or a missing https token is a warning, as today (`src/repoStore.js`, `src/index.js`). No custom-path-only fatal rule is added for credentials.

## Implementation notes
- `src/repoStore.js` `checkStoredRepos`: for rows with `workspacePath`, run the normal clone validation plus `validateWorkspacePath(path, rules, { checkFs: false })` and the overlap check against every other row's `workspacePath` and `sourcePath` (reuse the generalized `assertNoOverlap` logic of task 001 as a pure function over rows); collect problems into the single startup error.
- Missing-folder warning: one `existsSync` per custom row after the rule checks pass; log through the existing startup logger in `src/index.js` (once per repo, not on every job).
- Rules come from the same `config` object as task 001 (protected paths, `$HOME`, `CLAUDE_CONFIG_DIR`), so create time and startup cannot drift.
- Docs: the startup part of `docs/diagram/custom-workspace-sync-flow.md` matches the code; the README text about the warning line is part of task 005 AC6.

## Unit tests
- `test/repoStore.test.js`: fatal on a stored path that is now inside `WORKSPACE_ROOT`, inside `SSH_KEYS_DIR`, equal to `$HOME`, inside `$HOME/.claude`; the problem names the repo (AC1); fatal on two custom rows nested in each other and on a custom row overlapping an in-place row, naming both (AC2); not fatal for a missing folder under a non-writable ancestor and for a non-writable existing folder (AC3, AC4); custom row with a local URL and `ALLOW_LOCAL_REPOS` unset is fatal; with a missing token it logs the existing "no token stored" warning and is not fatal (AC5).
- `test/startup.test.js` (or the existing startup test file): exactly one warning line per missing custom folder, none for an existing one, none for default-workspace rows (AC3).

## E2E scenarios
- **E2E-1** (AC3): As an operator, I want to restart the service after removing a custom-path repo's folder, so that the service starts, the log has the one-line bind-mount warning for that repo, and the next job clones into the folder.
- **E2E-2** (AC1): As an operator, I want to restart the service with `WORKSPACE_ROOT` changed to a parent of a stored custom path, so that the service refuses to start and the startup error names the repo.

## Completion checklist
- [x] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria` — AC1–AC5 implemented, each covered by a passing test · `npm test` 659/659 · 2026-12-11
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 659 pass, 0 fail; new tests in `test/repoStore.test.js`, `test/startup.test.js`, `test/repoValidate.test.js` · `npm test` · 2026-12-11
- [x] [developer] Lint (N/A, none configured), type-check (`npm run test:web`) and build (`npm run build`) pass — type-check and build exit 0 · `npm run test:web`, `npm run build` · 2026-12-11
- [x] [developer] Startup uses the same rule functions and config as task 001 (no duplicated deny list) — `checkStoredRepos` calls `validateWorkspacePath` and `findOverlaps` (also used by the registry); `src/index.js` passes `config.protectedPaths`/`homeDir`/`homeDenied` · `npm test` · 2026-12-11
- [x] [developer] The startup part of `docs/diagram/custom-workspace-sync-flow.md` matches the implemented check — diagram compared with `checkStoredRepos`; the failure node now says both repos are named for an overlap · 2026-12-11
- [x] [tester] Every E2E scenario automated in `test/e2e.test.js` ("custom workspace path startup check" block, restarting the service instance) and passing against the real service (API-level; no browser flow in this task) — 2/2 passed (E2E-1, E2E-2) plus 1 gap test · `E2E=1 node --test --test-name-pattern="custom workspace path startup check" test/e2e.test.js` · 2026-12-11
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
