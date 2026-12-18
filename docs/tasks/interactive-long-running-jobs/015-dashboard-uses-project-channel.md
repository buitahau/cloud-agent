# 015. Dashboard follows the project channel instead of polling

- **Feature:** [interactive-long-running-jobs](../../features/interactive-long-running-jobs.md)
- **Status:** Done
- **Assignee:**
- **Depends on:** 014
- **Branch / PR:** `feat/dashboard-live-updates`

## Description
Today the project chat drawer polls every 1.5 s / 5 s (`useChatMessages`) and the repo page and job lists poll every 5 s (`POLL_MS`). Switch them to the project channel of task 014: one `EventSource` per open project view, which triggers a refetch (or a chat poll) when a relevant event arrives. On (re)connect, refetch first. While the stream is down, poll every 30 s. The global overview and chat page keep their current polling (they span all projects).

## Acceptance criteria
- [x] AC1: A shared hook `useProjectEvents(repoId)` opens one `EventSource` on `/admin/api/repos/:id/stream` per project for all components on the page, exposes `connected`, and closes it when no component uses it.
- [x] AC2: In the project chat drawer, a `chat.message` event triggers an immediate fetch of new messages (`?after=`); a new job result or question appears within 2 s of the event; the 1.5 s / 5 s polling is removed while connected.
- [x] AC3: On the repo page and its job list, `job.status`, `job.finished`, `request.opened` and `request.closed` invalidate the repo, jobs and request queries for that project; their `refetchInterval` is off while connected.
- [x] AC4: On every (re)connect (`hello` event) the views refetch their data first; while disconnected they poll every 30 s; the drawer header shows a small "live" or "reconnecting…" indicator.
- [x] AC5: A 429 from the stream (too many streams) falls back to 30 s polling with no error toast loop.

## Implementation notes
- `web/src/hooks/useProjectEvents.ts` (new, ref-counted per repo id in a module-level map); `web/src/hooks/useChatMessages.ts` and `web/src/lib/chat.ts` (`createChatPoller` gets `pollNow()` and an adjustable interval); `web/src/api/queries.ts` (per-query `refetchInterval` from `connected`).
- `EventSource` cannot read status codes: detect 429/down via `onerror` + `readyState`, back off to polling, retry the stream every 30 s.
- Keep `useJobEvents` (per-job stream) unchanged; the job page may also use `useProjectEvents` for chain updates in task 016.

## Unit tests
- `web` unit tests (node test runner on the pure helpers): ref-counting open/close (AC1); event → invalidation key mapping (AC3); poller switches between live and 30 s fallback, refetch on hello (AC2, AC4, AC5).
- `test/projectChatDrawer.test.js`: drawer behaviour helpers still pass with the new poller options.

## E2E scenarios
- **E2E-1** (AC2): As an admin, I want the project chat drawer open while a job of the project finishes, so that its result appears in the chat within 2 s without a reload (feature E2E-10).
- **E2E-2** (AC3): As an admin, I want the repo page open while a job starts and asks a question, so that the job list and the "needs your answer" banner update within 2 s.
- **E2E-3** (AC4): As an admin, I want the stream to drop and come back (service restart), so that the drawer shows "reconnecting…", then "live", and messages posted meanwhile are shown.

## Completion checklist
- [x] [developer] Every acceptance criterion (AC1–AC5) implemented and ticked in `## Acceptance criteria` — `web/src/lib/projectEvents.ts`, `hooks/useProjectEvents.ts`, `lib/chat.ts` poller modes · 2026-12-18
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 1074/1074 pass (`test/webProjectChannel.test.js` 18 tests; round 3: onAnyEvent fires once per event (+ source check); round 2: live-mode retry after a failed poll) · `npm test` · 2026-12-18
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — both passed · 2026-12-18
- [x] [developer] Existing drawer and project chat E2E suites still pass (re-run noted) - `E2E=1 node --test test/e2e-project-chat-drawer.test.js` passes; `test/e2e-project-chat-reply-or-new-run.test.js` 10/10 after its `newPage()` closes the previous tab (each open tab holds a project stream; Chrome allows six connections per host on HTTP/1.1) · 2026-12-18
- [x] [tester] Every E2E scenario (E2E-1 to E2E-3) automated and passing in headless Chrome — 3/3 passed (+ AC1 gap test passed) · `E2E=1 node --test test/e2e-project-live-updates.test.js` · 2026-12-18
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
