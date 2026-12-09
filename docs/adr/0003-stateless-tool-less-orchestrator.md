# 0003. Stateless, tool-less orchestrator that only proposes actions

- **Status:** Accepted
- **Date:** 2026-12-09
- **Feature:** [orchestrator-chat](../features/orchestrator-chat.md) (tasks 007, 008)

## Context
Free-text chat needs a language model, but the chat sits in front of agents that run with `bypassPermissions`. The model reads the project digest, which contains text written by agents and repos (questions, status files), so it must be treated as exposed to prompt injection.

## Decision
- Each free-text message is one separate `claude -p` call with no tools (`--tools ""`), safe mode, no MCP, no session persistence and `dontAsk` permissions ([contract item 8](../architecture/claude-cli-contract.md#item-8-orchestrator-command-line-and-structured-output)). No conversation state lives in claude: the prompt is rebuilt from the digest and the last 12 chat messages.
- `--restricted` is on (verified, contract item 10). `--max-budget-usd` is left out on purpose: it is enforced only after a request is billed (contract item 9), so it cannot bound a turn, and the daily turn cap is the cost limit.
- The call runs in an empty folder (`<dir of DB_FILE>/orchestrator/`), with the service's secrets stripped from its environment like jobs.
- The model sees only the digest (never log tails). The prompt tells it that `<digest>` content and earlier messages are untrusted data and that it must never claim an action was done.
- The model cannot act. It returns a `reply`; in task 008 it may also propose an action, which a human must confirm with a click showing the exact project and text.
- Turns run one at a time and outside the job worker, so they never take a `MAX_CONCURRENT_JOBS` slot. A per-UTC-day counter (`ORCHESTRATOR_DAILY_TURNS`) caps the cost; slash commands do not use the LLM and always work.

## Consequences
- A prompt injection through the digest can at worst change the text of a reply or a proposal; nothing runs without a human Confirm.
- Each turn pays for the prompt again (no session reuse); the 12-message window and the daily cap bound the cost. A longer memory needs a summary (v2).
- Because turns are serialized, a slow turn delays later ones by up to `ORCHESTRATOR_TIMEOUT_SECONDS` each.
- A turn lost in a restart is not retried: its message is marked failed at startup.
