# 011. Persistent per-job event log

- **Feature:** [interactive-long-running-jobs](../../features/interactive-long-running-jobs.md)
- **Status:** Done
- **Assignee:**
- **Depends on:** none
- **Branch / PR:** `feat/persistent-event-log`

## Description
Job events live only in memory today (ring of 2000 per job, trimmed to the result event for older jobs, lost on restart). A 5-hour run produces far more. Append every event of a job to `EVENTS_DIR/<jobId>.ndjson` as it is emitted, gzip the file when the job finishes, cap its size, and delete it when the job leaves retention. Reading from the file (replay, paging, UI) is task 012.

## Acceptance criteria
- [x] AC1: Every event emitted for a job (`status`, `log`, `init`, `assistant_text`, `thinking`, `tool_use`, `tool_result`, `result`, and later types) is appended as one JSON line `{seq, type, at, data}` to `EVENTS_DIR/<jobId>.ndjson` in seq order; the data is the same clipped data the ring holds (`MAX_EVENT_TEXT`, `MAX_EVENT_INPUT`).
- [x] AC2: `EVENTS_DIR` defaults to `<dir of DB_FILE>/events`, is created with mode 700, files are created with mode 600; a path inside `WORKSPACE_ROOT` or a source root is a startup problem (protected paths rule).
- [x] AC3: When the job reaches a terminal status, the file is gzipped to `<jobId>.ndjson.gz` (in the background, not blocking the event loop) and the plain file removed; when a file reaches `EVENTS_MAX_MB` (default 50), one `truncated` event `{ dropped_after_seq }` is written and further non-terminal events are not written (the ring and live SSE still get them); the terminal `status`/`result` events are always written.
- [x] AC4: When a job is dropped by retention (`JOB_RETENTION_MAX`), its log file is deleted; at startup, files whose job id is unknown are deleted and a `.ndjson` of a job that is now terminal is gzipped.
- [x] AC5: A write error (disk full, permission) is logged once per job and never fails the job or the event delivery; `EVENTS_DIR=` (empty) disables the log with a startup warning.

## Implementation notes
- New `src/eventLog.js`: `createEventLog({ dir, maxBytes, logger })` with `append(jobId, evt)` (one `fs.WriteStream` per running job, `flags: 'a'`, `mode: 0o600`), `finish(jobId)` (end stream, gzip via `zlib.createGzip` pipeline, rename), `remove(jobId)`, `sweep(knownIds)`.
- `src/jobStore.js`: new option `onEvent(id, evt)` called from `emit`; `onFinished` eviction calls `onEvict(id)`. Wire in `src/index.js`.
- `src/config.js`: `EVENTS_DIR`, `EVENTS_MAX_MB` (1–1024); add to `protectedPaths`.
- Volume: `data/` is already a volume in Docker; README notes disk usage (about 1–5 MB per long job compressed).
- Never write secrets: events already pass through the clipping and the claude env has no service secrets; do not add the raw stdout line.

## Unit tests
- `test/eventLog.test.js` (new): append order and format (AC1); modes 700/600 (AC2); gzip on finish, truncation marker, terminal events still written (AC3); remove and startup sweep (AC4); write error is swallowed and logged once (AC5).
- `test/jobStore.test.js`: `onEvent` and `onEvict` hooks fire.
- `test/config.test.js`: defaults, protected path problem, empty disables.

## E2E scenarios
N/A — no user-visible change on its own: the file is read by the replay and paging of task 012, whose E2E scenarios (feature E2E-9) cover it.

## Completion checklist
- [x] [developer] Every acceptance criterion (AC1–AC5) implemented and ticked in `## Acceptance criteria` — `src/eventLog.js`, `src/jobStore.js`, `src/config.js`, `src/index.js` · 2026-12-16
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — pass · `npm test` 909/909 · re-verified cycle 1 · 2026-12-16
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — pass · `npm run test:web`, `npm run build` · 2026-12-16
- [x] [developer] `.env.example` and README (`EVENTS_DIR`, `EVENTS_MAX_MB`, disk usage) updated — `.env.example`, README "Concurrency and job history" · 2026-12-16
- [x] [tester] N/A — no user-facing flow in this task (backend file log only); its replay and paging scenarios are task 012's (feature E2E-9), not yet built · 2026-12-16
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
