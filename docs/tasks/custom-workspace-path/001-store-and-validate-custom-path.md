# 001. Store and validate a custom workspace path (create API)

- **Feature:** [custom-workspace-path](../../features/custom-workspace-path.md)
- **Status:** Done
- **Assignee:** unassigned
- **Depends on:** none
- **Branch / PR:** `feat/custom-workspace-path-api`

## Description
Add the `repos.workspace_path` column and let `POST /admin/api/repos` create a normal clone repo (URL, branch, token/ssh key) whose workspace is a custom absolute folder instead of `WORKSPACE_ROOT/<id>`. Validate the path with the deny-list of feature F3 and the overlap rule of F4, and expose it in the repo status. The folder's content (existing clone, other remote) is checked in task 002; jobs in the folder are task 003 and the startup re-check of stored paths is task 007. Also write ADR-0004 (`Accepted`). `validateWorkspacePath` takes an option to skip the existence and writability checks, so task 007 can reuse it at startup.

## Acceptance criteria
- [x] AC1: Given a DB with repos and stored tokens, when migration 6 runs, then `repos.workspace_path` exists, all existing rows have `workspace_path = NULL`, the index `repos_workspace_path` (partial, `WHERE workspace_path IS NOT NULL`) exists, the schema version is 6, and every `repo_secrets` row is still present and decryptable.
- [x] AC2: Given `EXISTING_SOURCE_ROOTS` unset (and again set), when an admin posts `{id, url, defaultBranch, token, workspacePath}` with a `workspacePath` that does not exist yet (deepest existing ancestor is a writable directory) or is an existing empty writable folder, then 201; the row stores the normalized path (realpath of the deepest existing ancestor + remaining segments, no trailing slash); the audit `repo.create` details include `workspace_path`; `GET /admin/api/repos/:id` shows `workspace_path` and `workspace_dir` equal to it, `in_place: false`, `cloned: false`. The URL rules (`ALLOW_LOCAL_REPOS`, https needs a token, ssh needs a key) apply unchanged.
- [x] AC3: Given a `workspacePath` that is not a string, empty, not trimmed, relative, longer than 1024 characters, contains control characters, is `/`, equals/contains/is inside the service dir, working dir, `dirname(DB_FILE)`, `dirname(JOBS_FILE)` (when set), `SSH_KEYS_DIR` or `WORKSPACE_ROOT`, equals or contains `$HOME`, equals or is inside `$HOME/.claude`, `$HOME/.ssh` or `$HOME/.config`, equals/contains/is inside `CLAUDE_CONFIG_DIR` (only when that env var is set), exists as a file, or is (or its deepest existing ancestor is) not writable, then 400 with one `problems` entry per broken rule, each starting with `workspacePath ` and naming the rule; a folder inside `$HOME` (e.g. `$HOME/code/app`) is accepted.
- [x] AC4: Given `workspacePath` together with `sourcePath`, then 400 (`workspacePath cannot be combined with sourcePath`); given `workspacePath: null` or absent, then the create behaves exactly as today (default workspace).
- [x] AC5: Given project A with `workspace_path` or `source_path` `P`, when project B is created with `P`, a subfolder of `P`, or a parent of `P`, then 409 `workspacePath overlaps project "A" (P)`; an in-place create overlapping a custom path also gets 409.
- [x] AC6: Given `validateWorkspacePath(raw, rules, { checkFs: false })`, then only the format, deny-list and `$HOME` rules of AC3 are applied (no `statSync`/`accessSync`; a missing or non-writable folder is not a problem), and the normalization still resolves the deepest existing ancestor; with the default `checkFs: true` every rule of AC3 applies.

## Implementation notes
- `src/db/migrations.js`: append migration 6 (never edit earlier entries; ADR-0001: no table rebuild).
- `src/repoStore.js`: read/write `workspace_path` (`workspacePath` in `RepoRecord`); `updateRepo` keeps the stored value when the key is absent (same `keep()` pattern as `sourcePath`).
- `src/config.js`: export the protected-path list (`config.protectedPaths: [label, path][]`) built once and reused by `parseExistingSourceRoots`, adding `dirname(JOBS_FILE)` when set. The `$HOME` rules differ from the roots rule (a custom path may be inside `$HOME`), so keep them as separate data: `homeDir` and `homeDenied` (`.claude`, `.ssh`, `.config`). `CLAUDE_CONFIG_DIR`, when set, is added to `protectedPaths` (so its parents are refused too), after the `EXISTING_SOURCE_ROOTS` check, which it does not change.
- `src/lib/repoValidate.js`: new pure-ish `validateWorkspacePath(raw, rules, { checkFs = true } = {})` returning `{ ok, path } | { ok:false, problems }` (fs: `realpathSync` always; `statSync`, `accessSync(W_OK)` on the folder or its deepest existing ancestor only when `checkFs`). Call it from `validateRepoInput` on the clone branch when `workspacePath` is given; result `ValidRepo.workspacePath`. Compare against both the typed and the realpath of every protected path (as `parseExistingSourceRoots` does).
- `src/repoRegistry.js`: add `workspacePath` to `CREATE_FIELDS`; `buildEntry` uses `rec.workspacePath ?? path.join(workspaceRoot, id)`; generalize `assertNoOverlap` to compare against every other entry's `workspacePath` and `sourcePath` (also called for in-place creates); `status()` adds `workspace_path`. `PATCH` handling of `workspacePath` is task 004: until then `UPDATE_FIELDS` does not accept it (400 unknown field).
- `src/repoStore.js` `checkStoredRepos`: behaviour not changed here (startup re-check is task 007; it passes `workspacePath: null` to `validateRepoInput`, which refuses a `workspacePath` without path rules). Until 007 ships, a row with `workspacePath` goes through the normal clone checks only, which is safe because no release happens before the MVP (001–007) is merged.
- `src/admin.js`: pass the new rules into the registry (`index.js` wiring).
- `web/src/api/types.ts`: `RepoStatus.workspace_path: string | null` (type only; UI is task 005).
- Write `docs/adr/0004-custom-workspace-paths.md` (`Accepted`): context (reversal of the 2026-12-10 decisions and of the "destructive commands only inside `WORKSPACE_ROOT`" rule), options (reuse `source_path` with a mode flag vs a new `workspace_path` column; full sync vs ff-only), decision per the feature's answered open questions, consequences. Link it from the feature spec and add the ADR-0004 link to the existing follow-up line in ADR-0001.
- Edge: two creates racing on the same path: the synchronous overlap check plus the unique index decide; a unique-index violation maps to 409, not 500.

## Unit tests
- `test/db.test.js`: migration 6 on a populated v5 DB keeps all secrets and decrypts them (AC1).
- `test/repoValidate.test.js`: each deny rule of AC3 (one case per rule, typed path and symlinked path), the `$HOME` inside/outside cases, `CLAUDE_CONFIG_DIR` set and unset, missing folder with writable/non-writable ancestor, file, normalization of a path through a symlinked ancestor (AC2, AC3, AC4); `checkFs: false` accepts a missing folder under a non-writable ancestor and still refuses a denied path (AC6).
- `test/repoRegistry.test.js`: create with `workspacePath` stores it, audit details, `status()` fields, entry `workspaceDir` (AC2); overlap both directions against custom and in-place rows, and in-place create overlapping a custom path (AC5); `sourcePath` + `workspacePath` (AC4); unique-index race maps to 409.
- `test/config.test.js`: `protectedPaths` contents, incl. `dirname(JOBS_FILE)` only when set; `protectedPaths` includes `CLAUDE_CONFIG_DIR` only when set.

## E2E scenarios
- **E2E-1** (AC2): As an admin on a service started without `EXISTING_SOURCE_ROOTS`, I want to `POST /admin/api/repos` with a local bare-repo URL and a not-yet-existing `workspacePath` under a temp dir, so that I get 201 and `GET /admin/api/repos/:id` shows `workspace_path` and `workspace_dir` equal to that path.
- **E2E-2** (AC3, AC5): As an admin, I want to post `workspacePath` values equal to `$HOME`, inside `WORKSPACE_ROOT`, and a subfolder of the first repo's path, so that I get 400 with a `workspacePath …` problem for the first two and 409 naming the first repo for the third, and no repo is added.

## Completion checklist
- [x] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria` — AC1–AC6 implemented, each covered by a passing test · `npm test` 632/632 · 2026-12-11
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 632 pass, 0 fail · `npm test` · 2026-12-11
- [x] [developer] Lint (N/A, none configured), type-check (`npm run test:web`) and build (`npm run build`) pass — both exit clean · `npm run test:web`, `npm run build` · 2026-12-11
- [x] [developer] Migration 6 appended (earlier entries unchanged) and applied on a copy of a populated DB in a test — `test/db.test.js` "migration 6" passes; `git diff` of `migrations.js` only appends · 2026-12-11
- [x] [developer] `docs/adr/0004-custom-workspace-paths.md` written (`Accepted`), linked from the feature spec and from the follow-up line in ADR-0001 — file written and both links added · 2026-12-11
- [x] [tester] Every E2E scenario automated in `test/e2e.test.js` ("custom workspace path" block) and passing against the real service (API-level; no browser flow in this task) — 4/4 passed (E2E-1, E2E-2, 2 gap tests) · `E2E=1 node --test --test-name-pattern="001 E2E|gap 001" test/e2e.test.js` · 2026-12-11
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
