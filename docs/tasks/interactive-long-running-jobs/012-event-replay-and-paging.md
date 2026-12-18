# 012. SSE replay from the event log, paging and lazy loading

- **Feature:** [interactive-long-running-jobs](../../features/interactive-long-running-jobs.md)
- **Status:** Done
- **Assignee:**
- **Depends on:** 011
- **Branch / PR:** `feat/event-replay-and-paging`

## Description
Use task 011's log so a client never misses events: the per-job SSE handler replays events older than the in-memory ring from the file (no more `gap` when the log has them), also after a restart. A paged JSON endpoint returns older events, and the job page keeps at most 2000 events in memory and offers "Load earlier events".

## Acceptance criteria
- [x] AC1: Given a client connects to `…/events` with `Last-Event-ID` (or `?since=`) older than the first event in the ring, then the handler first streams the missing events from the log file (plain or gz) in order, then the ring, then live events, with no duplicate and no `gap`; `gap` is sent only when the log does not have them (disabled, truncated, deleted).
- [x] AC2: Given the service restarted, when a client opens the events of a job loaded from `JOBS_FILE`, then the full history is replayed from the log.
- [x] AC3: `GET /admin/api/jobs/:id/events/page?before=<seq>&limit=<n>` and `GET /<repo>/run-agent/:id/events/page?…` return `{ events: [...], next_before: <seq>|null }`, newest page first, `limit` 1–1000 (default 500), from ring or log; 404 for an unknown job or another repo's job.
- [x] AC4: Reading the log streams line by line (no whole-file read into memory) and a replay of 100 000 events does not block other requests for more than ~50 ms at a time.
- [x] AC5: The job page keeps the newest 2000 events; when older events exist, a "Load earlier events" button at the top of the event stream loads the previous page (500) and keeps the scroll position; the live stream continues meanwhile.

## Implementation notes
- `src/eventLog.js`: `read(jobId, { afterSeq, beforeSeq, limit })` as an async iterator over `readline` on a file or `zlib.createGunzip()` stream; yield to the event loop between chunks.
- `src/server.js` `createSseHandler`: subscribe first (buffer live events), then replay log events with `seq > after` and `< ring first seq`, then the ring, then flush the buffer skipping seqs already sent. Keep the slow-reader rule.
- `web/src/hooks/useJobEvents.ts`: `MAX_EVENTS` stays 2000 for the live tail; new `loadEarlier()` using the page route; `web/src/components/EventStream.tsx`: button + scroll anchoring (or virtualization if simple with Ant Design `List` virtual).
- Edge: a job without a log file (disabled) behaves as today.

## Unit tests
- `test/server.test.js`: replay from plain and gz log past the ring, no `gap`, no duplicates while events arrive during replay (AC1); hydrated job replay (AC2); page route bounds, next cursor, 404s (AC3).
- `test/eventLog.test.js`: `read` with bounds over plain and gz; yields between chunks (AC4).
- Web: type-check; unit test of the page merge helper (dedupe by seq, order) (AC5).

## E2E scenarios
- **E2E-1** (AC2, AC5): As an admin, I want to open the job page of a long job (fake `long=3000`) after a service restart, so that the newest events are shown and "Load earlier events" brings back the first events of the run (feature E2E-9).
- **E2E-2** (AC1): As an API client, I want to reconnect to a running job's events with an old `Last-Event-ID`, so that I receive every missing event and no `gap` event.

## Completion checklist
- [x] [developer] Every acceptance criterion (AC1–AC5) implemented and ticked in `## Acceptance criteria` — `test/eventReplay.test.js`, `test/webEventPaging.test.js` · 2026-12-18
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — pass · `npm test` 1056/1056 · 2026-12-18 (cycle 1 re-run)
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — pass · `npm run test:web`, `npm run build` · 2026-12-18 (cycle 1 re-run)
- [x] [developer] README: page route, replay behaviour — SSE section and route table · 2026-12-18
- [x] [tester] Every E2E scenario (E2E-1, E2E-2) automated and passing (E2E-1 in headless Chrome, E2E-2 API-level) — 2/2 scenarios passed, plus gap G1 (AC3 page route) passed · `E2E=1 node --test test/e2e-event-replay-and-paging.test.js` · 2026-12-18
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
