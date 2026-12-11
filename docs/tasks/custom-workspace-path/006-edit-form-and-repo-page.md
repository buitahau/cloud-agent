# 006. Edit form and repo page for custom-path repos

- **Feature:** [custom-workspace-path](../../features/custom-workspace-path.md)
- **Status:** Done
- **Assignee:** unassigned
- **Depends on:** 004, 005
- **Branch / PR:** `feat/custom-path-edit-form`

## Description
Give custom-path repos their own edit form (read-only unticked checkbox, editable folder path, normal clone fields) and label them clearly on the repo page, repo card and delete dialog. Default-workspace and legacy in-place repos keep their current forms and labels. Part of the MVP (Must): without it a custom-path repo opens the default-workspace edit form, which shows the checkbox ticked and says a URL change deletes the clone.

## Acceptance criteria
- [x] AC1: Given a repo with `workspace_path`, when the admin opens its edit form, then "Use default workspace" is unticked and read-only with the tooltip "The source location can't be changed after the repo is added. Delete and add the repo again to switch.", the "Source folder on the server" box shows `workspace_path` and is editable, the URL, branch, ssh-key and token fields behave as in the default-workspace edit form, and the reset warning `Alert` (exact text in the feature's UI notes) is shown.
- [x] AC2: Given the edit form, when the admin saves a changed path, then the request is `PATCH {workspacePath}` (plus any other changed field), the new path shows on the repo page; a 400 with `workspacePath ` problems shows them on the box; a 409 (job queued or running, open request) shows the server message in the alert; an unchanged form saves nothing ("No changes to save").
- [x] AC3: Given the admin edits the URL of a custom-path repo, then the URL-change warning reads "The folder is not deleted. To switch to a different remote, run `git remote set-url origin <new url>` in the folder or enter a new folder path (a missing or empty folder is also accepted)." instead of "the workspace clone is deleted", and a 400 from the server's remote rule is shown in the alert.
- [x] AC4: Given a custom-path repo, then the repo page and the repo card show "Custom folder: `<path>`" (`data-testid="custom-path"`), the folder tooltip reads "Custom workspace folder on the server", and the delete dialog says "The folder `<path>` on the server is not touched."
- [x] AC5: Given a default-workspace repo or a legacy in-place repo, then its edit form, repo page, card and delete dialog are unchanged (existing E2E scenarios for them still pass), and a job on a legacy in-place repo still runs without git writes.

## Implementation notes
- `web/src/components/RepoForm.tsx`: `RepoFormModal` picks `CustomPathEditForm` when `repo.workspace_path`, else today's choice. Share the clone fields with `EditForm` (extract the URL/branch/ssh/token block into a component used by both) so they cannot drift; `SourceLocation` with `useDefault={false} readOnly` and the `workspacePath` field. The URL-change warning text comes from `workspaceLabel(repo).urlChangeNote`.
- `web/src/lib/repoRules.ts`: pure `customPathPatch(repo, values)` (adds `workspacePath` only when the trimmed path differs, plus the clone-field and metadata diff), and pure `workspaceLabel(repo)` → `{ kind: 'custom' | 'in-place' | 'default', text, tooltip, deleteNote, urlChangeNote }` that every component reads its label, tooltip, delete-dialog text and URL-change note from. Both unit-tested.
- `web/src/pages/RepoPage.tsx`, `web/src/components/RepoCard.tsx`, `web/src/components/RepoActions.tsx`: custom-path label, tooltip and delete text via `workspaceLabel`; new small `CustomPathInfo` component next to `InPlaceInfo`.

## Unit tests
- `test/repoRules.test.js`: `customPathPatch` (unchanged → `{}`, changed path, trimmed path equal to stored → no `workspacePath`, combined URL + path change, metadata only) (AC2, AC3).
- `test/repoRules.test.js`: `workspaceLabel` for a custom-path repo (kind `custom`, text "Custom folder: `<path>`", tooltip "Custom workspace folder on the server", delete note "not touched", URL-change note without "deleted"), a legacy in-place repo and a default repo (texts equal to today's) (AC1, AC3, AC4, AC5). Visual checks (checkbox state, tooltip on hover) stay in E2E.

## E2E scenarios
- **E2E-1** (AC1, AC2): As an admin, I want to edit a custom-path repo, hover the read-only unticked checkbox and change its folder to a new empty folder, so that the tooltip explains the fixed mode and the repo page shows "Custom folder: `<new path>`".
- **E2E-2** (AC2): As an admin, I want to change the folder to one inside `WORKSPACE_ROOT`, so that the server's `workspacePath` problem shows on the box and the stored path is unchanged.
- **E2E-3** (AC3): As an admin, I want to change a custom-path repo's URL to another remote and save, so that the warning said the folder is not deleted and the server's refusal shows in the alert.
- **E2E-4** (AC4): As an admin, I want to open a custom-path repo's page and its delete dialog, so that I see "Custom folder: `<path>`" and that the folder is not touched; after deleting, the folder is still on disk.
- **E2E-5** (AC5): As an admin, I want to open the edit form of a legacy in-place project created through the API, so that it still shows "In-place: `<path>`" and the in-place edit form.
- **E2E-6** (AC5): As an API caller, I want to run a job on a legacy in-place project, so that it succeeds and the folder's HEAD and branch are unchanged.

## Completion checklist
- [x] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria` — AC1–AC5 covered by `test/repoRules.test.js` (labels, patch bodies); form and page wiring checked by a temporary headless Chrome smoke run (not committed), existing dashboard suites 16/16, 4/4, 6/6 · 2026-12-11
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 708/708 passed · `npm test` · 2026-12-11
- [x] [developer] Lint (N/A, none configured), type-check (`npm run test:web`) and build (`npm run build`) pass — both passed · `npm run test:web`, `npm run build` · 2026-12-11
- [x] [tester] Every E2E scenario automated (dashboard parts in `test/e2e-custom-workspace-dashboard.test.js` in headless Chrome, E2E-6 in `test/e2e.test.js`) and passing against the real service; existing scenarios in `test/e2e-in-place-dashboard.test.js` still pass — 26/26 passed · `E2E=1 node --test test/e2e-custom-workspace-dashboard.test.js` · `E2E=1 node --test test/e2e-in-place-dashboard.test.js` · `E2E=1 E2E_SOURCE_ROOT=<dir> node --test --test-name-pattern="006 E2E-6" test/e2e.test.js` · 2026-12-11
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve-with-fixes, 0 🔴 / 0 🟡 · cycle 1
