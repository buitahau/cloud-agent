# 021. Project chat: plain text goes to the running job

- **Feature:** [interactive-long-running-jobs](../../features/interactive-long-running-jobs.md)
- **Status:** Done
- **Assignee:**
- **Depends on:** 018
- **Branch / PR:** `feat/project-chat-live-input`

## Description
Decision 2: text typed in a project conversation while a job of that project is running goes to that job, not to a new job. Extend the project agent handler of [orchestrator-chat](../../features/orchestrator-chat.md) task 012: before "answer the open request or start a new run", check for a `running` job of the project and call `sendToJob`. Deploy projects get a confirmation card first. `/run` keeps starting a new job. The drawer shows a banner while a job runs. This changes orchestrator-chat task 012's AC3 for the "job running" case.

## Acceptance criteria
- [x] AC1: Given project P (`dev`) has a `running` job J, when the admin sends plain text (or a repo slash command such as `/implement-ticket …`) in `project:P`, then it goes to `sendToJob(J)` with the admin as actor and the reply is "sent to job J; the agent continues with your message" with a job link; no new job is created.
- [x] AC2: Given P's job is `queued` or `pulling` only, then the reply is "job J has not started yet; send it when it runs, or /cancel it" and nothing is created (feature Q7); given no job is running, the existing behaviour (answer the open request, else new run) is unchanged.
- [x] AC3: Given P is a `deploy` project, then plain text while J runs creates a pending `message` action card with the exact text; only Confirm calls `sendToJob` (with the confirming admin as actor); if J is no longer running at Confirm, the card fails with "job is not running".
- [x] AC4: `/run <prompt>` in `project:P` still starts a new job (queued behind J, as today); `/help` in a project chat says "While a job runs, plain text goes to that job."
- [x] AC5: While P has a running job, the drawer shows an info banner "Job <id> is running: messages go to the agent. Use /run for a new job, /cancel to stop it." with a job link; it disappears when the job ends (project channel events, or the 30 s fallback).

## Implementation notes
- `src/chat/projectAgent.js`: new first branch; needs `getRunningJob(repoId)` (from the worker's `stats().running` + store) and `sendToJob` injected in `src/index.js`. Chat capability `run`.
- `src/chat/actions.js`: action type `message` (confirm → `sendToJob`).
- Implemented: `sendToJobNow` (sync variant of `sendToJob`, `next_job_id` null) is used by chat cards and the agent handler; `useRepo(...).running_job_id` drives the banner (channel + 30 s fallback).
- `web/src/components/chat/ProjectChatDrawer.tsx`: banner from the repo summary (running job id) refreshed by `useProjectEvents` (task 015) or polling.
- Update the orchestrator-chat spec text of task 012 AC3 / Q10 with a pointer to this task (no change to its done task file).

## Unit tests
- `test/projectAgent.test.js`: running job → `sendToJob`, reply text, no new job (AC1); queued/pulling → reply, nothing created; no running job → unchanged paths (AC2); deploy card and Confirm with a finished job (AC3); `/run` while running, `/help` text (AC4).
- Web helper test for the banner condition (AC5).

## E2E scenarios
- **E2E-1** (AC1): As an admin, I want to type plain text in the project chat while a job of that project runs, so that the chat replies "sent to job <id>" and the job's chain gets a resume run with my message (feature E2E-2).
- **E2E-2** (AC3): As an admin, I want to type plain text in a deploy project's chat while its job runs, so that a card with my text appears and nothing is sent until I click Confirm.
- **E2E-3** (AC5): As an admin, I want to open the project chat while a job runs, so that the banner names the running job and disappears when it finishes.
- **E2E-4** (inherited from 018 E2E-3): As an admin, I want to send a message to a running job while the project chat is open, so that the chat shows no "job <id> cancelled" line for the interrupted run and the job page shows the chain continuing as run 2.

## Completion checklist
- [x] [developer] Every acceptance criterion (AC1–AC5) implemented and ticked in `## Acceptance criteria` — `src/chat/projectAgent.js`, `actions.js`, `jobs.js` (`sendToJobNow`), `ProjectChatDrawer.tsx` · 2026-12-18; banner only while status is `running` (`running_job_status`)
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 1097/1097 pass, `test/projectChatLiveInput.test.js` (status-aware banner cases) · `npm test` · 2026-12-18
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — tsc clean, vite build ok · 2026-12-18
- [x] [developer] orchestrator-chat spec updated with a pointer to this task (Q10 / task 012 behaviour while a job runs); README "Project conversations" updated — Q10 pointer + README · 2026-12-18
- [x] [developer] Existing project chat E2E suites (`test/e2e-project-chat-reply-or-new-run.test.js`, `test/e2e-project-chat-drawer.test.js`) still pass (re-run noted) - `E2E=1 node --test test/e2e-project-chat-drawer.test.js test/e2e-project-chat-reply-or-new-run.test.js` 16/16 pass · 2026-12-18
- [x] [tester] Every E2E scenario (E2E-1 to E2E-4) automated and passing in headless Chrome, plus gap tests for AC3 (card after job ended) and AC4 (`/run`, `/help`) — 6/6 passed · `E2E=1 node --test test/e2e-project-chat-live-input.test.js` · 2026-12-18
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve-with-fixes, 0 🔴 / 0 🟡 · cycle 1
