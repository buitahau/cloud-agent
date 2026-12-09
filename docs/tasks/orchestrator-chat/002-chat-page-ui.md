# 002. Chat page in the dashboard

- **Feature:** [orchestrator-chat](../../features/orchestrator-chat.md)
- **Status:** Done
- **Assignee:** developer
- **Depends on:** 001
- **Branch / PR:** `feat/chat-page` (PR not opened yet)

## Description
Add `/admin/chat` with a message list and composer that poll the chat API.

## Acceptance criteria
- [x] AC1: A "Chat" nav entry opens `/admin/chat`; deep links work through the existing SPA fallback.
- [x] AC2: `MessageList` renders user, assistant and system messages as plain text (no `dangerouslySetInnerHTML`), with author and time; it auto-scrolls to new messages unless the user scrolled up.
- [x] AC3: `Composer`: Enter sends, Shift+Enter inserts a newline, a counter blocks text over 8 kB, the input clears after a 202, and errors are shown inline.
- [x] AC4: `useChatMessages` polls `?after=<last id>` every 1–2 s while the last user message has `meta.pending = true` (defined in task 001 AC6), otherwise every 5 s, and appends without duplicates.
- [x] AC5: An empty conversation shows a hint "Type /help for commands".

## Implementation notes
- `web/src/pages/ChatPage.tsx`, `web/src/components/chat/MessageList.tsx`, `Composer.tsx`, `web/src/hooks/useChatMessages.ts`, `api/queries.ts`, `api/types.ts`, `router.tsx`, layout nav.
- Card components for requests and actions come in tasks 004 and 005; render unknown `meta` as plain text for now.
- AC4 is testable with the task-001 stub reply (pending clears immediately) and, once task 003 lands, the command replies; the slow path is exercised for real by task 007.

## Unit tests
- `npm run test:web` (tsc) for types and hooks.
- `test/server.test.js`: the "no `dangerouslySetInnerHTML`" test covers the new files (AC2); `/admin/chat` served by the SPA fallback (AC1).

## E2E scenarios
- **E2E-1** (AC1, AC2, AC3): As an admin, I want to open Chat, type a message and press Enter, so that my message appears and the reply follows without reloading.
- **E2E-2** (AC3): As an admin, I want to paste more than 8 kB, so that the send button is disabled with a size warning.
- **E2E-3** (AC5): As an admin, I want to open an empty chat, so that I see the "/help" hint.

## Completion checklist
- [x] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria` — AC1-AC5 implemented · 2026-12-09
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 523 pass, 0 fail (round 2) · `npm test` (test/chatPage.test.js, test/server.test.js) · 2026-12-09
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — `npm run test:web` and `npm run build` passed · 2026-12-09
- [x] [tester] Every E2E scenario passing in a real browser driven by the tester agent's browser tool against the running service ([existing-source-folder](../../features/existing-source-folder.md) Q7), with evidence recorded in the task — 3/3 scenarios passed (9/9 tests incl. AC1, AC2, AC3, AC4 and AC2 gap tests; headless Chrome over DevTools, the project's browser-suite pattern) · `E2E=1 node --test test/e2e-chat-page.test.js` · 2026-12-09
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
