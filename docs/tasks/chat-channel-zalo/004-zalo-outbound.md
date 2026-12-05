# 004. Zalo adapter: outbound messages and notifications

- **Feature:** [chat-channel-zalo](../../features/chat-channel-zalo.md)
- **Status:** Todo
- **Assignee:** developer
- **Depends on:** 003
- **Branch / PR:** `feat/zalo-outbound` (PR not opened yet)

## Description
Send replies and notifications to Zalo groups through `subscribeOutbound`, formatted as plain text with numbered options and codes, and add the allowed groups to the notifier's conversation list.

## Acceptance criteria
- [ ] AC1: Every assistant/system message stored for a `zalo:<group>` conversation is sent to that group (already redacted by task 002); send failures are retried up to 3 times with backoff, then logged.
- [ ] AC2: Request messages read "#12 project-a needs your answer: <question ≤200 chars>" followed by numbered options and "Reply #12 <n> or #12 <text>".
- [ ] AC3: Action cards read "Action A7: <type> on <project>: <text ≤500 chars>. Reply `confirm A7` or `cancel A7`" (deploy projects marked "[deploy — approver needed]"); `confirm A7` / `cancel A7` are handled as commands with the task-002 capability checks.
- [ ] AC4: The notifier posts to every group in `CHAT_ZALO_GROUPS` as well as `web`.
- [ ] AC5: Messages longer than the platform limit (from task 001) are split or truncated with "…(see dashboard)".

## Implementation notes
- `src/channels/zalo.js` `send()`; `src/notifier.js` conversation list from config; `src/chat/commands.js` adds `confirm <code>` / `cancel <code>` (action code = chat message id, shown as `A<id>`).

## Unit tests
- `test/zaloChannel.test.js` with a fake HTTP sender: formatting of requests and actions, retry/backoff, length limit (AC1–AC3, AC5); `test/notifier.test.js`: zalo conversations included (AC4); `test/chatCommands.test.js`: `confirm A7` capability checks (AC3).

## E2E scenarios
- **E2E-1** (AC2, AC4): As a confirmer in the test group, I want to receive a "needs your answer" message with numbered options when a job asks for input, so that I can reply `#N 1` and later receive "#N resolved".
- **E2E-2** (AC3): As a deploy approver, I want to reply `confirm A<n>` to a deploy action card, so that the job starts; a confirmer who is not an approver is refused.
- **E2E-3** (AC1): As a group member, I want to ask `/status`, so that I receive a redacted status list.
- **E2E-4** (AC3): As a confirmer who is not a deploy approver, I want to reply `#N 1` to a request of a deploy project, so that I am told "deploy approver needed" and no job starts; when the deploy approver then sends `#N 1`, an `Action A<n>` message appears, and `confirm A<n>` from the approver starts the resume job.

## Completion checklist
- [ ] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria`
- [ ] [developer] Unit tests written for every AC and passing (`npm test`)
- [ ] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass
- [ ] [tester] Every E2E scenario automated and passing against the real service with the test Zalo group
- [ ] [developer] README documents Zalo setup, env vars and the reverse-proxy rule
- [ ] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments
