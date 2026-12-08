# 001. Spike: verify the Claude CLI contract for resume and the orchestrator

- **Feature:** [agent-resume-needs-input](../../features/agent-resume-needs-input.md)
- **Status:** Done
- **Assignee:** developer
- **Depends on:** none
- **Branch / PR:** `docs/claude-cli-contract` (PR not opened yet)

## Description
Half-day time-boxed spike with real `claude -p` runs (uses the subscription) on the CLI version that will be pinned. Every later task that relies on CLI behaviour depends on these results. Output: a contract document and an updated fake claude so unit tests emulate the verified behaviour.

## Acceptance criteria
- [x] AC1: `docs/architecture/claude-cli-contract.md` records the exact CLI version, date, command lines used and the outcome (verified / failed / partly, with evidence excerpt) for each item:
  1. `-p --session-id <uuid>` then `-p --resume <uuid>` with a new prompt on stdin, same cwd: context kept.
  2. Resume from a different cwd fails (and how).
  3. `--max-turns` honoured; result `subtype=error_max_turns`.
  4. Resume after SIGKILL during a tool call.
  5. `--append-system-prompt` survives a resume (snapshot) and is not doubled.
  6. Presence and shape of `permission_denials` in the result line.
  7. Whether headless runs call `AskUserQuestion` (and the `tool_use` input shape).
  8. Orchestrator line `--tools "" --safe-mode --no-session-persistence --strict-mcp-config --permission-mode dontAsk --output-format json --json-schema <s> --model <m>` works with subscription login; the result field holding the structured output.
  9. `--max-budget-usd` under subscription login.
  10. `--restricted` combined with item 8.
- [x] AC2: For each failed item the doc states the fallback adopted by the plan (e.g. item 3 → rely on the job timeout; item 4 → "Resume (experimental)" + fresh run; item 8 schema → trailing `ACTION: {...}` line; item 9 → daily turn cap only).
- [x] AC3: The doc lists the "required flags" set used by the startup self-check (task 002), split into "listed in `--help`" and "hidden but verified".
- [x] AC4: `test-support/fake-claude.js` can: echo the received session flags in its output, honour `--resume` by reporting the same `session_id`, emit a `NEEDS_INPUT:`/`OPTIONS:` result, emit `subtype=error_max_turns`, emit an `AskUserQuestion` `tool_use` (if item 7 is verified), and return a structured-output result for `--json-schema` in the verified field.
- [x] AC5: No secrets, tokens or personal paths appear in the contract doc.

## Implementation notes
- Run in a throwaway folder; never against a real project. Record `claude --version` and `claude --help` excerpts.
- The contract doc follows `.claude/skills/docs-placement/templates/architecture.md` and is linked from `docs/architecture/ARCHITECTURE.md`.
- Known on 2.1.336 (from `--help`): `--session-id`, `-r/--resume`, `--fork-session`, `--append-system-prompt`, `--tools`, `--json-schema`, `--max-budget-usd` ("API calls"), `--no-session-persistence`, `--permission-prompts`, `--restricted` (refuses `bypassPermissions`), `--safe-mode`, `--system-prompt-snapshot` (default on). `--max-turns` is **not** listed. `PERMISSION_MODES` in `src/config.js` has no `default`; the orchestrator uses `dontAsk`.

## Unit tests
- `test/claudeRunner.test.js`: existing tests still pass with the extended fake claude (AC4); a new test asserts the fake echoes `--session-id`/`--resume` and emits the marker on request.

## E2E scenarios
N/A — spike and test-support only; the verified behaviour is exercised by the E2E scenarios of tasks 007 and 010.

## Completion checklist
- [x] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria` — AC1–AC5 ticked; real runs on CLI 2.1.336 (items 2 and 7 failed, fallbacks recorded) · 2026-12-08
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 319 pass, 0 fail · `npm test` · 2026-12-08; re-run in cycle 1, 319 pass, 0 fail
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — both pass · `npm run test:web`, `npm run build` · 2026-12-08; re-run in cycle 1, both pass
- [x] [tester] Every E2E scenario automated and passing (N/A — spike, no user-facing flow; E2E-n scenarios section is N/A) · 2026-12-08
- [x] [developer] `docs/architecture/claude-cli-contract.md` written and linked from `ARCHITECTURE.md` — checked by `test/claudeCliContract.test.js` · `npm test` · 2026-12-08
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
