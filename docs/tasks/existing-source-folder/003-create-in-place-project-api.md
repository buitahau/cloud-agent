# 003. Create an in-place project through the admin API

- **Feature:** [existing-source-folder](../../features/existing-source-folder.md)
- **Status:** Done
- **Assignee:** developer
- **Depends on:** 001, 002
- **Branch / PR:** `feat/create-in-place-project`

## Description
Accept `sourcePath` on `POST /admin/api/repos`, validate it, reject overlaps with other in-place projects, store the row with the derived `url`/`kind`, and report the new fields in the repo status. Running jobs on such a project is task 004.

## Acceptance criteria
- [x] AC1: `POST /admin/api/repos {id, sourcePath}` with a valid folder returns 201; the row stores the realpath in `source_path` and `url`, `kind = 'local'`, `default_branch = 'main'`; an audit row `repo.create` includes `source_path`. `ALLOW_LOCAL_REPOS=false` does not block it.
- [x] AC2: `validateRepoInput` with `sourcePath` returns 400 `problems` for: not a trimmed absolute string or contains control characters; `realpath` fails; not a directory; realpath equal to a root or not inside any root; inside `WORKSPACE_ROOT`; not writable by the service user; `url`, `sshKeyPath` or `token` also given; feature off (`existingSourceRoots` empty).
- [x] AC3: A `..` path or a symlink whose realpath leaves the roots is rejected (the check uses the realpath, not the typed string).
- [x] AC4: The registry rejects a `sourcePath` that equals, contains, or is inside another project's `source_path` with 409 naming that project.
- [x] AC5: `GET /admin/api/repos` and `/repos/:id` return `source_path` and `in_place` (`true` for in-place, `false` otherwise) for every project.
- [x] AC6: Until task 004 lands, `buildEntry` gives in-place rows a sync stub that throws `GitSyncError("in-place runs are not enabled yet")`, so a job on such a project fails in `pulling` and nothing is cloned or touched.

## Implementation notes
- `src/lib/repoValidate.js`: new option `existingRoots`; check in-place first so the `ALLOW_LOCAL_REPOS` branch is never reached for these rows. Use `fs.accessSync(real, fs.constants.W_OK)`.
- `src/repoRegistry.js`: `CREATE_FIELDS` adds `sourcePath`; overlap check against `entries` with `isSameOrInside` in both directions (the validator has no DB access); `status()` adds fields. `buildEntry` selects the throwing stub for in-place rows (AC6); task 004 replaces the stub with `createNoSync`. This keeps `develop` safe if 003 merges before 004.
- `src/admin.js`: pass `existingRoots` from config.
- Keep error messages free of secrets; paths are fine to echo to the admin.

## Unit tests
- `test/repoValidate.test.js`: each rule in AC2, `..` escape and symlink escape (AC3), url+sourcePath conflict.
- `test/repoRegistry.test.js`: create stores derived fields and audits (AC1); overlap equal/child/parent (AC4); status fields (AC5).
- `test/worker.test.js`: a job on an in-place project fails in `pulling` with the stub error and no git command runs (AC6).
- `test/server.test.js`: admin POST happy path and one 400 through HTTP (AC1, AC2).

## E2E scenarios
- **E2E-1** (AC1, AC5): As an admin, I want to create a project with `sourcePath` pointing at a folder inside the configured root, so that it appears in the repo list with `in_place: true` and its `source_path`.
- **E2E-2** (AC2, AC3): As an admin, I want to submit a path outside the roots and a symlink that escapes the root, so that both are rejected with a 400 that names the rule.
- **E2E-3** (AC4): As an admin, I want to add a second project on a subfolder of an existing in-place project, so that I get a 409 overlap error naming the first project.

## Completion checklist
- [x] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria` — pass · `npm test` (282 tests, 282 pass, 0 fail) · 2026-12-07 (re-verified cycle 3)
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — pass · `npm test` (282 tests, 282 pass, 0 fail) · 2026-12-07 (re-verified cycle 3)
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — pass · `npm run test:web`, `npm run build` · 2026-12-07
- [x] [tester] Every E2E scenario automated in `test/e2e.test.js` and passing against the real service — E2E-1, E2E-2, E2E-3 and AC6 pass; T3–T8 (pre-existing job-flow block) not run: environment gap (no `.env`, no repo in DB, no claude login), accepted as N/A by the user
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments  — approve, 0 🔴 / 0 🟡 · cycle 3
