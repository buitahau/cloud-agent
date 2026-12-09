# 005. `/run` command and confirmable action cards

- **Feature:** [orchestrator-chat](../../features/orchestrator-chat.md)
- **Status:** Done
- **Assignee:** developer
- **Depends on:** 004; [agent-resume-needs-input](../../features/agent-resume-needs-input.md) task 006; [project-status-digest](../../features/project-status-digest.md) task 001
- **Branch / PR:** `feat/chat-run-and-actions` (PR not opened yet)

## Description
Add `/run` and the pending-action mechanism (store, confirm, cancel, expire, audit) with the `ActionCard`. Deploy projects always go through a card, for runs and for answers or abandons of their input requests. The LLM reuses this mechanism in task 008.

## Acceptance criteria
- [x] AC1: `/run <project> <prompt>` on a `dev` project calls `submitJob` (actor = author) and replies with the job link; a 409 open-request error is replied with the request code and a hint to answer or abandon it. — covered by test/chatActions.test.js '/run on a dev project…', '/run answers an open-request 409…' · `npm test` 558 pass · 2026-12-09
- [x] AC2: `/run` on a `deploy` project stores an assistant message with `meta.action = {type:'run', project, text}` and `action_state='pending'`, and nothing is queued. — covered by '/run on a deploy project stores a pending card…' · `npm test` 558 pass · 2026-12-09
- [x] AC3: `POST /admin/api/chat/actions/:id/confirm` sets `confirmed` only if `pending` (else 409), re-validates (project exists and enabled, request still open for `answer`/`abandon`, text ≤ 8 kB), executes, posts the result, and audits `chat.confirm` with actor, action type, project, message id and `proposed_for` (`meta.proposed_for = {message_id, author}`: the user message that led to the card; for command cards, the command message and its author); execution failure sets `failed` with a system message. — covered by 'confirm executes once…', 're-validates', 'execution failure', test/server.test.js action routes · `npm test` 558 pass · 2026-12-09
- [x] AC4: `POST .../cancel` sets `cancelled` only if `pending` (else 409). A pending action older than 24 h, or whose request is no longer open, is set `expired` on confirm (409) and shown as expired. — covered by 'cancel sets cancelled…', 'older than 24 h…', 'request is no longer open' · `npm test` 558 pass · 2026-12-09
- [x] AC5: An answer or abandon (`#<code> …`, `/answer`, `/abandon`, or a request-card button) for a request whose project is `deploy` stores a pending `answer`/`abandon` action card with the exact text instead of executing; the resume job (or abandon) runs only on Confirm, through the same code path as AC3. — covered by 'answers and abandons of a deploy project make cards…', 'answers on a dev project still execute directly' · `npm test` 558 pass · 2026-12-09
- [x] AC6: `ActionCard` shows "Proposed: <type> on <project>", the exact text in a monospace block, a "deploy" badge for deploy projects, Confirm / Cancel, and the final state; `authorize(channel, author, 'confirm' | 'confirm_deploy')` is checked on confirm. — covered by 'confirm checks authorize…', test/chatPage.test.js 'ActionCard shows the proposal…' · `npm test` 558 pass · 2026-12-09

## Implementation notes
- `src/chat/actions.js` (validate, execute via `submitJob` / `answerRequest` / abandon), `src/admin.js` routes with `csrfGuard`, `web/src/components/chat/ActionCard.tsx`, `useConfirmAction` hook.
- Action types: `run`, `answer`, `abandon`.
- Task 004's answer/abandon handlers call into `actions.js` for deploy projects (AC5).
- E2E: E2E-4 needs a project with `projectType: 'deploy'` and a request from `E2E_NEEDS_INPUT_PROMPT` (see [E2E harness and knobs](../../architecture/in-place-projects-and-orchestrator.md#e2e-harness-and-knobs)).

## Unit tests
- `test/chatActions.test.js`: dev vs deploy `/run` (AC1, AC2); confirm once, double confirm 409, re-validation failure, execution failure → `failed`, audit with `proposed_for` (AC3); cancel, expiry by age (fake clock) and by request state (AC4); `#12 1` and `/abandon 12` on a deploy project create cards and do not call `answerRequest` until confirm, dev project answers still execute directly (AC5); authorize deny (AC6).
- `test/server.test.js`: routes need CSRF header.

## E2E scenarios
- **E2E-1** (AC2, AC3, AC6): As an admin, I want to `/run` on a deploy project and click Confirm, so that the job starts only after confirming and the card shows confirmed.
- **E2E-2** (AC4): As an admin, I want to click Cancel on a card, so that it shows cancelled and no job starts.
- **E2E-3** (AC1): As an admin, I want to `/run` on a dev project, so that the job starts immediately and the chat links to it.
- **E2E-4** (AC5): As an admin, I want to type `#N 2` for a request of a deploy project, so that an answer card appears, no job starts, and the resume job starts after I click Confirm.

## Completion checklist
- [x] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria` — AC1-AC6 ticked · 2026-12-09
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 560 pass, 0 fail, re-verified cycle 2, 560 pass (round 2: card state patched client-side, shared parseAnswer, guarded result post, expiry audited) · `npm test` · 2026-12-09
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — tsc and vite build ok · `npm run test:web`, `npm run build` · re-run cycle 2 · 2026-12-09
- [x] [tester] Every E2E scenario passing in a real browser driven by the tester agent's browser tool against the running service ([existing-source-folder](../../features/existing-source-folder.md) Q7), with evidence recorded in the task — 6/6 passed (E2E-1..4 plus gap tests E2E-5, E2E-6); E2E-7 documented skip (expiry needs a 24 h clock, authorize denial unreachable with the single admin) · `E2E=1 node --test test/e2e-chat-run-and-actions.test.js` · 2026-12-09
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 2
