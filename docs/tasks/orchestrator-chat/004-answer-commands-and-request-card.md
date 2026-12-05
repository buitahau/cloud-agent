# 004. Answer and abandon from chat; request cards

- **Feature:** [orchestrator-chat](../../features/orchestrator-chat.md)
- **Status:** Todo
- **Assignee:** developer
- **Depends on:** 003; [agent-resume-needs-input](../../features/agent-resume-needs-input.md) task 007
- **Branch / PR:** `feat/chat-answer-commands` (PR not opened yet)

## Description
Let the admin answer or abandon input requests from the chat by command or by clicking a request card.

## Acceptance criteria
- [ ] AC1: For a request of a `dev` project, `/answer <code> <text>`, `#<code> <text>` and `#<code> <n>` (n = option number) call `answerRequest` with actor = message author; success replies "#12 answered; resume job <id> queued" with a job link.
- [ ] AC2: `/abandon <code>` abandons the request (actor recorded) and replies "#12 abandoned".
- [ ] AC3: Errors are replied in chat: unknown code, already answered/abandoned (409), option out of range, project disabled or cwd changed (409 with "use fresh run on the job page").
- [ ] AC4: `/stuck` results and request messages render as `RequestCard` (project, `#code`, reason tag, question, option buttons, free-text answer, Abandon, "Open job"); buttons post the equivalent command so behaviour is identical.
- [ ] AC5: The capability check `authorize(channel, author, 'answer')` runs before any answer or abandon.

## Implementation notes
- `src/chat/commands.js` handlers; `web/src/components/chat/RequestCard.tsx`; card data comes from `meta.request_id` + `meta.options`; fetch current request state with the existing requests query so stale cards show "answered".
- Buttons send a user message (e.g. `#12 2`), keeping one code path and a readable history.
- Requests of `deploy` projects: task 005 routes their answers and abandons through a confirmation card (the action mechanism lives there). Until 005 merges, they execute directly; acceptable because only the authenticated web admin can chat at that point (no external channel exists).
- E2E: requests come from `E2E_NEEDS_INPUT_PROMPT` (see [E2E harness and knobs](../../architecture/in-place-projects-and-orchestrator.md#e2e-harness-and-knobs)).

## Unit tests
- `test/chatCommands.test.js`: each syntax, option mapping, every error path, authorize denial (AC1–AC3, AC5).

## E2E scenarios
- **E2E-1** (AC1, AC4): As an admin, I want to click option 2 on a request card, so that the chat shows "#N answered" with a link to the resume job.
- **E2E-2** (AC3): As an admin, I want to type `#N something` for an answered request, so that the chat says it was already answered.
- **E2E-3** (AC2): As an admin, I want to type `/abandon N`, so that the card shows abandoned and `/stuck` no longer lists it.

## Completion checklist
- [ ] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria`
- [ ] [developer] Unit tests written for every AC and passing (`npm test`)
- [ ] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass
- [ ] [tester] Every E2E scenario passing in a real browser driven by the tester agent's browser tool against the running service ([existing-source-folder](../../features/existing-source-folder.md) Q7), with evidence recorded in the task
- [ ] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments
