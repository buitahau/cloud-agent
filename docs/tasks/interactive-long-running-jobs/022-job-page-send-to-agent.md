# 022. Job page: "Send to agent" composer

- **Feature:** [interactive-long-running-jobs](../../features/interactive-long-running-jobs.md)
- **Status:** Done
- **Assignee:**
- **Depends on:** 019, 016
- **Branch / PR:** `feat/job-page-send-to-agent`

## Description
Add a composer on the job page so the admin can talk to a running job without opening the chat. It posts to `POST /admin/api/jobs/:id/messages` (task 019). The event stream renders `user_message` events as chat bubbles, and after sending the page follows the chain to the resume run.

## Acceptance criteria
- [x] AC1: While the job is `running`, a "Send to agent" box (multi-line, Ctrl/Cmd+Enter to send, 8 kB counter, and the hint that sending interrupts the agent and stops its background tasks) is shown under the event stream; for `queued`/`pulling` it is disabled with "The agent has not started yet"; for finished jobs it is hidden (the attention panel handles open requests).
- [x] AC2: Sending shows "Sent; the agent continues shortly" at once and, once `next_job_id` (in the 202 body) or the `message.delivered` event arrives, "Sent; the agent continues as run <n>" with a link; clears the box, and the `user_message` appears in the event stream as a bubble with the actor and time.
- [x] AC3: When the run ends because of the message, the page offers "Follow" (auto-navigates once to the resume run if the admin has not scrolled away) and the chain panel (task 016) highlights the new run.
- [x] AC4: Errors from the API (409 not running, 400 too long) are shown inline and the text is kept.
- [x] AC5: On a `deploy` project, sending asks for a confirm popover "Send this to a deploy agent?" before posting.

## Implementation notes
- `web/src/pages/JobPage.tsx`, new `web/src/components/SendToAgent.tsx`, `web/src/api/queries.ts` (`useSendToJob`), `web/src/components/EventStream.tsx` (`user_message`), `web/src/api/types.ts`.
- Composer hint (static text under the box while `running`): "Sending interrupts the agent; it continues with your message. Background tasks it started (for example a running workflow) are stopped and the agent is told to restart them." (task 018 AC8, feature Q20). `warning` events render as small notices, so the "background task <name> was stopped" warning is visible after sending.
- The resume run id comes from the 202 body's `next_job_id` when not null, otherwise from the `message.delivered` event (task 014/015) or a chain refetch (contract in task 018 AC1).

## Unit tests
- Web pure helpers: composer enabled/disabled by status, hint shown only while `running`, byte counter (AC1, AC4); `user_message` render mapping (AC2).
- Type-check for the new types (AC3, AC5).

## E2E scenarios
- **E2E-1** (AC1, AC2, AC3): As an admin, I want to type a message in "Send to agent" on a running job's page, so that my message appears in the event stream and the page follows the job to run 2 of the chain (feature E2E-1; fake claude in the browser suite, real CLI session check in task 018).
- **E2E-2** (AC4): As an admin, I want to send a message just after the job finished, so that I see "job is not running" and my text stays in the box.
- **E2E-3** (AC5): As an admin, I want to send a message on a deploy project's running job, so that a confirm popover appears before anything is sent.
- **E2E-4** (inherited from 018 E2E-4): As an admin, I want to send a message to a running job whose agent has a background task open (fake `background=open`), so that the job page shows the warning "background task <name> was stopped to deliver your message" and run 2 starts with no leftover background process.

## Completion checklist
- [x] [developer] Every acceptance criterion (AC1–AC5) implemented and ticked in `## Acceptance criteria` — `web/src/components/SendToAgent.tsx`, `lib/sendToAgent.ts` · 2026-12-18
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — pass · `npm test` (1106 pass, 0 fail), `node --test test/sendToAgent.test.js` (9 pass) · 2026-12-18
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — `npm run test:web` passes (tsc clean); `npm run build` passes (built in 642ms) · 2026-12-18
- [x] [tester] Every E2E scenario (E2E-1 to E2E-4) automated and passing in headless Chrome — 4/4 scenarios passed (8/8 tests: E2E-1..4 plus gap tests for AC1 running/queued/finished and AC5 dev project) · `E2E=1 node --test test/e2e-job-page-send-to-agent.test.js` · 2026-12-18
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
