# Claude CLI contract architecture

- **Last updated:** 2026-12-08
- **CLI version tested:** 2.1.336 (Claude Code), pinned in the Dockerfile (task 002)
- **Related ADRs:** [ADR-0002](../adr/0002-resume-jobs-skip-git-sync.md); plan: [in-place-projects-and-orchestrator](in-place-projects-and-orchestrator.md)

## Overview
The behaviour of the `claude` CLI that resume, stuck detection and the orchestrator rely on, verified with real `claude -p` runs on a subscription login (`authMethod: claude.ai`). `test-support/fake-claude.js` emulates it. Re-run this checklist before changing the pinned version.

## Components
| Component | Responsibility | Tech |
|---|---|---|
| `claude` CLI | Headless agent runs, session storage, resume | 2.1.336 |
| `src/claudeRunner.js` | Spawns the CLI and parses the result line | Node |
| `test-support/fake-claude.js` | Emulates this contract in unit tests | Node |

## Data flow
The prompt goes in on stdin; the CLI prints NDJSON (`stream-json`) or one object (`json`) ending in a `type: "result"` line.

### Method
- Throwaway folders only, never a real project. `<dir-a>`, `<dir-b>` are such folders; `<uuid>` is a fresh UUID.
- `CLAUDE*` and `ANTHROPIC*` env vars were removed from the child.
- Unless a command shows otherwise: `<base>` = `--output-format stream-json --verbose --model haiku --strict-mcp-config --permission-mode dontAsk --max-turns 5`.
- Not covered: the service's usual `bypassPermissions` mode and default model (the spike did not need to widen permissions). Item 1 is to be re-verified under `bypassPermissions` and the default model by the task 007 E2E resume scenario (E2E-1); no planned scenario re-verifies items 4 and 5 there.

## Verified items

### Item 1: new session then resume in the same cwd
- **Command:** `claude -p --session-id <uuid> <base>`, then `claude -p --resume <uuid> <base>` (both in `<dir-a>`, prompt on stdin)
- **Outcome:** Verified
- **Evidence:** first run told "codeword PINEAPPLE-42"; the resume answered `"result":"PINEAPPLE-42"` with the same `session_id`.
- Related: reusing an id with `--session-id` exits 1 with `Error: Session ID <uuid> is already in use.` (plain text, no result line). Resuming an unknown id exits 1 with `subtype:"error_during_execution"`, `startup_failure_reason:"resume_target_not_found"`, `errors:["No conversation found with session ID: <uuid>"]`.

### Item 2: resume from a different cwd fails
- **Command:** `claude -p --resume <uuid> <base> --allowedTools "Bash(pwd)"` in `<dir-b>` (tried with plain folders and with two separate git repos)
- **Outcome:** Failed. The resume **succeeds**: context is kept and tools run in the new cwd.
- **Evidence:** `exit 0`; `pwd` printed `<dir-b>`; "The codeword is MANGO-7."
- **Fallback:** the CLI gives no protection, so the service must enforce it: store the realpath with the request and refuse to resume (409, offer "fresh run with context") when the current workspace realpath differs (feature AC9, task 007).

### Item 3: `--max-turns` and `error_max_turns`
- **Command:** `claude -p --session-id <uuid> <base> --max-turns 1 --allowedTools Read` with a two-step Read prompt
- **Outcome:** Verified
- **Evidence:** `exit 1`, `"subtype":"error_max_turns","is_error":true,"num_turns":2,"terminal_reason":"max_turns","errors":["Reached maximum number of turns (1)"]`; no `result` field.

### Item 4: resume after SIGKILL during a tool call
- **Command:** `claude -p --session-id <uuid> <base> --allowedTools "Bash(./slow.sh)"`, SIGKILL of claude's process group while the script slept, then `claude -p --resume <uuid> <base>`
- **Outcome:** Verified
- **Evidence:** killed run returned -9 with no result line; the resume exited 0: "The codeword is KIWI-9. The last command, `./slow.sh`, was interrupted."
- **Warning:** the Bash tool's child runs in its own process group. After SIGKILL it kept running (orphan); after SIGTERM claude exited 143 and no child survived. `processRunner` sends SIGTERM first; if the SIGKILL escalation is ever reached, a tool process may still be changing the folder. Tracked as the "orphaned tool processes" item in the [backlog](in-place-projects-and-orchestrator.md#backlog-not-planned-as-tasks-yet).

### Item 5: `--append-system-prompt` survives a resume, not doubled
- **Command:** `claude -p --session-id <uuid> <base> --append-system-prompt "ZZMARK-ALPHA: ..."`, then three `--resume <uuid>` runs: without the flag, with the same text, with `ZZMARK-BETA` text
- **Outcome:** Verified
- **Evidence:** every resume quoted `ZZMARK-ALPHA` exactly once; BETA never appeared. The first text is snapshotted and later text is ignored.
- Limit (from `--help`, not tested): the snapshot lasts "until the conversation is compacted".

### Item 6: `permission_denials` in the result line
- **Command:** `claude -p <base>` asked to run `touch denied.txt` with Bash not allowed
- **Outcome:** Verified. Always present (`[]` when nothing was denied).
- **Evidence:** `"permission_denials":[{"tool_name":"Bash","tool_use_id":"toolu_...","tool_input":{"command":"touch denied.txt","description":"..."}}]`; the run still ends `subtype:"success"`.

### Item 7: headless runs call `AskUserQuestion`
- **Command:** `claude -p <base>` asked to use `AskUserQuestion`; and `claude -p --tools AskUserQuestion --permission-mode bypassPermissions --output-format stream-json --verbose --model haiku`
- **Outcome:** Failed. The tool does not exist in headless runs.
- **Evidence:** absent from the `init` tool list; ToolSearch returned "No matching deferred tools found"; with `--tools AskUserQuestion` the list was `[]`. No `tool_use` input shape could be recorded.
- **Fallback:** no `AskUserQuestion` rule in the stuck detector (task 004 AC2); rely on the `NEEDS_INPUT:` marker. The fake does not emit it.

### Item 8: orchestrator command line and structured output
- **Command:** `claude -p --tools "" --safe-mode --no-session-persistence --strict-mcp-config --permission-mode dontAsk --output-format json --json-schema <s> --model haiku`
- **Outcome:** Verified
- **Evidence:** `exit 0`, `"subtype":"success","num_turns":2,"result":"{\"answer\":\"4\"}","structured_output":{"answer":"4"}`. Read the object from **`structured_output`**.

### Item 9: `--max-budget-usd` under subscription login
- **Command:** item 8 line plus `--max-budget-usd 0.000001`, and plus `--max-budget-usd 5`
- **Outcome:** Verified. Enforced against the notional `total_cost_usd`.
- **Evidence:** tiny budget: `exit 1`, `"subtype":"error_max_budget_usd","terminal_reason":"budget_exhausted","errors":["Reached maximum budget ($0.000001)"]`; budget 5 succeeded. The check runs after a request is billed, so spend can overshoot by one request.

### Item 10: `--restricted` with the item 8 line
- **Command:** item 8 line plus `--restricted`
- **Outcome:** Verified
- **Evidence:** `exit 0`, `"structured_output":{"answer":"6"}`. With `--permission-mode bypassPermissions` it refuses: `Error: bypassPermissions not supported in restricted mode`.

## Impact on later tasks
| Where | Finding | Consequence |
|---|---|---|
| [Task 004](../tasks/agent-resume-needs-input/004-stuck-detector-attention.md) AC2, spec stuck-detection rule 5 | Item 7 failed | The `AskUserQuestion` rule is absent. |
| [Task 007](../tasks/agent-resume-needs-input/007-answer-request-resume-job.md) AC3 | Item 2 failed | The service's realpath check is the only guard against resuming in another folder; task 007 E2E-4 covers it. |
| [Task 010](../tasks/agent-resume-needs-input/010-job-page-attention-reply-ui.md) AC3 and E2E-4, [spec](../features/agent-resume-needs-input.md) AC15 and Q2 | Item 4 passed (under `dontAsk`, haiku) | The reason for the "Resume (experimental)" label no longer holds. Dropping it is a decision for the user; until then those requirements stand as written. |
| [orchestrator-chat task 008](../tasks/orchestrator-chat/008-llm-action-proposals.md) AC1 | Item 8 verified | `--json-schema` is usable: read `structured_output`; the `ACTION: {...}` line fallback is not needed. |

## Required flags
Used by the startup self-check (task 002). An unknown flag makes the CLI exit 1 with `error: unknown option '<flag>'`.

### Listed in `--help`
Checked at startup: `--print`, `--output-format`, `--verbose`, `--permission-mode`, `--session-id`, `--resume`, `--append-system-prompt`, `--tools`, `--safe-mode`, `--no-session-persistence`, `--strict-mcp-config`, `--json-schema`, `--model`, `--max-budget-usd`, `--restricted`.

### Hidden but verified
Not checked against `--help`: `--max-turns`.

## Data model
Sessions are saved as `<config dir>/projects/<encoded cwd>/<session id>.jsonl`. Resume depends on that file, so the config directory must persist across restarts and deploys.

## Integrations
Claude subscription login stored on the machine; no API key.

## Non-functional concerns
- Security: a session can be resumed from any folder (item 2), so only service-created session ids and a matching realpath may be resumed.
- Failure modes: see the orphan warning in item 4 and the error shapes in items 1, 3 and 9.
