# 010. Repo page "Chat" button and project chat drawer

- **Feature:** [orchestrator-chat](../../features/orchestrator-chat.md)
- **Status:** Done
- **Assignee:** developer
- **Depends on:** 009
- **Branch / PR:** `feat/project-chat-drawer` (PR not opened yet)

## Description
Add a "Chat" button on the dashboard repo page, right after the "Run" button from [agent-resume-needs-input](../../features/agent-resume-needs-input.md) task 011. It opens a drawer with that project's conversation (`project:<id>`). The drawer reuses the global chat page's `MessageList`, `Composer`, `RequestCard` and `ActionCard`, so it looks and works like the global chat. This delivers agent-resume-needs-input AC17. This task is frontend only; the API comes from task 009.

## Acceptance criteria
- [x] AC1: `RepoPage` shows a "Chat" button directly after "Run". It is enabled for enabled and disabled projects, so history stays readable. A red dot badge is shown while the project has an open input request.
- [x] AC2: Clicking it opens a right-side drawer titled "Chat — <repo id>". The drawer loads `GET /admin/api/chat/messages?conversation=project:<id>` and shows only that project's messages, with request cards and action cards that work as on `/admin/chat` (option buttons, answer box, Abandon, Confirm, Cancel, job links).
- [x] AC3: The composer posts with `conversation: 'project:<id>'`. It has the same behaviour as the global composer: Enter sends, Shift+Enter adds a newline, an 8 kB counter blocks longer text, and errors are shown inline. For a disabled project the composer is disabled with the note "Project is disabled; enable it to send messages".
- [x] AC4: Polling runs only while the drawer is open, using the same intervals as the global chat (1.5 s while a reply is pending, otherwise 5 s). Closing the drawer stops polling, and reopening it shows messages that arrived in between.
- [x] AC5: An empty project conversation shows the hint "Messages about <repo id> appear here. Type /help for commands." The global `/admin/chat` page keeps showing only the `web` conversation.
- [x] AC6: Opening `/admin/repos/<id>?chat=1` opens the drawer directly, and closing the drawer removes `chat=1` from the URL.

## Implementation notes
- `web/src/hooks/useChatMessages.ts`: take `conversation` (default `'web'`) and an `enabled` flag. Reset the cursor and messages when the conversation changes.
- `web/src/api/queries.ts`: `fetchChatAfter(after, conversation)` and `sendChatMessage(text, conversation)`. Update the types in `web/src/api/types.ts`.
- New `web/src/components/chat/ProjectChatDrawer.tsx` (Ant Design `Drawer`, width about 560 px, `destroyOnHidden` so polling stops). `ChatPage.tsx` keeps calling the hook with the defaults.
- `web/src/pages/RepoPage.tsx`: add the button next to Run (`MessageOutlined` icon, `Badge dot`). The open-request state comes from the existing `useOpenRequests(repoId)`. Read and write `chat=1` with `useSearchParams`.
- The empty-state hint text comes from a prop. The "/help" hint of the global page stays the same.
- No `dangerouslySetInnerHTML` (the existing server test scans `web/src`).

## Unit tests
- `npm run test:web` (tsc) for the hook's conversation parameter, the drawer and the repo page changes (AC1–AC6).
- `test/chatPage.test.js` (or a new `test/projectChatDrawer.test.js`, using the existing pure helpers in `web/src/lib/chat`): the cursor resets when the conversation changes, and the poll gate does not run while disabled (AC4).
- `test/server.test.js`: the `dangerouslySetInnerHTML` scan covers the new component (AC2).

## E2E scenarios
- **E2E-1** (AC1, AC2, AC3): As an admin, I want to open a project's repo page, click "Chat" next to "Run" and send `/status`, so that the drawer shows my message and a reply about that project only.
- **E2E-2** (AC2, AC5): As an admin, I want to send a message in project A's drawer and then open the global Chat page and project B's drawer, so that neither of them shows the message.
- **E2E-3** (AC1, AC2): As an admin, I want to see a red dot on "Chat" while project A has an open request and click an option on the request card in the drawer, so that a resume job starts and the dot disappears.
- **E2E-4** (AC3): As an admin, I want to open the chat of a disabled project, so that I can read its history but the composer is disabled with the "Project is disabled" note.

E2E setup: browser flows driven by the tester agent's browser tool, following the headless Chrome suite pattern of `test/e2e-chat-page.test.js` ([existing-source-folder](../../features/existing-source-folder.md) Q7). E2E-3 uses `E2E_NEEDS_INPUT_PROMPT`. E2E-4 disables `E2E_REPO` through `PATCH /admin/api/repos/:id` with `{"enabled": false}` and re-enables it in an `after`/`finally` hook, so a failure never leaves the repo disabled; it runs last in the file. Knobs: [E2E harness and knobs](../../architecture/in-place-projects-and-orchestrator.md#e2e-harness-and-knobs).

## Completion checklist
- [x] [developer] Every acceptance criterion (AC1–AC6) implemented and ticked in `## Acceptance criteria` — done · 2026-12-14
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 740/740 pass, `test/projectChatDrawer.test.js` drives `createChatPoller` with fake fetch and timers · `npm test` · 2026-12-14
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — both passed · `npm run test:web`, `npm run build` · 2026-12-14
- [x] [developer] README dashboard section mentions the repo-page Chat button
- [x] [tester] Every E2E scenario (E2E-1 to E2E-4) automated and passing in a real browser (headless Chrome, hermetic service instance with fake claude for the open request), with evidence recorded in the task — 6/6 passed (E2E-1..4 plus AC4 and AC6 gap tests, `test/e2e-project-chat-drawer.test.js`) · `E2E=1 node --test test/e2e-project-chat-drawer.test.js` · 2026-12-14
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
