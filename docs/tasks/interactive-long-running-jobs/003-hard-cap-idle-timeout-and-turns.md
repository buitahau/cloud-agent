# 003. Hard cap, idle timeout and unlimited turns

- **Feature:** [interactive-long-running-jobs](../../features/interactive-long-running-jobs.md)
- **Status:** Done
- **Assignee:**
- **Depends on:** none (can start beside 001)
- **Branch / PR:** `feat/long-run-timeouts`

## Description
Make runs of several hours possible. `JOB_TIMEOUT_SECONDS` becomes a hard cap per run with default 21600 (6 h). A new idle timeout kills a run that prints nothing on stdout for `JOB_IDLE_TIMEOUT_SECONDS` (default 1800, 0 = off). `CLAUDE_MAX_TURNS` defaults to 300 and accepts `0` for "no limit" (no `--max-turns` flag). Both timeouts end the run `timeout`, which already opens an advisory request, so the run can be resumed.

## Acceptance criteria
- [x] AC1: With no settings, the claude step uses a 21600 s hard cap, a 1800 s idle timeout and `--max-turns 300`; startup prints these values.
- [x] AC2: Given `JOB_IDLE_TIMEOUT_SECONDS=N` (N ≥ 1), when claude prints no stdout line for N s, then its process group is killed (SIGTERM, then SIGKILL after the grace period) and the job ends `timeout` with error "No output for Ns; claude process killed" and an advisory `timeout` request; every stdout line resets the timer; stderr does not.
- [x] AC3: Given the hard cap is reached first, the error stays "Timed out after Ns; claude process killed".
- [x] AC4: Given `CLAUDE_MAX_TURNS=0`, then the args have no `--max-turns`; negative or non-integer values, `JOB_IDLE_TIMEOUT_SECONDS` < 0, and an idle timeout greater than the hard cap are startup problems listed with the others.
- [x] AC5: The git sync step keeps its own `GIT_TIMEOUT_SECONDS`; the idle timer applies to the claude step only.

## Implementation notes
- `src/lib/processRunner.js`: new option `idleTimeoutMs` (0 = off); reset on every stdout `data` chunk; on expiry `startKill('idle')`, RunResult gets `idleTimedOut: true` (and `timedOut: true` so existing callers treat it as a timeout).
- `src/claudeRunner.js`: pass `idleTimeoutMs`; `classifyClaudeRun` returns the idle message when `r.idleTimedOut`. `buildClaudeArgs` skips `--max-turns` when `maxTurns === 0`.
- `src/config.js`: defaults and validation; `.env.example` and README settings table.
- `test-support/fake-claude.js`: new mode `idle=<sec>` (prints init, then nothing for `<sec>` s, then success) and `long=<n>` (n assistant lines, 100 ms apart) for tests of long runs.
- The idle timer must not fire while claude streams progress normally: note in README that a tool that runs silently longer than the idle timeout (long test suite, background workflow per task 001) is killed; raise the value per project (task 004).
- Decision: when `JOB_IDLE_TIMEOUT_SECONDS` is unset, the default is `min(1800, JOB_TIMEOUT_SECONDS)`, so a small hard cap still starts up. An explicit value above the cap is a startup problem (AC4). Task 004 should apply the same rule to the per-project overrides.

## Unit tests
- `test/processRunner.test.js`: idle expiry kills the group and sets `idleTimedOut`; output resets the timer; stderr does not; 0 disables it (AC2, AC5).
- `test/claudeRunner.test.js`: idle error text (AC2), hard-cap text unchanged (AC3), no `--max-turns` for 0 (AC4), `long=<n>` with a short idle timeout does not time out.
- `test/config.test.js`: defaults (AC1) and every validation problem (AC4).
- `test/worker.test.js`: an idle-timeout run ends `timeout` with an advisory request (AC2).

## E2E scenarios
- **E2E-1** (AC2): As an admin, I want a job whose agent goes silent longer than the idle timeout (second instance with `JOB_IDLE_TIMEOUT_SECONDS=$E2E_IDLE_TIMEOUT_SECONDS`, fake `idle` mode) to be stopped, so that the job page shows `timeout`, "No output for …" and a Resume option (feature E2E-6).
- **E2E-2** (AC1): As an admin, I want to open a job's log, so that the claude command line shows `--max-turns 300` with default settings.

## Completion checklist
- [x] [developer] Every acceptance criterion (AC1–AC5) implemented and ticked in `## Acceptance criteria` — pass · `npm test` (853/853) · 2026-12-16
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — pass · `npm test` (853/853) · 2026-12-16
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — pass · `npm run test:web`, `npm run build` · 2026-12-16
- [x] [developer] `.env.example` and README settings updated (new defaults, idle timeout warning) — done · `.env.example`, README "Run limits" · 2026-12-16
- [x] [tester] Every E2E scenario (E2E-1, E2E-2) automated and passing in headless Chrome against the running service — 4/4 passed (E2E-1, E2E-2, gaps G1, G2) · `E2E=1 node --test test/e2e-long-run-timeouts.test.js` · 2026-12-16
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
