# 0006. Long runs are chains of resumable runs

- **Status:** Accepted (2026-12-18)
- **Date:** 2026-12-16
- **Deciders:** repo owner (to accept)
- **Related:** [interactive-long-running-jobs](../features/interactive-long-running-jobs.md) (Q1, decisions 1, 2 and 8), [claude-cli-contract](../architecture/claude-cli-contract.md) items 11-15, [ADR-0002](0002-resume-jobs-skip-git-sync.md), [task 001](../tasks/interactive-long-running-jobs/001-long-run-cli-spike.md)

## Context
Agent jobs now run for hours (a `/implement-ticket` run takes 4-5 h) and users want to talk to a running job. The service has two ways to keep a long conversation with `claude -p`: start a new `claude -p --resume <session>` process each time something happens (interrupt, restart, token limit, message), or keep one process alive and feed it new user lines on stdin. Three of the user's decisions bind the choice: (1) a deploy or restart kills running jobs and never auto-resumes them, but each interrupted job with a session becomes a one-click resumable request; (2) text typed while a job runs goes to that job (baseline: interrupt, then resume with the message); (8) subscription login only, never an API key.

## Options considered
1. **Chain of resumable runs:** each run is one `claude -p` process; a message, a max-turns stop, a usage limit or a restart ends it and a new run resumes the same session. Pros: every state is a normal job (timeouts, cancel, history, restart recovery all reuse existing code); a crashed or killed process loses nothing that the session file does not hold; works with the CLI exactly as verified in items 1-5 and 12. Cons: an interrupt cuts the current tool call and kills the open background task (item 12); each resume pays process start-up and a context reload.
2. **One long-lived stream process (`--input-format stream-json`):** the process stays open and the service writes user lines. Pros: no interrupt, the agent keeps its state. Cons (spike, item 11): a line written mid-turn is folded into the running turn rather than queued, there is no per-line acknowledgement, the process outlives every restart (so a deploy still needs the session-file path of option 1), a hung process holds the workspace lock, and several `result` lines occur in one process.

## Decision
Long runs are **chains of resumable runs** (option 1): a run ends on interrupt, turn limit, usage limit or restart, and the next run resumes the same session (`--resume`, no git sync, ADR-0002) under the same chain id with the workspace lock handed over. Stream input stays an optional mode (`LIVE_INPUT_MODE=stream`, task 027, Could) on top of this, never the only path. Only the machine's subscription login is used.

Spike evidence (claude 2.1.336, the pinned version, 2026-12-16; items 11-15 were also run on 2.1.332 with the same results):
- SIGINT to the claude leader ends the run in under 1 s with exit 0 and a `result` line, and `--resume` continues with full context (item 12), so interrupt-and-resume is a safe handoff.
- A background Workflow open at SIGINT dies with claude, leaves no orphan, and the resumed session receives a `task_notification` with `status:"stopped"` (item 12), which supports decision "stop and tell" (Q20).
- `claude -p` waits for background Workflows and may print several `result` lines; the last is final (item 15), so a single run can safely span hours.
- The `--append-system-prompt` text survives compaction and resume (items 5 and 14), so the needs-input protocol holds across a long chain.
- Stream input works but folds mid-turn lines into the current turn instead of queueing them (item 11); EOF lets a running turn and open background tasks finish, so it is an optimisation, not a replacement.

## Consequences
- **Positive:** one run lifecycle for everything; restart recovery is the same code as message delivery; no reliance on the unverified long-lived-process behaviour.
- **Negative / trade-offs:** a message interrupts the current tool call; work not yet committed is only protected by the WIP snapshot (task 010); resume re-reads the context on every handoff.
- **Follow-ups:** tasks 017/018 classify an interrupted run by "the service sent SIGINT"; task 023 detects the usage limit (contract item 13 is not reproduced); item 13 (limit-hit result shape) is still to be re-verified on a natural limit hit.
