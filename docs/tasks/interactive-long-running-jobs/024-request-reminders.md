# 024. Reminders for open requests

- **Feature:** [interactive-long-running-jobs](../../features/interactive-long-running-jobs.md)
- **Status:** Done
- **Assignee:**
- **Depends on:** 007 (`reminded_at`, `reminder_count`)
- **Branch / PR:** `feat/request-reminders`

## Description
A question asked at 2 a.m. of a 5-hour run can wait unnoticed. With `REQUEST_REMINDER_HOURS=N` (default 4; 0 = off), the notifier posts a reminder for every open request that has waited N hours, then every N hours, at most 3 times (feature Q12). Requests with a pending usage-limit timer (`resume_after` in the future) are not reminded.

## Acceptance criteria
- [x] AC1: A check runs every 10 minutes; an open request with `now − max(created_at, reminded_at) ≥ N h` and `reminder_count < 3` gets a reminder posted to `web` and `project:<repo>`: "Reminder: #N <project> is waiting for your answer since <relative time>: <question or reason>" with the option buttons; `reminded_at` and `reminder_count` are updated in the same transaction.
- [x] AC2: Requests with `resume_after` in the future, and requests that are no longer open, get no reminder.
- [x] AC3: `REQUEST_REMINDER_HOURS=0` disables reminders; invalid values (negative, non-number, > 168) are startup problems.
- [x] AC4: After a restart, reminders continue from the stored `reminded_at` / `reminder_count` (no duplicate reminder at startup for a request reminded within N h).

## Implementation notes
- New `src/reminders.js` (`createReminders({ requests, chat, now, intervalMs })`, `tick()` exported for tests); started in `src/index.js`, stopped on shutdown.
- `src/requestStore.js`: `dueForReminder(cutoffIso, max)` and `markReminded(id)` (optimistic `WHERE state='open'`).
- Reuse `src/notifier.js` formatting for the question/options line.

## Unit tests
- `test/reminders.test.js` (new, fake clock): due request reminded in both conversations, counters updated (AC1); future `resume_after` and closed requests skipped (AC2); max 3; restart continuity (AC4).
- `test/config.test.js`: setting validation (AC3).

## E2E scenarios
- **E2E-1** (AC1): As an admin, I want a request left unanswered past the reminder time (second instance with `REQUEST_REMINDER_HOURS` set to a test fraction via `E2E_REMINDER_HOURS` and a short check interval knob), so that the project chat shows "Reminder: #N … is waiting for your answer". (feature E2E-19)

## Completion checklist
- [x] [developer] Every acceptance criterion (AC1–AC4) implemented and ticked in `## Acceptance criteria` — pass · `src/reminders.js` · 2026-12-18
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — pass · `npm test: 1170 pass, 0 fail` · 2026-12-18 (re-verified cycle 1)
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — pass · `npm run test:web; npm run build` · 2026-12-18
- [x] [developer] `.env.example` and README updated (`REQUEST_REMINDER_HOURS`, test-only interval knob documented as such) — pass · `.env.example, README` · 2026-12-18
- [x] [tester] Every E2E scenario (E2E-1) automated and passing in headless Chrome — 1/1 scenario passed (E2E-1; plus gap tests G1, G3–G6, 6/6 in the file) · `E2E=1 node --test test/e2e-request-reminders.test.js` · 2026-12-18
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
