# 013. `/ask`: the assistant scoped to one project

- **Feature:** [orchestrator-chat](../../features/orchestrator-chat.md)
- **Status:** Done
- **Assignee:** developer
- **Depends on:** 012; 010 for the browser E2E; 007 and 008 (Done)
- **Branch / PR:** `feat/project-chat-ask` (PR not opened yet)

## Description
In a project chat, plain text goes to the agent (task 012). The global chat's LLM assistant is still useful there for questions such as "why did the last job fail?". Add a `/ask <question>` command in project conversations. It runs one turn of the existing stateless orchestrator ([ADR-0003](../../adr/0003-stateless-tool-less-orchestrator.md)) with only this project's digest and this conversation's history. Proposed actions are limited to this project.

## Acceptance criteria
- [x] AC1: Given `/ask <question>` in `project:P`, then one orchestrator turn runs with the documented args (no tools, safe mode, no session persistence). Its prompt contains only P's single-project digest (with its status file) and the last 12 messages of `project:P`. The reply is posted to `project:P` with author `orchestrator`. — covered by test/orchestrator.test.js 013 AC1 tests · `npm test` 771/771 · 2026-12-14
- [x] AC2: Given the assistant proposes a valid action on P, then an action card is shown in `project:P` and nothing runs until Confirm. Given it proposes an action on another project, then no card is created and the reply notes "rejected: this chat is for P". — covered by 013 AC2 test · `npm test` 771/771 · 2026-12-14
- [x] AC3: `/ask` turns share the global FIFO lane, the one-turn-per-conversation rule, the timeout and the daily cap (`ORCHESTRATOR_DAILY_TURNS`). When the cap is reached, `/ask` gets "daily assistant limit reached; slash commands still work", and plain text (task 012) still works. — covered by 013 AC3 tests · `npm test` 771/771 · 2026-12-14
- [x] AC4: `/ask` without a question gets "usage: /ask <question>". `/ask` in the `web` conversation gets "use plain text in the global chat", and no turn runs. — covered by 013 AC4 test · `npm test` 771/771 · 2026-12-14
- [x] AC5: A timeout or failure posts "assistant unavailable" to `project:P`. At startup, an `/ask` message still pending is resolved with the existing restart message in its own conversation. — covered by 013 AC5 tests · `npm test` 771/771 · 2026-12-14

## Implementation notes
- `src/chat/commands.js`: when `ctx.project` is set, `/ask` hands off to the orchestrator: call `orchestrator.enqueue(ctx, { project: ctx.project, text: question })`, or return falsy with a marker that the orchestrator handler picks up. Choose whichever keeps the handler chain simple, and keep the `pending` flag semantics.
- `src/orchestrator.js`: `digestFor(ctx)` uses `getDigest({ project: ctx.project })` when it is set, instead of name detection. History uses `chatStore.recentUpTo(ctx.conversationId, …)`, which already works per conversation. Add a scope check after `validateProposal`: `action.project !== ctx.project` means rejected.
- Add one sentence to the instructions when scoped: "This conversation is about project <id> only." Keep the untrusted-data rule. Project results posted by task 011 are agent output inside the history and stay untrusted.
- `/help` in project conversations lists `/ask`.

## Unit tests
- `test/orchestrator.test.js`: a scoped turn's prompt contains only P in the digest and only `project:P` history (AC1). A proposal for P creates a card, and a proposal for Q is rejected (AC2). The cap and serialization are shared with `web` turns (AC3). Timeout gives "assistant unavailable" in the project conversation, and restart recovery posts to the right conversation (AC5).
- `test/chatCommands.test.js`: usage text, and `/ask` in `web` (AC4).

## E2E scenarios
- **E2E-1** (AC1): As an admin, I want to type `/ask what did the last job do?` in project P's chat after a job succeeded, so that a non-empty reply with author `orchestrator` appears in P's chat and no job is created.
- **E2E-2** (AC2): As an admin, I want to `/ask` the assistant to run a given prompt on P, so that an action card with P and the exact text appears and the job starts only after I click Confirm.
- **E2E-3** (AC3): As an admin, I want to use `/ask` after the daily limit is reached, so that I am told the limit is hit while plain text still starts a job.

E2E setup: LLM replies are asserted on structure (non-empty, author, card created, job created or not), never on wording; E2E-3 uses the second instance with `ORCHESTRATOR_DAILY_TURNS=$E2E_ORCHESTRATOR_DAILY_TURNS`, as in task 007. Browser flows follow the headless Chrome pattern of `test/e2e-orchestrator-lane.test.js`. Knobs: [E2E harness and knobs](../../architecture/in-place-projects-and-orchestrator.md#e2e-harness-and-knobs).

## Completion checklist
- [x] [developer] Every acceptance criterion (AC1–AC5) implemented and ticked in `## Acceptance criteria` — done · `src/orchestrator.js`, `src/chat/commands.js` · 2026-12-14
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 773/773 pass · `npm test` · 2026-12-14 (re-run cycle 3)
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — both passed · `npm run test:web`, `npm run build` · 2026-12-14 (re-run cycle 3)
- [x] [developer] README "Chat" section lists `/ask` for project chats; the project chat empty-state hint mentions `/ask` — README Chat section and project conversations; `projectEmptyHint` in `web/src/lib/chat.ts` · 2026-12-14
- [x] [tester] Every E2E scenario (E2E-1 to E2E-3) automated and passing in a real browser against the running service and claude CLI, with evidence recorded in the task — 3/3 passed (E2E-1..3; plus 4 gap tests passing, 2 skipped with reasons; final full re-run, cycle 3: 7 passed, 0 failed, 2 skipped) · `E2E=1 node --test test/e2e-project-scoped-assistant.test.js` · 2026-12-14
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 3
