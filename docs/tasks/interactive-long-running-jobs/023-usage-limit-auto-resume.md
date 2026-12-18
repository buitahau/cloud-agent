# 023. Resume after the usage limit resets

- **Feature:** [interactive-long-running-jobs](../../features/interactive-long-running-jobs.md)
- **Status:** Done
- **Assignee:**
- **Depends on:** 001 (result shape, item 13), 007 (`detail`, `resume_after`), 008
- **Branch / PR:** `feat/usage-limit-auto-resume`

## Description
A 5-hour job on a subscription will hit the usage limit. Today that looks like a plain failure. Classify it (shape from contract item 13), open an advisory request with `detail = 'usage_limit'` and `resume_after` (reset time from the result, else now + `USAGE_LIMIT_RETRY_MINUTES`), and let a durable timer answer it with "Continue where you stopped." at that time, at most `USAGE_LIMIT_MAX_AUTO_RESUMES` per chain. No global queue pause (feature Q11).

## Acceptance criteria
- [x] AC1: Given a run whose result matches the usage-limit shape, then the job ends `failed` with error "Usage limit reached; resumes at <ISO time>" and an open advisory request (reason `failed`, `detail = 'usage_limit'`, `resume_after` = parsed reset time, or now + `USAGE_LIMIT_RETRY_MINUTES` (default 60) when none is given).
- [x] AC2: At `resume_after`, if the request is still open, the service answers it as actor `system` with "Continue where you stopped." through `answerRequest` (chain run, `continue_reason = 'usage_limit'`), audited `job.auto_resume`; a request answered, abandoned or superseded before then is left alone.
- [x] AC3: Timers are re-armed at startup from open requests with `resume_after` (a time in the past fires within 10 s of startup); at most one timer per request.
- [x] AC4: After `USAGE_LIMIT_MAX_AUTO_RESUMES` (default 5) usage-limit resumes in one chain, the next usage-limit stop opens the request without a timer and the chat says "auto-resume limit reached".
- [x] AC5: The project and global chat get "#N <project> hit the usage limit; resumes at <local time> (or answer now)"; the attention panel shows "Usage limit reached: resumes at <time>" with "Resume now" (answers at once) and Abandon (cancels the timer).

## Implementation notes
- `src/claudeRunner.js`: `isUsageLimit(parsed, stderrTail)` per contract item 13 and a reset-time parser; outcome stays `failed`, plus `meta.usage_limit = { resets_at }`.
- `src/worker.js` `recordRequest`: `detail`, `resume_after`. New `src/usageResume.js`: `createUsageResume({ requests, answer, now, setTimeout })` with `arm(request)`, `armAll()`, `cancel(id)`; started in `src/index.js` after the worker exists.
- `src/requestStore.js`: list open requests with `resume_after`; `src/notifier.js` wording; `web/src/components/AttentionPanel.tsx`, `RequestCard.tsx`.
- `test-support/fake-claude.js`: mode `usage_limit[=<iso reset>]` emitting the recorded shape.
- Edge: if the project is disabled at `resume_after`, `answerRequest` refuses → log, leave the request open, chat says "could not resume: project is disabled".

## Unit tests
- `test/claudeRunner.test.js`: classification with and without reset time; non-limit errors unchanged (AC1).
- `test/usageResume.test.js` (new, fake clock): fires and answers; skips closed requests; re-arm at startup incl. past times; single timer (AC2, AC3); cap per chain (AC4).
- `test/notifier.test.js`: message wording (AC5).
- `test/usageResume.test.js`: the usage-limit resume run's env strips `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` (feature AC26).

## E2E scenarios
- **E2E-1** (AC1, AC2, AC5): As an admin, I want a job stopped by the usage limit (fake `usage_limit` with a reset 20 s ahead) to show "resumes at <time>" and continue by itself, so that the chain shows run 2 "usage limit" without my action (feature E2E-12).
- **E2E-2** (AC5): As an admin, I want to click "Resume now" on a usage-limit request, so that the resume run starts at once and no second run starts at the reset time.

## Completion checklist
- [x] [developer] Every acceptance criterion (AC1–AC5) implemented and ticked in `## Acceptance criteria` — AC1-AC4 covered by `test/usageResume.test.js`, `test/claudeRunner.test.js`; AC5 by `test/notifier.test.js`, `test/attention.test.js` (UI wiring type-checked) · 2026-12-18
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — pass · `npm test` 1161/1161 (round 2) · 2026-12-18
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — pass · `npm run test:web`, `npm run build` · 2026-12-18
- [x] [developer] `.env.example` and README (`USAGE_LIMIT_RETRY_MINUTES`, `USAGE_LIMIT_MAX_AUTO_RESUMES`) updated — done · 2026-12-18
- [x] [tester] Every E2E scenario (E2E-1, E2E-2) automated and passing in headless Chrome (fake claude)
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve-with-fixes, 0 🔴 / 0 🟡 · cycle 1