# 026. Warn when the branch moved before a resume

- **Feature:** [interactive-long-running-jobs](../../features/interactive-long-running-jobs.md)
- **Status:** Done
- **Assignee:**
- **Depends on:** 008
- **Branch / PR:** `feat/resume-drift-warning`

## Description
A resume run continues on the tree the session left (ADR-0002) even hours later, while others may have pushed to the branch. Before a resume run in a clone project, fetch `origin/<branch>` (no reset, no merge) and, if it moved since the chain's first run, warn in the job log and as a `warning` event. In-place projects are skipped (no git writes, feature Q17).

## Acceptance criteria
- [x] AC1: Before claude starts in a resume run of a clone project, the worker runs `git fetch origin <branch>` (with `GIT_TIMEOUT_SECONDS`) and compares `origin/<branch>` with the chain root's `commit`; if different, the log gets "[git] warning: origin/<branch> moved from <old> to <new> (<n> commits) since this task started; continuing on the session's tree" and a `warning` event `{ kind: 'drift', from, to, commits }` is emitted.
- [x] AC2: The working tree, index and HEAD are unchanged by the check; no reset, merge or rebase runs.
- [x] AC3: A fetch failure or timeout logs "[git] warning: could not check origin/<branch>: <reason>" and the resume continues; in-place projects run no fetch.
- [x] AC4: The job page renders `warning` events as a yellow notice in the event stream.

## Implementation notes
- `src/gitSync.js`: `checkDrift(branch, sinceCommit, log, signal)` using `run` with `buildGitEnv` (token auth as in sync); `git rev-list --count <since>..origin/<branch>`.
- `src/worker.js` resume branch: call after `checkWorkspace`; the chain root's `commit` comes from `store.chain()` (task 008); skip when unknown.
- `web/src/components/EventStream.tsx`: `warning` type.

## Unit tests
- `test/gitSync.test.js` (bare repo fixture): moved branch → counts; unchanged → no warning; tree/HEAD unchanged (AC1, AC2); fetch failure (AC3).
- `test/worker.test.js`: called for clone resume runs only, not in-place, not new runs (AC3).
- Web type-check for the `warning` event (AC4).

## E2E scenarios
- **E2E-1** (AC1, AC4): As an admin, I want to answer a needs-input job after someone pushed a commit to its branch, so that the resume run's event stream shows the drift warning and the run continues on the old tree. (feature E2E-20)

## Completion checklist
- [x] [developer] Every acceptance criterion (AC1–AC4) implemented and ticked in `## Acceptance criteria` — `checkDrift` in `src/gitSync.js`, worker resume branch, `warning` type in `web/src/api/types.ts` (EventStream already renders `warning` as a yellow Alert) · 2026-12-18
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — `npm test` 1187/1187 (re-run) · 2026-12-18
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — both passed · 2026-12-18
- [x] [developer] README resume section mentions the drift warning — README "Day to day" · 2026-12-18
- [x] [tester] Every E2E scenario (E2E-1) automated and passing in headless Chrome (local bare repo, fake claude `needs_input`) — 1/1 scenario passed (E2E-20 plus gap tests AC1-unchanged and AC3-fetch-fails, 3/3 tests) · `E2E=1 node --test test/e2e-drift-warning-dashboard.test.js` · 2026-12-18
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
