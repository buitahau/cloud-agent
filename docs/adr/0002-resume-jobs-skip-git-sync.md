# 0002. Resume jobs skip git sync and reuse service-created sessions only

- **Status:** Accepted
- **Date:** 2026-12-08
- **Feature:** [agent-resume-needs-input](../features/agent-resume-needs-input.md) (task 007)

## Context
A job that stops to ask a question leaves its work uncommitted in the workspace. An ordinary run syncs first (`checkout -f`, `reset --hard`, `clean -fdx`), which would destroy that work. The answer also has to reach the same Claude session. The CLI resumes a session from any folder ([contract item 2](../architecture/claude-cli-contract.md#item-2-resume-from-a-different-cwd-fails)), so it does not protect against resuming in the wrong one.

## Decision
- A resume job (`resume_of` set) runs no git sync and no git write: the workspace is used as it was left. In-place projects re-run only the folder (realpath) check.
- The service resumes only session ids it created itself, taken from the input request, with `--resume <id>`. Never `-c/--continue`, `--fork-session`, or an id supplied by a caller.
- The needs-input protocol is appended to every new run and not to a resume: the session snapshot already holds it. The answer is sent as the prompt, unchanged.
- The service, not the CLI, enforces the folder: an answer is refused (409, offering a fresh run) unless the project exists, is enabled, and its workspace realpath equals the one stored on the request.
- Resume jobs use the normal FIFO and per-project lock, and are exempt from the open-request guard.

## Consequences
- The agent continues with its context and uncommitted files. It does not see commits pushed since the question, and the job records no `commit`.
- Anything else that changes the folder between question and answer (a person editing an in-place project) is visible to the resumed session.
- If the folder or project is gone, the session cannot be resumed; the way on is a fresh run with context (task 008).
- A resume job that fails before reaching claude, after the answer is stored, leaves the request `answered`; it cannot be answered again, so its question and session can no longer be acted on. The project is not blocked. Cases: a service restart while the job is queued; the project disabled before the worker picks it up; an in-place folder check failure; the worker stopping when the job is enqueued or still queued. Follow-up: task 008 AC5.
- A URL change of a clone project is refused while a resume job is queued or running, because the wipe would destroy the paused work.
