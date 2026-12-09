# 001. Project type, description and status file fields

- **Feature:** [project-status-digest](../../features/project-status-digest.md)
- **Status:** Done
- **Assignee:** developer
- **Depends on:** none
- **Branch / PR:** `feat/project-metadata-fields` · https://github.com/buitahau/cloud-agent/pull/40

## Description
Add `project_type` (`dev`/`deploy`), `description` and `status_file` to projects: migration, validation, admin API and form fields, and a "deploy" tag in the dashboard.

## Acceptance criteria
- [x] AC1: An appended migration adds the three columns (definitions in the feature spec); existing rows get `dev`/`NULL`/`NULL`; `repo_secrets` rows survive.
- [x] AC2: `POST`/`PATCH /admin/api/repos` accept `projectType` (`dev`|`deploy`), `description` (≤ 500 chars, trimmed, no control chars except newline), `statusFile` (relative, ≤ 200 chars, no `..` segment, not absolute, no control chars); violations → 400 `problems`; changes are audited.
- [x] AC3: Repo status JSON returns `project_type`, `description`, `status_file`.
- [x] AC4: `RepoForm` create and edit have the three fields with client-side rules mirroring the server; `RepoPage`/`RepoCard` show a "deploy" tag and the description.

## Implementation notes
- `src/db/migrations.js` (append), `src/repoStore.js`, `src/lib/repoValidate.js`, `src/repoRegistry.js` (`CREATE_FIELDS`/`UPDATE_FIELDS`), `web/src/components/RepoForm.tsx`, `web/src/lib/repoRules.ts`, `web/src/api/types.ts`, `RepoPage.tsx`, `RepoCard.tsx`.
- Migration numbering follows merge order; if this merges before other feature migrations, it takes the next free number.

## Unit tests
- `test/db.test.js`: defaults and secrets survive (AC1).
- `test/repoValidate.test.js`: each field rule (AC2).
- `test/repoRegistry.test.js` / `test/server.test.js`: create/patch round-trip and audit (AC2, AC3).

## E2E scenarios
- **E2E-1** (AC2, AC3, AC4): As an admin, I want to set a project to Deployment with a description and `STATUS.md`, so that the repo page shows the "deploy" tag and description after saving.
- **E2E-2** (AC2, AC4): As an admin, I want to enter `../secret` as status file, so that the form rejects it with "must be a relative path inside the project".

## Completion checklist
- [x] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria` — AC1–AC4 implemented; server and form rules covered by tests, tag and form rendering type-checked only (browser check is the tester item) · 2026-12-09
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 459/459 passed · `npm test` · re-run cycle 2, 2026-12-09
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — both passed · `npm run test:web`, `npm run build` · re-run cycle 2, 2026-12-09
- [x] [developer] Migration applied on a copy of a real DB with tokens intact — v3 DB created by the pre-change code (1 https repo + dummy token, not production data), copied with `node src/cli.js backup`, migrated on this branch: schema 3 -> 4, repo_secrets count 1, token decrypts, no problems/warnings · 2026-12-09
- [x] [tester] Every E2E scenario passing in a real browser (headless Chrome over DevTools) against the running service: E2E-1, E2E-2 and 4 gap tests — 6/6 passed in two full runs · `E2E=1 node --test test/e2e-project-metadata-fields.test.js` · 2026-12-09
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 2
