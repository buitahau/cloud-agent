# 016. Job page: show a chain of runs as one task

- **Feature:** [interactive-long-running-jobs](../../features/interactive-long-running-jobs.md)
- **Status:** Done
- **Assignee:**
- **Depends on:** 008
- **Branch / PR:** `feat/chain-view`

## Description
With task 008 every resume run belongs to a chain. Show it on the job page: a chain panel listing every run with its reason and status, total time and turns, and a link to follow the chain to the newest run. Job lists group nothing yet but show "run n" for chain runs.

## Acceptance criteria
- [x] AC1: On a job that belongs to a chain of more than one run, the job page shows a "Chain" panel: one row per run (run index, reason label "answer" / "message" / "auto-continue" / "usage limit" / "resume", status tag, start time, duration, turns) with links; the current run is highlighted; `chain_truncated` shows "older runs no longer kept".
- [x] AC2: The panel shows totals: wall time from the first run's start to the last run's end (or now), summed run time, summed turns.
- [x] AC3: When the current page's run has `continued_by`, a banner "This run continued as run <n>: open it" links to the next run; while the next run is live, the banner says "running now".
- [x] AC4: Job lists (repo page, jobs page) show "run <n>" next to the id for `run_index > 1`.

## Implementation notes
- `web/src/pages/JobPage.tsx`, new `web/src/components/ChainPanel.tsx`; `web/src/api/types.ts` (`chain`, `chain_truncated`, `continued_by`, `continue_reason`, `run_index`); `web/src/components/JobsTable.tsx` / `JobListItem.tsx`.
- Refresh the chain on `job.status` / `message.delivered` from `useProjectEvents` when task 015 is in; otherwise on the job query's refetch.
- Pure helpers for totals in `web/src/lib/format.ts` or a new `web/src/lib/chain.ts`.

## Unit tests
- Web pure helpers: totals with running last run, truncated chain, reason labels (AC1, AC2).
- Type-check of the new fields (AC3, AC4).

## E2E scenarios
- **E2E-1** (AC1, AC2): As an admin, I want to open run 2 of an answered needs-input job, so that the chain panel lists both runs with "answer" and shows the total time and turns (feature E2E-14).
- **E2E-2** (AC3): As an admin, I want to open run 1 of that chain, so that a banner links me to run 2.

## Completion checklist
- [x] [developer] Every acceptance criterion (AC1–AC4) implemented and ticked in `## Acceptance criteria` — ChainPanel, ContinuedBanner, run index in lists · 2026-12-18
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 1084/1084 · `npm test` (`test/chainView.test.js` 10/10) · 2026-12-18
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — both passed · 2026-12-18
- [x] [tester] Every E2E scenario (E2E-1, E2E-2) automated and passing in headless Chrome — 2/2 passed (+3 coverage-gap tests passed: AC1, AC3, AC4) · `E2E=1 node --test test/e2e-chain-view.test.js` · 2026-12-18
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve-with-fixes, 0 🔴 / 0 🟡 · cycle 1
