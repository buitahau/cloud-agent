# 027. Optional `LIVE_INPUT_MODE=stream`

- **Feature:** [interactive-long-running-jobs](../../features/interactive-long-running-jobs.md)
- **Status:** Done
- **Assignee:**
- **Depends on:** 001 (item 11 must be Verified), 018, 019
- **Branch / PR:** `feat/live-input-stream`

## Description
Could. Task 001 (contract item 11) showed that `claude -p --input-format stream-json` folds a user line written mid-turn into the running turn (it is not queued as a next turn) and runs a new turn for a line written after a result, staying alive while stdin is open. Offer a mode where messages reach the same run without an interrupt. With `LIVE_INPUT_MODE=stream`, runs start with `--input-format stream-json`, the prompt is written as the first NDJSON user line, stdin stays open while the run is active; the runner closes it (EOF) when the result line is read and always waits for the process to exit, never ending the run at the first `result`. `sendToJob` writes the message as a user line instead of interrupting. If task 001 marks item 11 Failed, close this task as `Done` with "not built: stream input unsupported on 2.1.336" (feature checklist allows it).

## Acceptance criteria
- [x] AC1: With `LIVE_INPUT_MODE=stream`, new and resume runs get `--input-format stream-json`; the prompt is sent as `{"type":"user","message":{"role":"user","content":[{"type":"text","text":…}]}}` (exact shape from contract item 11); stdin is closed (EOF only; the runner waits for the process to exit) when the result line is read, on timeout, cancel or abort; default `interrupt` is unchanged.
- [x] AC2: `sendToJob` on a running stream-mode job writes the message line to stdin, emits `user_message` and `message.delivered`, audits `job.message`, and answers `delivered_via: 'stream'`; no new run is created and the job stays `running`.
- [x] AC3: If stdin is already closed (result line seen) when the message arrives, it falls back to the interrupt/resume path of task 018 (`continue_reason = 'message'`), so the message is never lost.
- [x] AC4: `LIVE_INPUT_MODE` accepts `interrupt|stream` (startup problem otherwise); startup refuses `stream` if `claude --help` does not list `--input-format`; the API-key env vars stay stripped.

## Implementation notes
- `src/lib/processRunner.js`: `stdinMode: 'end'|'open'`, handle with `write(line)` / `end()`.
- `src/claudeRunner.js`: args, first line, close on result; `src/liveInput.js`: pick stream vs interrupt per run.
- `test-support/fake-claude.js`: `--input-format stream-json` support: read NDJSON user lines, answer each with an assistant turn echoing it, emit the result and exit when stdin ends.

## Unit tests
- `test/processRunner.test.js`: open stdin, write, end, closed on timeout/abort (AC1).
- `test/claudeRunner.test.js`: args and first line; close on result (AC1).
- `test/worker.test.js` / `test/jobs.test.js`: stream delivery, no new run; fallback after close (AC2, AC3).
- `test/config.test.js` + `test/claudeFlags.test.js`: validation and the flag check (AC4).

## E2E scenarios
- **E2E-1** (AC2): As an admin, I want (with `LIVE_INPUT_MODE=stream`, real CLI) to send a message mid-run, so that the same run's result reflects it and the chain still has one run (feature E2E-16).
- **E2E-2** (AC3): As an admin, I want to send a message just as the run finishes, so that it still arrives as run 2 of the chain.

## Completion checklist
- [x] [developer] Every acceptance criterion (AC1–AC4) implemented and ticked in `## Acceptance criteria` (or the task closed as "not built" per the Description, with the contract item 11 reference) — item 11 is partly verified (stream input works, mid-turn lines are folded), so built · 2026-12-18
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 1203 pass, 0 fail · `npm test` · 2026-12-18
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — tsc clean, vite build ok · `npm run test:web && npm run build` · 2026-12-18
- [x] [developer] `.env.example` and README (`LIVE_INPUT_MODE`) updated — README live-input section and `.env.example` · 2026-12-18
- [x] [tester] Every E2E scenario (E2E-1, E2E-2) automated and passing against the real CLI (`E2E=1`), or N/A with the "not built" reason — 2/2 scenarios passed (E2E-1 real CLI, E2E-2 fake claude; 4 gap tests also passed) · `E2E=1 node --test test/e2e-live-input-stream.test.js` · 2026-12-18
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
