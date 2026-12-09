# Project status digest

- **Slug:** `project-status-digest`
- **Status:** Done
- **Ticket:** N/A (tasks are tracked under `docs/tasks/project-status-digest/`)
- **Tasks:** [docs/tasks/project-status-digest/](../tasks/project-status-digest/)
- **Related ADRs / architecture:** [in-place-projects-and-orchestrator](../architecture/in-place-projects-and-orchestrator.md) (decisions, risks, backlog); [agent-resume-needs-input](agent-resume-needs-input.md) (input requests); [existing-source-folder](existing-source-folder.md) (git info cache, task 005; dirty counts, task 004); [ARCHITECTURE.md](../architecture/ARCHITECTURE.md)

## Summary
A single, deterministic, LLM-free summary of every project: what is running, what is queued, what last happened, which project waits for an answer, and (for in-place projects) the branch and uncommitted changes. It is the one place that decides what project data may leave the server, and it feeds the chat `/status` commands, the orchestrator LLM prompt, the Overview banner and notifications. It also adds three project fields (type, description, status file) that make "deployment project" and "feature status" answerable.

**Priority:** Must (MVP). Can start once its task 001 is done, before agent-resume-needs-input and existing-source-folder are finished: their inputs (open requests, git info) are injected and default to empty until those features land.

## User stories
- As an admin, I want one view of all projects' run state, last result and open questions, so that I can see at a glance what needs me.
- As an admin, I want to see how long a running job has been running and how long since its last event, so that I can tell "running" from "hung".
- As an admin, I want to mark projects as `dev` or `deploy` and give them a description, so that the orchestrator understands "project A" and treats deploy projects with more care.
- As an admin, I want a project's `STATUS.md` (or another status file) shown when I ask about one project, so that "feature status of project B" is answered from a file the project's agents maintain.
- As a future external-channel user, I want only a redacted view (no paths, URLs, results or file content) to leave the server, so that chat platforms never receive code or secrets.

## Requirements
### Functional
- **Project fields** (appended migration): `project_type TEXT NOT NULL DEFAULT 'dev' CHECK (project_type IN ('dev','deploy'))`, `description TEXT` (≤ 500 chars), `status_file TEXT` (relative path inside the workspace, ≤ 200 chars, no `..`, not absolute). Editable through `POST`/`PATCH /admin/api/repos` and `RepoForm`.
- **`buildDigest(deps, {view: 'admin'|'external', project?})`** in `src/digest.js`, pure (inputs: repos, job store, worker stats, open requests, git info cache, clock). Per project:
  - `id`, `type`, `description`, `enabled`, `health` (existing repo health);
  - `run`: `idle`, `queued` (count), or `running` with job id, elapsed seconds and seconds since the last event (plus `queued` when more jobs wait behind it);
  - `last_job`: status, finished-at, cost (`total_cost_usd`), one-line result clipped to 200 chars, and `edited_tree: true` when the job ran in place, ended `failed` or `timeout`, and `workspace.dirty_after > 0` (rendered as "edited tree, check it");
  - `cost_today_usd`: sum of `total_cost_usd` of this project's jobs finished since UTC midnight (same source as the global total);
  - `open_request`: code, job id (of the job that asked), reason, `blocking`, question, options (or null);
  - `started`: true if the project has any job, any commit, or its status file exists;
  - in-place only: `git` (branch, head, dirty) from the 30 s cache.
- **Global section:** running and queued totals, today's total cost (UTC day, all jobs in the job store including deleted projects), `jobs_persisted` (whether `JOBS_FILE` is set), orchestrator turns left today (null until the orchestrator exists).
- **Single-project mode:** when `project` is given, add the head of its `status_file` (≤ 4 kB), read through a realpath + `isSameOrInside(workspace)` confinement; adds `status_text` and `status_truncated`; missing file → `status_text: null`.
- **External view:** drops `source_path`, workspace paths, URLs, `last_job.result`, status-file content and the question text beyond 200 chars; masks token-like strings. It keeps `last_job.edited_tree` (the flag, not the counts).
- **Text rendering:** `renderDigestText(digest)` produces the plain-text block used by `/status` and by the LLM prompt (stable order: projects needing an answer first, then running, then the rest by id).
- `GET /admin/api/digest[?project=<id>]` returns the admin view JSON.
- Overview page: a `StuckBanner` "N projects need your answer" listing project + code with links; repo cards show elapsed and "silent for" times for running jobs.

### Non-functional
- Performance: building the digest for 50 projects takes < 50 ms with a warm git cache; no git command runs more than once per 30 s per project.
- Security: status-file reads are confined to the project workspace, size-capped and never follow a symlink out; the external view is enforced in `buildDigest`, not by callers.
- Size: the rendered admin text digest for 20 projects stays under ~4 kB (one line per idle project).
- Accuracy: today's cost (per project and global) is summed from jobs still in the job store (max 1000, in memory only when `JOBS_FILE` is unset); after a restart without `JOBS_FILE` or after eviction it under-reports. The text digest labels it "cost today (jobs in memory)" when `JOBS_FILE` is unset (`global.jobs_persisted: false`). The global figure includes jobs of deleted projects, which have no per-project row.

## Acceptance criteria
- [x] AC1: Given the migration runs on a populated DB, then existing projects have `project_type = 'dev'`, `description = NULL`, `status_file = NULL`, and all `repo_secrets` rows remain.
- [x] AC2: Given an admin sets `projectType: 'deploy'`, a description and `statusFile: 'STATUS.md'`, then they are saved and returned; `statusFile: '../x'`, an absolute path, or a 600-char description returns 400.
- [x] AC3: Given one running, one queued, one idle and one stuck project, then `buildDigest` returns the correct `run`, `last_job`, `cost_today_usd`, `open_request` (including `blocking`) and `started` for each, plus correct global totals (today's global cost covers all jobs finished since UTC midnight, including jobs of deleted projects, so it is ≥ the sum of the per-project `cost_today_usd` and equal when no project with jobs today was deleted).
- [x] AC4: Given a running job whose last event was 300 s ago, then its digest entry shows `elapsed` and `silent_seconds = 300`.
- [x] AC5: Given `project` and a `STATUS.md` of 10 kB, then the digest includes the first 4 kB; given `status_file` pointing via symlink outside the workspace, then the content is omitted and a warning is logged.
- [x] AC6: Given `view: 'external'`, then the output contains no absolute paths, URLs, result text or status-file content, and a token-like string in a question is masked.
- [x] AC7: `GET /admin/api/digest` returns the admin view (Basic auth required); `?project=unknown` → 404.
- [x] AC8: Given two projects with open requests, then the Overview page shows "2 projects need your answer" with links to each stuck job; with none, the banner is hidden.
- [x] AC9: `renderDigestText` lists projects needing an answer first and stays within the size budget for 20 projects.
- [x] AC10: Given an in-place project whose last job timed out with `workspace.dirty_after = 3`, then its digest entry has `last_job.edited_tree = true` (also in the external view) and `renderDigestText` shows "edited tree, check it" on that project's line; a succeeded in-place job, or one with `dirty_after = 0`, has `edited_tree = false`.

## E2E scenarios
- **E2E-1** (AC2): As an admin, I want to set a project's type to deploy, add a description and a status file, so that the repo page shows them after saving.
- **E2E-2** (AC3, AC7): As an admin, I want to fetch `/admin/api/digest` while a job runs, so that the running project shows elapsed time and the others show their last job.
- **E2E-3** (AC8): As an admin, I want to open the Overview while a project waits for an answer, so that the banner shows it with a link to the job.
- **E2E-4** (AC5): As an admin, I want to fetch the digest for one project with a `STATUS.md`, so that the status text appears.
- **E2E-5** (AC10): As an admin, I want to fetch the digest after an in-place job timed out having written a file, so that the project's `last_job.edited_tree` is `true` and the text digest says "edited tree, check it".

E2E setup: E2E-3 needs an open request (made with `E2E_NEEDS_INPUT_PROMPT`, after agent-resume-needs-input is merged); E2E-5 needs existing-source-folder and a second instance with `EXISTING_SOURCE_ROOTS=$E2E_SOURCE_ROOT`, `JOB_TIMEOUT_SECONDS=$E2E_TIMEOUT_SECONDS` and `E2E_TIMEOUT_PROMPT`. Dashboard flows are driven by the tester agent's browser tool ([existing-source-folder](existing-source-folder.md) Q7). Knobs: [E2E harness and knobs](../architecture/in-place-projects-and-orchestrator.md#e2e-harness-and-knobs).

## Out of scope
- Deploy-project health URL polling, admin-typed `status_command`, named actions (`deploy`, `rollback`) — backlog (v1.1).
- Daily digest message (v1.1).
- A read-only "inspect" claude job for deep feature-status questions (v2).
- Log tails in the digest (never; limits what can leak).

## UI / UX notes
- `RepoForm.tsx`: "Project type" select (Development / Deployment), "Description" textarea (500 chars, hint "helps the chat assistant recognise this project"), "Status file" input (hint "relative path, e.g. STATUS.md").
- `RepoPage.tsx` / `RepoCard.tsx`: a "deploy" tag; running jobs show "running 12m, silent 5m".
- `OverviewPage.tsx`: `StuckBanner` (Ant Design `Alert` type warning) at the top.

## API / data changes
- Migration (appended): `ALTER TABLE repos ADD COLUMN project_type TEXT NOT NULL DEFAULT 'dev' CHECK (project_type IN ('dev','deploy'));` `ALTER TABLE repos ADD COLUMN description TEXT;` `ALTER TABLE repos ADD COLUMN status_file TEXT;`
- Admin repo create/patch accept `projectType`, `description`, `statusFile`; repo status returns them.
- New `GET /admin/api/digest[?project=]`.
- New module `src/digest.js` (`buildDigest`, `renderDigestText`, `redactExternal`).

## Open questions
- Q1: What is a "deployment project" for you? **Recommended default:** a project folder in which an agent runs the deploy; v1 shows a "deploy" label and every chat action on it needs confirmation; health URL and status command come in v1.1. Assumption: label only.
- Q2: Where should "feature status" come from? **Recommended default:** an optional `STATUS.md` per project kept up to date by the project's agents, plus job history; no inspection runs. Assumption: status file + history.
- Q3: Which day boundary for "today's cost"? **Recommended default:** UTC midnight. Assumption: UTC.
- Q4: Should `started` consider a commit made by hand (not by the service)? **Recommended default:** yes for in-place projects (HEAD exists); clone projects count only jobs. Assumption: as stated.

## Completion checklist
- [x] [developer] All tasks in [docs/tasks/project-status-digest/](../tasks/project-status-digest/) are `Done` — 4 / 4 tasks Done (001–004) · `docs/features/progress.md` · 2026-12-09
- [x] [developer] Every acceptance criterion (AC1–AC10) is met and ticked — covered by tasks 001–004 unit tests (`npm test` 491/491) · 2026-12-09
- [x] [tester] All E2E scenarios (E2E-1 to E2E-5) pass against the real service — headless Chrome suites 10/10 (`E2E=1 node --test test/e2e-project-metadata-fields.test.js test/e2e-overview-stuck-banner.test.js`); real claude digest suites 6/6 (`E2E=1 node --test --test-name-pattern="project-status-digest" test/e2e.test.js`) · 2026-12-09
- [x] [developer] Open questions resolved; adopted defaults recorded as `Assumption:` — Q1–Q4 each record an `Assumption:` default in `## Open questions` · 2026-12-09
- [x] [developer] `progress.md`, README and `docs/architecture/ARCHITECTURE.md` are up to date — progress rows 4 / 4; README covers project fields, digest API and Overview banner; ARCHITECTURE covers `src/digest.js` and the dashboard · docs check · 2026-12-09
