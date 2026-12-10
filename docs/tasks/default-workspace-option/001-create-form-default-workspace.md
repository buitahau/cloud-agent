# 001. Create form: "Use default workspace" checkbox and source folder box

- **Feature:** [default-workspace-option](../../features/default-workspace-option.md)
- **Status:** Todo
- **Assignee:** developer
- **Depends on:** none (builds on the Done [existing-source-folder](../../features/existing-source-folder.md) task 007)
- **Branch / PR:** `feat/default-workspace-option`

## Description
Replace the create form's "Use an existing source folder on the server" checkbox with an inverted "Use default workspace" checkbox (ticked by default) plus an always-visible "Source folder on the server" box. Ticked: the box is disabled and shows `<WORKSPACE_ROOT>/<id>` and the clone fields are shown. Unticked: the box is the editable in-place path. Expose `workspace_root` in the admin summary so the form can show it. Build the checkbox and box as a shared `SourceLocation` component (reused by task 002). Update the README and move the two existing E2E suites that use the old label (`test/e2e-in-place-dashboard.test.js`, `test/e2e-project-metadata-fields.test.js`) to the new label. Covers feature AC1–AC7 and AC10; the request bodies sent for both modes are unchanged.

## Acceptance criteria
- [ ] AC1 (feature AC1): `GET /admin/api/summary` returns `workspace_root` equal to `config.workspaceRoot`; `Summary` in `web/src/api/types.ts` has `workspace_root: string`.
- [ ] AC2 (feature AC2, AC3): On open, "Use default workspace" is ticked; the "Source folder on the server" box is disabled and shows `defaultWorkspacePath(workspace_root, id)` (literal `<id>` while the id is empty; the id is trimmed, invalid characters are shown as typed and the "Repo id" field shows its own validation error), with the hint "The repo is cloned here; the folder is reset and cleaned before every job."; the clone fields are shown; saving sends today's clone body with no `sourcePath`. The old label no longer appears anywhere in `web/src`.
- [ ] AC3 (feature AC4): Unticking (roots configured) enables the box, empty and required, focused, with placeholder `<first root>/my-project` and hint "Allowed roots: …", hides URL/branch/token/ssh-key fields and shows the in-place warning; re-ticking restores the disabled default path and the clone fields and drops the typed path.
- [ ] AC4 (feature AC5, AC6): Unticked save sends `{id, sourcePath, ...metadata}` only; a relative path shows "The path must be an absolute path (start with /)" without an API call; a server 400 shows its `problems` on the box; other errors stay in the general alert.
- [ ] AC5 (feature AC7): With `existing_source_roots` empty, the checkbox is ticked and disabled with the tooltip "Set EXISTING_SOURCE_ROOTS on the server to use another folder"; while the summary is loading or failed, it is ticked and disabled with no tooltip (the no-roots tooltip shows only when the summary loaded with empty roots) and the box falls back to `WORKSPACE_ROOT/<id>`; a clone repo can still be added in all three states.
- [ ] AC6 (feature AC10): README section "5. Add a repo" describes "Use default workspace" (untick it and enter a folder under `EXISTING_SOURCE_ROOTS`); in section "Repos (stored in SQLite)", the bullet "Each repo is cloned to `WORKSPACE_ROOT/<id>`…" gains one sentence: in the dashboard this is the "Use default workspace" option, and unticking it lets the admin enter a folder under `EXISTING_SOURCE_ROOTS` instead (an in-place project); no mention of "Use an existing source folder on the server" or "Folder path on the server" is left in README, `web/src` or `test/`.

