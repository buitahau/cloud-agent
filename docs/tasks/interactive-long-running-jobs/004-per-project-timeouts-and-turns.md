# 004. Per-project timeout and turn overrides

- **Feature:** [interactive-long-running-jobs](../../features/interactive-long-running-jobs.md)
- **Status:** Todo
- **Assignee:**
- **Depends on:** 003
- **Branch / PR:** `feat/per-project-run-limits`

## Description
Let an admin set, per project, the hard cap, the idle timeout and the max turns, overriding the global settings (NULL = use global). Stored in the `repos` table with an append-only migration, editable in the admin API and the repo edit form, applied by the worker to each run.

## Acceptance criteria
- [ ] AC1: A migration (next free number, plain `ALTER`, ADR-0001) adds `repos.job_timeout_seconds`, `repos.idle_timeout_seconds`, `repos.max_turns` (INTEGER, NULL); existing rows keep NULL and the token rows are untouched.
- [ ] AC2: `POST /admin/api/repos` and `PATCH /admin/api/repos/:id` accept `job_timeout_seconds` (1–86400 or null), `idle_timeout_seconds` (0–86400 or null) and `max_turns` (0–10000 or null); invalid values give 400 with `problems`; changes are audited like other repo edits.
- [ ] AC3: Given project P with overrides, when a job of P runs (new, resume or chain run), then claude uses P's values; given NULL, the global values; a change applies to runs that start after it (a running run keeps its values).
- [ ] AC4: The repo edit form and the create form have a collapsed "Run limits" section with the three fields (empty = global, showing the global value as placeholder); the repo page shows non-default values.

## Implementation notes
- `src/db/migrations.js` (append), `src/repoStore.js` (columns, row mapping), `src/repoRegistry.js` (validation via `src/lib/repoValidate.js`), `src/admin.js` (summary exposes the globals for placeholders).
- `src/claudeRunner.js`: `run()` takes optional `timeoutMs`, `idleTimeoutMs`, `maxTurns` per call (fall back to the factory values). `src/worker.js` `processJob` reads them from `repo.config`.
- `web/src/components/RepoForm.tsx`, `web/src/api/types.ts`, repo page facts.
- Edge: idle > hard cap for the effective values is refused at save time (400) when both are set on the project, and at run time the idle timeout is clamped to the hard cap with a log line.

## Unit tests
- `test/db.test.js`: migration on a database with repos and tokens keeps every token (AC1).
- `test/repoRegistry.test.js` / `test/server.test.js` (admin): valid and invalid values, null clears, audit row (AC2).
- `test/worker.test.js`: per-project values reach the runner; NULL falls back; resume runs use them too (AC3).
- `test/repoRules.test.js` or a new web lib test: form value mapping (empty → null) (AC4).

## E2E scenarios
- **E2E-1** (AC2, AC4): As an admin, I want to set "Max turns = 0" and "Idle timeout = 7200" on a project in the edit form, so that the repo page shows them and the next job's claude command line has no `--max-turns`. (feature E2E-17)
- **E2E-2** (AC2): As an admin, I want to enter a negative timeout, so that the form shows the validation error and nothing is saved.

## Completion checklist
- [ ] [developer] Every acceptance criterion (AC1–AC4) implemented and ticked in `## Acceptance criteria`
- [ ] [developer] Unit tests written for every AC and passing (`npm test`)
- [ ] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass
- [ ] [developer] Migration applied at startup on a copy of a real database without losing tokens (manual check noted with date)
- [ ] [developer] README admin API and repo form sections updated
- [ ] [tester] Every E2E scenario (E2E-1, E2E-2) automated and passing in headless Chrome
- [ ] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments
