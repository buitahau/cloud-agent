# 003. Zalo adapter: inbound messages

- **Feature:** [chat-channel-zalo](../../features/chat-channel-zalo.md)
- **Status:** Todo
- **Assignee:** developer
- **Depends on:** 001, 002
- **Branch / PR:** `feat/zalo-inbound` (PR not opened yet)

## Description
Receive group messages from Zalo (long polling or webhook, per task 001), verify and dedupe them, and hand them to `core.handleInbound` with conversation `zalo:<group id>`.

## Acceptance criteria
- [ ] AC1: Inbound mode per task 001: a poller with backoff, or `POST /channels/zalo/webhook` mounted before `express.json` with a raw body.
- [ ] AC2: Webhook mode: the signature is verified on the raw body with a constant-time compare; invalid → 401; timestamp outside the replay window (default 5 min) → 400; nothing stored in either case.
- [ ] AC3: Each event id is processed at most once (dedupe store with TTL ≥ replay window).
- [ ] AC4: Group messages map to `handleInbound({conversationId: 'zalo:<group>', channel: 'zalo', author: <user id>, text})`; non-text events and messages from the bot itself are ignored.
- [ ] AC5: Secrets (bot token, webhook secret) are never logged and are stripped from claude/git child env.

## Implementation notes
- `src/channels/zalo.js` (`start(app)` for webhook or `start()` for polling); wiring in `src/index.js` only when the Zalo env vars are set.
- Reverse-proxy note in README: expose only the webhook path.
- The dashboard conversation selector is task 005; here inbound messages are checked through `GET /admin/api/chat/messages?conversation=zalo:<group>`.
- E2E knobs `E2E_ZALO_GROUP` etc. (see [E2E harness and knobs](../../architecture/in-place-projects-and-orchestrator.md#e2e-harness-and-knobs)).

## Unit tests
- `test/zaloChannel.test.js`: signature valid/invalid, replay window, dedupe, mapping, ignored event types, bot's own messages (AC1–AC4); env stripping (AC5).
- Use recorded sample payloads from the docs (no network).

## E2E scenarios
- **E2E-1** (AC4): As a member of the allow-listed test group, I want to send `/stuck`, so that the service receives it: the message is returned by `GET /admin/api/chat/messages?conversation=zalo:<group>` with my user id as author.
- **E2E-2** (AC2): As an attacker, I want to post a forged webhook payload, so that it is rejected with 401 and nothing appears in the chat.

## Completion checklist
- [ ] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria`
- [ ] [developer] Unit tests written for every AC and passing (`npm test`)
- [ ] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass
- [ ] [tester] Every E2E scenario automated and passing against the real service with the test Zalo group
- [ ] [developer] README "Tests" section documents the E2E knob(s) `E2E_ZALO_GROUP`, `E2E_ZALO_CONFIRMER`, `E2E_ZALO_APPROVER` and `E2E_ZALO_READONLY`
- [ ] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments
