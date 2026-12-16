# 001. Spike: verify the Claude CLI for long, interactive runs

- **Feature:** [interactive-long-running-jobs](../../features/interactive-long-running-jobs.md)
- **Status:** Done
- **Assignee:**
- **Depends on:** none (do first; tasks 002, 003 (Q10), 013, 017, 018, 023 and 027 use its findings)
- **Branch / PR:** `chore/long-run-cli-spike` (changes code: `src/claudeFlags.js`, tests, fake claude)

## Description
Half-day to one-day spike on the pinned claude 2.1.336 with the subscription login, in throwaway folders only (method of the existing [CLI contract](../../architecture/claude-cli-contract.md)). Verify five points and record each as a new contract item: (a) `--input-format stream-json`: are user lines written to stdin while a turn runs queued and handled as the next turn, and does the run end when stdin closes; (b) SIGINT to the claude process (leader only, not the group) during a tool call: exit code, whether a result line is printed, and whether `--resume` continues with the context; (b2) SIGINT while a backgrounded Workflow/Task (as `/implement-ticket` starts) is still open: does the background task die with claude, survive as an orphan process, or get reported to the resumed session; (c) the result shape when the subscription usage limit is reached (subtype, `is_error`, text, reset time field if any; if it cannot be triggered, record the documented/observed shape from logs and mark it "not reproduced"); (d) the stream-json line emitted on context compaction (`system/compact_boundary` or other) and whether the `--append-system-prompt` text still applies after compaction; (e) **critical:** whether `claude -p` waits for a backgrounded Workflow tool (the repo's `/implement-ticket` starts one) before printing its result line and exiting, or exits and cuts it off. Also draft ADR-0006 "Long runs are chains of resumable runs". This task writes docs and the flag list only, no feature code.

## Acceptance criteria
- [x] AC1: `docs/architecture/claude-cli-contract.md` has items 11–15 for points (a)–(e), each with the exact command, outcome (Verified / Failed / Not reproduced), evidence (trimmed output, no secrets) and fallback; "Impact on later tasks" names the affected tasks of this feature (002, 003, 013, 017, 018, 023, 027).
- [x] AC2: Item 15 (point e) states clearly one of: "waits for background tasks", "exits and kills them", or "exits and leaves them running (orphans)", with the observed exit timing, and recommends the option for task 002 (run inline, keep the run open, or instruct the agent to wait). Item 15 also records whether and where the pids or pgids of background tasks appear in the stream-json output (which line type and field), or states that they do not appear (task 002 AC6 then uses its descendant-process fallback).
- [x] AC3: Item 12 (point b) states whether SIGINT keeps the session resumable and what the run prints, so tasks 017 and 018 can classify an interrupted run; if SIGINT does not work, the fallback signal (SIGTERM to the group) is tested and recorded. Item 12 also records point (b2): SIGINT while a backgrounded Workflow/Task is open, stating one of "background task dies with claude", "survives as an orphan (pids/pgids listed)" or "is reported to the resumed session (line shape recorded)", so task 018 AC8 and feature Q20 can be confirmed or updated.
- [x] AC4: `REQUIRED_CLAUDE_FLAGS` in `src/claudeFlags.js` and "Listed in `--help`" in the contract list every listed flag this feature will use (at least `--input-format` if (a) is usable); hidden flags go under "Hidden but verified"; `test/claudeFlags.test.js` and `test-support/fake-claude.js` default help flags are updated so `npm test` passes.
- [x] AC5: `docs/adr/0006-long-runs-are-chains-of-resumable-runs.md` exists with status `Proposed`, from the ADR template, recording decisions 1, 2 and 8 of the feature, the options (chain of resumable runs vs. one long-lived stream process) and the spike evidence.

## Implementation notes
- Use the contract's `<base>` flags plus the service's real `--permission-mode bypassPermissions` for (b) and (e), since that is what jobs use.
- (e): in a throwaway git repo with a minimal `.claude/` workflow or command that starts a background task which sleeps ~2 min and then writes a file; measure when the result line arrives and whether the file appears. Check whether stdout stays open (processRunner resolves on `close`, so a background child that holds stdout would keep the job "running").
- (b2): reuse the (e) throwaway repo; start the background task, wait until it is running, SIGINT the claude leader, then check with `ps` whether the sleeper is alive, whether the marker file still appears, and what `--resume` with "What happened to your background task?" reports.
- (c): if the limit cannot be hit on purpose, grep the CLI's output strings (`claude --help`, error text in the installed package) for "usage limit" / "resets" and record them as "not reproduced, expected shape".
- (d): a run that reads many large files until it compacts (or `/compact` via stream input if (a) works); ask the agent after compaction to repeat the appended system prompt's marker word.
- Record the CLI version and date in the contract header. Never paste session ids of real projects or any token.

## Unit tests
- `test/claudeFlags.test.js`: the updated `REQUIRED_CLAUDE_FLAGS` pass against the fake's help output and fail when a new required flag is missing (AC4).
- No other code changes; AC1–AC3 and AC5 are documents checked by review.

## E2E scenarios
N/A — research spike; it produces documents and a flag list, no user-facing flow. Its findings are exercised by the E2E scenarios of tasks 002, 017, 023 and 027.

## Completion checklist
- [x] [developer] Every acceptance criterion (AC1–AC5) implemented and ticked in `## Acceptance criteria` — contract items 11–15 (re-run on the pinned claude 2.1.336 after review: items 11, 12, 14, 15 reproduced; 13 not reproduced), flags, ADR-0006 · 2026-12-16
- [x] [developer] Unit tests written for AC4 and passing (`npm test`) — 774 pass, 0 fail · `npm test` · 2026-12-16
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — tsc clean, vite build ok · `npm run test:web`, `npm run build` · 2026-12-16
- [x] [developer] Contract items 11–15 contain no secret, session id of a real project or token — grep for uuid/token patterns: none · 2026-12-16
- [x] [developer] ADR-0006 drafted (`Proposed`) and linked from the feature spec; feature Q1, Q10, Q15, Q16, Q20 updated with the spike outcome — `docs/adr/0006-long-runs-are-chains-of-resumable-runs.md`; spec Q1/Q10/Q15/Q16/Q20 annotated · 2026-12-16
- [x] [tester] N/A — research spike, no user-facing flow (E2E scenarios section is N/A; no E2E case to run) · 2026-12-16
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
