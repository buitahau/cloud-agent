# 001. Chat storage, channel-agnostic core and messages API

- **Feature:** [orchestrator-chat](../../features/orchestrator-chat.md)
- **Status:** Done
- **Assignee:** developer
- **Depends on:** none
- **Branch / PR:** `feat/chat-core` (PR not opened yet)

## Description
Add the `chat_messages` table, a small store, the channel seam (`handleInbound` / `subscribeOutbound` / `authorize`) and the admin routes to post and poll messages. In this task every user message that is not handled gets a system reply "commands are not available yet" (replaced by tasks 003 and 007).

## Acceptance criteria
- [x] AC1: An appended migration creates `chat_messages` and its index exactly as in the feature spec; `repo_secrets` rows survive.
- [x] AC2: `chatStore`: `append(msg)` returns the id; `listAfter(conversationId, afterId, limit≤200)`; `setActionState(id, from, to)` returns whether exactly one row changed (optimistic); `prune(conversationId, keep=5000)`.
- [x] AC3: `core.handleInbound({conversationId, channel, author, text})` rejects empty or > 8 kB text (400), checks `authorize(channel, author, 'chat')`, stores the user message, and routes it through a pluggable handler list; every stored assistant/system message is passed to `subscribeOutbound` listeners.
- [x] AC4: `POST /admin/api/chat/messages {text: string}` → 202 `{id: number}` (Basic auth + `csrfGuard`), author = admin user, conversation `web`; `GET /admin/api/chat/messages?conversation=web&after=<id>&limit=` returns messages in id order with `meta` parsed.
- [x] AC5: Pruning runs at startup and every 24 h, keeping the newest 5000 messages per conversation.
- [x] AC6: `handleInbound` stores the user message with `meta.pending = true`; when a handler stores the reply for it (assistant or system message, including the stub reply of this task), `meta.pending` is cleared on the user message in the same transaction; `GET` returns the current value.

## Implementation notes
- `src/db/migrations.js` (append), `src/chatStore.js`, `src/chat/core.js`, `src/admin.js`, `src/index.js` wiring.
- `authorize` for `web`: always allowed (Basic auth already passed); the signature takes a capability (`chat`, `answer`, `run`, `confirm`, `confirm_deploy`) for later channels.
- Keep `meta` JSON small; never store secrets.

## Unit tests
- `test/db.test.js`: migration (AC1).
- `test/chatStore.test.js`: append/list/after/limit, optimistic `setActionState`, prune (AC2, AC5).
- `test/chatCore.test.js`: validation, authorize denial, handler routing, outbound listener called for assistant/system only (AC3); `meta.pending` true after store, false after the reply, and still true while an async handler has not replied (AC6).
- `test/server.test.js`: routes, CSRF, ordering (AC4).

## E2E scenarios
- **E2E-1** (AC4): As an admin, I want to post a chat message through the admin API and poll for messages after its id, so that I see my message followed by the system reply.

## Completion checklist
- [x] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria` — AC1–AC6 covered · 2026-12-09
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 515 pass, 0 fail · `npm test` · 2026-12-09
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — tsc clean · `npm run test:web`; build ok · `npm run build` · 2026-12-09
- [x] [developer] Migration applied on a copy of a real DB with tokens intact — file-backed v4 DB built with `develop` code (repo + encrypted token), copied, opened with this branch: user_version 4 -> 5, chat_messages + index present, token hint `abcd` unchanged and `getToken` decrypts · scratch scripts using `migrate()`/`createRepoStore` on a file DB · 2026-12-09
- [x] [tester] Every E2E scenario automated in `test/e2e-orchestrator-chat.test.js` and passing against the real service — 5/5 passed · `E2E=1 node --test test/e2e-orchestrator-chat.test.js` · 2026-12-09
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
