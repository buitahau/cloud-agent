# 002. Edit forms: read-only "Use default workspace" and source folder box

- **Feature:** [default-workspace-option](../../features/default-workspace-option.md)
- **Status:** Done
- **Assignee:** developer
- **Depends on:** 001 (`SourceLocation`, `ALLOW_LOCAL_REPOS` E2E setup)
- **Branch / PR:** `feat/default-workspace-edit-form`

## Description
Show the same "Use default workspace" checkbox and "Source folder on the server" box in both edit forms, with the mode fixed: clone repos show it ticked with their workspace folder (disabled), in-place repos show it unticked with their editable `source_path`. Covers feature AC8 and AC9. Frontend only; the `PATCH /admin/api/repos/:id` payloads are unchanged.

## Acceptance criteria
- [x] AC1 (feature AC8): Clone repo edit form: the checkbox is ticked and read-only, directly above a disabled "Source folder on the server" box showing the repo's `workspace_dir`; the box is not sent in the patch; URL, branch, ssh-key, token and metadata fields behave exactly as before.
- [x] AC2 (feature AC9): In-place repo edit form: the checkbox is unticked and read-only; the box shows `source_path` and is editable with the existing rules; the in-place warning is shown; no URL/branch/token fields.
- [x] AC3 (feature AC9): In-place edit: saving a changed valid path sends only `sourcePath` (plus changed metadata); an unchanged path is not sent; a 400 shows `problems` on the box; a 409 (job queued or running, or an open request) shows the server message in the alert.
- [x] AC4 (feature AC8, AC9): In both edit forms, hovering the read-only checkbox shows "The source location can't be changed after the repo is added. Delete and add the repo again to switch." This tooltip is always shown on the edit forms, whether or not `EXISTING_SOURCE_ROOTS` is configured; the no-roots tooltip never appears there.

## Implementation notes
- `web/src/components/RepoForm.tsx`: reuse `SourceLocation` from task 001 in `EditForm` and `InPlaceEditForm` (pass `readOnly` and `disabledReason` = the F9 read-only text). Do not change `CreateForm` or `SourceLocation`'s create-form behaviour.
- `EditForm`: add `SourceLocation` with `useDefault` true, `readOnly`, `defaultPath = r.workspace_dir`; it must not add a field to `Values` that `submit` sends.
- `InPlaceEditForm`: replace the `inPlace` checkbox with `SourceLocation` (`useDefault` false, `readOnly`); keep `isPathError`/`problemsOf`. Move the patch building out of `submit` into a pure helper `inPlacePatch(repo, values)` in `web/src/lib/repoRules.ts`: returns `metaChanges(values, repo)` plus `sourcePath` only when `values.sourcePath.trim()` differs from `repo.source_path`. `submit` calls it and keeps the "No changes to save" short-circuit.
- The disabled checkbox needs a wrapping `<span>` for the `Tooltip` to fire on hover (same pattern as the create form).
- `test/e2e-in-place-dashboard.test.js`: the existing scenario "E2E-5 / AC4: editing an in-place project…" was moved to the new label and `{ checked: false, disabled: true }` in task 001; keep it and add a hover assertion for the F9 tooltip.
- E2E setup (tester): both instances already start with `ALLOW_LOCAL_REPOS=true` (task 001). The clone repo for E2E-6 is created in test setup through `POST /admin/api/repos` with `{id, url: <bare repo from createGitFixture()>, defaultBranch: 'main'}`; the in-place repos for E2E-7/E2E-8 through `POST /admin/api/repos` with `{id, sourcePath}`.
- Regression: re-run the create-form scenarios E2E-1 to E2E-5 from task 001 after this change (they share `SourceLocation`).
- Scenario ids: this task's scenarios use the feature's numbering (E2E-6 to E2E-8) so test names in the shared E2E file never collide with task 001's E2E-1 to E2E-5.

## Unit tests
- `test/repoRules.test.js` (AC3): `inPlacePatch` sends `sourcePath` when the trimmed path changed; sends nothing for an unchanged path or a whitespace-only change (`' /srv/a '` vs stored `/srv/a`); a metadata-only edit returns only the metadata changes; changing both returns both.
- `test/server.test.js` (AC1): `GET /admin/api/repos/:id` for a clone repo returns `workspace_dir` equal to `path.join(workspaceRoot, id)`, the value the clone edit form displays.
- The existing tests in `test/repoRegistry.test.js` / `test/server.test.js` for in-place `sourcePath` updates, 400 `problems` and 409 busy (existing-source-folder 003/006) stay green (AC3 server side).
- AC2 and AC4 are rendering only (read-only state, enabled box, warning, tooltip): `npm run test:web` (tsc) for typing, behaviour covered by E2E-7 and E2E-6 (and E2E-6's check that the patch for a clone edit contains no source path field, verified by the stored repo being unchanged apart from the description).

## E2E scenarios
- **E2E-6** (AC1, AC4): As an admin, I want to edit a clone repo, so that the checkbox is ticked and read-only with the explanation tooltip, the box shows its workspace folder, and I can save a new description.
- **E2E-7** (AC2, AC3, AC4): As an admin, I want to edit an in-place repo, hover the read-only checkbox and change its folder path, so that the checkbox stays unticked and read-only with the explanation tooltip, and the new path shows on the repo page.
- **E2E-8** (AC3): As an admin, I want to change an in-place repo's path to one outside the allowed roots, so that the server's problem is shown on the box and the stored path is unchanged.

## Completion checklist
- [x] [developer] Every acceptance criterion (AC1–AC4) implemented and ticked in `## Acceptance criteria` — AC1–AC4 ticked; AC3 patch and AC1 `workspace_dir` by unit tests, form behaviour (AC1–AC4) checked in headless Chrome with a temporary script (fake claude), 3/3 passed · 2026-12-10; unit tests, type-check and build re-run in cycle 1 (browser script not re-run)
- [x] [developer] Unit tests written and passing (`npm test`): `inPlacePatch` cases (AC3) and the clone `workspace_dir` test (AC1); AC2/AC4 rendering covered by E2E as stated in `## Unit tests` — 606/606 passed, 0 failed · `npm test` · re-run 2026-12-10 (cycle 1)
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — both passed · `npm run test:web`, `npm run build` · re-run 2026-12-10 (cycle 1)
- [x] [tester] Every E2E scenario (E2E-6 to E2E-8) automated in `test/e2e-in-place-dashboard.test.js` and passing in a real browser against the running service; the existing in-place edit scenario keeps its assertions plus the new tooltip hover; the create-form scenarios from task 001 re-run and still pass — 16/16 passed (incl. 2 gap tests) · `E2E=1 node --test test/e2e-in-place-dashboard.test.js` · 2026-12-10
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
