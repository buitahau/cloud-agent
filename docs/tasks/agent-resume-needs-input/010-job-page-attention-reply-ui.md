# 010. Job page: needs-input panel, reply and resume chain

- **Feature:** [agent-resume-needs-input](../../features/agent-resume-needs-input.md)
- **Status:** Done
- **Assignee:** developer
- **Depends on:** 007, 008
- **Branch / PR:** `feat/job-page-reply-ui` (PR not opened yet)

## Description
Show a job's `attention` on the job page with option buttons, a free-text reply, Abandon and "Fresh run with context", link jobs in a resume chain, and tag jobs that need input in job lists.

## Acceptance criteria
- [x] AC1: For a job whose request is open, `JobPage` shows the reason tag (`asked`, `max turns`, `timeout`, `failed`), the request code, the question as plain text (no `dangerouslySetInnerHTML`), one button per option, a reply textarea with Send, Abandon, and "Fresh run with context".
- [x] AC2: Before sending, a confirmation shows the exact project and text that will be sent to the agent; after sending, the page links to the resume job.
- [x] AC3: For `timeout` requests the reply button is labelled "Resume (experimental)"; "Fresh run with context" warns "clone projects are reset to the latest commit first".
- [x] AC4: For answered, abandoned or superseded requests the panel is read-only and shows who answered and when.
- [x] AC5: The job page shows "Resumed from #<job>" and "Resumed by #<job>" links when `resume_of` / a resume job exists.
- [x] AC6: Job lists and the repo page show a "needs input" tag on jobs with an open request.

## Implementation notes
- `web/src/pages/JobPage.tsx`, `web/src/components/StatusTag.tsx`, `JobListItem.tsx`, `JobsTable.tsx`, new `components/AttentionPanel.tsx`; hooks `useAnswerRequest`, `useAbandonRequest`, `useFreshRun` in `api/queries.ts`; `api/types.ts` (`Job.attention`, `resume_of`, `request_id`, `InputRequest`).
- Add `resumed_by` to job JSON if needed (derived from the request's `answer_job_id`).
- E2E: requests come from `E2E_NEEDS_INPUT_PROMPT`; the timed-out job for E2E-4 comes from the second instance with `JOB_TIMEOUT_SECONDS=$E2E_TIMEOUT_SECONDS` and `E2E_TIMEOUT_PROMPT` (see [E2E harness and knobs](../../architecture/in-place-projects-and-orchestrator.md#e2e-harness-and-knobs)).
- Errors (409) are shown with the server message; the 409 "fresh-run" fallback highlights the "Fresh run with context" button.

## Unit tests
- `npm run test:web` (tsc) for new types and hooks.
- `test/server.test.js`: the existing "no `dangerouslySetInnerHTML`" test still passes over the new components (AC1); `resumed_by` in job JSON (AC5).

## E2E scenarios
- **E2E-1** (AC1, AC2, AC5): As an admin, I want to open a job that asked for input, click an option and confirm, so that I land on the resume job, which shows "Resumed from" the original.
- **E2E-2** (AC1, AC4): As an admin, I want to type a free-text answer and send it, so that the original job's panel turns read-only showing my name.
- **E2E-3** (AC1): As an admin, I want to click Abandon, so that the panel shows "abandoned" and the "needs input" tag disappears from the job list (AC6).
- **E2E-4** (AC3): As an admin, I want to open a timed-out job, so that I see "Resume (experimental)" and the fresh-run warning.

## Completion checklist
- [x] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria` — AC1–AC6 implemented; server data and panel wording unit-tested, component rendering checked by tsc/build only (browser check is the tester item) · 2026-12-08
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 444/444 passed (`test/server.test.js`, `test/attention.test.js`) · `npm test` · 2026-12-08 (re-verified, cycle 1)
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — both passed · `npm run test:web`, `npm run build` · 2026-12-08 (re-verified, cycle 1)
- [x] [tester] Every E2E scenario passing in a real browser driven by the tester agent's browser tool against the running service ([existing-source-folder](../../features/existing-source-folder.md) Q7), with evidence recorded in the task — 5/5 passed · `E2E=1 node --test test/e2e-attention-reply.test.js` · 2026-12-08
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
