# Use an existing source folder (in-place projects)

- **Slug:** `existing-source-folder`
- **Status:** Done
- **Ticket:** N/A (tasks are tracked under `docs/tasks/existing-source-folder/`)
- **Tasks:** [docs/tasks/existing-source-folder/](../tasks/existing-source-folder/)
- **Related ADRs / architecture:** [in-place-projects-and-orchestrator](../architecture/in-place-projects-and-orchestrator.md) (decisions, risks, backlog); [ARCHITECTURE.md](../architecture/ARCHITECTURE.md); [ADR 0001: in-place projects without table rebuild](../adr/0001-in-place-projects-without-table-rebuild.md)

## Summary
Today every project is cloned into `WORKSPACE_ROOT/<id>`, and every job runs `git checkout -f`, `git reset --hard` and `git clean -fdx` before `claude -p`. This feature adds a per-project checkbox, "Use an existing source folder on the server", plus a path field: jobs for such a project run `claude -p` directly in that folder, and the service never runs a git write or deletes a file there. It lets admins point the agent at a live working copy (for example a deploy folder) without the destructive clean-slate sync.

**Priority:** Must (MVP). Can start in parallel with the agent-resume-needs-input CLI spike.

> Follow-up (2026-12-10): the form control described here (checkbox "Use an existing source folder on the server") was redesigned as an inverted "Use default workspace" checkbox by [default-workspace-option](default-workspace-option.md). The backend behaviour and the Done records of this feature are unchanged.

> Follow-up (2026-12-11): [custom-workspace-path](custom-workspace-path.md) (In progress) lets the unticked option clone into any custom folder without `EXISTING_SOURCE_ROOTS`, and allows the normal destructive sync in that guarded folder outside `WORKSPACE_ROOT`. In-place projects of this feature are kept as a legacy mode. The Done records below are unchanged.

## User stories
- As an admin, I want to tick "Use an existing source folder on the server" and type a path when I add a project, so that jobs run in that folder instead of a fresh clone.
- As an admin, I want the service to refuse paths outside the configured roots or overlapping another project, so that a typo cannot expose credentials or let two projects edit one tree.
- As an admin, I want deleting an in-place project to leave its folder untouched, so that I never lose real source code by removing a project from the dashboard.
- As an admin, I want to see the folder's branch, HEAD and number of uncommitted changes, and a warning when a failed job left edits behind, so that I know when to check the tree by hand.
- As an API caller, I want a clear 400 when I pass a `branch` to an in-place project, so that I do not believe a branch switch happened.

## Requirements
### Functional
- **Feature switch:** env var `EXISTING_SOURCE_ROOTS`, a comma-separated list of absolute directories. Empty or unset means the feature is off (checkbox disabled with a hint; API rejects `sourcePath`).
- `loadConfig` realpaths each root; each must exist and be a directory. Each root must not be the same as, inside, or a parent of: the service dir, `dirname(DB_FILE)`, `WORKSPACE_ROOT`, `SSH_KEYS_DIR`, `$HOME` (which also covers `$HOME/.claude`). All problems are reported in the single startup error. Config gains `existingSourceRoots: string[]`.
- **Data:** a new appended migration adds `repos.source_path TEXT` (NULL = clone mode, otherwise the absolute realpath) and a partial unique index on it. In-place rows store `url = source_path`, `kind = 'local'`, `default_branch = 'main'` (unused). The `repos` table is never rebuilt (a rebuild cascades through `repo_secrets ... ON DELETE CASCADE` and deletes every stored token, because `PRAGMA foreign_keys` cannot be turned off inside the migration transaction).
- **Validation** of `sourcePath` (create and update): trimmed absolute string without control characters; `realpath` succeeds and is a directory; the realpath is strictly inside one root (not equal to it); not inside `WORKSPACE_ROOT`; the service user has write access (`W_OK`). `url`, `sshKeyPath` and `token` must be absent. The `ALLOW_LOCAL_REPOS` check does not apply to in-place rows. The registry rejects a path that equals, contains, or is contained in another project's `source_path`.
- **Startup check of stored rows:** a missing folder is a warning; a folder outside the current roots (config changed) is fatal, like the existing `ALLOW_LOCAL_REPOS` rule.
- **Sync:** in-place projects use a read-only sync object (`createNoSync`) with the same interface as `createGitSync`. On each `sync()` it re-realpaths the folder and requires it to equal the stored path, still be inside a root and be a directory (blocks a symlink swapped in after validation). If the folder is a git repo it reads branch, short HEAD and `git status --porcelain` count through the existing `buildGitEnv` hardening. Any git error (including "dubious ownership") yields `commit: null` plus a log line, never a job failure. It has no code path that checks out, resets, cleans, fetches or clones.
- The cwd passed to claude is the realpath. The worker records the porcelain count before and after each in-place job on the job, and the job is flagged "edited tree, check it" when it failed or timed out with a non-zero count after.
- `POST /:repo/run-agent` with a `branch` on an in-place project returns 400 `{"error":"branch is not supported for in-place projects"}`.
- **Wipe guard:** `wipe(dir)` refuses (logs, does nothing) unless the dir's realpath is strictly inside the realpath of `WORKSPACE_ROOT`. Applies to every mode.
- `remove()` never wipes an in-place folder; the audit row records `workspace: 'kept (external)'`.
- `update()`: the mode (clone vs in-place) is immutable after create (400). `sourcePath` may change only while the project has no queued or running job (409); the open-input-request part of this guard is added by [agent-resume-needs-input](agent-resume-needs-input.md) task 009.
- `setToken` (`PUT /admin/api/repos/:id/token`) returns 400 for in-place projects.
- `status()` adds `source_path`, `in_place: true`, and `git` (`branch`, `head`, `dirty`) from a cache with a 30 s TTL; `cloned` means "the folder is a git dir" for in-place projects. `/admin/api/summary` adds `existing_source_roots`.
- **UI:** create form checkbox; when ticked, URL, branch, token and ssh-key fields are hidden, a required path field appears with the allowed roots as hint, and a warning `Alert` reads: "Claude runs with `<permission mode>` directly on these files. Nothing is reset or cleaned. Uncommitted changes are visible to it and may be modified. Do not run `claude` by hand in this folder while a job or an open request is active; the service only resumes sessions it started." The edit form shows the checkbox read-only and the path editable. The UI labels the two local cases apart: "Clone from a local path" (existing `local` URL kind) and "Run in an existing folder".
- **Docs:** `.env.example`, a commented bind-mount example in `docker-compose.yml` (folder writable by uid 1000), README notes ("the path is a path on the server", uid, `git config --global --add safe.directory`), `docs/architecture/ARCHITECTURE.md`.

### Non-functional
- Security: no destructive git command or `rmSync` can ever target a folder outside `WORKSPACE_ROOT` (enforced in code and by argv-asserting tests).
- Data safety: the migration keeps every `repo_secrets` row (asserted by a test on a populated DB).
- Logging: never log tokens; in-place git failures are logged once per job, not per call.
- Performance (task 005): the git info cache keeps `status()` and the dashboard from running git more than once per 30 s per project.

## Acceptance criteria
- [x] AC1: Given `EXISTING_SOURCE_ROOTS` is unset, when the dashboard loads the create form, then the checkbox is disabled with a hint, and `POST /admin/api/repos` with `sourcePath` returns 400.
- [x] AC2: Given a root that does not exist, or that equals/contains/is inside the service dir, `dirname(DB_FILE)`, `WORKSPACE_ROOT`, `SSH_KEYS_DIR` or `$HOME`, when the service starts, then it exits with one error listing every bad root.
- [x] AC3: Given the DB holds repos with stored tokens, when the new migration runs, then `repos.source_path` exists, all existing rows have `source_path = NULL`, and every `repo_secrets` row is still present and decryptable.
- [x] AC4: Given a valid folder inside a root, when an admin creates a project with `sourcePath`, then the row stores the realpath, `url = realpath`, `kind = 'local'`, and the create is audited; `ALLOW_LOCAL_REPOS=false` does not block it.
- [x] AC5: Given `sourcePath` is relative, contains `..` escaping the root, is a symlink resolving outside the roots, equals a root, is a file, is inside `WORKSPACE_ROOT`, is not writable, or comes with `url`/`token`/`sshKeyPath`, then the API returns 400 with a `problems` entry naming the rule.
- [x] AC6: Given project A uses `/srv/projects/a`, when an admin creates or edits project B with `/srv/projects/a`, `/srv/projects/a/sub`, or a parent folder of A that is still inside the root (e.g. A at `/srv/projects/team/a`, B at `/srv/projects/team`), then the API returns 409 with an overlap error naming project A.
- [x] AC7: Given an in-place project, when a job runs, then claude runs with `cwd` equal to the folder's realpath and no `checkout`, `reset`, `clean`, `fetch` or `clone` is executed; `job.commit` is the short HEAD, or `null` when the folder is not a git repo or git refuses (the job does not fail for that reason).
- [x] AC8: Given the stored path was swapped for a symlink pointing elsewhere after creation, when a job starts, then the job fails in the `pulling` step with a sync error and claude is not started.
- [x] AC9: Given an in-place project, when `POST /:repo/run-agent` includes `branch`, then the response is 400 and no job is queued.
- [x] AC10: Given an in-place job ends `failed` or `timeout` with uncommitted changes, then the job shows `dirty_before`/`dirty_after` counts and an "edited tree, check it" warning in the dashboard.
- [x] AC11: Given an in-place project, when an admin deletes it, then the folder and all its files still exist and the audit row says `workspace: 'kept (external)'`.
- [x] AC12: Given any path outside the realpath of `WORKSPACE_ROOT`, when `wipe()` is called with it, then nothing is deleted and a refusal is logged.
- [x] AC13: Given an in-place project, when an admin tries to switch it to clone mode (or a clone project to in-place), then the API returns 400; when the admin changes `sourcePath` while a job is queued or running, then 409.
- [x] AC14: Given an in-place project, when an admin calls `PUT /admin/api/repos/:id/token`, then 400.
- [x] AC15: Given a stored in-place project whose folder is now outside the roots, when the service starts, then startup fails naming the project; given its folder is missing, startup logs a warning and continues.
- [x] AC16: Given an in-place project, then the repo page and repo card show "In-place: `<path>`", branch, HEAD and dirty count instead of "cloned / not cloned".

