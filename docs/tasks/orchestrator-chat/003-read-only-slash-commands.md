# 003. Read-only slash commands: /status, /running, /stuck, /help

- **Feature:** [orchestrator-chat](../../features/orchestrator-chat.md)
- **Status:** Todo
- **Assignee:** developer
- **Depends on:** 001; [project-status-digest](../../features/project-status-digest.md) tasks 002, 003
- **Branch / PR:** `feat/chat-read-commands` (PR not opened yet)

## Description
Add the command parser and the deterministic read-only commands, answered from the digest with no LLM call.

## Acceptance criteria
- [ ] AC1: `/status` replies with `renderDigestText` of all projects; `/status <project>` replies with the single-project digest including its status-file head; unknown project → "unknown project <id>; try /status".
- [ ] AC2: `/running` lists running and queued jobs with project, job id, elapsed and silent time, or "nothing is running".
- [ ] AC3: `/stuck` lists open requests as `#code project — reason — question`, or "no project needs an answer".
- [ ] AC4: `/help` lists all commands with one-line descriptions (including those added by tasks 004 and 005).
- [ ] AC5: An unknown `/command` replies "unknown command, see /help"; commands are case-insensitive; no claude process is spawned for any command.
- [ ] AC6: Until task 007 lands, free text gets the system reply "the assistant is not enabled yet; see /help".

## Implementation notes
- `src/chat/commands.js`: `parseCommand(text)` → `{name, args}` or null; handlers registered on the core from task 001.
- Replies are stored as `assistant` messages with `author: 'commands'` and `meta.command`.

## Unit tests
- `test/chatCommands.test.js`: parser cases (spacing, case, `#` codes recognised but delegated), each command output against a digest fixture, unknown command, no spawn (assert the injected runner is not called) (AC1–AC6).

## E2E scenarios
- **E2E-1** (AC1): As an admin, I want to type `/status`, so that every project's state is listed instantly.
- **E2E-2** (AC3): As an admin, I want to type `/stuck` while one project waits, so that I see its code and question.
- **E2E-3** (AC5): As an admin, I want to type `/foo`, so that I am pointed to `/help`.

## Completion checklist
- [ ] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria`
- [ ] [developer] Unit tests written for every AC and passing (`npm test`)
- [ ] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass
- [ ] [tester] Every E2E scenario passing in a real browser driven by the tester agent's browser tool against the running service ([existing-source-folder](../../features/existing-source-folder.md) Q7), with evidence recorded in the task
- [ ] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments
