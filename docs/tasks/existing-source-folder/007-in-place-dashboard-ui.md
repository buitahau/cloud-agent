# 007. Dashboard: in-place checkbox, path field and status

- **Feature:** [existing-source-folder](../../features/existing-source-folder.md)
- **Status:** Done
- **Assignee:** developer
- **Depends on:** 004, 005, 006
- **Branch / PR:** `feat/in-place-dashboard-ui`

## Description
Add the "Use an existing source folder on the server" checkbox and path field to the create form, show in-place details on the repo page and card, and warn on jobs that left edits behind.

## Acceptance criteria
- [x] AC1: Create form: the checkbox is enabled only when `summary.existing_source_roots` is non-empty; otherwise disabled with the tooltip "Set EXISTING_SOURCE_ROOTS on the server to enable". — implemented in `web/src`; type-checked (`npm run test:web` passed) · 2026-12-07
- [x] AC2: Ticking it hides URL, branch, token and ssh-key fields, shows a required "Folder path on the server" field with the hint "Allowed roots: …", and shows the warning `Alert` "Claude runs with `<permission mode>` directly on these files. Nothing is reset or cleaned. Uncommitted changes are visible to it and may be modified. Do not run `claude` by hand in this folder while a job or an open request is active; the service only resumes sessions it started."; the request body contains `sourcePath` and none of the hidden fields. — implemented in `web/src`; type-checked (`npm run test:web` passed) · 2026-12-07
- [x] AC3: `repoRules.ts` `isAbsPath` rejects relative paths client-side; server `problems` are shown on the field. — implemented in `web/src`; type-checked (`npm run test:web` passed) · 2026-12-07
- [x] AC4: Edit form for an in-place project: checkbox shown ticked and read-only, path editable, token section hidden; a 409 (busy) shows the server message. — implemented in `web/src`; type-checked (`npm run test:web` passed) · 2026-12-07
- [x] AC5: `RepoPage` and `RepoCard` show "In-place: `<path>`", branch, HEAD and "N uncommitted changes" (or "not a git folder") instead of "cloned / not cloned". — implemented in `web/src`; type-checked (`npm run test:web` passed) · 2026-12-07
- [x] AC6: `JobPage` shows a warning "Edited tree, check it (N uncommitted changes after the job)" for in-place jobs that ended `failed` or `timeout` with `dirty_after > 0`. — implemented in `web/src`; type-checked (`npm run test:web` passed) · 2026-12-07

## Implementation notes
- `web/src/components/RepoForm.tsx` (`CreateForm`, `EditForm`), `web/src/lib/repoRules.ts`, `web/src/api/types.ts` (`RepoCreate.sourcePath`, `RepoPatch.sourcePath`, `RepoStatus.source_path/in_place/git`, `Job.workspace`), `web/src/pages/RepoPage.tsx`, `web/src/components/RepoCard.tsx`, `web/src/pages/JobPage.tsx`.
- Label the existing URL kind `local` as "Clone from a local path" wherever it is shown, to tell it apart from in-place.
- Permission mode text comes from the summary (add `claude_permission_mode` to summary if not already present).
- E2E setup: browser scenarios are driven by the tester agent's browser tool against the built service (see the feature's open question Q7 and [E2E harness and knobs](../../architecture/in-place-projects-and-orchestrator.md#e2e-harness-and-knobs)). E2E-1/2/4/5 use the second service instance with `EXISTING_SOURCE_ROOTS=$E2E_SOURCE_ROOT`; E2E-3 uses the default instance without roots; E2E-4 needs a timed-out in-place job, made with `E2E_TIMEOUT_PROMPT` on an instance started with `JOB_TIMEOUT_SECONDS=$E2E_TIMEOUT_SECONDS`.

## Unit tests
- `npm run test:web` (tsc) for the new types. The server-side behaviour is covered by tasks 003–006; add a `test/server.test.js` assertion that summary exposes the permission mode if added here (AC2).

## E2E scenarios
- **E2E-1** (AC1, AC2): As an admin on a server with a root configured, I want to tick the checkbox, type a folder path and save, so that the project appears with "In-place: `<path>`" and no URL/token fields were sent.
- **E2E-2** (AC3): As an admin, I want to type a relative path, so that the form shows "must be an absolute path" before submitting.
- **E2E-3** (AC1): As an admin on a server without roots, I want to open the create form, so that the checkbox is disabled with the tooltip.
- **E2E-4** (AC5, AC6): As an admin, I want to open an in-place project and a timed-out in-place job that left edits, so that I see branch, HEAD, dirty count and the "edited tree, check it" warning.
- **E2E-5** (AC4): As an admin, I want to edit an in-place project's path, so that the checkbox stays read-only and the new path is saved.

## Completion checklist
- [x] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria` — AC1–AC6 implemented · 2026-12-07
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 310 pass, 0 fail (new `claude_permission_mode` assertion in test/server.test.js; new git_pending assertion in test/repoRegistry.test.js; UI covered by tsc per the task's Unit tests section, browser behaviour by E2E) · `npm test` · 2026-12-07
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — both passed · `npm run test:web`, `npm run build` (re-run cycle 2) · 2026-12-07
- [x] [tester] Every E2E scenario passing in a real browser against the running service (E2E-1 to E2E-5 plus one AC3 gap test, headless Chrome driven over the DevTools protocol; no tester browser tool was available) — 6/6 passed · `E2E=1 node --test test/e2e-in-place-dashboard.test.js` · 2026-12-07
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 2
