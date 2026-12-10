# 0001. In-place projects without a table rebuild

- **Status:** Accepted
- **Date:** 2026-12-07
- **Feature:** [existing-source-folder](../features/existing-source-folder.md) (task 002)
- **Follow-up (2026-12-11):** [custom-workspace-path](../features/custom-workspace-path.md) adds a separate additive column `workspace_path` for clone repos in a custom folder, following this decision ([ADR-0004](0004-custom-workspace-paths.md)); the decision here is unchanged.

## Context
In-place projects run `claude` directly in an existing folder instead of a clone. The `repos` table needs a place to store that folder. Rebuilding `repos` (create new, copy, `DROP TABLE repos`) is unsafe: `openDb` sets `PRAGMA foreign_keys=ON`, the pragma cannot be changed inside the `BEGIN IMMEDIATE` transaction each migration runs in, and dropping `repos` would cascade-delete every `repo_secrets` row (the encrypted tokens).

## Decision
- Append migration 2 (migration 1 is never edited): `ALTER TABLE repos ADD COLUMN source_path TEXT` plus the partial unique index `repos_source_path ON repos(source_path) WHERE source_path IS NOT NULL`. The `kind` CHECK constraint stays as is.
- `source_path IS NULL` means a clone project; `source_path IS NOT NULL` means an in-place project. Code branches on `sourcePath != null`, never on `kind`, because clone-from-local-path projects also have `kind = 'local'`.
- In-place rows store `url = source_path`, `kind = 'local'` and `default_branch = 'main'` (placeholders that satisfy the existing NOT NULL/CHECK columns).
- The `repos` table is never rebuilt; future schema changes use additive `ALTER`s.

## Consequences
- Existing databases migrate in place and keep all tokens; no data copy.
- `url`/`kind`/`default_branch` carry no meaning for in-place rows, so readers must check `sourcePath` first.
- At startup `checkStoredRepos` treats in-place rows separately: the folder must be inside `EXISTING_SOURCE_ROOTS` (fatal otherwise) and missing folders only warn; `ALLOW_LOCAL_REPOS` does not apply.
