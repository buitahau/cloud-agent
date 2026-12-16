# 006. Cancel button on the job page and `/cancel` in chat

- **Feature:** [interactive-long-running-jobs](../../features/interactive-long-running-jobs.md)
- **Status:** Done
- **Assignee:**
- **Depends on:** 005 (the `resume_after` hint in AC2 reads the column added by 007 and is only reachable once 023 sets it)
- **Branch / PR:** `feat/cancel-ui`

## Description
Expose task 005's cancel in the dashboard and in chat. The job page header gets a Cancel button for `queued`, `pulling` and `running` jobs. A new chat command `/cancel [job id]` cancels a job: in a project conversation without an id, the project's running job (else its oldest queued job); in `web`, the id is required. Deploy projects get a confirmation card like other chat writes ([orchestrator-chat](../../features/orchestrator-chat.md) Q9).

## Acceptance criteria
- [x] AC1: The job page shows a "Cancel" button (with a confirm popover "Stop this job?") while the job is `queued`, `pulling` or `running`; confirming calls the admin cancel route, the status tag becomes `cancelled` without a page reload, and the button disappears; a 409 shows "job already finished".
- [x] AC2: In `project:P`, `/cancel` cancels P's running job, else its oldest queued job, and replies "cancelled job <id>" with a job link; with nothing to cancel it replies "nothing to cancel on P", except when P has an open request with a pending `resume_after` (usage-limit timer, task 023): then it replies "nothing running on P; request #N will auto-resume at <local time>, abandon it to stop" with a link to the request (nothing is cancelled).
- [x] AC3: `/cancel <job id>` cancels that job if it belongs to the conversation's project (or any project in `web`); a job of another project in a project chat gets "job <id> is not in this project"; `/cancel` without id in `web` replies "usage: /cancel <job id>".
- [x] AC4: On a `deploy` project, `/cancel` creates a pending `cancel` action card that runs only on Confirm; the chat capability checked is `run`; `/help` lists `/cancel`.

## Implementation notes
- `web/src/pages/JobPage.tsx` header actions; `web/src/api/queries.ts` mutation `useCancelJob` (invalidate job, jobs, summary).
- `src/chat/commands.js`: add `cancel` to `KNOWN_COMMANDS` and the handler; `src/chat/actions.js`: new action type `cancel` (confirm → `cancelJob` with the confirming admin as actor).
- The chat core already marks replies; reuse the job-link meta (`meta.job_id`).

## Unit tests
- `test/chatCommands.test.js`: `/cancel` in project chat (running, queued, nothing, nothing but an open request with `resume_after` set → auto-resume hint with request link) (AC2); with id, other project, `web` without id (AC3); `/help` lists it (AC4).
- `test/chatActions.test.js`: deploy card, confirm cancels, cancel leaves the job running (AC4).
- Web: `npm run test:web` type-check; a small unit test of the "cancellable" helper (statuses) if extracted (AC1).

## E2E scenarios
- **E2E-1** (AC1): As an admin, I want to click Cancel on a running job and confirm, so that its status becomes `cancelled` within seconds and the next queued job of the project starts (feature E2E-3).
- **E2E-2** (AC2): As an admin, I want to type `/cancel` in a project chat while its job runs, so that the chat replies "cancelled job <id>" and the job page shows `cancelled`. (feature E2E-18)
- **E2E-3** (AC4): As an admin, I want to type `/cancel` in a deploy project's chat, so that a confirmation card appears and the job keeps running until I click Confirm.

## Completion checklist
- [x] [developer] Every acceptance criterion (AC1–AC4) implemented and ticked in `## Acceptance criteria` — AC2–AC4 by unit tests, AC1 by the `isCancellable` helper test plus type-check · 2026-12-16
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 950/950 pass (round 2) · `npm test` · 2026-12-16
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — `npm run test:web` clean, `npm run build` ok · 2026-12-16
- [x] [developer] README "Chat" section lists `/cancel` — README.md Chat table · 2026-12-16
- [x] [tester] Every E2E scenario (E2E-1 to E2E-3) automated and passing in headless Chrome (fake claude `sleep` mode) — 8/8 passed · `E2E=1 node --test test/e2e-cancel-button-and-chat.test.js` · 2026-12-16
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
