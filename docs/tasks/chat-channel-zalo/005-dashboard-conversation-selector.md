# 005. Dashboard: conversation selector for channel conversations

- **Feature:** [chat-channel-zalo](../../features/chat-channel-zalo.md)
- **Status:** Todo
- **Assignee:** developer
- **Depends on:** 003; [orchestrator-chat](../../features/orchestrator-chat.md) task 002
- **Branch / PR:** `feat/chat-conversation-selector` (PR not opened yet)

## Description
Let the admin see what was said in each Zalo group from the dashboard: a conversation list route and a selector on the chat page. Channel conversations are read-only in the dashboard; the admin keeps writing in the `web` conversation.

## Acceptance criteria
- [ ] AC1: `GET /admin/api/chat/conversations` (Basic auth) returns `[{id, channel, last_at}]` for every distinct `conversation_id`, `web` first, then by `last_at` descending.
- [ ] AC2: `ChatPage` shows a conversation selector when more than one conversation exists; `web` is selected by default and the selection is kept in the URL (`?conversation=`).
- [ ] AC3: A `zalo:<group>` conversation is shown read-only: messages with author ids visible, composer and action buttons (Confirm, Cancel, option buttons) hidden, with a note "Read-only: reply in the Zalo group".
- [ ] AC4: Posting to a non-`web` conversation through `POST /admin/api/chat/messages` is rejected with 400 (the admin cannot speak as a channel user).

## Implementation notes
- `src/chatStore.js` `listConversations()` (`SELECT conversation_id, MAX(at) ... GROUP BY conversation_id`); route in `src/admin.js`.
- `web/src/pages/ChatPage.tsx`, `web/src/hooks/useChatMessages.ts` (conversation parameter), `api/queries.ts`, `api/types.ts`.
- E2E: needs messages in a `zalo:<group>` conversation from task 003 (knob `E2E_ZALO_GROUP`); the browser part is driven by the tester agent's browser tool ([existing-source-folder](../../features/existing-source-folder.md) Q7; [E2E harness and knobs](../../architecture/in-place-projects-and-orchestrator.md#e2e-harness-and-knobs)).

## Unit tests
- `test/chatStore.test.js`: `listConversations` ordering (AC1).
- `test/server.test.js`: conversations route auth and shape (AC1); POST to `zalo:x` → 400 (AC4).
- `npm run test:web` (tsc) for the selector, hook parameter and read-only mode (AC2, AC3).

## E2E scenarios
- **E2E-1** (AC1, AC2, AC3): As an admin, I want to open the chat page and pick the `zalo:<group>` conversation, so that I see the group's messages with author ids and no composer.
- **E2E-2** (AC4): As an admin, I want to post a message to a Zalo conversation through the admin API, so that I get 400 and nothing is sent to the group.

## Completion checklist
- [ ] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria`
- [ ] [developer] Unit tests written for every AC and passing (`npm test`)
- [ ] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass
- [ ] [tester] Every E2E scenario passing in a real browser driven by the tester agent's browser tool against the running service with the test Zalo group (API part in `test/e2e.test.js`), with evidence recorded in the task
- [ ] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments
