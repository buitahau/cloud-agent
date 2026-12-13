# 012. Plain text in the project chat: answer the agent or start a new job

- **Feature:** [orchestrator-chat](../../features/orchestrator-chat.md)
- **Status:** Todo
- **Assignee:** developer
- **Depends on:** 009, 011; 010 for the browser E2E
- **Branch / PR:** `feat/project-chat-reply` (PR not opened yet)

## Description
Replace task 009's interim plain-text hint. In a project conversation, plain text goes to that project's agent. If the project has an open input request, the text answers it: the same session resumes in the same folder through `answerRequest`, which is the [agent-resume-needs-input](../../features/agent-resume-needs-input.md) AC8 path. If there is no open request, the text becomes the prompt of a new run on the project. A `/name` that is not a chat command (for example the repo's own `/implement-ticket …`) is treated as plain text too, so the repo's `.claude/` commands work from the project chat. Deploy projects always get a confirmation card first. This delivers agent-resume-needs-input AC18. Chat commands and `#N` keep working as in task 009.

## Acceptance criteria
- [ ] AC1: Given project P (`dev`) has an open request #N, when the admin sends plain text in `project:P` that is not handled by AC2 (i.e. #N has no options, or the text is not a bare integer), then #N is answered with the exact text, a resume job is queued, and the reply is "#N answered; resume job <id> queued" with a job link. For an advisory request (from a `failed` or `timeout` job) the reply is "#N (failed|timed-out job) resumed with your text; use /run <prompt> for a fresh job". The audit row `job.resume` has the admin as actor. If the request is no longer open when the answer is processed (a race with another answer), the reply is "#N: already answered or abandoned" and the text is not turned into a new run.
- [ ] AC2: Given #N has options and the plain text is a bare number `k` within the option range, then option `k` is used (as with `#N k`). A number outside the range gets the reply "#N: option k does not exist (1–m)", and nothing runs.
- [ ] AC3: Given P has no open request, when the admin sends plain text, then a new run with that text as prompt is queued on P (actor = admin, audited `job.create`), and the reply is "started job <id> on P" with a job link. If another job of P is running or queued, the reply adds "(queued behind <n> job(s))".
- [ ] AC4: Given P is a `deploy` project, then plain text creates a pending `answer` card (open request) or `run` card (no open request) with the exact text, and nothing runs until Confirm. Confirm and Cancel behave as in AC7/AC11 of the feature.
- [ ] AC5: Given P is disabled, then plain text gets "project is disabled" and nothing runs. Given the answer fails because the workspace changed (409 with the fresh-run fallback), the reply shows the error and a link to the job page to use "Fresh run with context".
- [ ] AC6: Given a project conversation, when the text starts with a `/name` that is not a chat command (`/status`, `/running`, `/stuck`, `/run`, `/answer`, `/abandon`, `/ask`, `/help`), then it is handled as plain text (AC1–AC5): the exact text answers the open request or becomes the prompt of a new run, so the repo's own slash commands work. In `web`, an unknown command still gets "unknown command, see /help".

## Implementation notes
- New handler `src/chat/projectAgent.js` (`createProjectAgentHandler({ requests, answer, actions, repos, getQueueInfo })`), registered after the command handler and before the orchestrator in `src/index.js`. It takes the message when `ctx.project` is set and the text is not a known chat command. Remove task 009's interim handler.
- AC6: `parseCommand` (`src/chat/commands.js`) matches any `/word`, and the command handler answers unknown ones with "unknown command, see /help". In a project conversation, the command handler must return falsy for unknown names (export the list of known names, or a `isKnownCommand(name)` helper) so the message falls through to this handler. Keep the `web` behaviour unchanged. `/ask` counts as known even before task 013 lands: until then, `/ask` in a project conversation replies "/ask is not available yet" and starts no run or orchestrator turn (unit test in AC6). Task 013 replaces this reply.
- Find the open request with `requests` (open request for `repo_id = P`; at most one by the unique index). Reuse `parseAnswer` and the deploy logic of `answerCmd` in `src/chat/commands.js`. Extract a shared helper rather than duplicating it.
- New run: `actions.runOn(ctx, P, text)` from task 009, which already handles deploy cards and disabled projects. Queue position comes from the digest's `run` info or the job store.
- Capability checks: `ctx.authorize('answer')` for answers and `ctx.authorize('run')` for runs (the web channel has both).
- AC1 race: the decision "answer vs run" is taken once, from the request state read at handling time. If `answer` returns 409 "already answered or abandoned", report it and do not fall back to a run.
- Advisory (`failed`/`timeout`) open requests are answered too (resume). This is the "answer directly" path the user asked for (Assumption, feature Q20). The AC1 reply makes the routing visible. A user who wants a fresh run instead uses `/run <prompt>`, which auto-abandons the advisory request when it starts (existing behaviour).
- Queueing edge case (existing behaviour, no new code): if plain text queues run B while job A of P is running, and A then ends with a request, the worker's dequeue guard fails B with "project waits for an answer to #N" (agent-resume-needs-input AC16). The project chat then shows the "#N needs your answer" card and a "job B failed" message; the admin answers #N and re-sends the instruction. README documents this.
- The project chat's empty-state hint (task 010) is updated to say: "Plain text goes to the agent: it answers its open question or starts a new job. Repo slash commands (e.g. /implement-ticket …) work too. Use /ask for questions (task 013)." Until 013 lands, leave out the `/ask` sentence.
- `/help` in a project conversation (task 009 AC3) ends with the plain-text rule: "Plain text (and repo slash commands such as /implement-ticket …) goes to the agent: it answers the open question #N, or starts a new job." `/help` in `web` is unchanged.

## Unit tests
- `test/projectAgent.test.js`: open request answered with text; advisory request reply wording; request closed between read and answer gives "already answered" and no job is created (AC1). Option number in and out of range (AC2). No open request starts a run, plus the queue suffix (AC3). Deploy project creates an answer card and a run card, and nothing runs (AC4). Disabled project, and the cwd-changed 409 fallback (AC5). Known commands and `#N` still go to the command handler, and `web` plain text still reaches the orchestrator.
- `test/chatCommands.test.js` (or `test/projectAgent.test.js`): in `project:P`, `/implement-ticket docs/tasks/x/003-foo.md` starts a run whose prompt is exactly that text (no open request) or answers the open request; in `web`, the same text gets "unknown command, see /help" (AC6). `/help` in `project:P` ends with the plain-text rule line, and `/help` in `web` does not contain it (AC6). Before task 013, `/ask what changed?` in `project:P` replies "/ask is not available yet" and creates no job and no orchestrator turn (AC6).

## E2E scenarios
- **E2E-1** (AC1): As an admin, I want to see the "#N needs your answer" card in project P's chat and type my answer as plain text, so that a resume job starts on the same session and its result later appears in the same chat.
- **E2E-2** (AC3): As an admin, I want to type "also add a CHANGELOG entry" in P's chat after its last job succeeded, so that a new job starts on P and its result appears in the chat when it finishes.
- **E2E-3** (AC4): As an admin, I want to type plain text in a deploy project's chat, so that a run card with my exact text appears and no job starts until I click Confirm.
- **E2E-4** (AC2): As an admin, I want to type an option number that does not exist for the open request, so that the chat tells me the valid range and no job starts.
- **E2E-5** (AC6): As an admin, I want to type `/<repo command> …` (a slash command that is not a chat command) in P's chat, so that a new job starts on P whose prompt is exactly my text instead of an "unknown command" reply.
- **E2E-6** (AC4): As an admin, I want to type a plain-text answer in a deploy project's chat while it shows "#N needs your answer", so that an answer card with my exact text appears and the resume job starts only after I click Confirm.

E2E setup: browser flows in the headless Chrome pattern, in P's chat drawer (task 010); E2E-1 checks that the resume job's `claude.session_id` equals the asking job's `session_id` and that its result matches `E2E_RESUME_EXPECT`; E2E-2 uses a short prompt and asserts on structure only; E2E-5 checks the created job's prompt via the admin API (any `/word` outside the chat command list; the repo does not need to define it, and the run result is not asserted); E2E-6 needs a deploy project with an open request (same setup as feature E2E-8) and asserts that no resume job exists before Confirm and one exists after. Knobs: [E2E harness and knobs](../../architecture/in-place-projects-and-orchestrator.md#e2e-harness-and-knobs).

## Completion checklist
- [ ] [developer] Every acceptance criterion (AC1–AC6) implemented and ticked in `## Acceptance criteria`
- [ ] [developer] Unit tests written for every AC and passing (`npm test`)
- [ ] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass
- [ ] [developer] Task 009's interim plain-text handler is removed, and its AC6 unit test is replaced by this task's tests
- [ ] [developer] README "Chat" section explains plain text in project chats (answer or new run; repo slash commands; deploy cards; the queued-run-fails-behind-a-request case)
- [ ] [tester] Every E2E scenario (E2E-1 to E2E-6) automated and passing in a real browser against the running service and claude CLI, with evidence recorded in the task
- [ ] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments
