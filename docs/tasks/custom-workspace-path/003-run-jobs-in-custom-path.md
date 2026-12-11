# 003. Run jobs in a custom workspace path

- **Feature:** [custom-workspace-path](../../features/custom-workspace-path.md)
- **Status:** Todo
- **Assignee:** unassigned
- **Depends on:** 001, 002
- **Branch / PR:** not started (suggested `feat/custom-path-jobs`)

## Description
Make jobs of a custom-path repo work "as usual" in its folder: clone into it when missing or empty, otherwise fetch, checkout, reset and clean there, then run claude in it. Because these commands are destructive and the folder is outside `WORKSPACE_ROOT`, a guard re-checks the folder before the first git command of every sync and before a resume job starts claude. A failed clone must never remove a folder the admin created, and job errors must never tell the admin to delete their own clone. The startup re-check of stored custom paths is task 007. See [custom-workspace-sync-flow](../../diagram/custom-workspace-sync-flow.md).

## Acceptance criteria
- [ ] AC1: Given a custom-path repo whose folder is missing (parent exists) or empty, when a job runs, then `git clone --no-checkout` targets the folder, the normal fetch/checkout/reset/clean/rev-parse sequence follows, claude runs with `cwd` equal to the folder, `job.commit` equals the short HEAD of `origin/<branch>`, and `WORKSPACE_ROOT/<id>` is not created.
- [ ] AC2: Given the folder holds a clone of the same remote, when a job runs with or without `branch`, then no clone runs, the sync runs in that folder on the requested branch (default branch when absent), and the repo status shows `cloned: true`.
- [ ] AC3: Given, at the start of a new or resume job (ADR-0002), the folder's normalized path no longer equals the stored path (a symlink was swapped in for it or an ancestor), or it now breaks a rule of task 001 AC3 (including writability), then the job fails in `pulling` with `git validate failed: <reason>`, no git command runs (argv-asserting test) and claude is not started; given the guard passes on a resume job, then no git command runs and claude resumes with `cwd` equal to the folder.
- [ ] AC4: Given at job time the folder's `origin` contains credentials (task 002 AC7 rule), then the job fails in `pulling` with `workspace origin contains credentials; remove them with: git remote set-url origin <origin without userinfo>`; given the folder holds a clone whose `origin` differs from the repo URL, then it fails with `workspace is a clone of <redacted origin>, not <repo url>; use that URL as the repo URL, or change the folder's origin with: git remote set-url origin <repo url>`; given a non-empty non-git folder, then it fails with `workspace folder is not empty and is not a clone of this repo`; in all three cases no `fetch`, `checkout`, `reset` or `clean` runs, no message contains the credentials, and no message says "delete". The origin is read with `git config --get-all remote.origin.url` (via `readFolderOrigin`) and checked with the same functions as task 002 (`hasUrlCredentials`, `sameRemote`; argv assertion: no `remote get-url` for custom folders). Default-workspace repos keep today's messages and command.
- [ ] AC5: Given the clone into a folder that existed (empty) before the sync fails, then the folder still exists and is empty; given the folder did not exist, then the folder is removed as today and any intermediate parent folders created by `mkdirSync(parent, {recursive: true})` are left in place; `wipe()` called with a custom folder deletes nothing and logs a refusal.

## Implementation notes
- `src/gitSync.js` `createGitSync`: add options `guard: () => void` (called first in `sync()`, before token read and any git command; throws `GitSyncError('validate', …)`) and `customPath: boolean`. When `customPath`, the step-1 origin check uses `readFolderOrigin` (check every value in `urls` for credentials, compare `origin`, pass `urls.length` to the message builders), `hasUrlCredentials` and `sameRemote` from task 002 instead of `remote get-url origin`, and the three refusal messages are the AC4 texts (built with the task 002 message builders; origin redacted). Change the clone-failure cleanup: remember whether `workspaceDir` existed before `mkdir`/clone; if it did, delete only its children (`fs.readdirSync` + `rmSync` per entry, after re-checking the guard), else `rmSync` the folder as today. Intermediate parents are not tracked or removed.
- `src/repoRegistry.js` `buildEntry`: for rows with `workspacePath`, pass `workspaceDir = workspacePath`, `customPath: true`, and a `guard` that re-runs `validateWorkspacePath` (task 001, `checkFs: true`) and compares the normalized path with the stored value. Expose `entry.gitSync.checkWorkspace()` (same guard) for resume jobs.
- `src/worker.js` `processJob`: for resume jobs call `gitSync.checkWorkspace?.()` (in-place keeps `checkFolder()`), inside the existing try so a failure fails the job in `pulling`.
- `cloned` in `status()` already reads `<workspaceDir>/.git`; no change beyond confirming with a test.
- `wipe()` is not changed; add a test that it refuses a custom folder.
- Docs: update `docs/architecture/ARCHITECTURE.md` (workspaces section) and `docs/architecture/in-place-projects-and-orchestrator.md` (component table and decisions: destructive git outside `WORKSPACE_ROOT` only in a guarded custom path); keep the diagram [custom-workspace-sync-flow](../../diagram/custom-workspace-sync-flow.md) in sync with the code.

## Unit tests
- `test/gitSync.test.js`: clone into missing and into empty folder with a local bare repo (AC1); reuse of an existing same-remote clone, no `clone` in argv (AC2); guard throwing → no `run()` call at all (AC3); origin with credentials, other-remote (including `file://` versus plain path) and non-git folders with `customPath` → AC4 messages, no "delete" and no credentials in them, no fetch/checkout/reset/clean and no `remote get-url` in argv, `config --get-all remote.origin.url` present; same folders without `customPath` keep today's messages (AC4); an origin with `user:secret@` is redacted in the message (AC4); clone failure keeps a pre-existing empty folder, removes a created one, leaves a created intermediate parent in place (AC5).
- `test/repoRegistry.test.js`: guard detects a symlink swapped in for the folder and for an ancestor, a path that became protected, and a folder that became non-writable (AC3); `wipe()` refuses a custom folder (AC5); `status().cloned` true after a sync (AC2).
- `test/worker.test.js`: a custom-path job runs claude with the folder as `cwd` (fake claude) (AC1); resume job calls the guard, runs no git, runs claude in the folder; fails cleanly without starting claude when the guard throws (AC3).

## E2E scenarios
- **E2E-1** (AC1): As an API caller, I want to run a prompt that writes a file on a custom-path repo whose folder does not exist yet, so that the job succeeds, the folder now holds the clone and the written file, `commit` equals the bare repo's `main` head, and `WORKSPACE_ROOT/<id>` does not exist.
- **E2E-2** (AC2): As an API caller, I want to run a prompt with `branch: "dev"` on a repo pointing at a clone I made by hand, so that the job succeeds, `commit` equals the `dev` head, and a marker I set in that clone's `.git/config` is still there.
- **E2E-3** (AC3): As an API caller, I want to start a job after replacing the custom folder with a symlink to another folder, so that the job fails in `pulling` with a `git validate failed` error and the symlink target is unchanged.
- **E2E-4** (AC4): As an API caller, I want to run a job after re-pointing the custom folder's `origin` to another bare repo, so that the job fails in `pulling` with the "use that URL as the repo URL, or change the folder's origin with: git remote set-url origin <repo url>" error and the folder's files and HEAD are unchanged.
- **E2E-5** (AC4): As an API caller, I want to run a job after setting the custom folder's origin to `https://x-access-token:secret123@example.invalid/org/repo`, so that the job fails in `pulling` with the "origin contains credentials" error, `secret123` does not appear in the job record or its events, and no fetch was attempted.

## Completion checklist
- [ ] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria`
- [ ] [developer] Unit tests written for every AC and passing (`npm test`)
- [ ] [developer] Lint (N/A, none configured), type-check (`npm run test:web`) and build (`npm run build`) pass
- [ ] [developer] Argv-asserting tests prove no destructive git command runs before the guard and in a refused folder, and that create time (task 002) and job time read and check `origin` with the same command and functions
- [ ] [developer] `docs/architecture/ARCHITECTURE.md`, `docs/architecture/in-place-projects-and-orchestrator.md` and `docs/diagram/custom-workspace-sync-flow.md` match the implemented flow
- [ ] [tester] Every E2E scenario automated in `test/e2e.test.js` (real claude CLI, "custom workspace path" block) and passing against the real service (API-level; no browser flow in this task)
- [ ] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments
