# 017. Interrupt a running claude run

- **Feature:** [interactive-long-running-jobs](../../features/interactive-long-running-jobs.md)
- **Status:** Done
- **Assignee:**
- **Depends on:** 001 (SIGINT behaviour, contract item 12), 002 (orphan sweep), 005 (`cancelled` status)
- **Branch / PR:** `feat/interrupt-claude-run`

## Description
First half of decision 2's baseline (split from the original "deliver a message" task; the message delivery itself is task 018). Give the worker a way to stop a running claude run so that its session stays resumable: the process runner can send SIGINT to the claude leader process (with the escalation that task 001 recorded in contract item 12), the claude runner reports a new outcome `interrupted`, and the worker ends such a run `cancelled` with error "Interrupted to deliver a message". This task adds no route and no resume run; `worker.interrupt(id, { reason })` is an internal call that task 018 uses. An interrupted run is not a user cancel: no `job.cancel` audit, no `cancelled_by`, no notifier line (feature Q8).

## Acceptance criteria
- [x] AC1: `processRunner` accepts an `onSpawn(handle)` option; `handle.interrupt()` sends SIGINT to the leader pid only (tool children in the group get no signal) and, if the process has not exited after the grace period from contract item 12 (default 10 s), escalates to SIGTERM and then SIGKILL on the group, as the timeout path does. — covered by test/processRunner.test.js (4 tests, real sh processes); passing · `npm test` 988/988 · 2026-12-18
- [x] AC2: `claudeRunner.run()` accepts `onHandle`; a run that exits after `interrupt()` was called (whatever the exit code, with or without a result line) is classified `interrupted`, keeps `claude.session_id` and the cwd, and `detectAttention` returns no attention for it. — covered by test/claudeRunner.test.js (classification, attention, onHandle with fake); passing · `npm test` 988/988 · 2026-12-18
- [x] AC3: `worker.interrupt(id, { reason: 'message' })` on a `running` job whose claude has started ends the run `cancelled` with error "Interrupted to deliver a message"; no input request is created; `cancelled_by` stays null; no `job.cancel` audit row is written; `src/notifier.js` posts nothing for it; the end-of-run steps that apply to every run (event log flush, WIP snapshot from task 010 when present, and the orphan sweep `sweepRunProcesses` of task 002 AC6, which kills any background task or detached process the run left open) still run before the lock is released or handed off. — covered by test/worker.test.js (fake long run, open-orphan-hang sweep, in-place info), test/notifier.test.js, test/stuckDetector.test.js, test/jobStore.test.js; passing · `npm test` 988/988 · 2026-12-18
- [x] AC4: Given `worker.interrupt` is called for a job that is not `running`, or whose claude has not started (no init yet), then it returns `{ ok: false, reason }` and nothing is signalled; given the run ends by itself before the signal takes effect, the natural outcome is kept and `interrupt` resolves `{ ok: true, raced: true, outcome }`. — covered by test/worker.test.js (refusals, raced success/failure, repeat, cancel wins); passing · `npm test` 988/988 · 2026-12-18
- [x] AC5: `test-support/fake-claude.js` reacts to SIGINT as contract item 12 recorded (for example: no result line, exit 130) and records the session so a later `--resume <id>` continues it. — covered by test/claudeRunner.test.js (fake SIGINT exit 130, session record, --resume); passing · `npm test` 988/988 · 2026-12-18
- [x] AC6: An interrupted run's env still strips `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` (feature AC26, regression). — covered by test/claudeRunner.test.js and test/worker.test.js (env of an interrupted run); passing · `npm test` 988/988 · 2026-12-18

## Implementation notes
- `src/lib/processRunner.js`: `onSpawn(handle)` with `interrupt()`; reuse the kill-escalation helper of the timeout path; `interrupted` flag on the result.
- `src/claudeRunner.js`: `onHandle` passthrough; `classifyClaudeRun` checks `interrupted` before the other outcomes.
- `src/worker.js`: keep the handle on the running entry; `interrupt(id, { reason })` returns a promise that resolves when the run's outcome is known; map `interrupted` → `cancelled` with the error above. Mark the job (`interrupted_for: 'message'`, persisted) so the notifier, the project channel (task 014) and task 018 can tell it from a user cancel.
- Edge: a cancel (task 005) during an interrupt wins: the job ends `cancelled` by the user, with audit and notifier line.

## Unit tests
- `test/processRunner.test.js`: `interrupt()` signals the leader only; escalation after the grace period with a child that ignores SIGINT (AC1).
- `test/claudeRunner.test.js`: interrupted classification with and without a result line; session id kept; no attention (AC2); env stripping (AC6).
- `test/worker.test.js`: interrupt on a fake `long` run → `cancelled`, error text, no request, no audit, `cancelled_by` null (AC3); interrupt with fake `background=open-orphan`: the sleeper pid is gone before `interrupt` resolves (AC3, task 002 AC6); refusals and the race with a natural end (AC4); cancel during interrupt.
- `test/notifier.test.js`: no message for an interrupted run (AC3).
- fake-claude tests (existing file that covers `test-support/fake-claude.js`): SIGINT behaviour and resume (AC5).

## E2E scenarios
N/A — no user-facing flow: `worker.interrupt` has no route or UI in this task. It is exercised end to end by task 018 E2E-1 (real CLI, same session after an interrupt) and task 022.

## Completion checklist
- [x] [developer] Every acceptance criterion (AC1–AC6) implemented and ticked in `## Acceptance criteria` — AC1–AC6 ticked · 2026-12-18
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 988 pass, 0 fail · `npm test` · 2026-12-18
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — tsc clean, vite build ok · `npm run test:web`, `npm run build` · 2026-12-18
- [x] [developer] Grace period and signal match contract item 12 (item linked in the PR description) — SIGINT to the leader only, 10 s grace then SIGTERM/SIGKILL on the group; noted under item 12 in `docs/architecture/claude-cli-contract.md`; link to item 12 goes in the PR description · 2026-12-18
- [x] [tester] E2E N/A confirmed (no route or UI in this task; covered by task 018 E2E-1) — N/A · grep of `src/server.js`, `src/admin.js` and `web/src` finds no route or UI for `interrupt` · 2026-12-18
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