## E2E scenarios
- **E2E-1** (AC4, AC7, AC16): As an admin, I want to create a project with "Use an existing source folder" pointing at a prepared git folder and run a prompt on it, so that the job succeeds, its `commit` equals the folder's HEAD, a file the agent wrote appears in that folder, and the repo page shows "In-place: `<path>`".
- **E2E-2** (AC5, AC6): As an admin, I want to submit a path outside the allowed roots and a path overlapping an existing in-place project, so that each create is rejected with a readable error and no project is added.
- **E2E-3** (AC9): As an API caller, I want to post a run with a `branch` to an in-place project, so that I get a 400 "branch is not supported for in-place projects".
- **E2E-4** (AC11): As an admin, I want to delete an in-place project, so that it disappears from the dashboard while its folder and files remain on disk.
- **E2E-5** (AC1): As an admin on a server without `EXISTING_SOURCE_ROOTS`, I want to open the create form, so that the checkbox is disabled and explains how to enable it.
- **E2E-6** (AC10): As an admin, I want to see a timed-out in-place job that left edits, so that the job page warns "edited tree, check it" with the dirty counts.

E2E setup: API-level parts run in `test/e2e.test.js`; dashboard parts are driven by the tester agent's browser tool (Q7). Scenarios that need `EXISTING_SOURCE_ROOTS` (E2E-1 to E2E-4, E2E-6) start a second service instance with `EXISTING_SOURCE_ROOTS=$E2E_SOURCE_ROOT` and their own `DB_FILE`/`JOBS_FILE`; E2E-5 uses an instance without roots; E2E-6 also sets `JOB_TIMEOUT_SECONDS=$E2E_TIMEOUT_SECONDS` and runs `E2E_TIMEOUT_PROMPT`. Knobs: [E2E harness and knobs](../architecture/in-place-projects-and-orchestrator.md#e2e-harness-and-knobs).

## Out of scope
- `ff-only` (fetch + fast-forward) sync for in-place projects; can be added later as a column without a schema break.
- Per-project permission mode or `--allowedTools`.
- Importing in-place projects through `src/cli.js import`.
- Switching an existing project between modes (delete and recreate instead).
- Detecting a `claude` session started by hand in the same folder (backlog; see open question Q3).
- Git worktrees per job.

## UI / UX notes
- `RepoForm.tsx` create form: checkbox "Use an existing source folder on the server" above the URL field. Ticked: URL, branch, token and ssh-key fields hidden; required "Folder path on the server" input with hint "Allowed roots: `<roots>`"; warning `Alert` (text in Functional). Disabled (with tooltip "Set EXISTING_SOURCE_ROOTS on the server to enable") when the summary has no roots.
- Edit form: checkbox shown read-only; path editable; token section hidden for in-place projects.
- `lib/repoRules.ts`: `isAbsPath` client check mirroring the server.
- `RepoPage.tsx` / `RepoCard.tsx`: "In-place: `<path>`" tag, branch, HEAD, "N uncommitted changes" (or "not a git folder").
- `JobPage.tsx`: warning `Alert` "Edited tree, check it (N uncommitted changes after the job)" for failed/timeout in-place jobs with `dirty_after > 0`.

