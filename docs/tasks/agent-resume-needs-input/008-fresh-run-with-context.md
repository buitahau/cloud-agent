# 008. "Fresh run with context" fallback

- **Feature:** [agent-resume-needs-input](../../features/agent-resume-needs-input.md)
- **Status:** Done
- **Assignee:** developer
- **Depends on:** 007
- **Branch / PR:** `feat/fresh-run-with-context` (PR not opened yet)

## Description
When a session cannot be resumed (cwd changed, session store lost, resume after timeout is unreliable), let the admin answer a request by starting a new run that carries the original prompt, the question and the answer.

## Acceptance criteria
- [x] AC1: `POST /admin/api/requests/:id/fresh-run {text: string}` (or `{option: n}`) on an open request queues a new, non-resume job (new `session_id`, normal git sync for clone projects) and returns 202 `{job_id}`.
- [x] AC2: The new job's prompt is: the stored original prompt (≤ 4 kB) + a separator + "The previous run stopped with: <question>" + "Answer: <text>"; total ≤ 16 kB.
- [x] AC3: The request becomes `answered` with `answered_by` and `answer_job_id` in the same transaction; audit `job.create` with `fresh_run_of: <request id>`. If the request is not `open` when the call starts (double submit, or another admin answered or abandoned it first), return 409 and create no job. If the transaction still updates 0 rows, return 409 and move the created job to `failed` "request no longer open"; that backstop job gets no `job.create` audit row, because the audit row is part of the transaction that rolled back. No job is ever left `queued` or `running`.
- [x] AC4: It works for a disabled-then-re-enabled project and when the cwd changed (the cases where resume returns 409).
- [x] AC5 (follow-up from task 007, [ADR-0002](../../adr/0002-resume-jobs-skip-git-sync.md)): fresh-run is also accepted for an `answered` request whose `answer_job_id` job ended `failed` before claude started (no `claude.session_id` in its meta); `answer_job_id` then points to the new job. This is the one exception to the "not `open`" 409 of AC3, and a second such call while the new job is not terminal returns 409.

## Implementation notes
- `src/jobs.js` `freshRunFromRequest(deps, {id, body, actor, ip})` shares the create → transaction → enqueue helper with `answerRequest` (not `submitJob`, whose audit row is written outside a transaction) and applies the submit-time guard to every request except this one. The job carries `fresh_run_of: <request id>`, and the request's `answer_job_id` is this job, so the dequeue guard (task 006 AC5) does not refuse it under (b) for its own request; it is still subject to (a) if another blocking request opens before it starts. Order inside the call, all in one synchronous block with no `await` between the steps: (1) check `requestStore.get(id).state === 'open'`, else 409 before anything is created; (2) `store.create` the job (gets `enqueue_seq`); (3) one SQLite tx: request `answered` + `answer_job_id` + audit; (4) `worker.enqueue`. Because `node:sqlite` is synchronous and the handler does not yield, no other request can change the state between (1) and (3). Backstop: if the tx still updates 0 rows, move the created job to `failed` with "request no longer open" (via the existing queued → failed path) and return 409, so it never sits in `queued`.
- Clone projects get a normal `reset --hard` sync here, which is the intended clean start; the UI warns about it (task 010).
- E2E: the scenario uses a request created with `E2E_NEEDS_INPUT_PROMPT` (main instance); a timed-out request variant uses the second instance with `JOB_TIMEOUT_SECONDS=$E2E_TIMEOUT_SECONDS` and `E2E_TIMEOUT_PROMPT` (see [E2E harness and knobs](../../architecture/in-place-projects-and-orchestrator.md#e2e-harness-and-knobs)). The prompt check reads the new job's stored prompt, not the agent's output.

## Unit tests
- `test/jobs.test.js`: prompt composition and limits (AC2), state + audit (AC3), cwd-mismatch case accepted (AC4), new session id and no `--resume` (AC1); job carries `fresh_run_of` (AC3).
- `test/jobs.test.js` (AC3): two fresh-run calls on the same request give one 202 and one 409, and exactly one new job exists in the job store; a fresh-run on an abandoned request returns 409 and creates no job; with the tx forced to update 0 rows (stubbed), the created job ends `failed` "request no longer open", the call returns 409, and no `job.create` audit row exists for it.
- `test/jobs.test.js` (AC5): accepted when the answer job failed before claude started; 409 when it is queued, running, succeeded or failed after claude reported a session.
- `test/worker.test.js`: the fresh-run job for #N runs end to end and is not refused by the dequeue guard; a job B queued before the fresh-run answer is refused until the fresh job is terminal (AC1, AC3; guard from task 006).

## E2E scenarios
- **E2E-1** (AC1, AC2, AC3): As an admin, I want to choose "Fresh run with context" on an open request, so that a new job starts whose prompt contains the original prompt, question and my answer, and the request is answered.

## Completion checklist
- [x] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria` — AC1-AC5 implemented and covered by unit tests · `npm test` · 2026-12-08
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 430/430 passed · `npm test` · 2026-12-08
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — both passed · `npm run test:web`, `npm run build` · 2026-12-08
- [x] [tester] Every E2E scenario automated in `test/e2e.test.js` and passing against the real service (`npm run test:e2e`) — 4/4 passed (008 block, `E2E=1 node --test --test-name-pattern='008' test/e2e.test.js`; full `npm run test:e2e` not run here: no `.env` / repo in the DB) · 2026-12-08
- [x] [developer] README "Tests" section documents the E2E knob(s) `E2E_SECOND_PORT`, `E2E_TIMEOUT_SECONDS` and `E2E_TIMEOUT_PROMPT` (if not already documented by existing-source-folder) — all three documented in README "Tests" · 2026-12-08
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
