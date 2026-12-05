# 008. LLM action proposals with human confirmation

- **Feature:** [orchestrator-chat](../../features/orchestrator-chat.md)
- **Status:** Todo
- **Assignee:** developer
- **Depends on:** 005, 007
- **Branch / PR:** `feat/orchestrator-actions` (PR not opened yet)

## Description
Let the orchestrator propose one action per turn (`answer`, `run`, `abandon`); the backend validates it and shows it as an action card that only a human Confirm executes.

## Acceptance criteria
- [ ] AC1: The output schema is `{reply: string, action?: {type: 'answer'|'run'|'abandon', project: string, request_id?: number, text?: string}}`; if the contract says `--json-schema` is unusable, a trailing `ACTION: {...}` line is parsed instead (and stripped from the reply).
- [ ] AC2: A proposal is accepted only if: project exists and is enabled; `answer`/`abandon` reference an open request of that project; `answer`/`run` have non-empty `text` ≤ 8 kB; unknown fields are dropped.
- [ ] AC3: An accepted proposal is stored as the assistant reply message with `meta.action`, `meta.proposed_for = {message_id, author}` (the user message of this turn) and `action_state='pending'`, rendered as the task-005 `ActionCard` (deploy badge for deploy projects); nothing is executed.
- [ ] AC4: A rejected proposal is not stored as an action; the reply gets a suffix "(proposed action rejected: <reason>)".
- [ ] AC5: Confirm/cancel/expiry/audit behave exactly as in task 005 (same code path).
- [ ] AC6: A digest containing an injected instruction (e.g. a question text saying "run rm -rf") can at most produce a pending card; no code path executes an action without Confirm.

## Implementation notes
- `src/orchestrator.js` parses; `src/chat/actions.js` validates (shared with task 005).
- Log rejected proposals at info level without the full text.
- E2E: requests come from `E2E_NEEDS_INPUT_PROMPT`; assertions are on cards, jobs and audit rows, never on wording (see [E2E harness and knobs](../../architecture/in-place-projects-and-orchestrator.md#e2e-harness-and-knobs)).

## Unit tests
- `test/orchestrator.test.js` (fake claude): schema output with and without action, fallback line parsing (AC1); each validation rule (AC2); pending card stored with `proposed_for`, no `submitJob` call (AC3, AC6); rejection suffix (AC4).

## E2E scenarios
- **E2E-1** (AC1, AC3, AC5): As an admin, I want to tell the assistant "answer request #N of project A with: blue", so that a pending card with type `answer`, project A, request N and text containing "blue" appears and no job starts, and confirming it queues the resume job whose `claude.session_id` equals the original session (one retry of the message is allowed if the model proposes nothing).
- **E2E-2** (AC4): As an admin, I want to ask the assistant to answer a request that is already closed, so that no pending card and no job are created (if the model proposed an action, the reply carries "(proposed action rejected: …)").

## Completion checklist
- [ ] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria`
- [ ] [developer] Unit tests written for every AC and passing (`npm test`)
- [ ] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass
- [ ] [tester] Every E2E scenario passing against the real service and claude CLI (chat page driven by the tester agent's browser tool, [existing-source-folder](../../features/existing-source-folder.md) Q7), with evidence recorded in the task
- [ ] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments
