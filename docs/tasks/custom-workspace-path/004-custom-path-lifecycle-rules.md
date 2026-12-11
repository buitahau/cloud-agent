# 004. Delete, URL change and path change for custom-path repos

- **Feature:** [custom-workspace-path](../../features/custom-workspace-path.md)
- **Status:** Done
- **Assignee:** unassigned
- **Depends on:** 001, 002
- **Branch / PR:** `feat/custom-path-lifecycle`

## Description
Make the repo lifecycle safe for custom folders: deleting a repo never deletes its folder, a URL change to a different remote cannot leave a clone of the old remote in place (it would fail every job), and the admin can move the repo to another custom folder while it is idle. Mode switches (default ↔ custom ↔ in-place) stay refused.

## Acceptance criteria
- [x] AC1: Given a custom-path repo with no queued or running job and no open request, when an admin deletes it, then the row and token are removed, the folder and all its files still exist, and the audit row says `workspace: 'kept (custom path)'`; the existing 409 rules for delete are unchanged.
- [x] AC2: Given a custom-path repo whose folder is neither missing nor empty (a clone, or any other files), when an admin patches `url` to a different remote (`normalizeRemote`) without `workspacePath`, then 400 `url points to a different remote and the folder <path> is not a clone of it; the folder is not deleted: run git remote set-url origin <new url> in the folder, or set a new workspacePath in the same edit` (the message never contains "empty" or "delete" as advice and never contains credentials) and nothing is stored; given the folder is missing or empty, or already holds a clone of the new URL (`inspectFolder` against the new URL → `same-remote`, e.g. after `git remote set-url origin <new url>`), the same patch succeeds; any other refusing state of `inspectFolder` against the new URL (e.g. `origin-credentials`, `git-error`) returns its task 002 problem.
- [x] AC3: Given a same-remote URL change (e.g. adding `.git`), or a different-remote change with a valid new `workspacePath` in the same patch, then the update succeeds, the token rules of today's URL change apply, and no folder is deleted (`details.workspace` is never `wiped` for custom-path repos).
- [x] AC4: Given a custom-path repo with no queued or running job and no open request, when an admin patches `workspacePath` to a new folder, then the path is validated with the rules of tasks 001 and 002 against the (possibly new) URL, stored, audited as `workspacePath {from, to}`, the entry is rebuilt, and the old folder is untouched; an unchanged path is a no-op.
- [x] AC5: Given a queued or running job or an open input request, when an admin patches `workspacePath`, then 409 with the reason; given `workspacePath` on a default-workspace or in-place repo, `workspacePath: null` on a custom-path repo, or `sourcePath` on a custom-path repo, then 400 `mode cannot be changed; delete and recreate the project`.

## Implementation notes
- `src/repoRegistry.js`: add `workspacePath` to `UPDATE_FIELDS`; in `update()`, branch on `cur.workspacePath != null` before the clone path: reuse the clone-update code but (a) never set `wipeWorkspace`, (b) refuse a different-remote URL change unless the folder is missing/empty, the admin handler reported the folder as `same-remote` for the new URL (passed in as an option, e.g. `{ folderMatchesNewUrl: true }`), or `workspacePath` changes, (c) on a path change run the idle/open-request checks of `updateInPlace` and `assertNoOverlap(next, id)`. `remove()`: `wipe` only when neither `sourcePath` nor `workspacePath` is set; audit `kept (custom path)`.
- `src/admin.js` PATCH handler: when `workspacePath` is in the patch, run the async `inspectFolder` (task 002) on the new path with the effective URL; when only `url` changes on a custom-path repo, run `inspectFolder` on the stored path with the new URL. Both run before the synchronous `registry.update`; the result is passed in, so the registry does no async git work. `missing`/`empty` are re-checked synchronously in the registry (`fs.readdirSync`), so a folder filled between the check and the update is still refused unless it was `same-remote`.
- `swap()` already drops cached git info when `workspaceDir` changes.
- `web/src/api/types.ts`: `RepoPatch.workspacePath?: string`.
- Edge: a URL change and a path change in one patch where the new folder holds a clone of the new remote: accepted (adopted).

## Unit tests
- `test/repoRegistry.test.js`: delete keeps folder, audit text, `wipe` not called (spy) (AC1); different-remote URL change refused with a folder holding a clone and with a non-empty non-git folder (e.g. only `notes.txt`), accepted with an empty/missing folder and with `folderMatchesNewUrl`; the refusal message equals the AC2 text, contains `git remote set-url origin` and does not match `/empty|delete the/i` (AC2); same-remote change and combined URL + path change, no wipe (AC3); path change stores, audits, rebuilds the entry (new `workspaceDir`), old folder untouched, no-op when unchanged (AC4); 409 for queued, running, open request; 400 for each mode switch (AC5).
- Admin route test: PATCH `workspacePath` to a clone of a different remote → 400 from `inspectFolder` (AC4); PATCH `url` to bare repo B on a repo whose folder is a clone of A → 400, then `git remote set-url origin <B>` in the folder and the same PATCH → 200, folder untouched (AC2).

## E2E scenarios
- **E2E-1** (AC1): As an admin, I want to delete a custom-path repo through the API, so that it no longer lists and its folder and files are still on disk.
- **E2E-2** (AC2): As an admin, I want to change a custom-path repo's URL to another bare repo, so that I get 400 whose message names both fixes (`git remote set-url origin <new url>` or a new `workspacePath`) and `GET` still shows the old URL; after I run `git remote set-url origin <new url>` in the folder and save the same change again, it is accepted, `GET` shows the new URL, and the folder's files are unchanged.
- **E2E-3** (AC4): As an admin, I want to patch `workspacePath` of an idle custom-path repo to a new empty folder and run a job, so that the job clones into the new folder and the old folder is unchanged.

## Completion checklist
- [x] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria` — AC1–AC5 covered by passing tests · `npm test` · 2026-12-11
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 695/695 passed ("004" tests in `test/repoRegistry.test.js`, `test/server.test.js`) · `npm test` · 2026-12-11
- [x] [developer] Lint (N/A, none configured), type-check (`npm run test:web`) and build (`npm run build`) pass — both exit 0 · `npm run test:web`, `npm run build` · 2026-12-11
- [x] [developer] A test proves `fs.rmSync`/`wipe` is never called on a custom folder by delete or update — `fs.rmSync` spy and no `wipe()` refusal log in the "004 AC1–AC5" tests of `test/repoRegistry.test.js` · `npm test` · 2026-12-11
- [x] [tester] Every E2E scenario automated in `test/e2e.test.js` ("custom workspace path" block) and passing against the real service (API-level; dashboard flows are in tasks 005 and 006) — 3/3 passed (+2 gap tests, 5/5 cases) · `E2E=1 node --test --test-name-pattern="custom workspace path lifecycle" test/e2e.test.js` · 2026-12-11
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
