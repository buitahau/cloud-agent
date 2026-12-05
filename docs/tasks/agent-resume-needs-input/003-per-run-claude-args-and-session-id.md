# 003. Per-run claude args, pre-assigned session id and the needs-input protocol

- **Feature:** [agent-resume-needs-input](../../features/agent-resume-needs-input.md)
- **Status:** Todo
- **Assignee:** developer
- **Depends on:** 001
- **Branch / PR:** `feat/per-run-claude-args` (PR not opened yet)

## Description
Make `claudeRunner` build its args per call so a run can be "new" (pre-assigned `--session-id` + protocol) or "resume" (`--resume`). Add the job fields `session_id`, `resume_of`, `request_id` and `actor`. The protocol must ship on every new run from the day this merges, because the system-prompt snapshot means it cannot be added later on resume.

## Acceptance criteria
- [ ] AC1: `src/protocol.js` exports `PROTOCOL_VERSION` and the exact `PROTOCOL` text from the feature spec.
- [ ] AC2: `claudeRunner.run({prompt, cwd, sessionId})` (new run) passes `--session-id <sessionId> --append-system-prompt <PROTOCOL>` in addition to the existing args; `run({..., resumeSessionId})` passes `--resume <id>` and no `--append-system-prompt`; `-c/--continue` is never passed.
- [ ] AC3: Every new job gets `session_id = randomUUID()` at creation (visible in job JSON before claude starts); `job.claude.session_id` reported by claude must equal it, and a mismatch is logged.
- [ ] AC4: Jobs carry `resume_of`, `request_id` (both `null` for new runs) and `actor` (`api` for `POST /:repo/run-agent`); the fields round-trip through `create`, `snapshot`, `hydrate` (JSONL), `toPublic` and `toSummary`.
- [ ] AC5: Existing behaviour is unchanged otherwise (permission mode, max turns, stream-json parsing, env stripping).

## Implementation notes
- `src/claudeRunner.js`: move `buildClaudeArgs` call into `run()`; keep `buildClaudeArgs(p)` pure with new optional params.
- `src/jobStore.js`: new fields; `src/worker.js` passes `sessionId` / `resumeSessionId` from the job; `src/server.js` sets `actor: 'api'`.
- Old JSONL lines without the fields hydrate with `null`.

## Unit tests
- `test/claudeRunner.test.js`: args for new vs resume (AC2), protocol text constant (AC1).
- `test/jobStore.test.js` / `test/jobPersistence.test.js`: fields round-trip, old lines hydrate (AC4).
- `test/worker.test.js`: fake claude receives the pre-assigned session id (AC3); existing worker tests pass (AC5).

## E2E scenarios
- **E2E-1** (AC2, AC3): As an API caller, I want to run a prompt and read the job, so that `session_id` is set before the run starts and equals the session claude reports at the end.

## Completion checklist
- [ ] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria`
- [ ] [developer] Unit tests written for every AC and passing (`npm test`)
- [ ] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass
- [ ] [tester] Every E2E scenario automated in `test/e2e.test.js` and passing against the real service (`npm run test:e2e`)
- [ ] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments
