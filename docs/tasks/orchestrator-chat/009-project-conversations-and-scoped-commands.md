# 009. Project conversations and project-scoped commands

- **Feature:** [orchestrator-chat](../../features/orchestrator-chat.md)
- **Status:** Done
- **Assignee:** developer
- **Depends on:** 005 (Done); [agent-resume-needs-input](../../features/agent-resume-needs-input.md) 006/007 (Done)
- **Branch / PR:** `feat/project-chat-api` (PR not opened yet)

## Description
Backend for one chat conversation per project, with the id `project:<repo id>`. The admin chat API can post to and read from a project conversation. Slash commands sent there act on that project by default. Deleting a project's conversation together with the project is task 011. This task replaces the "single `web` conversation" assumption (feature Q1). The global `web` conversation does not change. Plain text in a project conversation gets an interim hint in this task; task 012 replaces the hint with answer-or-run routing. The repo-page Chat button that uses this API is task 010; it sits beside the Run button of [agent-resume-needs-input](../../features/agent-resume-needs-input.md) task 011.

## Acceptance criteria
- [x] AC1: `POST /admin/api/chat/messages {text, conversation?}` accepts `conversation` = `web` (the default when the field is missing) or `project:<id>`. If `<id>` is a valid repo id with no repo behind it, the response is 404 `{"error": "project not found"}`. Any other value returns 400 `{"error": "conversation is invalid"}`. A valid post returns 202 `{id}`, and the message is stored with `conversation_id = 'project:<id>'`.
- [x] AC2: `GET /admin/api/chat/messages?conversation=project:<id>&after=<n>` returns only that project's messages. The `web` conversation never returns project messages, and a project conversation never returns `web` messages or another project's messages.
- [x] AC3: In a project conversation, `/status` without an argument shows this project (single-project digest plus its status file). `/status <other>` still shows the other project. `/running` and `/stuck` list only this project. `/help` lists the project-chat forms of the commands.
- [x] AC4: In a project conversation, `/run <prompt>` runs on this project, and the whole argument is the prompt. It uses the same rules as `/run <project> <prompt>` in the global chat: a `dev` project queues a job at once and replies with the job link, a `deploy` project gets a pending `run` action card, and a disabled project gets "project is disabled".
- [x] AC5: In a project conversation, `#N …`, `/answer N …` and `/abandon N` work only for requests of this project. A request of another project gets the reply "request #N belongs to <other>; answer it in the global chat or in that project's chat", and nothing changes.
- [x] AC6: In a project conversation, plain text (anything that is not a command) does not start an orchestrator turn. It gets a system reply "plain text is not supported here yet; use /run <prompt> or #N <answer>" (interim; task 012 replaces it, and also routes unknown `/name` commands to the agent). In the `web` conversation, plain text still goes to the orchestrator as before.

## Implementation notes
- `src/admin.js` chat routes: read `req.body.conversation`, validate it with a shared helper (for example `parseConversation(value) → {kind:'web'} | {kind:'project', repoId}` in `src/chat/conversations.js`), and check the repo with `repos.get(id)`. Keep the GET regex. A GET for an unknown project returns `[]`, because history of a deleted project is already gone.
- `src/chat/core.js`: add `project` (repo id or null) to `InboundContext`, derived from the conversation id, so handlers do not parse ids again.
- `src/chat/commands.js`: when `ctx.project` is set, `/status`, `/running` and `/stuck` filter by that project, `answerCmd` and `abandonCmd` check `request.repo_id === ctx.project`, and `/run` builds `{project: ctx.project, prompt: args}`. `src/chat/actions.js` `run()` needs a form that takes the project explicitly (for example `runOn(ctx, project, prompt)`), reusing the deploy-card and disabled checks.
- The interim plain-text handler goes before the orchestrator handler in `src/index.js` and returns `true` only when `ctx.project` is set.
- Confirm and cancel routes already work by message id, and failure messages already go to `msg.conversation_id`. Check that a card confirmed from a project conversation posts its result there.
- Pending orchestrator recovery at startup (`orchestrator.recoverPending`) already uses `m.conversation_id`. No change is expected.
- Conversation ids stay within the GET regex `^[A-Za-z0-9:_-]{1,128}$` (`project:` plus at most 40 characters).

## Unit tests
- `test/server.test.js`: POST to `project:<existing>` gives 202 with the right conversation (AC1). POST to `project:<missing>` gives 404, and POST to `zalo:x`, `project:Bad!` or `foo` gives 400 (AC1). GET isolation between `web`, `project:a` and `project:b` (AC2).
- `test/chatCommands.test.js` (or the existing commands test): `/status`, `/running`, `/stuck` and `/help` in a project context (AC3). `/run <prompt>` on a dev project, a deploy project and a disabled project (AC4). `#N` for this project's request vs another project's request, with the request still `open` afterwards (AC5).
- `test/chatCore.test.js`: `ctx.project` is set for `project:<id>` and null for `web` (AC3–AC6). Plain text in a project conversation gets the interim reply and starts no orchestrator turn (fake orchestrator not called) (AC6).

## E2E scenarios
- **E2E-1** (AC1, AC2, AC3): As an admin, I want to post `/status` to `project:<E2E_REPO>` through the admin API, so that the reply describes only that project and the `web` conversation does not contain it.
- **E2E-2** (AC4): As an admin, I want to post `/run <prompt>` to a dev project's conversation, so that a job for that project appears in the job list with me as actor.
- **E2E-3** (AC1): As an admin, I want to post to `project:does-not-exist`, so that I get 404 "project not found".

E2E setup: API-level, in `test/e2e.test.js` (a "project chat" block). The dashboard flows come in task 010. Knobs: [E2E harness and knobs](../../architecture/in-place-projects-and-orchestrator.md#e2e-harness-and-knobs).

## Completion checklist
- [x] [developer] Every acceptance criterion (AC1–AC6) implemented and ticked in `## Acceptance criteria` — done · src/chat/conversations.js, core.js, commands.js, actions.js, admin.js, index.js · 2026-12-14
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 729/729 pass · `npm test` · 2026-12-14 (test/chatProjectConversations.test.js, test/server.test.js)
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — tsc clean, vite build ok · `npm run test:web`, `npm run build` · 2026-12-14
- [x] [developer] README "Chat" section documents project conversations, the `conversation` field and the project-scoped commands — README "Project conversations" · 2026-12-14
- [x] [tester] Every E2E scenario (E2E-1 to E2E-3) automated and passing against the running service (API-level, `test/e2e.test.js`), with evidence recorded in the task — 8/8 passed (E2E-1..3 plus 5 gap tests) · `E2E=1 node --test --test-name-pattern='orchestrator-chat 009' test/e2e.test.js` · 2026-12-14
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
