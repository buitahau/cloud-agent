# 002. Channel allow-lists, redaction and rate limiting in the chat core

- **Feature:** [chat-channel-zalo](../../features/chat-channel-zalo.md)
- **Status:** Todo
- **Assignee:** developer
- **Depends on:** 001; [orchestrator-chat](../../features/orchestrator-chat.md) tasks 005, 007
- **Branch / PR:** `feat/channel-authz-redaction` (PR not opened yet)

## Description
Make the chat core safe for external channels before any adapter exists: config allow-lists mapped to capabilities, the external digest view and outbound redaction for non-web conversations, and a per-user rate limit. Testable with a fake channel.

## Acceptance criteria
- [ ] AC1: Config adds `CHAT_ZALO_GROUPS`, `CHAT_CONFIRMERS`, `CHAT_DEPLOY_APPROVERS` (comma lists; approvers must be a subset of confirmers, else startup error); names adjusted per task 001.
- [ ] AC2: `authorize(channel, author, capability)` for non-web channels: unknown conversation (group not allowed) → drop silently, nothing stored; read-only members get `chat` only; confirmers get `answer`, `run`, `abandon`, `confirm`; only approvers get `confirm_deploy`. Answer and abandon on a request whose project is `deploy` require `confirm_deploy` (refused with "deploy approver needed" otherwise); from an approver they create the task-005 pending card, which the approver confirms.
- [ ] AC3: Commands and confirms from a non-web channel require a request or action code; a bare "yes"/"ok" never confirms.
- [ ] AC4: For conversations not equal to `web`, `/status` and the LLM prompt use `view: 'external'`, and every outbound message passes `redactExternal` (absolute paths, URLs, token-like strings masked; job result text omitted).
- [ ] AC5: A per-author sliding window of 10 messages/minute: excess messages are dropped after one "slow down" notice; LLM turns from any channel count toward the daily cap.
- [ ] AC6: Audit actor for channel actions is `<channel>:<user id>`; `answered_by` stores the same.

## Implementation notes
- `src/config.js`, `src/chat/core.js`, `src/digest.js` (`redactExternal` already exists from the digest feature; extend patterns), `src/chat/actions.js`.
- New channel env vars are added to the secret-stripping list for claude/git child processes where they hold secrets.

## Unit tests
- `test/chatCore.test.js` with a fake `test` channel: unknown group dropped (AC2); read-only refused for answer/run/confirm; confirmer allowed; deploy confirm by approver only; `#12 1` and `/abandon 12` on a deploy project refused for a non-approver confirmer, accepted (card created) for an approver, dev-project answers allowed for any confirmer (AC2); bare "yes" ignored (AC3); outbound redaction and external digest (AC4); rate limit with fake clock (AC5); actor format (AC6).
- `test/config.test.js`: approver-not-subset error (AC1).

## E2E scenarios
N/A — no external channel exists yet; behaviour is exercised end to end by task 004's E2E scenarios.

## Completion checklist
- [ ] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria`
- [ ] [developer] Unit tests written for every AC and passing (`npm test`)
- [ ] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass
- [ ] [tester] Every E2E scenario automated and passing (N/A — no channel adapter yet)
- [ ] [developer] `.env.example` and README updated with the allow-list variables
- [ ] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments
