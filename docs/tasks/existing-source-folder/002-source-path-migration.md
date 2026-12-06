# 002. Store `source_path` without rebuilding the repos table

- **Feature:** [existing-source-folder](../../features/existing-source-folder.md)
- **Status:** Done
- **Assignee:** developer
- **Depends on:** 001
- **Branch / PR:** `feat/source-path-migration` (PR not opened yet)

## Description
Append a migration that adds `repos.source_path` and a partial unique index, teach `repoStore` to read and write it, and extend the startup check of stored repos. The table must not be rebuilt: `openDb` sets `PRAGMA foreign_keys=ON`, each migration runs inside `BEGIN IMMEDIATE` where that pragma cannot be changed, and `DROP TABLE repos` would cascade-delete every `repo_secrets` row. Record this decision in an ADR.

## Acceptance criteria
- [x] AC1: A new entry is appended to `MIGRATIONS` (migration 1 is not edited): `ALTER TABLE repos ADD COLUMN source_path TEXT;` and `CREATE UNIQUE INDEX repos_source_path ON repos(source_path) WHERE source_path IS NOT NULL;`. `SCHEMA_VERSION` increases by one.
- [x] AC2: Migrating a populated version-1 DB (repos with tokens) keeps every `repo_secrets` row, and each token still decrypts with the same key ring.
- [x] AC3: `repoStore` records expose `sourcePath` (`null` for clone projects); insert and update write it; two rows with the same non-null `source_path` are rejected by the index.
- [x] AC4: `checkStoredRepos`: an in-place row whose folder is missing produces a warning (startup continues); an in-place row whose realpath is outside `config.existingSourceRoots` (including "feature off") is a fatal problem naming the repo id; the `ALLOW_LOCAL_REPOS` rule is skipped for in-place rows.
- [x] AC5: An ADR `docs/adr/NNNN-in-place-projects-without-table-rebuild.md` (next free number) records: `source_path IS NULL` is the mode, in-place rows store `url = source_path`, `kind = 'local'`, `default_branch = 'main'`, and `repos` is never rebuilt.

## Implementation notes
- `src/db/migrations.js`: append only. The ALTER does not need a table rebuild and keeps the `kind` CHECK.
- `src/repoStore.js`: `toRecord`, the INSERT/UPDATE SQL, the typedef, `checkStoredRepos` (it already receives config; pass `existingSourceRoots`). The `backup` CLI and `repoImport` need no change (import does not support in-place in v1).
- Branch on `sourcePath != null`, never on `kind`, because clone-from-local-path projects also have `kind = 'local'`.

## Unit tests
- `test/db.test.js`: build a v1 DB with two repos and tokens, run `migrate`, assert column, index, row counts in `repos` and `repo_secrets`, and successful decryption (AC1, AC2).
- `test/repoStore.test.js`: round-trip `sourcePath`; unique violation (AC3); `checkStoredRepos` missing folder warning, outside-roots fatal, feature-off fatal, `ALLOW_LOCAL_REPOS=false` not applied (AC4).

## E2E scenarios
N/A — schema and startup checks only; no user-facing flow.

## Completion checklist
- [x] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria` — AC1-AC5 done
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 270 pass, 0 fail, 5 skipped (E2E) · `npm test` · 2026-12-07
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — type-check clean, build ok · `npm run test:web`, `npm run build` · 2026-12-07
- [x] [tester] Every E2E scenario automated and passing — N/A — no user-facing flow in this task (`## E2E scenarios` is N/A) · 2026-12-07
- [x] [developer] Migration applied on a copy of a real DB (`node src/cli.js backup` then start against the copy) with tokens intact — v1 DB created by the `develop` code (1 https repo + token), copied with `node src/cli.js backup`, then migrate + verifyAndRotateSecrets + checkStoredRepos on this branch: schema 1 -> 2, repo_secrets count 1 unchanged, token decrypts, no problems/warnings · 2026-12-07
- [x] [developer] ADR written and linked from the feature spec (AC5) — docs/adr/0001-in-place-projects-without-table-rebuild.md, linked from the feature spec · 2026-12-07
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
