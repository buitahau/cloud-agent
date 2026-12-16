# 009. Auto-continue when a run hits the turn limit

- **Feature:** [interactive-long-running-jobs](../../features/interactive-long-running-jobs.md)
- **Status:** Done
- **Assignee:**
- **Depends on:** 008, 003, 007 (shutdown/hydrate `interrupted` request for the handoff run)
- **Branch / PR:** `feat/auto-continue-max-turns`

## Description
Today `error_max_turns` opens a blocking `max_turns` request and the job waits for a human. With `AUTO_CONTINUE_ON_MAX_TURNS=N` (default 2, 0 = off), the worker instead starts a resume run of the same session with the prompt "Continue where you stopped." right away, holding the repo lock (so no other job of the project can reset the workspace in between), at most N times per chain. The (N+1)-th turn-limit stop opens the blocking request as today.

## Acceptance criteria
- [x] AC1: Given `AUTO_CONTINUE_ON_MAX_TURNS=2` and a run ending `error_max_turns`, then the run ends `failed` as today but no input request is created; a chain run (`continue_reason = 'auto_continue'`, prompt "Continue where you stopped.") starts on the same project without releasing the repo lock and without git sync; `job.auto_continue` is audited with actor `system`.
- [x] AC2: Given the chain already has 2 `auto_continue` runs, when the third run hits the limit, then a blocking `max_turns` request opens as today and no run starts.
- [x] AC3: Given `AUTO_CONTINUE_ON_MAX_TURNS=0`, behaviour is unchanged.
- [x] AC4: The handoff does not take a new concurrency slot and is not refused by the dequeue guard; a cancel (task 005) of the next run works as for any run; a service shutdown (SIGTERM or SIGKILL) during the handoff ends the new run `failed` "Service restarted while job was running" with an `interrupted` request (task 007 AC3/AC4), so the chain stays one click from resuming.
- [x] AC5: The notifier posts nothing for the auto-continued stop, and the project channel follows the chain rule of task 014 AC1 (no `job.finished` for the handed-off run; nothing to re-implement here: `continued_by` is set in the same transition); the project chat gets "job <id> hit the turn limit; continuing as run <n> (auto-continue <k>/<N>)".

## Implementation notes
- `src/worker.js`: inside `processJob`, **before** the final `store.transition` (~line 337, where `recordRequest` already runs synchronously), decide on auto-continue. If it applies, create the chain run with `createChainRun` (task 008; status `queued`, flagged `handoff: true` so that `pump()` never picks it up), then pass its `prevPatch` (`continued_by: next.id`) in the same transition patch as the stopped run's terminal status. `isHandoff(job)` (task 014) is a pure function of that final transition, so `continued_by` must never arrive in a later `update`. Only after the transition does the worker call the reusable `handoff(prevId, next.id)`: mark the previous running entry `handedOff = true`, then call `start(next)` with a flag that skips `busyRepos.add` (the repo already holds the lock). In `start()`'s `finally`, skip `busyRepos.delete(repoId)` when the entry was handed off, and remove only that entry from `running`. Today `busyRepos` is a `Set` keyed by repo id (src/worker.js ~78, ~176, ~190) and the `finally` deletes it unconditionally, which would free the lock the next run just took: the lock is owned per repo, not per job. Task 018 uses the same handoff.
- Count `auto_continue` runs in the chain via `store.chain(chain_id)`.
- `src/config.js`: `AUTO_CONTINUE_ON_MAX_TURNS` (0–20).
- `src/notifier.js`: skip messages for jobs that have `continued_by` with reason `auto_continue`; post the continuing line instead.

## Unit tests
- `test/worker.test.js`: fake `max_turns` → chain run starts with the prompt, no request; `busyRepos.has(repo)` stays true across the handoff and a queued same-project job stays queued until run n+1 ends (AC1, AC4); limit reached → blocking request (AC2); 0 → unchanged (AC3); shutdown during handoff: the handoff run ends `failed` "Service restarted while job was running" and an open `interrupted` request exists for it with option "Continue where you stopped." (AC4); a `pump()` while the `handoff: true` run is `queued` does not start it twice (AC4).
- `test/worker.test.js`: the patch of the stopped run's final transition contains `continued_by` = the chain run id, and a transition subscriber never sees that run terminal without `continued_by` (AC5).
- `test/notifier.test.js`: messages for auto-continued stops (AC5).
- `test/worker.test.js`: the auto-continue chain run's env strips `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` (feature AC26).
- `test/config.test.js`: validation.

## E2E scenarios
- **E2E-1** (AC1, AC5): As an admin, I want a run that hits the turn limit (fake `max_turns` once, then success) to continue by itself, so that the job page chain shows run 2 "auto-continue", the project chat says "continuing as run 2", and no question card appears (feature E2E-7).
- **E2E-2** (AC2): As an admin, I want a chain that hit the limit more than N times to stop, so that the "needs your answer: turn limit" card appears as today.

## Completion checklist
- [x] [developer] Every acceptance criterion (AC1–AC5) implemented and ticked in `## Acceptance criteria` — `src/worker.js`, `src/notifier.js`, `src/config.js` · 2026-12-16
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 964 pass, 0 fail (round 3: handoff-shutdown test now asserts the interrupted request) · `npm test` · 2026-12-16
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — both passed · `npm run test:web`, `npm run build` · 2026-12-16
- [x] [developer] `.env.example` and README settings updated — `AUTO_CONTINUE_ON_MAX_TURNS` · 2026-12-16
- [x] [tester] Every E2E scenario (E2E-1, E2E-2) automated and passing at API level against the real service with fake claude (no headless Chrome; the job-page chain label and absent question card are checked through the admin JSON API data) — 3/3 passed incl. gap test AUTO_CONTINUE_ON_MAX_TURNS=0 · `E2E=1 node --test test/e2e-auto-continue-max-turns.test.js` · 2026-12-16
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
