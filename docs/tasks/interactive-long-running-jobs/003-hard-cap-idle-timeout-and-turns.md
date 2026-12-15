# 003. Hard cap, idle timeout and unlimited turns

- **Feature:** [interactive-long-running-jobs](../../features/interactive-long-running-jobs.md)
- **Status:** Todo
- **Assignee:**
- **Depends on:** none (can start beside 001)
- **Branch / PR:** `feat/long-run-timeouts`

## Description
Make runs of several hours possible. `JOB_TIMEOUT_SECONDS` becomes a hard cap per run with default 21600 (6 h). A new idle timeout kills a run that prints nothing on stdout for `JOB_IDLE_TIMEOUT_SECONDS` (default 1800, 0 = off). `CLAUDE_MAX_TURNS` defaults to 300 and accepts `0` for "no limit" (no `--max-turns` flag). Both timeouts end the run `timeout`, which already opens an advisory request, so the run can be resumed.

## Acceptance criteria
- [ ] AC1: With no settings, the claude step uses a 21600 s hard cap, a 1800 s idle timeout and `--max-turns 300`; startup prints these values.
- [ ] AC2: Given `JOB_IDLE_TIMEOUT_SECONDS=N` (N ≥ 1), when claude prints no stdout line for N s, then its process group is killed (SIGTERM, then SIGKILL after the grace period) and the job ends `timeout` with error "No output for Ns; claude process killed" and an advisory `timeout` request; every stdout line resets the timer; stderr does not.
- [ ] AC3: Given the hard cap is reached first, the error stays "Timed out after Ns; claude process killed".
- [ ] AC4: Given `CLAUDE_MAX_TURNS=0`, then the args have no `--max-turns`; negative or non-integer values, `JOB_IDLE_TIMEOUT_SECONDS` < 0, and an idle timeout greater than the hard cap are startup problems listed with the others.
- [ ] AC5: The git sync step keeps its own `GIT_TIMEOUT_SECONDS`; the idle timer applies to the claude step only.

## Implementation notes
- `src/lib/processRunner.js`: new option `idleTimeoutMs` (0 = off); reset on every stdout `data` chunk; on expiry `startKill('idle')`, RunResult gets `idleTimedOut: true` (and `timedOut: true` so existing callers treat it as a timeout).
- `src/claudeRunner.js`: pass `idleTimeoutMs`; `classifyClaudeRun` returns the idle message when `r.idleTimedOut`. `buildClaudeArgs` skips `--max-turns` when `maxTurns === 0`.
- `src/config.js`: defaults and validation; `.env.example` and README settings table.
- `test-support/fake-claude.js`: new mode `idle=<sec>` (prints init, then nothing for `<sec>` s, then success) and `long=<n>` (n assistant lines, 100 ms apart) for tests of long runs.
- The idle timer must not fire while claude streams progress normally: note in README that a tool that runs silently longer than the idle timeout (long test suite, background workflow per task 001) is killed; raise the value per project (task 004).

## Unit tests
- `test/processRunner.test.js`: idle expiry kills the group and sets `idleTimedOut`; output resets the timer; stderr does not; 0 disables it (AC2, AC5).
- `test/claudeRunner.test.js`: idle error text (AC2), hard-cap text unchanged (AC3), no `--max-turns` for 0 (AC4), `long=<n>` with a short idle timeout does not time out.
- `test/config.test.js`: defaults (AC1) and every validation problem (AC4).
- `test/worker.test.js`: an idle-timeout run ends `timeout` with an advisory request (AC2).

## E2E scenarios
- **E2E-1** (AC2): As an admin, I want a job whose agent goes silent longer than the idle timeout (second instance with `JOB_IDLE_TIMEOUT_SECONDS=$E2E_IDLE_TIMEOUT_SECONDS`, fake `idle` mode) to be stopped, so that the job page shows `timeout`, "No output for …" and a Resume option (feature E2E-6).
- **E2E-2** (AC1): As an admin, I want to open a job's log, so that the claude command line shows `--max-turns 300` with default settings.

## Completion checklist
- [ ] [developer] Every acceptance criterion (AC1–AC5) implemented and ticked in `## Acceptance criteria`
- [ ] [developer] Unit tests written for every AC and passing (`npm test`)
- [ ] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass
- [ ] [developer] `.env.example` and README settings updated (new defaults, idle timeout warning)
- [ ] [tester] Every E2E scenario (E2E-1, E2E-2) automated and passing in headless Chrome against the running service
- [ ] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments
