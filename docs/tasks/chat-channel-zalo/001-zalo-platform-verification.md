# 001. Verify the Zalo group-bot platform and decide Zalo vs Telegram pilot

- **Feature:** [chat-channel-zalo](../../features/chat-channel-zalo.md)
- **Status:** Todo
- **Assignee:** developer
- **Depends on:** none (can run any time; code tasks wait for it)
- **Branch / PR:** `docs/zalo-channel-verification` (PR not opened yet)

## Description
Half-day documentation check of Zalo's current official docs. Nothing about Zalo has been verified so far. Write the findings and a go/no-go decision before any adapter code.

## Acceptance criteria
- [ ] AC1: `docs/architecture/zalo-channel.md` (from the architecture template) answers, each with a link to the official doc and the date read: Zalo Bot Platform vs Official Account; can a bot join a normal group and read all messages or only mentions; long polling vs webhook only; signature scheme and replay protection; rate limits, message windows, quotas, paid/approval tiers; token lifetime and refresh.
- [ ] AC2: It states the decision: Zalo direct, or a Telegram pilot first (only if Zalo groups are blocked, gated, paid or slow to approve), with the reason; an ADR `docs/adr/NNNN-chat-channel-platform.md` (next free number) records it.
- [ ] AC3: It confirms no unofficial personal-account library will be used and explains why (ToS, ban risk, shell-capable agent behind the bot).
- [ ] AC4: It lists the final env var names and the inbound mode for tasks 003 and 004; the feature spec's API section is updated accordingly.

## Implementation notes
- Documentation only. Do not create bots or accounts with personal data; if a sandbox bot is needed, ask the admin (record as an open question).

## Unit tests
- N/A — documentation task; no code changes (AC1–AC4 verified by review).

## E2E scenarios
N/A — documentation task with no user-facing flow.

## Completion checklist
- [ ] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria`
- [ ] [developer] Unit tests written for every AC and passing (N/A — documentation only)
- [ ] [developer] Lint, type-check, and build pass (N/A — no code changes)
- [ ] [tester] Every E2E scenario automated and passing (N/A — no user-facing flow)
- [ ] [developer] Architecture doc and ADR written and linked from the feature spec
- [ ] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments
