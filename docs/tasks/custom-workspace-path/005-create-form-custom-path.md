# 005. Create form: unticked means "clone into this folder"

- **Feature:** [custom-workspace-path](../../features/custom-workspace-path.md)
- **Status:** Todo
- **Assignee:** unassigned
- **Depends on:** 001, 002, 003, 004, 007
- **Branch / PR:** not started (suggested `feat/custom-path-create-form`)

## Description
Change the "Add repository" form so that unticking "Use default workspace" keeps the git URL, branch and token/ssh-key fields and adds an editable folder path, sent as `workspacePath`. The option no longer depends on `EXISTING_SOURCE_ROOTS`, and the form no longer creates in-place projects. Update the README, `.env.example` and `docker-compose.yml`, and move the existing E2E scenarios that untick the checkbox to create an in-place project. Task 006 (edit form and labels) is part of the MVP; do not release `develop` → `main` between 005 and 006, because until 006 a custom-path repo opens the default-workspace edit form.

## Acceptance criteria
- [ ] AC1: Given the create form on a server with or without `EXISTING_SOURCE_ROOTS`, then "Use default workspace" is ticked and enabled, no no-roots tooltip is shown, and the ticked state is unchanged from today (disabled box with `<workspace_root>/<id>`, clone fields shown, body without `workspacePath`).
- [ ] AC2: Given the admin unticks the checkbox, then the "Source folder on the server" box (form field `workspacePath`) is enabled, empty, required and focused, with placeholder `/srv/projects/<trimmed id, or my-repo when empty>` and the hint of the feature's UI notes; the URL, branch, token and ssh-key fields stay visible with their values; the reset warning `Alert` (exact text in the feature's UI notes) is shown; the in-place warning is not shown.
- [ ] AC3: Given the box unticked with a valid path and valid clone fields, when the admin saves, then the request body is `{id, url, defaultBranch, workspacePath, ...metadata}` plus `token` (https) or `sshKeyPath` (ssh), never `sourcePath`; the app navigates to the new repo page, whose workspace folder line (folder icon with the "Copy workspace path" button, `RepoPage.tsx`) shows exactly the normalized path returned as `workspace_dir` (e.g. `/tmp/x/app`, no trailing slash). The "Custom folder:" label is added by task 006.
- [ ] AC4: Given the box unticked, when the path is relative, then "The path must be an absolute path (start with /)" shows on the box without an API call; when the server returns 400 problems starting with `workspacePath `, they show on the box; other problems (URL, token, metadata) and 409s show in the general alert.
- [ ] AC5: Given the admin unticks, types a path and ticks again, then the disabled default path is shown again, the typed path is dropped (unticking again shows an empty box), and the clone fields keep their values.
- [ ] AC6: README ("Add a repo" step and the "Repos (stored in SQLite)" section), `.env.example` and the commented bind-mount example in `docker-compose.yml` describe the custom folder (any absolute server path, container path in Docker, bind-mounted read-write, writable by uid 1000, `safe.directory` hint, reset warning including the branch checkout, folder kept on delete, the startup warning for a missing folder, an existing clone made over another transport (ssh vs https) needs the folder's origin URL as the repo URL or `git remote set-url origin <repo url>`, and an origin with embedded credentials is refused) and no longer say that unticking needs `EXISTING_SOURCE_ROOTS`; `EXISTING_SOURCE_ROOTS` is described as needed only for legacy in-place projects.

## Implementation notes
- `web/src/components/RepoForm.tsx`: `CreateForm` stops branching on `inPlace`; the URL/branch/ssh/token fields render in both states. `SourceLocation` gets a `customField` render (new `WorkspacePathField`, `name="workspacePath"`, same `pathRules`) used by `CreateForm`; `SourcePathField` stays for the legacy `InPlaceEditForm`. Remove `readOnly={!roots.length}` and the `IN_PLACE_TOOLTIP` usage from `CreateForm` (keep or drop the export; nothing imports it). New `CustomPathWarning` component.
- Error routing: replace `isPathError` for the create form with a check on `problems.some((p) => p.startsWith('workspacePath '))`; show only those problems on the box, the rest in `ApiErrorAlert`.
- `web/src/lib/repoRules.ts`: pure helper `customPathPlaceholder(id)` (unit-tested in `test/repoRules.test.js`).
- `web/src/api/types.ts`: `RepoCreate.workspacePath?: string`.
- E2E moves (CLAUDE.md §4: never weaken a test; move each to the new behaviour with assertions of equal strength):
  - `test/e2e-in-place-dashboard.test.js`: "E2E-1 / AC1, AC2" (ticks the checkbox and saves an in-place project through the form) and "default-workspace E2E-2 / AC3, AC4" (unticking hides the clone fields and saves in place) are replaced by custom-path create scenarios (clone fields stay visible, body has `workspacePath`, repo page shows the folder); "E2E-2 / AC3", "AC3 (gap)" and "default-workspace E2E-4" move from `#sourcePath` to `#workspacePath` and from "outside the roots" to a `workspacePath` problem (e.g. inside `WORKSPACE_ROOT`); "default-workspace E2E-3" (re-tick) asserts that the clone fields stay visible; "E2E-3 / AC1" and "default-workspace E2E-5" (no roots → checkbox disabled with tooltip) now assert the checkbox is enabled and a custom-path repo can be added without roots. Tests that create in-place projects through the API (`sourcePath`) for the edit, view and delete flows stay unchanged (legacy mode, feature AC17).
  - `test/e2e-project-metadata-fields.test.js` "E2E-1 (create form) / AC4": untick, fill URL (local bare repo, `ALLOW_LOCAL_REPOS=true`) and `#workspacePath` instead of `#sourcePath`; same metadata assertions.
  - Update the `IN_PLACE_LABEL`/`EDITABLE_PATH` constants and the comment on line 41 accordingly.

## Unit tests
- `test/repoRules.test.js`: `customPathPlaceholder` (empty id, trimmed id, invalid characters shown as typed) (AC2).
- A pure helper for the create body (`createBody(values)`, moved out of `CreateForm.submit`) tested for ticked vs unticked, https vs ssh vs local, never `sourcePath` (AC1, AC3, AC5), and a pure `splitProblems(problems)` for the error routing (AC4), both in `web/src/lib/repoRules.ts` and `test/repoRules.test.js`.
- README/AC6: a grep in review that "untick … EXISTING_SOURCE_ROOTS" wording is gone (no unit test; checklist item).

## E2E scenarios
- **E2E-1** (AC1, AC2, AC3): As an admin on a server without `EXISTING_SOURCE_ROOTS`, I want to open "Add repo", untick "Use default workspace", enter a new folder path and a local bare-repo URL and save, so that the URL field stayed visible, the reset warning was shown (including "unpushed local commits" and "checks out the job's branch"), and the new repo page's workspace folder line shows exactly that path.
- **E2E-2** (AC4): As an admin, I want to untick and enter a relative path, then a path inside `WORKSPACE_ROOT`, then a folder holding a clone of another repo, so that I see the client-side error, then each server `workspacePath` problem on the box, and no repo is added.
- **E2E-3** (AC5): As an admin, I want to untick, type a path, tick again and untick once more, so that the default path is shown while ticked, the clone fields kept my URL, and the box is empty again.
- **E2E-4** (AC1): As an admin on a server with `EXISTING_SOURCE_ROOTS`, I want to open "Add repo", so that the checkbox is ticked and enabled and unticking shows the custom-folder box with the clone fields, not the in-place form.

## Completion checklist
- [ ] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria`
- [ ] [developer] Unit tests written for every AC and passing (`npm test`)
- [ ] [developer] Lint (N/A, none configured), type-check (`npm run test:web`) and build (`npm run build`) pass
- [ ] [developer] README, `.env.example` and `docker-compose.yml` updated (AC6)
- [ ] [tester] Every E2E scenario automated in `test/e2e-custom-workspace-dashboard.test.js` and passing in headless Chrome against the real service; the moved scenarios in `test/e2e-in-place-dashboard.test.js` and `test/e2e-project-metadata-fields.test.js` pass with assertions of equal strength
- [ ] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments
