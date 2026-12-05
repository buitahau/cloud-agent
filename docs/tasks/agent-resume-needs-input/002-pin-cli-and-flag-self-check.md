# 002. Pin the Claude CLI version and self-check its flags at startup

- **Feature:** [agent-resume-needs-input](../../features/agent-resume-needs-input.md)
- **Status:** Todo
- **Assignee:** developer
- **Depends on:** 001
- **Branch / PR:** `chore/pin-claude-cli` (PR not opened yet)

## Description
Replace `ARG CLAUDE_CODE_VERSION=latest` in the Dockerfile with the version verified in task 001, and add a startup check that runs `claude --help` once and fails fast if any required listed flag is missing.

## Acceptance criteria
- [ ] AC1: The Dockerfile default `CLAUDE_CODE_VERSION` equals the version recorded in `claude-cli-contract.md`; the build arg can still override it.
- [ ] AC2: At startup, after `checkClaudeAuth`, the service runs `claude --help` (timeout 10 s) and checks the "listed" required flags from the contract; missing flags produce one startup error listing all of them.
- [ ] AC3: Hidden-but-verified flags (e.g. `--max-turns`) are not checked against `--help` and do not fail startup.
- [ ] AC4: If `claude --help` cannot run, startup fails with the same message style as the existing auth check.
- [ ] AC5: README documents the pinned version and how to bump it (re-run the spike checklist first).

## Implementation notes
- `src/claudeAuth.js` (or a sibling `claudeFlags.js`) using `src/lib/processRunner.js` and `buildClaudeEnv` (secrets stripped). Export the required-flag list as a frozen constant so tests and the contract stay aligned.
- `test-support/fake-claude.js`: support `--help` with a configurable flag list.

## Unit tests
- `test/claudeAuth.test.js` (or `claudeFlags.test.js`): all flags present → ok (AC2); two missing → one error naming both (AC2); hidden flag absent → ok (AC3); binary fails → error (AC4).
- `test/startup.test.js`: startup aborts on missing flag.

## E2E scenarios
N/A — startup check; the E2E suite starts the real service, so a broken pin would fail every E2E run (implicitly covered).

## Completion checklist
- [ ] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria`
- [ ] [developer] Unit tests written for every AC and passing (`npm test`)
- [ ] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass
- [ ] [developer] `docker compose build` succeeds with the pinned default
- [ ] [tester] Every E2E scenario automated and passing (N/A — no user-facing flow)
- [ ] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments
