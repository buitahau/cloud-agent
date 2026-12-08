# 007. Answer a request and resume the session without git sync

- **Feature:** [agent-resume-needs-input](../../features/agent-resume-needs-input.md)
- **Status:** Done
- **Assignee:** developer
- **Depends on:** 006
- **Branch / PR:** `feat/answer-and-resume` (PR not opened yet)

## Description
Implement `answerRequest()` and the resume path in the worker: answering an open request queues a resume job that skips git sync and runs `claude -p --resume <session>` in the same folder with the answer as prompt.

## Acceptance criteria
- [x] AC1: `POST /admin/api/requests/:id/answer {text: string}` or `{option: n}` (1-based index into `options`) returns 202 `{job_id}`; `text` ≤ 8 kB, non-empty; an out-of-range option → 400.
- [x] AC2: In one transaction: `UPDATE input_requests SET state='answered', answered_by, answer_job_id ... WHERE id=? AND state='open'`; audit `job.resume` with actor and request id. If the request is not `open` when the call starts, return 409 "already answered or abandoned" and create no job. If the transaction still updates 0 rows, return 409 and move the created job to `failed` "request no longer open" (no `job.resume` audit row, because it was part of the rolled-back transaction). No job is ever left `queued` or `running` for a rejected answer.
- [x] AC3: If the project is disabled or deleted, or the request `cwd` differs from the project's current workspace realpath, the answer returns 409 `{"error": "...", "fallback": "fresh-run"}` and the request stays `open`.
- [x] AC4: The resume job has `resume_of = <stuck job id>`, `request_id`, the inherited `session_id`, and goes through the normal FIFO (waits while another job of the project runs).
- [x] AC5: `processJob` for a resume job transitions `pulling` → `running` without calling `gitSync.sync` (logs "resume: workspace left as-is"); in-place projects re-run only the realpath check; claude gets `--resume <session_id>` and the answer on stdin.
- [x] AC6: The ADR "Resume jobs skip git sync and reuse service-created sessions only" is written (next free number).

## Implementation notes
- `src/jobs.js` `answerRequest(code, input, actor)`; `src/worker.js` resume branch; `src/admin.js` route with `csrfGuard`.
- Order: (1) check `requestStore.get(id).state === 'open'` (else 409 before anything is created) and the AC3 checks; (2) `store.create` the resume job R (assigns `enqueue_seq`); (3) one SQLite tx: `answered` + `answer_job_id` + audit `job.resume`; (4) `worker.enqueue`. All in one synchronous block with no `await`. Task 006 AC5 (b) relies on `R.enqueue_seq` being greater than that of any job queued before the answer, and on no pump pass seeing the request `answered` before R exists. Backstop: if the tx updates 0 rows, move R to `failed` with "request no longer open" and return 409, so it never sits in `queued`.
- Resume jobs bypass the open-request guard of task 006 (they are the answer).
- The answer is passed as-is; do not prepend instructions (the session already has the protocol through the snapshot).
- E2E: requests come from `E2E_NEEDS_INPUT_PROMPT`; the resume check is session id equality plus `E2E_RESUME_EXPECT` (see [E2E harness and knobs](../../architecture/in-place-projects-and-orchestrator.md#e2e-harness-and-knobs)).

## Unit tests
- `test/jobs.test.js`: happy path, double answer 409 (two answers on the same request give one 202 and one 409, and exactly one resume job exists in the job store; with the tx stubbed to update 0 rows, R ends `failed` "request no longer open"), option index mapping, disabled repo and cwd mismatch 409 with request still open (AC1–AC3).
- `test/worker.test.js`: resume job makes zero git calls (injected `run` records nothing), passes `--resume`, waits behind a running job of the same repo (AC4, AC5).
- `test/server.test.js`: route auth + CSRF (AC1).

## E2E scenarios
- **E2E-1** (AC1, AC2, AC4, AC5): As an admin, I want to answer an open request (from `E2E_NEEDS_INPUT_PROMPT`) with `{option: 2}`, so that a resume job runs whose `claude.session_id` equals the original job's `session_id`, the workspace HEAD is unchanged, its result matches `E2E_RESUME_EXPECT`, and the request is `answered` with my name.
- **E2E-2** (AC2): As an admin, I want to submit a second answer to the same request, so that I get 409 "already answered or abandoned".
- **E2E-3** (AC3): As an admin, I want to answer a request of a disabled project, so that I get 409 offering a fresh run instead.
- **E2E-4** (AC3): As an admin, I want to answer a request on a second service instance (copy of `DB_FILE`, different `WORKSPACE_ROOT`), so that the cwd mismatch returns 409 offering a fresh run, the request stays `open` and no job is created (the CLI itself would resume from any folder, [contract item 2](../../architecture/claude-cli-contract.md#item-2-resume-from-a-different-cwd-fails)).

## Completion checklist
- [x] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria` — AC1–AC6 implemented · `npm test` · 2026-12-08
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 414/414 passed · `npm test` · 2026-12-08
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — type-check and build passed · `npm run test:web`, `npm run build` · 2026-12-08
- [x] [tester] Every E2E scenario automated in `test/e2e.test.js` and passing against the real service — 6/6 passed (E2E-1..4 + 2 gap tests) · `E2E=1 node --test --test-name-pattern="007" test/e2e.test.js` · 2026-12-08
- [x] [developer] ADR written and linked from the feature spec (AC6) — [ADR-0002](../../adr/0002-resume-jobs-skip-git-sync.md), linked from the feature spec · 2026-12-08
- [x] [developer] README "Tests" section documents the E2E knob(s) `E2E_RESUME_EXPECT` — `E2E_RESUME_EXPECT` added under "Tests" · `README.md` · 2026-12-08
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
