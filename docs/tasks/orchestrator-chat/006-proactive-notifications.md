# 006. Proactive chat notifications

- **Feature:** [orchestrator-chat](../../features/orchestrator-chat.md)
- **Status:** Todo
- **Assignee:** developer
- **Depends on:** 004; [agent-resume-needs-input](../../features/agent-resume-needs-input.md) tasks 005, 007
- **Branch / PR:** `feat/chat-notifier` (PR not opened yet)

## Description
Post templated system messages (no LLM) to every configured conversation when a project needs an answer, a job fails or times out, or a resumed job succeeds.

## Acceptance criteria
- [ ] AC1: A new input request posts "#12 project-a needs your answer: <question>" with `meta.request_id` and `meta.options` (rendered as a `RequestCard`).
- [ ] AC2: A job that ends `failed` or `timeout` without creating a request (in practice: failures before claude started, such as git sync errors; failures after claude started and all timeouts create an advisory request and use AC1 with the wording "#12 project-a failed|timed out: … (resume possible)") posts "project-a: job <id> failed|timed out: <error, 200 chars>" with a job link.
- [ ] AC3: A resume job that ends `succeeded` without a new request posts "#12 resolved (job <id>)".
- [ ] AC4: Messages go to every conversation in the notifier's list (`['web']` in v1); one notifier failure is logged and does not affect the job.
- [ ] AC5: Exactly one message per event (no duplicates on restart: notifications are sent only on live transitions, not on hydrate).

## Implementation notes
- `src/notifier.js` subscribes to `onTransition` and to request inserts; posts through `core` so future channels receive them via `subscribeOutbound`.
- Author `notifier`, role `system`.
- E2E: requests come from `E2E_NEEDS_INPUT_PROMPT`; the resolved message needs the resume to succeed, checked by `E2E_RESUME_EXPECT` (see [E2E harness and knobs](../../architecture/in-place-projects-and-orchestrator.md#e2e-harness-and-knobs)).

## Unit tests
- `test/notifier.test.js`: each event type, no message for a succeeded non-resume job, listener error isolation, no messages during hydrate (AC1–AC5).

## E2E scenarios
- **E2E-1** (AC1): As an admin, I want a job that asks for input to finish while the chat is open, so that a "#N needs your answer" card appears.
- **E2E-2** (AC3): As an admin, I want to answer it, so that "#N resolved" appears once the resume job succeeds.

## Completion checklist
- [ ] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria`
- [ ] [developer] Unit tests written for every AC and passing (`npm test`)
- [ ] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass
- [ ] [tester] Every E2E scenario passing in a real browser driven by the tester agent's browser tool against the running service and claude CLI ([existing-source-folder](../../features/existing-source-folder.md) Q7), with evidence recorded in the task
- [ ] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments
