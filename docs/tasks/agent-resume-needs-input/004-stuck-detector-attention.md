# 004. Detect "needs input" and set `attention` on finished jobs

- **Feature:** [agent-resume-needs-input](../../features/agent-resume-needs-input.md)
- **Status:** Done
- **Assignee:** developer
- **Depends on:** 003
- **Branch / PR:** `feat/stuck-detector` (PR not opened yet)

## Description
Add `src/stuckDetector.js` and call it when a job reaches a terminal state, storing the result as `job.attention`. Add an `onTransition` hook to the job store for later consumers (request insert, notifier).

## Acceptance criteria
- [x] AC1: `detectAttention({outcome, result, meta, events})` returns, first match wins: marker `NEEDS_INPUT: <q>` (+ optional next line `OPTIONS: a | b | c`) within the last 2 kB of `result` → `{reason:'asked', question, options}`; `meta.subtype === 'error_max_turns'` → `max_turns`; `outcome === 'timeout'` → `timeout`; `outcome === 'failed'` and claude reported a session (`job.claude.session_id` non-null, from the `init` event or the result line) → `failed`; failures before claude starts (git sync or folder-check errors in `pulling`, spawn errors) → `null`; else `null`. The pre-assigned `job.session_id` (task 003) is never used for this rule.
- [x] AC2: If the spike verified `AskUserQuestion`, a `tool_use` event with that name yields `asked` with its question and options; otherwise this rule is absent.
- [x] AC3: The question is clipped to 2 kB, each option to 100 chars, at most 6 options; empty options are dropped.
- [x] AC4: A marker outside the last 2 kB is ignored; a job that asked still ends `succeeded` (the status machine `TRANSITIONS` is unchanged).
- [x] AC5: `attention` is in `PATCH_KEYS`, set in the same `transition()` patch as the terminal status, persisted to JSONL and shown in job JSON.
- [x] AC6: `createJobStore({onTransition})` calls `onTransition(job, from, to)` after every successful transition; a throwing listener is logged and does not break the transition.

## Implementation notes
- `src/stuckDetector.js` pure; `src/worker.js` `processJob` calls it with the runner output; `src/jobStore.js` hook + field.
- Marker matching is line-based and case-sensitive; strip trailing whitespace.
- The worker passes `meta = job.claude` (runner output); for a `pulling` failure the runner never ran, so `meta` is `null` and rule 4 cannot match.
- E2E: the prompt is `E2E_NEEDS_INPUT_PROMPT` (see [E2E harness and knobs](../../architecture/in-place-projects-and-orchestrator.md#e2e-harness-and-knobs)); assertions are on `attention` structure only.

## Unit tests
- `test/stuckDetector.test.js`: marker with and without options, options clipping and max 6, spoofed marker mid-text, max turns, timeout, failed after claude reported a session → `failed`, failed with `meta = null` (sync failure) → `null`, failed with `meta.session_id` missing (spawn error) → `null`, none (AC1–AC4).
- `test/worker.test.js`: a job whose `gitSync.sync` throws ends `failed` with `attention = null` (AC1).
- `test/jobStore.test.js`: `attention` patch and `onTransition` calls, listener error isolation (AC5, AC6).

## E2E scenarios
- **E2E-1** (AC1, AC4, AC5): As an API caller, I want to run `E2E_NEEDS_INPUT_PROMPT` (agent ends with `NEEDS_INPUT: Which colour should I use?` and `OPTIONS: red | blue`), so that the job ends `succeeded` with `attention.reason = 'asked'` and options `['red','blue']`.
- **E2E-2** (AC1): As an API caller, I want to run a job with a `branch` that does not exist, so that it ends `failed` in `pulling` with `attention: null`.

## Completion checklist
- [x] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria` — AC1-AC6 implemented; AC2 as "rule absent" (contract item 7) · `npm test` · 2026-12-08
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 357 passed, 0 failed · `npm test` · 2026-12-08
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — type-check and build passed · `npm run test:web`, `npm run build` · 2026-12-08
- [x] [tester] Every E2E scenario automated in `test/e2e.test.js` and passing against the real service (`npm run test:e2e`) — 2/2 passed · `E2E=1 node --test --test-name-pattern='agent-resume-needs-input 004' test/e2e.test.js` · 2026-12-08
- [x] [developer] README "Tests" section documents the E2E knob(s) `E2E_NEEDS_INPUT_PROMPT` — `E2E_NEEDS_INPUT_PROMPT` documented in `README.md` "Tests" · 2026-12-08
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
