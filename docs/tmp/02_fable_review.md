# Review of `01_opus_analysis.md` (cloud-agent, branch `poc`, HEAD `c1f2ac0`)

Method: read the analysis in full, checked its code claims against `src/` and `web/src`, and ran `claude --help` locally (Claude Code **2.1.336**). No repo file was modified. No `claude -p` run was made (it would spend the subscription), so CLI behaviour is "flag exists in help", not "tested end to end". Nothing about Zalo was verified.

Overall verdict: the description of today's system is accurate, and the two key safety findings (destructive git sync / `wipe()` on a real directory; `reset --hard` before a resume) are correct and important. The plan built on top is about 3 to 4 times larger than a single-admin PoC needs: 5 migrations, about 10 new tables, about 12 new backend modules, 17 to 21 days. A v1 that satisfies requirements 1 and 2 fits in roughly 5 to 7 days (see Simplifications).

---

## 1. Corrections

### 1.1 Code claims: confirmed

All of these match the source:

- `gitSync.sync()` runs `checkout -f -B`, `reset --hard`, `clean -fdx -e node_modules` on every job (`src/gitSync.js:155-158`).
- `repoRegistry.remove()` always wipes (`:350`); `update()` wipes when the remote changes (`:293`, `:307`); `wipe` is a bare `fs.rmSync(dir, {recursive, force})` (`:166`).
- `buildEntry` hard-codes `path.join(opts.workspaceRoot, rec.id)` (`src/repoRegistry.js:92`).
- `buildClaudeArgs` returns exactly the 8 args listed, and is computed once in the factory (`src/claudeRunner.js`, `const args = buildClaudeArgs(...)`).
- `toMeta` keeps `session_id`; nothing reads it.
- `worker.pump()` skips a job when `busyRepos.has(job.repo_id)`: one job per repo.
- `PATCH_KEYS = ['commit','result','error','claude']`; retention 1000; events kept for 50 finished jobs.
- Admin has no job-submit route (only `summary`, `repos`, `jobs`, `jobs/:id/events`, repo writes, `audit`); admin JSON limit is 64 kB; actor is always `config.adminUser`.
- The "no `dangerouslySetInnerHTML`" test exists (`test/server.test.js:561`).
- Sessions live under `~/.claude/projects/<encoded cwd>/` (confirmed on this machine).

### 1.2 Code claims: wrong or imprecise

| Claim in the analysis | Reality |
|---|---|
| "the pinned `CLAUDE_CODE_VERSION`" (§4.5, §7.3, §7.4) | The Dockerfile default is `ARG CLAUDE_CODE_VERSION=latest`. Nothing is pinned unless the build passes the arg. Flag drift is therefore a present risk, not a hypothetical one. |
| SDK option `permissionMode: 'default' / 'dontAsk'` (§4.7 B1) | CLI 2.1.336 lists `acceptEdits, auto, bypassPermissions, manual, dontAsk, plan`. There is no `default`; `src/config.js` `PERMISSION_MODES` already uses `manual`. |
| A table rebuild for "URL optional" is just "cleaner", with "`PRAGMA foreign_keys` handled" (§2.3) | It is dangerous in this codebase. `openDb` sets `foreign_keys=ON` (`src/db.js:52`) and `migrate()` runs every step inside `tx()` (`BEGIN IMMEDIATE`). `PRAGMA foreign_keys` is a no-op inside a transaction, and `DROP TABLE repos` does an implicit delete that fires `repo_secrets ... ON DELETE CASCADE`. A naive rebuild would **delete every stored token**. Avoid the rebuild (see 2.1). |
| `sync_policy` column with 3 values (§2.3) | Redundant. `reset` is forced for clone mode and forbidden for existing mode, so the column only carries the optional `ff_only`. `source_mode` is also redundant with `source_path IS NOT NULL`. |
| "Reply validation: no queued or running job for the repo (409 otherwise)" (§4.5) | Unnecessary and contradicts the same section ("a resume job enters the same worker FIFO"). The queue plus `busyRepos` already serializes; just enqueue. |
| Existing-dir repos need new validators only | Missed interaction: the repo already has a `local` URL kind (absolute path or `file://`, gated by `ALLOW_LOCAL_REPOS`, re-checked by `checkStoredRepos`). The new mode must be designed against it, or users will confuse "clone from a local path" with "run in a local path". |

### 1.3 Claude CLI flags: confirmed in `claude --help` (2.1.336)

`--session-id <uuid>`, `-r/--resume [value]`, `-c/--continue`, `--fork-session`, `--append-system-prompt`, `--system-prompt`, `--output-format stream-json`, `--verbose`, `--permission-mode`, `--mcp-config`, `--strict-mcp-config`, `--allowedTools`, `--disallowedTools`, `--setting-sources`, `--settings`, `--model`.

Not confirmed, or different from what the analysis assumes:

- **`--max-turns` is not in the help output.** The service passes it on every run today. It is probably a hidden flag that still works, but it is exactly the kind of flag that disappears with `latest`. Verify with one real run and add it to the startup self-check.
- `permission_denials` in the result line, and the Agent SDK honouring the subscription login: both still unverified (as the analysis says).
- Resume semantics in `-p` (new prompt on stdin, same cwd required): plausible and consistent with the session directory layout, but not tested here.

Flags the analysis did not know about, each of which changes the design:

- **`--tools ""`**: "Built-in tools to make available: "" for none". One flag gives an orchestrator with no Bash/Read/Write. No MCP server is needed for that.
- **`--json-schema <schema>`** (print mode): structured output. This can replace both the `NEEDS_INPUT:` regex and the `propose_*` MCP tools. The name of the field it lands in on the result line is unverified.
- **`--max-budget-usd <amount>`** (print mode): a hard cost cap per run. The help says "API calls", so its effect under a subscription login must be checked.
- **`--no-session-persistence`**: right for stateless orchestrator turns, so they do not litter `~/.claude/projects`.
- **`--permission-prompts none`**: anything that would prompt is denied. Useful with a non-bypass mode.
- **`--restricted`** and **`--safe-mode`**: `--restricted` removes code-running tools and ignores user/project/local settings; `--safe-mode` disables CLAUDE.md, hooks, MCP, plugins. Either is simpler than `--setting-sources` gymnastics for the orchestrator.
- **`--system-prompt-snapshot` (default on)**: the system prompt, including `--append-system-prompt`, is recorded on the first request and "every later request and resume sends the record as-is, even when a later launch passes different text". Consequence: the "ask for input" protocol must be present on the *first* run of a thread. It cannot be added on resume, and changing its wording does not reach existing threads.
- **`--bg`, `claude agents`, `claude stop`**: the CLI has its own notion of background sessions and of "the session is already running". Relevant to "is claude running in project C" for human-started sessions; whether it has machine-readable output is unverified.

### 1.4 Zalo: all unverified

The analysis already says not to trust memory. I did not verify OA vs Bot Platform, group support, signatures, or quotas. One addition from memory, equally unverified: Telegram-style bot platforms usually offer long polling (`getUpdates`), which would remove the need for a public webhook. See 5.2 for how to de-risk this without Zalo.

---

## 2. Simplifications (a minimal v1)

### 2.1 Requirement 1: one column, no sync modes (about 1 day)

The user asked for a checkbox and a textbox. Ship that:

- **Migration 2: `ALTER TABLE repos ADD COLUMN source_path TEXT;`** NULL means clone mode. No `source_mode`, no `sync_policy`, no `ff_only`. In-place mode never runs git writes; that is the whole policy.
- **No table rebuild.** Keep `url NOT NULL` and the `kind` CHECK. In in-place mode store `url = source_path` and `kind = 'local'` (an absolute path already passes `validateRepoUrl`), and branch on `source_path` before the `ALLOW_LOCAL_REPOS` check in `validateRepoInput` / `checkStoredRepos`. The UI hides URL, branch, token and ssh key when the box is ticked.
- Keep from the analysis, because they are the real safety net: the central `wipe()` guard (only inside `WORKSPACE_ROOT`), a no-op sync object that only reads `rev-parse` through `buildGitEnv`, the realpath check, and the "no two projects on overlapping paths" check.
- `EXISTING_SOURCE_ROOTS` allow-list: keep it, but it can be one env var with one check. The deny-list of 6 special directories is then mostly redundant; keep only "not inside `WORKSPACE_ROOT`, not the service dir, not `$HOME/.claude`".
- Drop for v1: `ff_only`, the `dirty` flag, per-repo permission mode, `repoImport` support.

### 2.2 Requirement 2: no thread tables, no MCP, no SDK (about 4 to 6 days)

The analysis proposes threads, thread_jobs, conversations, chat_messages, pending_actions, a notifier, a stuck detector, an orchestrator with 9 tools, the Agent SDK, and a generalized SSE handler. For one admin and a handful of projects:

1. **A thread is a linked list of jobs.** Add `resume_of` (job id) and `attention` (`{reason, question, options?}`) to the job. The session id is already in `job.claude.session_id`. "Project A is stuck" = the newest job of A has `attention` and no later job. No `threads` / `thread_jobs` tables, no thread state machine to keep in sync with the job state machine.
2. **Resume job:** `processJob` skips `gitSync.sync` when `resume_of` is set and passes `--resume <session_id>`; per-run args in `claudeRunner.run`. This part of the analysis is right and is the core of the feature.
3. **`POST /admin/api/repos/:id/run { prompt, resumeJobId? }`.** One endpoint covers "run" and "reply". Needed anyway, since admin cannot start jobs today.
4. **Orchestrator = one stateless `claude -p` per chat message, with no tools at all.** The backend builds a compact state digest (see 4.1) and puts it in the prompt together with the last N chat messages. Flags: `--tools "" --safe-mode --no-session-persistence --model <cheap> --json-schema {reply, action?}`, cwd = an empty directory. The model returns text plus an optional proposed action `{type: run|reply, project, text}`. The backend validates the proposal and shows a Confirm card.
   - This removes: the Agent SDK dependency (the backend has 2 dependencies today: `express`, `dotenv`), the MCP server, loopback IPC and per-run tokens, `tools.js`, and the `pending_actions` table (a proposal can live in the chat message's `meta` JSON).
   - It keeps the analysis's one good security property: the LLM proposes, a human click executes.
   - With 5 to 20 projects the digest is 1 to 4 kB, cheaper than a multi-turn tool loop. Tools only become worth it past roughly 50 projects or when drill-down into logs is wanted.
5. **Chat storage: one table** `chat_messages(id, conversation_id, at, role, author, text, meta)`. `conversation_id` is a plain string (`'web'` now, `'zalo:<group>'` later). No `conversations` table until there is something to store on it.
6. **Chat transport: polling.** The web app already polls every 5 s with TanStack Query. Poll `GET /messages?after=<id>` at 1 to 2 s while a turn is pending. Skip the SSE generalization and `assistant_delta` streaming in v1.
7. **Slash commands before the LLM:** `/status`, `/running`, `/stuck` answered from the digest with a template: free, instant, and working when the subscription is rate-limited. The analysis lists this as an afterthought in phase 4; it should be first, because it is also the test harness for the digest.

Defer: `externalAgentProbe`, lock files and Claude Code hooks; worktrees per thread; users/roles/ACL/four-eyes; `channel_secrets`; the MCP server "in the other direction"; moving jobs into SQLite.

### 2.3 Requirement 3: prerequisites shrink

Phase 5 (users, identities, ACL, group_projects, 3 days) is not needed for the user's stated goal (a small group of known people). A v1 needs: an allow-list of group ids, an allow-list of user ids who may confirm actions, and the rule "everyone else in an allowed group is read-only". That is two env vars or one small table.

---

## 3. Missed risks

1. **Token-deleting migration** (see 1.2). Highest-impact mistake waiting to happen if "URL optional" is implemented by table rebuild.
2. **Restart loses paused work in clone mode.** `hydrate` marks interrupted jobs failed, and jobs survive restarts only when `JOBS_FILE` is set. With the default config, after a restart the service no longer knows a project was waiting for input, and the next fresh job runs `reset --hard` / `clean -fdx` over the paused agent's uncommitted work. The analysis mentions durability (§7.5) but not this consequence. Minimum: require `JOBS_FILE` when the feature is on.
3. **Wipes of a paused workspace.** `update()` (remote change) and `remove()` only check for *running/queued* jobs. Neither knows about a paused, waiting job.
4. **Git "dubious ownership" in existing dirs.** If the directory is owned by another uid than the service user (uid 1000 `node` in Docker, bind-mounted host dir), git refuses to run without `safe.directory`. The no-op sync must treat a failing `rev-parse` as "commit unknown", not as a job failure, and the agent's own git commands in that dir will fail the same way. Document it.
5. **In-place mode removes the clean-slate guarantee.** Today a job that corrupts the workspace is healed by the next sync. In-place, a failed or timed-out job (killed mid-edit) leaves a half-changed real working copy, and nothing reports it. Record `git status --porcelain` counts before and after each in-place job and show them.
6. **System-prompt snapshot** (see 1.3). Jobs started before the feature ships, or through a path that omits the protocol text, can be resumed but will never emit the marker.
7. **Human and service resuming the same session.** In an existing dir the user may have the same session open interactively. Two writers on one session file is undefined behaviour. `-c/--continue` is tempting ("continue whatever was last in this dir") but would silently pick up the human's session; use explicit ids only, and consider `--fork-session` when the session was not created by the service.
8. **Resume after timeout or kill.** A process-group kill can leave a session with an unanswered tool call. Whether `--resume` recovers cleanly is unverified. Test it before promising "continue after timeout".
9. **Capacity: chat competes with jobs.** `MAX_CONCURRENT_JOBS` defaults to 1 and a job may run 30 minutes. The analysis correctly gives the orchestrator its own lane, but does not note that subscription rate limits are shared: a status question during a heavy job can fail or be slow. This is the practical argument for the deterministic `/status` path and a cheap model.
10. **"Running" does not mean "making progress".** A job can sit for 25 minutes in a hung tool call. "Is any agent running in C" should include the time since the last event; the job store already has the events.
11. **Deployment projects are a different risk class.** An agent with `bypassPermissions` in a directory holding deploy credentials, started from a chat message (later: from a phone group). The analysis reduces this to a `project_type` column. See 4.2.
12. **Answer text is a prompt with shell access.** With Zalo, a group member's message becomes the stdin of a `bypassPermissions` agent after one confirmation. The confirm card must show the exact text and target project, and confirmation must be limited to named users. The analysis covers this, but only inside the 3-day ACL phase; it must not be deferred when that phase is cut.
13. **Outbound leakage is wider than "secrets in logs".** The analysis proposes exposing `get_job` log tails to the orchestrator. Anything the orchestrator can read can end up in a chat message, and later on Zalo's servers. The digest approach limits this by construction: only fields the backend chose to put in the digest can leak.

---

## 4. Enhancements (ranked by value / effort)

| # | Enhancement | Value | Effort | When |
|---|---|---|---|---|
| 1 | Project state digest | Very high | Low | v1, first |
| 2 | Proactive "needs your answer" push | Very high | Low | v1 |
| 3 | Quick-reply options from the agent | High | Low | v1 |
| 4 | Transport-agnostic channel core | High | Low now, high later | v1 (shape only) |
| 5 | Cost and model controls | High | Low | v1 |
| 6 | Deploy-project fields (health URL, status command, confirm policy) | High | Medium | v1.1 |
| 7 | Audit trail of who asked / who confirmed | Medium | Low | v1 |
| 8 | Conversation memory with a rolling summary | Medium | Low | v1.1 |
| 9 | Daily digest message | Medium | Low | v1.1 |
| 10 | Telegram adapter as the pilot channel | Medium | Medium | before Zalo |
| 11 | Read-only "inspect" job | Medium | Medium | later |
| 12 | Tool-using orchestrator (MCP / SDK), worktrees, full ACL | Low for a PoC | High | only on demand |

### 4.1 Project state digest (the centre of the design)

One pure function, `buildDigest(repos, store, worker)`, returning per project: id, type, description, enabled, run state (idle / queued / running + elapsed + seconds since last event), last job (status, when, cost, one-line result), `attention` (reason, question, options, job id), and for in-place projects the branch, HEAD and dirty count. It feeds everything: the `/status` template, the LLM prompt, the Overview page banner, the proactive push, and the daily digest. It is cheap (in-memory data plus one cached git call), testable without an LLM, and it is the single place where "what may leave the server" is decided.

For "feature status of project B": add an optional per-project `status_file` (for example `STATUS.md`), read with a size cap and included in the digest only for the project being asked about. This is the analysis's option 1 in §4.9 and is the right default; "has project D started" then falls out of "any job, any commit, status file present".

### 4.2 Deployment projects

The user wrote "development and deployment". A deploy project differs in what "status" means and in how dangerous a run is:

- `type`: `dev | deploy` (display, plus stricter defaults below).
- `health_url`: polled by the backend on a timer (plain HTTP GET, timeout, expected status). Result goes in the digest as up / down / since. No LLM and no agent involved. Restrict to http/https and treat it as admin-configured SSRF surface.
- `status_command`: a fixed, admin-configured command run in the project dir with a timeout (for example `docker compose ps`, `git log -1 --oneline`), output clipped into the digest. It is typed by the admin, never by the LLM or a chat user.
- Named actions: admin-defined prompts such as `deploy` or `rollback` ("run the deploy skill for staging"). Chat can then propose "run action `deploy` on project X", which is a far smaller attack surface than free-text prompts, and a much better mobile UX.
- Stricter policy for `deploy`: always confirm, never auto-resume, optionally confirm twice or by a second person once Zalo exists.

### 4.3 Proactive notifications

A hook on terminal job transitions (`onTransition` in `createJobStore`, as the analysis suggests) inserts a templated chat message: "Project A needs your answer: <question>" with the options and the job id. No LLM call. Add: one reminder after N hours, a per-project mute, and coalescing (one message when three jobs fail in a minute). Also notify on: job failed, job timed out, health URL changed state, running job silent for more than M minutes. This inverts the user's first example ("what do I need to do to resolve your stuck") into something they no longer have to ask.

### 4.4 Quick replies and mobile UX

- Ask the agent for options, not only a question: `NEEDS_INPUT: <question>` followed by `OPTIONS: a | b | c`, or the same through `--json-schema` once verified. Buttons in the web chat; numbered lines on Zalo ("A7 1" = option 1 for request A7).
- Short ids per open request (`A7`), so a stale "yes" can never confirm a newer action. The analysis has this idea for Zalo; use it in the web chat too.
- Free-text answer stays possible: "A7 use Postgres 16".
- Worth one test: in headless mode the agent may try the built-in `AskUserQuestion` tool. `toEvents` already records every `tool_use` with its name and input, so a `tool_use` named `AskUserQuestion` could be a zero-prompt stuck signal with structured options. Unverified; cheap to check.

### 4.5 Channel core

Define the seam now, implement only the web side:

```text
handleInbound({ conversationId, author, text })  -> stores message, runs router/LLM, returns messages
onOutbound(conversationId, message)              -> web: stored and polled; zalo: send API
```

Messages are structured (`text`, `options[]`, `action?`), and each channel renders them (buttons vs numbered text). With this in place, Zalo is an adapter of about 150 lines and does not touch the orchestrator.

### 4.6 Cost and model controls

- `ORCHESTRATOR_MODEL` set to a small model; chat turns are classification plus summarization.
- Stateless turns with a fixed digest size and the last N messages: predictable tokens per turn.
- `--max-budget-usd` per orchestrator turn and per job, if it works under subscription auth (verify).
- A per-day cap on LLM chat turns; over the cap, only slash commands answer.
- Show `total_cost_usd` per project per day in the digest. The data is already in `job.claude`.

### 4.7 Audit and memory

- Audit: reuse `audit_log` with actions `job.create`, `job.resume`, `chat.confirm`, and the actor (web admin now, channel user id later). Job creation is not audited today.
- Memory: the `chat_messages` table is the memory. Send the last 10 to 20 messages; when older ones are cut, keep a rolling summary in the `meta` table. Do not resume a long-lived Claude session for the orchestrator (the analysis reaches the same conclusion).

---

## 5. Open questions

### 5.1 Resolved by the code or by common sense

| # (analysis §8) | Answer |
|---|---|
| 1. Git in an existing dir? URL needed? | Never run git writes there. URL not asked for in the UI; stored as the path to avoid a table rebuild (2.1). `ff_only` can be added later without a schema break. |
| 3. Two projects on one folder? | No for v1. The lock is per repo id (`busyRepos`), so two ids on one dir would run concurrently. Reject overlap. |
| 4. What is "stuck"? | v1: agent asked (marker), max turns, timeout, failed. `permission_denied` is irrelevant under the default `bypassPermissions`. |
| 5. Feature status source? | Optional `status_file` per project plus job history. No inspection jobs in v1. |
| 7. Propose then confirm? | Yes. Non-negotiable given `bypassPermissions`; one click in the web chat. |
| 8. Block new jobs while a project waits? | Clone mode: yes, 409 unless forced, because the next sync destroys the paused work. In-place mode: no need, nothing is reset. |
| 9. May the orchestrator start new work? | Yes, same mechanism as a reply (a proposed run), since admin needs a run endpoint anyway. |
| 10. Language? | Reply in the language of the user's message. A prompt line, not a question for the user. |
| One chat or many (§4.2.5)? | One conversation for v1; a `conversation_id` string keeps the door open. |
| Orchestrator in the job queue (§4.2.9)? | No. Own lane, concurrency 1, short timeout. |
| SDK vs CLI for the orchestrator? | CLI with `--tools ""` and a digest prompt. No new dependency, reuses `processRunner`. |
| MCP for Zalo? | No, a channel adapter. The analysis is right. |

### 5.2 Still for the user

1. **Does the service run in Docker or directly on the host?** It decides whether "path to existing source" needs a bind mount and a uid match, and whether a `/proc` probe can see hand-started claude sessions at all.
2. **Do you also run `claude` by hand in those same folders?** The wording "runs `claude -p` if claude is not running" suggests yes. If yes, the external probe moves from "deferred" to "v1.1", and resume must not reuse a session the service did not create.
3. **What is a deployment project for you?** A folder with deploy scripts that an agent runs, or a running service whose health you want to see? Is a health URL and one status command enough?
4. **How do your projects get stuck today?** If your agents already write questions somewhere (a file, a TODO, a final message), the detection should read that instead of introducing a new marker.
5. **Zalo:** which platform (OA or Bot Platform), and can it join a normal group and read all messages or only mentions? This must be answered by Zalo's current documentation before any Zalo code. Suggested de-risking: build the channel seam (4.5) and prove it with a Telegram bot first (group support and long polling are well documented), then port to Zalo.
6. **Who in the group may confirm actions**, and is it acceptable that project status text is sent to Zalo's servers?

---

## 6. Suggested order

1. Req 1 in-place mode: `source_path`, no-op sync, wipe guard, overlap check, UI checkbox (about 1 day).
2. Digest function, `/status` on the Overview page, admin run endpoint (about 1 day).
3. Resume jobs + attention detection + reply button on the job page (about 2 days). Before coding: one manual test of `--session-id` / `--resume` in `-p`, of `--max-turns`, and of resume after a kill.
4. Chat page: slash commands, proactive messages, then the stateless LLM turn with confirm cards (about 2 to 3 days).
5. Deploy fields and health polling (about 1 day).
6. Channel adapter (Telegram pilot, then Zalo) after the platform questions are answered.
