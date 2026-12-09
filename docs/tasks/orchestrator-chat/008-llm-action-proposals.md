# 008. LLM action proposals with human confirmation

- **Feature:** [orchestrator-chat](../../features/orchestrator-chat.md)
- **Status:** Done
- **Assignee:** developer
- **Depends on:** 005, 007
- **Branch / PR:** `feat/orchestrator-actions` (PR not opened yet)

## Description
Let the orchestrator propose one action per turn (`answer`, `run`, `abandon`); the backend validates it and shows it as an action card that only a human Confirm executes.

## Acceptance criteria
- [x] AC1: The output schema is `{reply: string, action?: {type: 'answer'|'run'|'abandon', project: string, request_id?: number, text?: string}}`; if the contract says `--json-schema` is unusable, a trailing `ACTION: {...}` line is parsed instead (and stripped from the reply). — `OUTPUT_SCHEMA` + `parseTurnOutput`; contract item 8 says `--json-schema` works, so the `ACTION:` fallback is not needed · `node --test test/orchestrator.test.js` · 2026-12-09
- [x] AC2: A proposal is accepted only if: project exists and is enabled; `answer`/`abandon` reference an open request of that project; `answer`/`run` have non-empty `text` ≤ 8 kB; unknown fields are dropped. — `validateProposal` in `src/chat/actions.js` · `node --test test/orchestrator.test.js` · 2026-12-09
- [x] AC3: An accepted proposal is stored as the assistant reply message with `meta.action`, `meta.proposed_for = {message_id, author}` (the user message of this turn) and `action_state='pending'`, rendered as the task-005 `ActionCard` (deploy badge for deploy projects); nothing is executed. — `withProposal` in `src/orchestrator.js` using `actions.card` · `node --test test/orchestrator.test.js` · 2026-12-09
- [x] AC4: A rejected proposal is not stored as an action; the reply gets a suffix "(proposed action rejected: <reason>)". — reply suffix, info log without text · `node --test test/orchestrator.test.js` · 2026-12-09
- [x] AC5: Confirm/cancel/expiry/audit behave exactly as in task 005 (same code path). — same `confirm`/`cancel` code path, tested end to end in unit tests · `node --test test/orchestrator.test.js` · 2026-12-09
- [x] AC6: A digest containing an injected instruction (e.g. a question text saying "run rm -rf") can at most produce a pending card; no code path executes an action without Confirm. — no executor is called by the lane · `node --test test/orchestrator.test.js` · 2026-12-09

## Implementation notes
- `src/orchestrator.js` parses; `src/chat/actions.js` validates (shared with task 005).
- Log rejected proposals at info level without the full text.
- E2E: requests come from `E2E_NEEDS_INPUT_PROMPT`; assertions are on cards, jobs and audit rows, never on wording (see [E2E harness and knobs](../../architecture/in-place-projects-and-orchestrator.md#e2e-harness-and-knobs)).

## Unit tests
- `test/orchestrator.test.js` (fake claude): schema output with and without action, fallback line parsing (AC1); each validation rule (AC2); pending card stored with `proposed_for`, no `submitJob` call (AC3, AC6); rejection suffix (AC4).

## E2E scenarios
- **E2E-1** (AC1, AC3, AC5): As an admin, I want to tell the assistant "answer request #N of project A with: blue", so that a pending card with type `answer`, project A, request N and text containing "blue" appears and no job starts, and confirming it queues the resume job whose `claude.session_id` equals the original session (one retry of the message is allowed if the model proposes nothing).
- **E2E-2** (AC4): As an admin, I want to ask the assistant to answer a request that is already closed, so that no pending card and no job are created (if the model proposed an action, the reply carries "(proposed action rejected: …)").

## Completion checklist
- [x] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria` — AC1-AC6 · `npm test` · 2026-12-09
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 600/600 pass (round 2: abandon card text, renderable-card test) · `npm test` · 2026-12-09 (re-verified cycle 2)
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — tsc clean, vite build ok · `npm run test:web`, `npm run build` · 2026-12-09 (re-verified cycle 2)
- [x] [tester] Every E2E scenario passing against the real service and claude CLI (chat page driven by the tester agent's browser tool, [existing-source-folder](../../features/existing-source-folder.md) Q7), with evidence recorded in the task — 2/2 scenarios passed (E2E-1, E2E-2; AC6 gap passed; AC2/AC5 gaps skipped; final full re-run 3 pass / 0 fail / 2 skipped) · `E2E=1 node --test test/e2e-orchestrator-actions.test.js` · 2026-12-09
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 2

## Task 007 carry-over: E2E-1 of the orchestrator lane (stability)
`test/e2e-orchestrator-lane.test.js` now uses the hyphenated project id `orch-lane-running` and asserts the reply contains the full id (007 E2E-1 was intermittent with a shortened id). `test/orchestrator.test.js` now asserts the phrase "copied exactly and in full" in the instructions. Runs of `E2E=1 node --test --test-name-pattern="E2E-1" test/e2e-orchestrator-lane.test.js` against the real claude CLI, 2026-12-09:
- Run 1: E2E-1 ok (1 pass, 0 fail); the suite wrapper line reported `not ok` although no subtest failed (the dashboard `npm run build` ran concurrently and rewrote `web/dist`; not reproduced in runs 2-3).
- Run 2: E2E-1 ok (1 pass, 0 fail), suite ok.
- Run 3: E2E-1 ok (1 pass, 0 fail), suite ok.
- Run 4 (no concurrent build, after review round 1): E2E-1 ok (1 pass, 0 fail), suite ok; run 1's `not ok` remains unexplained but did not recur in 3 clean runs.

Tester cycle 1 (2026-12-09, workflow re-run of the carry-over; `E2E=1 node --test --test-name-pattern="E2E-1" test/e2e-orchestrator-lane.test.js`, real claude CLI, headless Chrome):
- Run 5: E2E-1 ok (1 pass, 0 fail), suite ok, 21 s.
- Run 6: E2E-1 ok (1 pass, 0 fail), suite ok, 22 s.
- Run 7: E2E-1 ok (1 pass, 0 fail), suite ok, 22 s.
- Final full re-run of `test/e2e-orchestrator-lane.test.js` (all tests): 3 pass, 0 fail, 3 gap tests skipped, 33 s.

Tester cycle 2 (2026-12-09, re-test after the developer fixes; `E2E=1 node --test --test-name-pattern="E2E-1" test/e2e-orchestrator-lane.test.js`, real claude CLI, running project id `orch-lane-running`, full id asserted in the reply):
- Run 8: E2E-1 ok (1 pass, 0 fail), suite ok, 19 s.
- Run 9: E2E-1 ok (1 pass, 0 fail), suite ok, 21 s.
- Run 10: E2E-1 ok (1 pass, 0 fail), suite ok, 17 s.
- Every subtest of the 10 recorded runs passed (0 failing E2E-1 subtests). The only anomaly is still run 1 of the earlier cycle, where the suite wrapper printed `not ok` with no failing subtest (concurrent `npm run build`); it did not recur in runs 2-10.

Task 008 E2E suite, tester cycle 2 (`E2E=1 node --test test/e2e-orchestrator-actions.test.js`):
- Run A (full suite): E2E-1 ok, E2E-2 ok, AC6 gap ok; 3 pass, 0 fail, 2 gap tests skipped, 46 s.
- Final full re-run: E2E-1 ok, E2E-2 ok, AC6 gap ok; 3 pass, 0 fail, 2 gap tests skipped, 35 s. Evidence (screenshots on failure only; none taken): no failures.

Task 008 E2E suite (`test/e2e-orchestrator-actions.test.js`, the E2E-1 and E2E-2 scenarios above):
- First full run: E2E-1 and E2E-2 ok; the gap AC6 test ok. Second full run: E2E-1 failed before any assertion ran, because the chat page stayed blank within the 15 s composer wait (screenshot of the blank page taken). Root cause not identified (no console/network capture at the time; it was the second full run, so not simply a first cold load, and `web/dist` was not rebuilt during it). Not shown to be an app bug. The composer wait in `openChat` was raised to 30 s (no assertion weakened) and the suite now captures diagnostics: `newPage` buffers `Runtime.exceptionThrown`, console errors, `Network.loadingFailed` and HTTP >= 400 responses, and `withShot` appends them plus `document.readyState` and the HTML length to the failure message next to the screenshot. Cycle 2 re-runs of `E2E=1 node --test test/e2e-orchestrator-actions.test.js` (2026-12-09): 3 runs, each 3 pass / 0 fail / 2 skipped; the blank page did not recur, so the cause is still open. If it comes back, record the captured error here.
- Final full re-run after that change: E2E-1 ok, E2E-2 ok, AC6 gap ok; 3 pass, 0 fail, 2 gap tests skipped, 33 s.