## Implementation notes
- Server: `src/admin.js` summary handler, add `workspace_root: config.workspaceRoot` next to `existing_source_roots`. Use `config.workspaceRoot` (resolved absolute), not its realpath, so it matches `status().workspace_dir` (`path.join(opts.workspaceRoot, id)` in `src/repoRegistry.js`).
- `web/src/lib/repoRules.ts`: add `defaultWorkspacePath(root, id)`: `root ?? 'WORKSPACE_ROOT'`, strip one trailing `/`, then `/${id.trim() || '<id>'}`. Pure, so it can be tested from Node like the other rules.
- `web/src/components/RepoForm.tsx`: build the checkbox and box as one component, `SourceLocation({ useDefault, readOnly, defaultPath, roots, serverError, disabledReason })`, and use it in `CreateForm` (task 002 reuses it unchanged in both edit forms; build it here so 002 does not rewrite create-form code). `disabledReason` is the tooltip text shown on the disabled checkbox (wrap the disabled `Checkbox` in a `<span>` so the `Tooltip` fires).
- `CreateForm`: rename the form field `inPlace` to `useDefaultWorkspace` with `initialValues.useDefaultWorkspace = true`; derive `inPlace = !useDefaultWorkspace`. Ticked: render a plain disabled `<Input className="mono" value={defaultWorkspacePath(...)} />` inside a `Form.Item` without `name` (so it is never submitted and not validated). The ticked display `Input` must not have `id="sourcePath"` (only the editable field does), so tests can tell them apart. Unticked: the existing `SourcePathField` (keep `pathRules`, `isPathError`, `problemsOf`). Keep the checkbox + box directly under "Repo id". Update `IN_PLACE_TOOLTIP` text and show it only when the summary loaded successfully with empty `existing_source_roots` (today's `summary.isLoading || roots.length ? undefined : IN_PLACE_TOOLTIP` would show it on a failed summary; also check `summary.isError`), rename the label constant to `DEFAULT_WS_LABEL`, and rename the path box label from "Folder path on the server" to "Source folder on the server"; keep `InPlaceWarning` text unchanged.
- Focus on untick: `autoFocus` on the path `Input` when it mounts after a user untick (not on initial render).
- Edge: id typed with uppercase or invalid chars still renders in the preview as typed (after trimming); the id field's own validation reports the error (AC2).
- `InPlaceEditForm` today shares the label constant. So the old label disappears in this task without leaving a wrong state, make the minimal change there: rename its field to `useDefaultWorkspace` with initial value `false` (unticked, still disabled). Task 002 replaces it with `SourceLocation` and adds the read-only tooltip. Leave `EditForm` (clone) to task 002.
- E2E harness setup (tester): in `test/e2e-in-place-dashboard.test.js` `startService`, add `ALLOW_LOCAL_REPOS: 'true'` to `env` for both instances. Clone repos use a local bare repo from `createGitFixture()` (`test-support/gitFixture.js`) as the Git URL ("Clone from a local path"), placed under the test temp dir, outside the roots and `WORKSPACE_ROOT`. E2E-1 and E2E-5 add the clone repo through the form.
- Exact migration of the existing scenarios in `test/e2e-in-place-dashboard.test.js` (tester; same assertion strength, nothing deleted):
  - Line 40: replace `IN_PLACE_LABEL = 'Use an existing source folder on the server'` with `'Use default workspace'`.
  - Line 41: replace the `IN_PLACE_TOOLTIP` copy with `'Set EXISTING_SOURCE_ROOTS on the server to use another folder'`.
  - Line 42: replace `PATH_LABEL = 'Folder path on the server'` with `'Source folder on the server'`.
  - Existing E2E-1, E2E-2 and the "AC3 (gap)" scenario (lines 307-308, 338-339, 352-353): `clickCheckbox(page, IN_PLACE_LABEL)` now unticks (the checkbox starts ticked); add `assert.equal((await checkboxState(page, IN_PLACE_LABEL)).checked, false)` after the click so the inverted state is checked, not assumed. Replace the `until(() => hasLabel(page, PATH_LABEL))` wait after the untick with a wait for the editable field, e.g. `` until(() => page.eval(`!!document.querySelector('#sourcePath:not([disabled])')`), { what: 'editable path field' }) ``: the box label is now always visible, so the label wait alone no longer proves the editable field is mounted.
  - Existing E2E-3 (no roots, around line 372): change `assert.equal(state.checked, false)` to `assert.equal(state.checked, true)`; keep the `disabled === true` wait and the tooltip assertion (now with the new text).
  - Existing E2E-5 (edit, line 428): change `{ checked: true, disabled: true }` to `{ checked: false, disabled: true }` (see the `InPlaceEditForm` bullet above); keep every other assertion.
- Exact migration in `test/e2e-project-metadata-fields.test.js`, scenario "E2E-1 (create form) / AC4" (tester; same assertion strength):
  - Line 459: find the checkbox by `'Use default workspace'` instead of `'Use an existing source folder on the server'`; the click now unticks it.
  - Line 460: keep the "must exist" assertion, with the message changed to `'the "Use default workspace" checkbox must exist'`; then assert that the checkbox's input has `checked === false`.
  - Line 461: replace `until(() => exists(page, '#sourcePath'))` with a wait for `#sourcePath:not([disabled])` before typing (same reason as above).

- Sizing: if this grows past one day, split out AC1 (summary `workspace_root`) and the `defaultWorkspacePath` helper with its unit tests as a preparatory task; the UI and E2E work stay together so the label switch is atomic.

## Unit tests
- `test/server.test.js` (admin summary test): `sum.workspace_root` equals the configured absolute workspace root (AC1).
- `test/repoRules.test.js`: `defaultWorkspacePath` with root + id, root with a trailing slash, empty/whitespace id → `<id>`, unknown root → `WORKSPACE_ROOT/…`; and, for a created clone repo in a registry test or by computing `path.join(root, id)`, the helper output equals `workspace_dir` (AC2).
- `test/repoRules.test.js`: `defaultWorkspacePath` with a padded id (`'  web  '` → `<root>/web`) and an id with invalid characters (`'My_Repo'` → `<root>/My_Repo`) (AC2 edge).
- `npm run test:web` (tsc) covers the form and `SourceLocation` typing (AC2–AC5); the browser behaviour (ticked state, untick/re-tick, no-roots tooltip) is covered by E2E-1 to E2E-5.
- AC6 is docs only: checked by `grep -rn "Use an existing source folder\|Folder path on the server" README.md web/src test` returning nothing.

## E2E scenarios
- **E2E-1** (AC2): As an admin on a server with roots configured, I want to open "Add repo", type an id and save a clone repo with "Use default workspace" ticked, so that the disabled box showed `<WORKSPACE_ROOT>/<id>` with the hint "The repo is cloned here; the folder is reset and cleaned before every job.", and the new repo page shows that same workspace path.
- **E2E-2** (AC3, AC4): As an admin, I want to untick "Use default workspace", type a prepared folder inside the root and save, so that the URL/token fields disappeared while unticked and the repo page shows "In-place: `<path>`".
- **E2E-3** (AC3): As an admin, I want to untick, type a path and tick again, so that the box is disabled with the default path again, the clone fields are back, and unticking once more shows an empty box.
- **E2E-4** (AC4): As an admin, I want to untick and enter a relative path, then a path outside the allowed roots, so that I see the client-side "absolute path" error and then the server's problem on the box, and no repo is added.
- **E2E-5** (AC5): As an admin on a server without `EXISTING_SOURCE_ROOTS`, I want to open "Add repo", so that "Use default workspace" is ticked and disabled with the tooltip, and I can still add a clone repo.

## Completion checklist
- [ ] [developer] Every acceptance criterion (AC1–AC6) implemented and ticked in `## Acceptance criteria`
- [ ] [developer] Unit tests written for every AC and passing (`npm test`)
- [ ] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass
- [ ] [developer] README updated (AC6) and `grep -rn "Use an existing source folder\|Folder path on the server" README.md web/src` returns nothing
- [ ] [tester] Every E2E scenario (E2E-1 to E2E-5) automated in `test/e2e-in-place-dashboard.test.js` and passing in a real browser against the running service; the existing in-place dashboard scenarios there updated to the new label and inverted state (no assertion removed or weakened) and passing; and the create-form scenario in `test/e2e-project-metadata-fields.test.js` updated the same way and passing; and `grep -rn "Use an existing source folder\|Folder path on the server" test` returns nothing
- [ ] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments
