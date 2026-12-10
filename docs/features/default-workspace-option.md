# "Use default workspace" option in the repo form

- **Slug:** `default-workspace-option`
- **Status:** Done
- **Ticket:** N/A (tasks are tracked under `docs/tasks/default-workspace-option/`)
- **Tasks:** [docs/tasks/default-workspace-option/](../tasks/default-workspace-option/)
- **Related ADRs / architecture:** Follows on from [existing-source-folder](existing-source-folder.md) (Done; provides the in-place backend, validation and the original checkbox); [in-place-projects-and-orchestrator](../architecture/in-place-projects-and-orchestrator.md); [ADR-0001](../adr/0001-in-place-projects-without-table-rebuild.md). No new ADR needed (no architectural change).

## Summary
The add/edit repo form gets a "Use default workspace" checkbox, ticked by default, and a "Source folder on the server" text box that is always visible. While ticked, the box is disabled and shows where the repo will be cloned (`<WORKSPACE_ROOT>/<id>`); unticking it enables the box so the admin can type the path of an existing source folder, which makes the repo an in-place project. This replaces the current "Use an existing source folder on the server" checkbox with an inverted, more explicit control, so admins can see at a glance whether a repo lives in the default workspace or in another folder.

> Follow-up (2026-12-11): user decisions 1 and 2 of 2026-12-10 (unticked means run in place; custom paths need `EXISTING_SOURCE_ROOTS`) are reversed by [custom-workspace-path](custom-workspace-path.md) (In progress): unticked will mean "clone into, or reuse a clone in, any custom folder". The Done records below are unchanged.

**Priority:** Must (the whole feature is the MVP; 2 tasks). Depends only on the Done [existing-source-folder](existing-source-folder.md) feature; backend behaviour of both modes is unchanged.

## User stories
- As an admin, I want the repo form to show "Use default workspace" ticked with the workspace folder filled in, so that I can see where a new repo will be cloned before I save it.
- As an admin, I want to untick "Use default workspace" and type the path of a source folder that already exists on the server, so that jobs run directly in that folder instead of a fresh clone.
- As an admin, I want the option to be unavailable, with a reason, when the server does not allow custom folders, so that I don't try a path the server will refuse.
- As an admin editing a repo, I want to see which mode it uses and its folder, and change the custom folder path of an in-place repo, without being able to switch modes, so that I cannot break a repo by accident.

## Requirements
### Functional
- **F1 Summary:** `GET /admin/api/summary` adds `workspace_root: string`, the absolute `WORKSPACE_ROOT` from config (`config.workspaceRoot`, the same base `status().workspace_dir` is built from).
- **F2 Create form, layout:** directly below "Repo id": a checkbox labelled exactly "Use default workspace", then a text box labelled "Source folder on the server". The old checkbox "Use an existing source folder on the server" is removed.
- **F3 Ticked (default):** the checkbox starts ticked. The box is disabled and shows `<workspace_root>/<id>`, updating as the id is typed; the preview uses the id after trimming spaces, shows invalid characters as typed (the "Repo id" field reports its own validation error), and when the id is empty it shows `<workspace_root>/<id>` with the literal `<id>`. Hint under the box: "The repo is cloned here; the folder is reset and cleaned before every job." The URL, branch, token and ssh-key fields are shown as today. The displayed path is never sent to the server; the request body is the same as today's clone create (no `sourcePath`).
- **F4 Unticked:** the box is enabled, required, empty, focused, with placeholder `<first root>/my-project` and hint "Allowed roots: `<roots>`". The URL, branch, token and ssh-key fields are hidden and the existing in-place warning `Alert` is shown. The request body is `{id, sourcePath, ...metadata}` with no `url`, `defaultBranch`, `token` or `sshKeyPath` (today's in-place create); values typed in the clone fields before unticking are not sent, because those fields are unmounted with `preserve={false}`. Client-side check: absolute path (`isAbsPath`); server `problems` are shown on the box as today.
- **F5 Re-ticking** restores the disabled default path and the clone fields; the typed custom path is discarded (consistent with the form's `preserve={false}`).
- **F6 Custom folders unavailable:** when `existing_source_roots` is empty, the checkbox is ticked and disabled with the tooltip "Set EXISTING_SOURCE_ROOTS on the server to use another folder"; the clone flow works normally. While the summary is loading or has failed, the checkbox is ticked and disabled and the box shows `WORKSPACE_ROOT/<id>` literally if `workspace_root` is not known. No tooltip is shown while loading or when the summary failed (the general error is enough); the no-roots tooltip appears only when the summary loaded with empty `existing_source_roots`.
- **F7 Edit form, clone repo:** shows the checkbox ticked and read-only, and the box disabled with the repo's `workspace_dir`. The rest of the clone edit form is unchanged.
- **F8 Edit form, in-place repo:** shows the checkbox unticked and read-only, and the box enabled with the stored `source_path`, editable with today's rules (400 `problems` on the box; 409 when a job is queued or running or a request is open, with the server message in the alert), plus the in-place warning.
- **F9 Read-only explanation:** in both edit forms, hovering the read-only checkbox shows "The source location can't be changed after the repo is added. Delete and add the repo again to switch." On the edit forms this read-only tooltip is always shown, whether or not `EXISTING_SOURCE_ROOTS` is configured; the no-roots tooltip (F6) appears only on the create form.
- **F10 Docs:** README "Add a repo" step and the `WORKSPACE_ROOT/<id>` bullet of the "Repos (stored in SQLite)" section describe "Use default workspace" instead of the old checkbox.

### Non-functional
- Security: `workspace_root` is exposed only on the admin API (Basic auth), like `existing_source_roots`; no secret is added to any response. No server-side validation rule is relaxed: the `EXISTING_SOURCE_ROOTS` allowlist, overlap, symlink and `WORKSPACE_ROOT` checks from existing-source-folder stay as they are.
- Compatibility: no DB migration and no change to `POST`/`PATCH /admin/api/repos` payloads; API callers and stored repos are unaffected.
- Usability: the default path the form shows for a new repo equals the `workspace_dir` the server reports after creation.

## Acceptance criteria
- [x] AC1: Given any server, when an admin calls `GET /admin/api/summary`, then the response contains `workspace_root` equal to the absolute `WORKSPACE_ROOT`.
- [x] AC2: Given the create form opens on a server with `EXISTING_SOURCE_ROOTS` set, then "Use default workspace" is ticked and enabled, the "Source folder on the server" box is disabled and shows `<workspace_root>/<id>` (literal `<id>` while the id is empty, the typed id once entered; the preview uses the id after trimming, invalid characters are shown as typed and the "Repo id" field shows its own validation error), the clone fields are shown, and the old "Use an existing source folder on the server" checkbox no longer exists.
- [x] AC3: Given the box ticked, when the admin saves a valid clone repo, then the request body has no `sourcePath`, the repo is created in clone mode, and its repo page shows a workspace path equal to the path the form displayed.
- [x] AC4: Given roots are configured, when the admin unticks the checkbox, then the box is enabled, empty and required with the "Allowed roots" hint, the URL/branch/token/ssh-key fields are hidden and the in-place warning is shown; re-ticking restores the disabled default path and the clone fields and drops the typed path.
- [x] AC5: Given the box unticked with a valid folder inside a root, when the admin saves, then the request body is `{id, sourcePath, ...metadata}` without `url`, `defaultBranch`, `token` or `sshKeyPath`, and the repo page shows "In-place: `<path>`".
- [x] AC6: Given the box unticked, when the path is relative, then the form shows "The path must be an absolute path (start with /)" without calling the API; when the server rejects the path (400), its `problems` are shown on the box.
- [x] AC7: Given `EXISTING_SOURCE_ROOTS` is unset, when the create form opens, then the checkbox is ticked and disabled with the tooltip "Set EXISTING_SOURCE_ROOTS on the server to use another folder", and a clone repo can still be added.
- [x] AC8: Given a clone repo, when the admin opens its edit form (whether or not roots are configured), then the checkbox is ticked and read-only, the box is disabled and shows the repo's `workspace_dir`, the read-only tooltip (F9) is shown on hover, and saving other fields works as before.
- [x] AC9: Given an in-place repo, when the admin opens its edit form, then the checkbox is unticked and read-only, the box shows `source_path` and is editable; saving a new valid path stores it, a 400 shows `problems` on the box, and a 409 (job queued or running, or an open request) shows the server message in the alert.
- [x] AC10: README describes the "Use default workspace" option and no longer mentions "Use an existing source folder on the server".

## E2E scenarios
- **E2E-1** (AC2, AC3): As an admin on a server with roots configured, I want to open "Add repo", type an id and save a clone repo with "Use default workspace" ticked, so that the disabled box showed `<WORKSPACE_ROOT>/<id>` with the hint "The repo is cloned here; the folder is reset and cleaned before every job.", and the new repo page shows that same workspace path.
- **E2E-2** (AC4, AC5): As an admin, I want to untick "Use default workspace", type a prepared folder inside the root and save, so that the URL/token fields disappeared while unticked and the repo page shows "In-place: `<path>`".
- **E2E-3** (AC4): As an admin, I want to untick, type a path and tick again, so that the box is disabled with the default path again, the clone fields are back, and unticking once more shows an empty box.
- **E2E-4** (AC6): As an admin, I want to untick and enter a relative path, then a path outside the allowed roots, so that I see the client-side "absolute path" error and then the server's problem on the box, and no repo is added.
- **E2E-5** (AC7): As an admin on a server without `EXISTING_SOURCE_ROOTS`, I want to open "Add repo", so that "Use default workspace" is ticked and disabled with the tooltip, and I can still add a clone repo.
- **E2E-6** (AC8): As an admin, I want to edit a clone repo and hover the read-only checkbox, so that the checkbox is ticked and read-only with the explanation tooltip, the box shows its workspace folder, and I can save a new description.
- **E2E-7** (AC9): As an admin, I want to edit an in-place repo, hover the read-only checkbox and change its folder path, so that the checkbox stays unticked and read-only with the explanation tooltip, and the new path shows on the repo page.
- **E2E-8** (AC9): As an admin, I want to change an in-place repo's path to one outside the allowed roots, so that the server's problem is shown on the box and the stored path is unchanged.

E2E setup: dashboard flows are automated in `test/e2e-in-place-dashboard.test.js` (headless Chrome over the DevTools protocol, the harness used by [existing-source-folder](existing-source-folder.md) task 007), against a service instance with `EXISTING_SOURCE_ROOTS=$E2E_SOURCE_ROOT` and one without roots (E2E-5).
- Both instances start with `ALLOW_LOCAL_REPOS=true` (added to the `env` built in `startService`), so clone repos can be added without network access or a token.
- Clone repos use a local bare repo created with `createGitFixture()` from `test-support/gitFixture.js` as their Git URL (URL kind "Clone from a local path"). The bare repo lives under the test's temp dir, outside every `EXISTING_SOURCE_ROOTS` root and outside `WORKSPACE_ROOT`.
- E2E-1 and E2E-5 add the clone repo through the form (that is what they test). The clone repo used by E2E-6 is created in test setup through `POST /admin/api/repos` with `{id, url: <bare repo path>, defaultBranch: 'main'}`.
- The existing scenarios in that file use the old label and must be moved to the new label and the inverted checkbox state, with assertions of the same strength (CLAUDE.md §4: never weaken a test). The exact list is in task [001](../tasks/default-workspace-option/001-create-form-default-workspace.md) (create form) and task [002](../tasks/default-workspace-option/002-edit-form-read-only-mode.md) (edit form).
- Knobs: [E2E harness and knobs](../architecture/in-place-projects-and-orchestrator.md#e2e-harness-and-knobs).

## Out of scope
- Any backend behaviour change of clone or in-place projects (sync, wipe, guards, validation): unchanged from [existing-source-folder](existing-source-folder.md).
- Custom paths without `EXISTING_SOURCE_ROOTS` (user decision 2, 2026-12-10).
- Cloning into a custom folder (a custom path always means "run in place", user decision 1).
- Switching an existing repo between modes (user decision 3; delete and add again).
- Renaming the "In-place: `<path>`" label on the repo page and card, or the `local` URL kind label "Clone from a local path".
- `src/cli.js import` support for in-place projects.

## UI / UX notes
- `web/src/components/RepoForm.tsx`: `CreateForm`, `EditForm`, `InPlaceEditForm`. Form field `inPlace` is replaced by `useDefaultWorkspace` (inverse); the box is one visual slot: a disabled display `Input` (not a form field, so it is never submitted) when ticked, the `sourcePath` `Form.Item` when unticked. The checkbox and box are one shared component, `SourceLocation`, built in task 001 and reused by both edit forms in task 002, so the three forms cannot drift.
- Constants: `DEFAULT_WS_LABEL = 'Use default workspace'`, box label "Source folder on the server", tooltip (no roots) "Set EXISTING_SOURCE_ROOTS on the server to use another folder", read-only tooltip (F9). The exported `IN_PLACE_TOOLTIP` changes text; nothing in `web/src` or `test/` imports it. The path box label changes from "Folder path on the server" to "Source folder on the server". The old label text is hardcoded in two E2E files, `test/e2e-in-place-dashboard.test.js` (lines 40-42: label, tooltip and path label) and `test/e2e-project-metadata-fields.test.js` (line 459, create-form scenario). Both must move to the new label and the inverted state with equal assertion strength (see task 001). The ticked display `Input` has no `id="sourcePath"`, so E2E tests can wait for the editable `#sourcePath:not([disabled])` after unticking.
- `web/src/lib/repoRules.ts`: pure helper `defaultWorkspacePath(root: string | null | undefined, id: string): string` (no double slash; `WORKSPACE_ROOT` placeholder when root is unknown; `<id>` when id is empty), unit-tested in `test/repoRules.test.js`.
- `web/src/lib/repoRules.ts`: pure helper `inPlacePatch(repo, values)` that builds the in-place edit patch (`sourcePath` only when the trimmed path differs from the stored one, plus `metaChanges`), moved out of `InPlaceEditForm.submit` so it can be unit-tested (task 002).
- The in-place warning `Alert` text is unchanged.

## API / data changes
- `GET /admin/api/summary` adds `workspace_root: string`; `web/src/api/types.ts` `Summary.workspace_root: string`.
- No DB migration; no change to repo create/update payloads or job APIs.

## Open questions
- Q1: Should the disabled box show `WORKSPACE_ROOT` itself or the actual clone folder `WORKSPACE_ROOT/<id>`? **Recommended default:** `<WORKSPACE_ROOT>/<id>`, live as the id is typed, because that is the real folder. **Answer (user, 2026-12-10):** `<WORKSPACE_ROOT>/<id>`.
- Q2: When the admin unticks, should the box start empty or keep the default path for editing? **Recommended default:** empty with a placeholder under the first root; a path inside `WORKSPACE_ROOT` is always rejected by the server, so prefilling it would only produce an error. **Answer (user, 2026-12-10):** empty.
- Q3: When `EXISTING_SOURCE_ROOTS` is unset, should the checkbox be hidden or shown disabled? **Recommended default:** shown ticked and disabled with a tooltip, so admins learn the option exists (same pattern as today). **Answer (user, 2026-12-10):** disabled with tooltip.
- Q4: Should the repo page and card rename "In-place: `<path>`" to match the new wording (e.g. "Custom folder")? **Recommended default:** no, keep it in this feature; a later polish task can rename it. **Answer (user, 2026-12-10):** unchanged (out of scope).
- Decided (user, 2026-12-10), not open: (1) unticked means run in place, same as today's existing source folder; (2) the `EXISTING_SOURCE_ROOTS` allowlist stays and the custom path option is unavailable without it; (3) the mode is fixed after create (checkbox read-only on edit, custom path editable).

## Completion checklist
- [x] [developer] All tasks in [docs/tasks/default-workspace-option/](../tasks/default-workspace-option/) are `Done` — 001 and 002 `Done` · 2026-12-10
- [x] [developer] Every acceptance criterion (AC1–AC10) is met and ticked — covered by the ticked criteria of tasks 001 (AC1–AC7, AC10) and 002 (AC8, AC9); `npm test` 606/606; AC10 re-checked (README diff in task 001, grep for the old labels returns nothing) · 2026-12-10
- [x] [tester] All E2E scenarios (E2E-1 to E2E-8) pass in a real browser against the running service, and the updated existing E2E scenarios still pass: the existing-source-folder dashboard scenarios in `test/e2e-in-place-dashboard.test.js` and the create-form scenario in `test/e2e-project-metadata-fields.test.js` — in-place dashboard suite 16/16 (E2E-1 to E2E-8 and the existing scenarios; task 002) and project-metadata suite 6/6, incl. the create-form scenario (`E2E=1 node --test test/e2e-project-metadata-fields.test.js`) · 2026-12-10
- [x] [developer] Open questions resolved; adopted defaults recorded as `Assumption:` — Q1–Q4 each have a recorded user answer, so no default was adopted as an assumption · `## Open questions` · 2026-12-10
- [x] [developer] `progress.md`, README and `docs/architecture/` are up to date; the Done [existing-source-folder](existing-source-folder.md) records are unchanged apart from the forward pointer to this feature — `progress.md` and README checked; `docs/architecture/` does not describe the form or the summary fields, so no change; existing-source-folder only carries the pointer · 2026-12-10
