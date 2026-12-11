# In-place projects, agent resume and orchestrator chat architecture

- **Last updated:** 2026-12-08
- **Related ADRs:** [ADR-0001](../adr/0001-in-place-projects-without-table-rebuild.md), [ADR-0002](../adr/0002-resume-jobs-skip-git-sync.md). Planned: "Stateless tool-less orchestrator" ([orchestrator-chat](../features/orchestrator-chat.md) task 007), "Chat channel platform" ([chat-channel-zalo](../features/chat-channel-zalo.md) task 001)

## Overview
This document holds the design decisions, risks and backlog behind four planned features: [existing-source-folder](../features/existing-source-folder.md) (run claude directly in a server folder), [agent-resume-needs-input](../features/agent-resume-needs-input.md) (stuck detection, durable input requests, session resume), [project-status-digest](../features/project-status-digest.md) (deterministic project summary) and [orchestrator-chat](../features/orchestrator-chat.md) (chat with commands, notifications and a propose-only LLM), plus the later [chat-channel-zalo](../features/chat-channel-zalo.md). The guiding rule: deterministic backend for state and every write; the LLM only reads a digest and proposes; a human confirms.

## Components
| Component | Responsibility | Tech |
|---|---|---|
| `createNoSync` (`src/gitSync.js`) | Read-only "sync" for in-place projects: realpath re-check, branch/HEAD/dirty count; no write path | git via `buildGitEnv` |
| `wipe()` guard (`src/repoRegistry.js`) | Deletes only strictly inside `realpath(WORKSPACE_ROOT)` | fs |
| Custom workspace guard (`src/repoRegistry.js`, `src/gitSync.js`) | The only place destructive git runs outside `WORKSPACE_ROOT`: a custom-path folder, re-checked (path rules, unchanged normalized path, own git root with the repo's `origin` and no credentials in it) before a sync and, read-only, before a resume run (which also refuses a missing or empty folder). In Docker it is a container path, bind-mounted read-write, writable by uid 1000 (`safe.directory` if git reports "dubious ownership") | `validateWorkspacePath`, `inspectFolder` |
| `src/protocol.js` | Versioned needs-input protocol appended to every new run | `--append-system-prompt` |
| `src/stuckDetector.js` | `detectAttention()` → asked / max_turns / timeout / failed | pure |
| `src/requestStore.js` | Durable `input_requests`, one open per project | SQLite |
| `src/jobs.js` | `submitJob`, `answerRequest`, fresh run; open-request guard at submit time | |
| Worker dequeue guard (`src/worker.js` `pump()`) | Fails a queued non-resume job at pick time, before any git call or repo lock, if a blocking request is open or an answered request's answer job is non-terminal and was enqueued after it (`enqueue_seq`); advisory auto-abandon only when the job actually starts | |
| `src/digest.js` | `buildDigest` (admin / external views), `renderDigestText`, redaction | pure |
| `src/chat/core.js` | Channel seam: `handleInbound`, `subscribeOutbound`, `authorize` | |
| `src/chat/commands.js`, `src/chat/actions.js` | Slash commands; pending actions, confirm/cancel/expire | |
| `src/notifier.js` | Templated system messages on job transitions | `onTransition` |
| `src/orchestrator.js` | Separate lane (concurrency 1) running stateless, tool-less `claude -p` | CLI |
| `src/channels/zalo.js` (later) | Inbound/outbound adapter | Zalo API (unverified) |

## Data flow
See [needs-input-resume-flow](../diagram/needs-input-resume-flow.md). Summary:
1. A new run gets a pre-assigned `--session-id` and the protocol. Clone projects sync (`reset --hard`); in-place projects only re-check the folder.
2. On completion `detectAttention` sets `job.attention`; a non-null value inserts an open `input_requests` row (`#code`) and the notifier posts to chat. Failures before claude starts (git sync, folder check) never create a request: the `failed` rule needs a session id reported by claude.
   - Requests with reason `asked` or `max_turns` are **blocking**: new non-resume runs get 409 (unless `force`), and a non-resume job already queued when the request opened is failed at dequeue without touching the workspace. The same dequeue rule fails a non-resume job enqueued before the answer job of any answered request (blocking or advisory) while that answer job is not yet terminal, because the job sits ahead of it in the FIFO (compared by a monotonic in-process `enqueue_seq`; the answer job is never refused by its own request). The request row is inserted synchronously at the asking job's terminal transition, before the repo lock is released. Requests with reason `failed` or `timeout` are **advisory**: listed and resumable, but a new run proceeds and auto-abandons them (actor `system`).
3. An answer (button, `#12 <text>`, or a confirmed LLM proposal) runs `answerRequest` atomically and enqueues a resume job in the normal FIFO; the per-repo `busyRepos` lock is the "only if claude is not already running there" rule.
4. Resume jobs skip git sync (a custom-path folder still gets its read-only check) and run `--resume <session_id>` in the same cwd.
5. Chat free text goes to the orchestrator lane: prompt = fixed instructions + `<digest>` + last 12 messages; output `{reply, action?}`; actions are stored `pending` and run only on Confirm.

## Data model
- `repos` + `source_path` (NULL = clone), `project_type`, `description`, `status_file`. In-place rows store `url = source_path`, `kind = 'local'`. **Never rebuild `repos`**: `PRAGMA foreign_keys=ON` + `repo_secrets ... ON DELETE CASCADE`, and the pragma cannot be changed inside the migration transaction, so a `DROP TABLE repos` would delete every token.
- `input_requests` (durable; survives restarts and job eviction).
- `chat_messages` (one table; `conversation_id` string; `action_state` for atomic confirm).
- Jobs stay in memory + optional JSONL, with new fields `session_id`, `resume_of`, `request_id`, `attention`, `actor`, `workspace`.

## Integrations
- Claude Code CLI: pinned version; contract in `docs/architecture/claude-cli-contract.md` (written by the spike). Facts from `claude --help` 2.1.336: `--max-turns` is not listed; `--session-id`, `--resume`, `--append-system-prompt`, `--tools`, `--json-schema`, `--max-budget-usd`, `--no-session-persistence`, `--permission-prompts`, `--restricted`, `--safe-mode`, `--system-prompt-snapshot` (default on) are listed; there is no `default` permission mode (the orchestrator uses `dontAsk`). The Dockerfile default is pinned to `CLAUDE_CODE_VERSION=2.1.336` (agent-resume-needs-input task 002; it was `latest`).
- Zalo: everything unverified until [chat-channel-zalo](../features/chat-channel-zalo.md) task 001.

### Decisions (summary)
| Decision | Why |
|---|---|
| `source_path IS NULL` is the mode; no `source_mode`/`sync_policy` columns; no `ff_only` in v1 | Minimal; `ff_only` can be added later without a schema break |
| In-place mode is immutable after create | Avoids wipe/reuse edge cases; delete + recreate never touches the folder |
| Destructive git outside `WORKSPACE_ROOT` only in a guarded custom workspace path; in-place folders are never written and `wipe()` never leaves the root ([ADR-0004](../adr/0004-custom-workspace-paths.md)) | `reset --hard` / `clean` in an admin's folder must not reach a swapped, protected or foreign checkout |
| Keep a short deny-list for roots (service dir, DB dir, `WORKSPACE_ROOT`, `SSH_KEYS_DIR`, `$HOME`) | ~10 lines; one bad root cannot expose credentials |
| Keep a cheap dirty count before/after in-place jobs | No clean slate in place; a killed job leaves half-done edits |
| No thread tables; `resume_of` on the job; one durable `input_requests` table | Jobs are in memory and evicted; the open question must survive restarts and needs atomic state |
| Two thin admin routes (`/repos/:id/run`, `/requests/:id/answer`) over one `submitJob` | Answers keyed by request reject stale/duplicate answers |
| Block new runs while a project waits (blocking requests: `asked`, `max_turns`), in both modes, at submit time and again at dequeue; `force` abandons | A new run would change the tree under the paused session; a job queued before the question would otherwise slip through |
| `failed` / `timeout` requests are advisory (no 409) | Otherwise every failure would block API and CI callers until an admin acts |
| Answers to `deploy` projects' requests go through a confirm card in chat and need `confirm_deploy` on external channels | The answer becomes the prompt of a `bypassPermissions` agent that can deploy |
| Explicit service-created session ids only; never `-c` | A human may have another session in the folder |
| Protocol appended to every new run from day one | System-prompt snapshot: it cannot be added on resume |
| Stateless, tool-less orchestrator; digest in the prompt; propose-then-confirm | Cheaper, injection-limited, no new dependency; tools only pay off past ~50 projects |
| Polling, not SSE, for chat | The app already polls |
| Slash commands first | Free, instant, work when rate-limited; test harness for the digest |
| Channel adapter, not MCP, for Zalo; allow-lists, not user tables | MCP gives an LLM tools, it does not receive messages; small known group |

## Non-functional concerns
| Risk | Severity | Mitigation |
|---|---|---|
| Destructive git or `rmSync` on a real folder | Critical | No-write sync factory, central `wipe()` guard, argv-asserting tests |
| A migration deletes tokens | Critical | Never rebuild `repos`; each migration test asserts `repo_secrets` survive |
| `reset --hard` destroys a paused agent's work | High | Resume skips sync; a blocking open request blocks new runs (409 / `force`), already-queued jobs including those queued before an answer (dequeue guard); any open request (blocking or advisory) blocks repo URL/path changes and deletes |
| Every failure blocks the project | Medium | `failed` rule keyed on the claude-reported session; `failed`/`timeout` requests advisory |
| CLI drift (`latest`, hidden `--max-turns`, resume semantics) | High | Spike, pinned Dockerfile default, startup flag self-check, CLI contract |
| Prompt injection via digest or chat | High | LLM has no tools, only proposes; human confirms exact text; digest wrapped as untrusted data |
| Answer text gives shell access through a `bypassPermissions` agent | High | Authorized confirmers only, audit with actor, deploy approvers also for answers on deploy projects, cards show exact text |
| Paths, results or secrets leak to Zalo | Medium | External digest view, redaction, no log tails |
| In-place tree left half-edited | Medium | Dirty count before/after, warning on job and in digest |
| Folder ownership ("dubious ownership", uid mismatch) | Medium | Git errors non-fatal; docs on uid 1000 and `safe.directory` |
| Chat and jobs compete for the subscription | Medium | Commands, separate lane, cheaper model, daily cap |
| Resume after a kill is broken | Medium | Spike; "experimental" label; fresh-run-with-context fallback |
| A person runs claude by hand in the same folder | Medium | Warning in the form; only service-created sessions are resumed; probe in backlog |
| Restart loses paused job context when `JOBS_FILE` is unset | Low–Medium | `input_requests` survive; startup warning |
| Session store lost (volume reset) | Low | Resume fails cleanly; fresh run with context |
| Job evicted (retention 1000) while its request is open | Low | Request row holds session, cwd, prompt and question |

### Backlog (not planned as tasks yet)
- v1.1: deploy-project fields (`health_url` polling, admin-typed `status_command`, named actions `deploy`/`rollback`); reminders after N hours, per-project mute, coalescing, "running job silent > M minutes" alert, health-change alerts; daily digest message; hand-started-claude probe (`/proc` scan or a Claude Code hook writing a lock file) if the admin runs claude by hand in project folders.
- v2: rolling conversation summary; read-only "inspect" job (`--permission-mode plan`); per-project permission mode and `--allowedTools`; one git worktree per paused request; jobs in SQLite; SSE chat streaming; tool-using orchestrator; MCP server exposing read tools to Claude Desktop; four-eyes rule for deploy confirms.
- Orphaned tool processes (bug in shipped code, found by [CLI contract item 4](claude-cli-contract.md#item-4-resume-after-sigkill-during-a-tool-call)): claude's Bash tool child has its own process group, so the SIGKILL escalation in `src/lib/processRunner.js` (timeout, cancel, shutdown) does not reach it and it can keep changing a workspace or in-place source folder while the next job runs there. Options: a longer SIGTERM grace for claude, or collect its descendants (`/proc` walk or `pgrep -P`) before SIGKILL and kill them too.
- Answered request whose resume job never reached claude (restart while queued, project disabled before pickup, in-place folder check failure, worker stopping): it cannot be resumed again; a fresh run with context is still accepted. Done as AC5 of [agent-resume-needs-input task 008](../tasks/agent-resume-needs-input/008-fresh-run-with-context.md).
- Rejected for v1: `--bg` / `claude agents` / `claude stop` (machine-readable output unverified); `--permission-prompts none` (not needed while agents use `bypassPermissions`).

## E2E harness and knobs
The existing suite (`test/e2e.test.js`, `npm run test:e2e`, gated by `E2E=1`) runs against the real service and the real claude CLI and is configured by env knobs (`E2E_REPO`, `E2E_T8_PROMPT`, …). The new features extend it the same way; every new knob is listed in the README "Tests" section by the task that introduces it.

- **Browser flows:** driven by the tester agent's browser tool against the running service (built dashboard at `/admin/`); the tester records the steps and the observed result as evidence. No browser test dependency is added (see [existing-source-folder](../features/existing-source-folder.md) Q7). API-level parts of the same scenarios stay in `test/e2e.test.js`.
- **Second service instance:** scenarios that need a different server config (`EXISTING_SOURCE_ROOTS`, a short `JOB_TIMEOUT_SECONDS`, a small `ORCHESTRATOR_DAILY_TURNS`) start a second instance as a child process on `E2E_SECOND_PORT`, with a copy of `DB_FILE` (made with `node src/cli.js backup`, same `MASTER_KEY`) and temp `JOBS_FILE` and `WORKSPACE_ROOT`, and stop it afterwards.
- **LLM-dependent assertions:** never assert wording. Assert structure: reply non-empty, stored with the expected author, contains the expected project id or request code, no unexpected job created; for resume, the resume job's `claude.session_id` equals the original job's `session_id` and its result matches a regex knob.

| Knob | Default | Used by |
|---|---|---|
| `E2E_SECOND_PORT` | `3901` | All second-instance scenarios |
| `E2E_SOURCE_ROOT` | a temp dir under `os.tmpdir()` created by the test (must not be inside `$HOME`) | existing-source-folder 004, 007; `EXISTING_SOURCE_ROOTS` of the second instance |
| `E2E_TIMEOUT_SECONDS` | `20` | `JOB_TIMEOUT_SECONDS` of the second instance (timeout scenarios) |
| `E2E_TIMEOUT_PROMPT` | `Create the file e2e-timeout.txt with the text x, then run the shell command "sleep 600".` | Timeout scenarios (stuck detector, fresh run, edited tree, digest) |
| `E2E_NEEDS_INPUT_PROMPT` | `Do not change any file. End your final message with exactly these two lines:\nNEEDS_INPUT: Which colour should I use?\nOPTIONS: red \| blue` | Every needs-input scenario (agent-resume, digest, chat, Zalo) |
| `E2E_RESUME_EXPECT` | `blue` (case-insensitive regex; the scenarios answer option 2) | Resume scenarios |
| `E2E_ORCHESTRATOR_DAILY_TURNS` | `1` | `ORCHESTRATOR_DAILY_TURNS` of the second instance (daily-cap scenarios) |
| `E2E_ZALO_GROUP`, `E2E_ZALO_CONFIRMER`, `E2E_ZALO_APPROVER`, `E2E_ZALO_READONLY` | unset (Zalo scenarios skipped) | chat-channel-zalo |
