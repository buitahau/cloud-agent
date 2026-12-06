# 001. Add the `EXISTING_SOURCE_ROOTS` setting

- **Feature:** [existing-source-folder](../../features/existing-source-folder.md)
- **Status:** Done
- **Assignee:** developer
- **Depends on:** none
- **Branch / PR:** `feat/existing-source-roots-config` (PR not opened yet)

## Description
Add the feature switch for in-place projects: a new env var `EXISTING_SOURCE_ROOTS` (comma-separated absolute directories) parsed by `loadConfig`, with a deny-list that stops a root from exposing the service, its database, the clone workspace, ssh keys or the claude login. Expose the roots to the dashboard through `/admin/api/summary` so the form can enable the checkbox and show the hint.

## Acceptance criteria
- [x] AC1: Unset or empty `EXISTING_SOURCE_ROOTS` gives `config.existingSourceRoots = []` (feature off) and startup succeeds.
- [x] AC2: Each entry is trimmed, must be absolute, must exist and be a directory; it is stored as its realpath. Duplicates (after realpath) are collapsed.
- [x] AC3: An entry that equals, is inside, or is a parent of the service dir, `dirname(DB_FILE)`, `WORKSPACE_ROOT`, `SSH_KEYS_DIR` (effective value, default included) or `$HOME` is a startup problem. Checked in both directions.
- [x] AC4: All root problems are reported together with the other config problems in the single `ConfigError` (fail fast, one error).
- [x] AC5: `GET /admin/api/summary` returns `existing_source_roots: string[]` (admin only; the public API does not expose it).
- [x] AC6: `.env.example` documents `EXISTING_SOURCE_ROOTS` with an example (`/srv/projects`) and a one-line warning that claude edits these folders in place.

## Implementation notes
- `src/config.js`: new parser next to `workspaceRoot`; reuse `isSameOrInside` from `src/lib/repoValidate.js` for both directions (`isSameOrInside(root, x) || isSameOrInside(x, root)`). Use `fs.realpathSync` + `statSync().isDirectory()`; collect problems, do not throw early. Add `existingSourceRoots` to the frozen config and to the JSDoc typedef.
- `$HOME` comes from the env passed to `loadConfig` (`env.HOME`), falling back to `os.homedir()`; keep `loadConfig` testable with an injected env.
- `src/admin.js` summary route: add the field.
- `web/src/api/types.ts`: add `existing_source_roots` to the summary type (used by task 007).
- Edge cases: trailing commas, whitespace, symlinked roots (store realpath), roots on a path that does not exist inside Docker (startup error says "not found").

## Unit tests
- `test/config.test.js`: unset/empty (AC1); relative entry, missing dir, file instead of dir, duplicate via symlink (AC2); each deny-list target as equal, child and parent (AC3); several bad roots reported in one error (AC4).
- `test/server.test.js` (admin summary): field present and equals config (AC5).

## E2E scenarios
N/A — no user-visible flow on its own; the dashboard effect (checkbox enabled or disabled) is covered by task 007 E2E-1/E2E-3.

## Completion checklist
- [x] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria` — AC1-AC6 done · 2026-12-07
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — pass · npm test (271 tests, 266 pass, 0 fail, 5 skipped) · 2026-12-07 (after review round 3 fixes; AC5 wiring via adminConfigFrom)
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — tsc clean, vite build ok · 2026-12-07
- [x] [tester] Every E2E scenario automated and passing (N/A — no user-facing flow in this task · 2026-12-07)
- [x] [developer] `.env.example` updated (AC6) — 2026-12-07
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