## API / data changes
- Migration (appended, next free number): `ALTER TABLE repos ADD COLUMN source_path TEXT;` and `CREATE UNIQUE INDEX repos_source_path ON repos(source_path) WHERE source_path IS NOT NULL;`
- `POST /admin/api/repos` and `PATCH /admin/api/repos/:id` accept `sourcePath`.
- `GET /admin/api/repos[/:id]` status adds `source_path`, `in_place`, `git: {branch, head, dirty}|null`.
- `GET /admin/api/summary` adds `existing_source_roots: string[]`.
- Job objects add `workspace: {in_place: true, dirty_before: number|null, dirty_after: number|null}` for in-place jobs (public and admin views).
- `POST /:repo/run-agent`: 400 for `branch` on in-place projects.
- New env var `EXISTING_SOURCE_ROOTS`.

## Open questions
- Q1: Does cloud-agent run in Docker or directly on the server? **Recommended default:** Docker; existing folders are bind-mounted read-write under one root and must be writable by uid 1000. **Answer (user, 2026-12-06):** Docker; existing folders are bind-mounted read-write and must be writable by uid 1000.
- Q2: Which parent folder(s) may hold existing-source projects? **Recommended default:** one root, e.g. `/srv/projects`; the feature stays off until it is set. **Answer (user, 2026-12-06):** one root, `/srv/projects`; the feature stays off until `EXISTING_SOURCE_ROOTS` is set.
- Q3: Do you or teammates run `claude` by hand in these same folders? **Recommended default:** "sometimes": v1 only shows the warning in the form; a hand-run detection probe is a backlog item. **Answer (user, 2026-12-06):** "sometimes": v1 shows the warning and resumes only service-created sessions; hand-run detection is a v1.1 backlog item.
- Q4: When a stored in-place project's folder is outside the roots after a config change, should startup fail or just disable the project? **Recommended default:** fail fast (consistent with the existing `ALLOW_LOCAL_REPOS` rule). Assumption: fail fast.
- Q5: Should the porcelain count include untracked files? **Recommended default:** yes (plain `git status --porcelain`, which lists untracked files). Assumption: yes.
- Q6 (suggested ADR): record "in-place projects reuse `url=path, kind='local'`; never rebuild `repos`" as an ADR. **Recommended default:** yes, written in task 002. Assumption: yes ([ADR-0001](../adr/0001-in-place-projects-without-table-rebuild.md)).
- Q7: How are browser E2E scenarios (dashboard flows in this and the later features) automated? The project has no browser test framework (`package.json` has no Playwright or Puppeteer) and CLAUDE.md §4 defines E2E as the Node test runner against the real service. **Recommended default:** the tester agent drives the built dashboard with its browser tool against the running service (`npm run build` then the server, or `npm run dev` + `npm run dev:web`) and records the steps and result as evidence in the task; API-level parts stay in `test/e2e.test.js`; no new npm dependency. Adding Playwright would need its own chore task and ADR. Assumption: tester browser tool, no new dependency.

## Completion checklist
> Marked Done by the user on 2026-12-07 with four items still unticked; they were verified and ticked on 2026-12-10. The repo-level job-flow tests T3–T8 are not part of this feature's scenarios and were not run.
- [x] [developer] All tasks in [docs/tasks/existing-source-folder/](../tasks/existing-source-folder/) are `Done` — 001–007 all Done, no unticked checklist items · 2026-12-07
- [x] [developer] Every acceptance criterion (AC1–AC16) is met and ticked — code checked per AC; `npm test` 600/600, `npm run test:web` passed · 2026-12-10
- [x] [tester] All E2E scenarios (E2E-1 to E2E-6) pass against the real service (`npm run test:e2e` for API parts; dashboard parts with the tester agent's browser tool, Q7) — 6/6 passed against the real service with temp git folders, in automated suites (headless Chrome, not the tester agent's browser tool; local claude CLI 2.1.332): `test/e2e-in-place-dashboard.test.js` 7/7 and `--test-name-pattern="in-place" test/e2e.test.js` 10/10. E2E-1 is covered in two parts (create and repo page in the browser, run through the API) · 2026-12-10
- [x] [developer] Open questions resolved; adopted defaults recorded as `Assumption:` — Q1–Q3 answered by the user; Q4–Q7 record an `Assumption:` · 2026-12-10
- [x] [developer] ADR for the no-rebuild storage decision exists and is linked above — docs/adr/0001-in-place-projects-without-table-rebuild.md, linked in Related ADRs · 2026-12-07
- [x] [developer] `progress.md`, README, `.env.example`, `docker-compose.yml` and `docs/architecture/ARCHITECTURE.md` are up to date — README, `.env.example` and `docker-compose.yml` already covered it; added `EXISTING_SOURCE_ROOTS` to the ARCHITECTURE.md configuration list · 2026-12-10
