# Agent needs-input detection and resume

- **Slug:** `agent-resume-needs-input`
- **Status:** Done
- **Ticket:** N/A (tasks are tracked under `docs/tasks/agent-resume-needs-input/`)
- **Tasks:** [docs/tasks/agent-resume-needs-input/](../tasks/agent-resume-needs-input/)
- **Related ADRs / architecture:** [in-place-projects-and-orchestrator](../architecture/in-place-projects-and-orchestrator.md) (decisions, risks, backlog); [needs-input-resume-flow diagram](../diagram/needs-input-resume-flow.md); [claude-cli-contract](../architecture/claude-cli-contract.md) (verified CLI behaviour, task 001); [ARCHITECTURE.md](../architecture/ARCHITECTURE.md); [ADR-0002](../adr/0002-resume-jobs-skip-git-sync.md) "Resume jobs skip git sync and reuse service-created sessions only"

## Summary
Today a `claude -p` job can only end `succeeded`, `failed` or `timeout`; it cannot pause for a human decision, and the next job's `git reset --hard` / `git clean -fdx` would destroy whatever the agent left uncommitted. This feature lets an agent say "I need input" (or be detected as stuck), records a durable input request with a short code such as `#12`, and lets an admin answer it so the service resumes the same Claude session in the same folder, without git sync, through the normal job queue. It is the backend foundation the orchestrator chat builds on, and it adds the missing admin "Run" action.

**Priority:** Must (MVP). Task 001 (CLI spike) comes first and can run in parallel with existing-source-folder.

**Extension 2026-12-14 (project chat):** a "Chat" button next to the repo page "Run" button opens that project's chat, where a plain-text reply answers the project's open request through the same resume path (AC8). Both parts are built in [orchestrator-chat](orchestrator-chat.md) tasks [010](../tasks/orchestrator-chat/010-repo-page-chat-drawer.md) and [012](../tasks/orchestrator-chat/012-project-chat-reply-or-new-run.md); this feature adds no task of its own. Priority: Must.

## User stories
- As an admin, I want a job that cannot continue without my decision to stop and show me its question (and options), so that the agent does not guess irreversible choices.
- As an admin, I want to answer that question and have the same agent session continue in the same folder, so that no context or uncommitted work is lost.
- As an admin, I want new runs on a project that waits for my answer to be refused unless I force them, and runs queued before the question to be stopped before they touch the folder, so that a fresh run's `reset --hard` cannot wipe the paused work.
- As an API or CI caller, I want an ordinary job failure (for example a bad token or a crashed run) not to block my next run, so that only real questions stop the project.
- As an admin, I want a "fresh run with context" fallback when resume is impossible, so that I can still move on.
- As an admin, I want to start a run from the dashboard, so that I do not need the API key for ad-hoc prompts.
- As an admin, I want to answer a project's open question by replying in that project's chat, opened from a button next to Run, so that I can answer where I read the agent's result.
- As an operator of the service, I want the Claude CLI version pinned and its flags checked at startup, so that a silent CLI update cannot break resume or stuck detection.

## Requirements
### Functional
- **Phase 0 CLI spike** (before any other task): verify on the CLI version to be pinned, and record in `docs/architecture/claude-cli-contract.md` and `test-support/fake-claude.js`:
  1. `-p --session-id <uuid>` then `-p --resume <uuid>` with the new prompt on stdin, same cwd: context is kept.
  2. Resume from a different cwd: does it fail? (Verified: it succeeds; see [contract item 2](../architecture/claude-cli-contract.md#item-2-resume-from-a-different-cwd-fails).)
  3. `--max-turns` is still honoured (it is not listed in `--help` on 2.1.336) and the result has `subtype=error_max_turns`.
  4. Resume after a SIGKILL in the middle of a tool call.
  5. `--append-system-prompt` text survives a resume (system-prompt snapshot, on by default) and is not doubled.
  6. Whether the result line has `permission_denials`.
  7. Whether headless runs ever call `AskUserQuestion` (appears as a `tool_use` event).
  8. The orchestrator command line `--tools "" --safe-mode --no-session-persistence --strict-mcp-config --permission-mode dontAsk --output-format json --json-schema <s> --model <m>` works with subscription login, and which result field holds the structured output.
  9. `--max-budget-usd` under subscription login.
  10. Whether `--restricted` can be combined with item 8.
- **CLI pinning:** the Dockerfile default `CLAUDE_CODE_VERSION` is the spiked version (2.1.336); startup checks that the required flags are present in `claude --help`.
- **Per-run args:** `claudeRunner.run()` builds args per call. New runs: `--session-id <uuid>` (assigned in advance with `randomUUID()`) plus `--append-system-prompt <PROTOCOL>`. Resume runs: `--resume <session_id>` and no protocol (the snapshot already holds it). Never `-c/--continue`.
- **Needs-input protocol** (versioned in `src/protocol.js`), appended to every new run from API and admin alike: "You run unattended. If you cannot continue without a human decision, stop and end your final message with `NEEDS_INPUT: <question>` and optionally a next line `OPTIONS: a | b | c`. Do not guess irreversible or ambiguous decisions. On long tasks, commit your work to git often, and never push unless the task says so. A turn that starts with "Message from <actor> while you were working:" is a user message: take it into account before continuing."
- **Job fields** (in-memory store + JSONL): `session_id`, `resume_of` (job id or null), `fresh_run_of` (request id or null), `enqueue_seq` (monotonic in-process FIFO order, internal to the store: not persisted or exposed, because queued jobs are failed at restart), `request_id` (or null), `attention` (`{reason, question, options[]}` or null), `actor`. The status machine is unchanged: a job that asked a question ends `succeeded` with `attention` set.
- **Stuck detection** (`src/stuckDetector.js`, `detectAttention({outcome, result, meta, events})`), first match wins: (1) marker in the last 2 kB of `result` → `asked` with question and options; (2) `meta.subtype === 'error_max_turns'` → `max_turns`; (3) `outcome === 'timeout'` → `timeout`; (4) `outcome === 'failed'` **and** claude started and reported a session (`job.claude.session_id` non-null) → `failed`; failures before claude starts (git sync or folder-check errors in `pulling`, spawn errors) → `null`, so they never create a request (every job has a pre-assigned `session_id`, so that field cannot be the test); (5) an `AskUserQuestion` `tool_use` event → `asked`, only if the spike shows it appears (it does not: headless runs have no such tool, [contract item 7](../architecture/claude-cli-contract.md#item-7-headless-runs-call-askuserquestion), so rule 5 is not implemented). Question clipped to 2 kB, each option to 100 chars, at most 6 options. A marker line counts if any part of it lies in the last 2 kB; for reasons other than `asked`, `question` is `null` and `options` is `[]`.
- **Input requests** (durable, SQLite): one row per stuck job with a short numeric code shown as `#<id>`; states `open → answered | abandoned | superseded`; at most one open request per project (a newer one supersedes the older one in the same transaction). The row keeps `session_id`, `cwd` (realpath used), the clipped original prompt, question and options, so it survives restarts and job eviction (retention 1000).
- **Blocking vs advisory requests:** requests with reason `asked` or `max_turns` are **blocking** (the agent needs a decision to go on). Requests with reason `failed` or `timeout` are **advisory**: listed, notified and resumable, but they do not trigger the run guard; when a new non-resume job starts on that project, the advisory request is set `abandoned` with actor `system` (audited `request.abandon`, `auto: 'new run'`), because the new run changes the tree under that session.
- **Answering** (`answerRequest(code, text | option, actor)`) in one transaction: optimistic `UPDATE ... SET state='answered' WHERE id=? AND state='open'` (0 rows → 409 "already answered or abandoned"); repo must be enabled and the request `cwd` must equal the repo's current workspace realpath (else 409 with "fresh run with context" offered); enqueue a resume job in the normal FIFO (the per-repo `busyRepos` lock makes it wait while anything runs there); audit `job.resume` with the actor; store `answered_by` and `answer_job_id`.
- **Resume job processing:** transition to `pulling`, **skip `gitSync.sync`** (log "resume: workspace left as-is"; in-place projects only re-run the realpath check), then run claude with `--resume`.
- **Open-request guard (submit time):** while a project has an open **blocking** request, a new (non-resume) run returns 409 from both `POST /:repo/run-agent` and the admin run endpoint, unless `force: true`, which abandons the request (audited). Applies to clone and in-place projects.
- **Open-request guard (dequeue time):** when the worker picks up a non-resume job, the job is not synced and claude is not started, and it ends `failed` with error "project waits for an answer to #N" (no request is created for it), if the project has either (a) an open blocking request (for example the job was queued before an earlier job asked its question), or (b) a request of any reason that was answered with a job (`answer_job_id`) that is not yet terminal and was enqueued after this job (by a monotonic in-process `enqueue_seq`, not timestamps), so this job sits ahead of it in the FIFO and would otherwise reset the tree the answer job needs. A request whose `answer_job_id` is this job itself never refuses it (this is how a fresh run with context runs). These refusal checks run on every pump pass, even while the job waits for a slot; if the requests cannot be read, the job is failed (fail closed). `force` given at submit time does not exempt it; `force` only abandons the request open at submit time. Resume jobs are exempt (they are the answer). Otherwise, an open advisory request is auto-abandoned (actor `system`) only when the job actually starts (after the concurrency/repo-lock wait), before the sync. The request row is written synchronously when the asking job ends, before the repo lock is released, so no queued job can slip in between.
- **Registry guard:** registry `update()` (remote or path change) and `remove()` return 409 while the project has any open request (blocking or advisory), until it is answered or abandoned.
- **Fresh run with context:** a new, non-resume run whose prompt is the original prompt (clipped) + the question (the reason if there is none) + the answer, at most 16 kB; marks the request answered and sets `fresh_run_of` on the job. It is refused while the project is disabled or deleted, or another request blocks it. It is also accepted for an answered request whose answer job failed before claude reported a session (this includes a run cut off by a service restart after claude had started, whose uncommitted edits in a clone project the new sync discards). Offered when the cwd changed, resume is not possible, or the request reason is `timeout` (resume after kill is "experimental" until spike item 4 passes; it passed, and whether to keep the label is the user's call, see Q2 and [impact on later tasks](../architecture/claude-cli-contract.md#impact-on-later-tasks)).
- **Admin run:** `POST /admin/api/repos/:id/run {prompt, force?}` → 202 `{job_id}`; actor = admin user. Public API jobs get actor `api`.
- **Project chat entry** (extension): the repo page shows a "Chat" button right after "Run" that opens the project's chat ([orchestrator-chat](orchestrator-chat.md) task 010). A plain-text reply there to an open request calls `answerRequest` with the admin as actor, exactly like the job-page reply (resume, same session, no git sync; deploy projects get a chat confirmation card per orchestrator-chat Q9) (orchestrator-chat task 012).
- **Audit actions:** `job.create`, `job.resume`, `request.abandon`, each with actor.
- **Startup warning** when `JOBS_FILE` is unset: "job history and paused job context are lost on restart; input requests still survive".

### Non-functional
- Safety: a resume job never runs any git write; a project with an open blocking request can never be reset or wiped (by a new run, an already-queued run, a repo edit or a delete) without an explicit, audited `force` or abandon.
- Compatibility for API callers: an ordinary failure never blocks later runs (advisory requests only); only an agent's explicit question or max-turns stop the project.
- Concurrency: double answers are rejected atomically; resume and new runs are serialized per project by the existing worker lock.
- Security: answer text becomes a prompt for a `bypassPermissions` agent: only authenticated admins (and later authorized channel users) can answer; every answer is audited with its actor; the UI shows the exact project and text before sending.
- Compatibility: jobs started before this ships have no protocol; they can still be resumed but are only flagged through derived signals (max turns, timeout, failed).
- Limits: answer text ≤ 8 kB; prompt stored on the request clipped to 4 kB.

## Acceptance criteria
- [x] AC1: The spike results for all 10 items are recorded in `docs/architecture/claude-cli-contract.md` with the tested CLI version, and `fake-claude.js` emulates the verified behaviour. (Evidence: contract items 1-10 with CLI 2.1.336; `test-support/fake-claude.js` emulates the behaviour the service relies on; `claudeCliContract.test.js`, `claudeRunner.test.js` "fake claude: …")
- [x] AC2: The Dockerfile pins the spiked CLI version; startup fails with one error listing any required flag missing from `claude --help`. (Evidence: `Dockerfile` `ARG CLAUDE_CODE_VERSION=2.1.336`, `src/claudeFlags.js`; `claudeFlags.test.js` (two missing flags, one error), `startup.test.js` "claude --help misses required flags")
- [x] AC3: Given a new run, then claude is called with `--session-id <uuid>` and `--append-system-prompt <PROTOCOL>` and the job's `session_id` equals that uuid before claude starts; given a resume run, then claude is called with `--resume <session_id>` and without `--append-system-prompt`. (Evidence: `buildClaudeArgs`, `jobStore.create`; `claudeRunner.test.js` "buildClaudeArgs: new run adds --session-id…", `worker.test.js` "session id: fake claude gets the pre-assigned id…")
- [x] AC4: Given a job whose final text ends with `NEEDS_INPUT: Use Postgres 16?` and `OPTIONS: yes | no`, then the job ends `succeeded` with `attention = {reason:'asked', question:'Use Postgres 16?', options:['yes','no']}`; a marker in the middle of the text (not in the last 2 kB) is ignored. (Evidence: `src/stuckDetector.js`; `stuckDetector.test.js` marker and "outside the last 2 kB", `worker.test.js` "a job that asked still succeeds")
- [x] AC5: Given a job that hit max turns, timed out, or failed after claude reported a session, then `attention.reason` is `max_turns`, `timeout` or `failed` respectively; given a job that failed before claude started (git sync error, folder check), then `attention` is `null` and no request is created. (Evidence: `stuckDetector.test.js` max_turns / timeout / failed; `worker.test.js` "git sync failure ends failed with attention null", "success and sync failure store none"; folder-check failures return before detection (`processJob`))
- [x] AC6: Given a job with `attention`, then an open input request with a code is stored; given the project already had an open request, the older one becomes `superseded` in the same transaction. (Evidence: `requestStore.insert`; `requestStore.test.js` "supersede and insert are one transaction", `worker.test.js` "stores an open request and gets request_id")
- [x] AC7: Given a restart, then open requests are still listed by `GET /admin/api/requests?state=open` with question, options, code and project. (Evidence: `GET /requests` in `src/admin.js`; `server.test.js` "after a restart … still listed", "admin requests: list … all fields")
- [x] AC8: Given an open request, when an admin answers it, then a resume job is queued, runs without any git command, resumes the same session in the same cwd, and the request becomes `answered` with `answered_by` and `answer_job_id`; a second answer returns 409. (Evidence: `answerRequest`, `processJob`; `jobs.test.js` "answer: queues a resume job…", "double answer", `server.test.js` "409 on a second answer", `worker.test.js` "zero git calls, --resume")
- [x] AC9: Given an open request whose project is disabled or whose workspace realpath changed, when it is answered, then 409 and the response offers "fresh run with context". (Evidence: `jobs.test.js` "deleted or disabled project, or a different workspace -> 409 fresh-run")
- [x] AC10: Given an open blocking (`asked`/`max_turns`) request, when a new run is posted (API or admin) without `force`, then 409 naming the request code; with `force: true` the request is abandoned (audited) and the run is queued. Given only an advisory (`failed`/`timeout`) open request, the run is accepted and the request becomes `abandoned` with actor `system` when the job starts. (Evidence: `submitJob`, `worker.abandonAdvisory`; `server.test.js` "open blocking request: 409…", "force: abandons…", `worker.test.js` "advisory request: … abandoned by system when it starts")
- [x] AC11: Given an open request, when an admin abandons it, then state `abandoned`, audited `request.abandon`, and new runs are allowed again. (Evidence: `server.test.js` "admin requests: abandon … is audited"; run after abandon (409, then accepted) checked with a one-off script, no unit test does both)
- [x] AC12: Given an open request (blocking or advisory), when an admin changes the repo URL/path or deletes the repo, then 409 until the request is answered or abandoned. (Evidence: `repoRegistry.test.js` "009 AC1/AC2", "009 AC4"; `startup.test.js` "wiring: DELETE … is 409")
- [x] AC13: Given an open request, when the admin chooses "fresh run with context", then a new non-resume run is queued with the original prompt, question and answer in its prompt, and the request is `answered`. (Evidence: `freshRunFromRequest`; `jobs.test.js` "fresh run: …", `server.test.js` "admin fresh-run")
- [x] AC14: `POST /admin/api/repos/:id/run` queues a job (202 `{job_id}`), requires Basic auth and `X-Admin-Request: 1`, and is audited `job.create` with the admin actor; API jobs record actor `api`. (Evidence: `server.test.js` "admin run: 202 {job_id}", "admin run: auth, CSRF…", "every job creation is audited job.create")
- [x] AC15: The job page shows the attention reason, question, option buttons, a reply box, Abandon, "Fresh run with context", and links between a job and its resume chain; timed-out requests show "Resume (experimental)". (Evidence: `AttentionPanel.tsx`, `JobPage.tsx`; `attention.test.js`, `server.test.js` "admin jobs: input_request, resumed_by…", `npm run test:web`; rendering: task 010 browser run 5/5 (not re-run here))
- [x] AC16: Given job B is queued for a project and job A of the same project then ends with a request #N, when the worker picks up B while #N is still open and blocking, or after #N was answered with a resume or fresh-run job R enqueued after B and not yet terminal, then no git command runs, claude is not started, and B ends `failed` with "project waits for an answer to #N"; R still runs afterwards on the untouched workspace. (Evidence: `worker.refusal`; `worker.test.js` "guard (a)…", "guard (b)…", "fresh run: … a job queued ahead of it is")
- [x] AC17: Given the repo page of a project, then a "Chat" button sits directly after "Run" (enabled for disabled projects too, red dot while a request is open) and opens that project's chat drawer. (orchestrator-chat task 010) — delivered by orchestrator-chat task 010 (Done); E2E 6/6 · 2026-12-14
- [x] AC18: Given an open request #N of a `dev` project, when the admin sends plain text in that project's chat, then #N becomes `answered` with `answered_by` = admin and a resume job of the same `session_id` is queued without git sync (as AC8); a reply that races with another answer (the request is no longer open when it is processed) gives "already answered or abandoned" and starts no new run; on a `deploy` project an `answer` card appears first. (orchestrator-chat task 012) — delivered by orchestrator-chat task 012 (Done); unit 762/762, E2E 10/10 · 2026-12-14

## E2E scenarios
- **E2E-1** (AC3, AC4, AC6, AC8): As an admin, I want to run a prompt that makes the agent end with `NEEDS_INPUT:` and options, then click an option on the job page, so that a resume job runs whose `claude.session_id` equals the original job's `session_id`, whose result matches `E2E_RESUME_EXPECT` (option 2 = "blue"), and the request shows as answered.
- **E2E-2** (AC10, AC11): As an API caller, I want to post a new run while a request is open, so that I get 409 with the request code; after the admin abandons it (or I pass `force: true`), the run is accepted.
- **E2E-3** (AC8): As an admin, I want to answer the same request twice, so that the second answer is rejected with "already answered or abandoned".
- **E2E-4** (AC14): As an admin, I want to start a run from the repo page "Run" button, so that a job appears in the job list with me as actor.
- **E2E-5** (AC13): As an admin, I want to choose "Fresh run with context" on a timed-out request, so that a new job starts whose prompt contains the original prompt, question and answer.
- **E2E-6** (AC12): As an admin, I want to delete a project with an open request, so that I get a 409 telling me to abandon the request first.
- **E2E-7** (AC7): As an admin, I want to restart the service while a request is open, so that the request is still listed and can be answered.
- **E2E-8** (AC5, AC10): As an API caller, I want to post a run with a branch that does not exist (it fails at git sync, before claude starts) and then post a normal run, so that the second run is accepted with 202 and no input request was created for the failure.
- **E2E-9** (AC16): As an API caller, I want to queue a second job right behind a job that ends with `NEEDS_INPUT`, so that the second job ends `failed` with "project waits for an answer to #N" and the workspace is untouched.
- **E2E-10** (AC17): As an admin, I want to open a project's repo page, so that I see a "Chat" button next to "Run" that opens the project's chat drawer.
- **E2E-11** (AC18): As an admin, I want to reply in plain text in the project chat to a "#N needs your answer" card, so that a resume job whose `claude.session_id` equals the asking job's `session_id` runs and #N shows as answered.

E2E setup: the needs-input prompt is `E2E_NEEDS_INPUT_PROMPT`; resume results are checked with `E2E_RESUME_EXPECT` and the session id equality, never by wording. Timeout scenarios (E2E-5) use a second service instance with `JOB_TIMEOUT_SECONDS=$E2E_TIMEOUT_SECONDS` and `E2E_TIMEOUT_PROMPT`. AC16 branch (b), answered but the answer job still pending, is verified by unit tests in task 006 only; it cannot be triggered deterministically against the real CLI. Job-page and Run-modal flows are driven by the tester agent's browser tool ([existing-source-folder](existing-source-folder.md) Q7). The repo-page Run modal (E2E-4) is task 011; the run endpoint and guards are task 006. Knobs: [E2E harness and knobs](../architecture/in-place-projects-and-orchestrator.md#e2e-harness-and-knobs).

## Out of scope
- Detecting or resuming `claude` sessions started by hand (backlog probe: `/proc` scan or a Claude Code hook writing a lock file).
- `--fork-session` and resuming sessions not created by the service.
- `--bg`, `claude agents`, `claude stop`.
- Moving jobs into SQLite; one git worktree per paused request.
- Per-project permission mode and `--permission-prompts none`.
- Reminders, mute and coalescing of notifications (chat feature backlog).
- Chat UI (see [orchestrator-chat](orchestrator-chat.md)); this feature exposes the API, the job-page UI and the repo-page entry points (Run, and the Chat button built in orchestrator-chat task 010).
- A public `GET /:repo/requests` route for API callers (optional in the design; deferred: API callers see `attention` and `request_id` on the job JSON).

## UI / UX notes
- `RepoPage.tsx`: "Run" button opening a modal with a prompt textarea (≤ 8 kB) and, when a request is open, a warning plus a "Force (abandon #12)" checkbox. Extension: a "Chat" button right after "Run" opens the project chat drawer (orchestrator-chat task 010).
- `JobPage.tsx`: attention panel (reason tag, question as plain text, option buttons, free-text reply, Abandon, "Fresh run with context"; "Resume (experimental)" label for `timeout`); "Resumed from" / "Resumed by" links.
- `StatusTag.tsx` / job lists: a "needs input" tag next to the status when `attention` is set and the request is open.
- Flow and request states: [needs-input-resume-flow](../diagram/needs-input-resume-flow.md).

## API / data changes
- Migration (appended): `input_requests` table:
  ```sql
  CREATE TABLE input_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,      -- shown as "#12"
    repo_id TEXT NOT NULL, job_id TEXT NOT NULL, session_id TEXT NOT NULL,
    cwd TEXT NOT NULL,                          -- realpath used; resume must match
    prompt TEXT NOT NULL,                       -- original prompt, clipped to 4 kB (fresh-run fallback)
    reason TEXT NOT NULL CHECK (reason IN ('asked','max_turns','timeout','failed')),
    question TEXT NOT NULL, options TEXT NOT NULL DEFAULT '[]',
    state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','answered','abandoned','superseded')),
    answered_by TEXT, answer_job_id TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX input_requests_open ON input_requests(repo_id) WHERE state = 'open';
  ```
  `input_requests` has no FK to `repos` (requests are history; delete is blocked while one is open).
- Job JSON adds `session_id`, `resume_of`, `fresh_run_of`, `request_id`, `attention`, `actor`. Admin API only (derived): `GET /admin/api/jobs/:id` adds `input_request` (the request that job opened, with `fresh_run_prefix`, else `null`) and `resumed_by` (the resume job; a fresh run does not count); job list rows add `needs_input`.
- New admin routes: `POST /admin/api/repos/:id/run`, `GET /admin/api/requests?state=open|all&repoId=`, `POST /admin/api/requests/:id/answer {text: string}|{option: number}`, `POST /admin/api/requests/:id/abandon`, `POST /admin/api/requests/:id/fresh-run {text: string}|{option: number}`.
- Public API: `POST /:repo/run-agent` accepts `force`; 409 `{"error": "...", "request": 12}` while a request is open.
- `createJobStore` gains `onTransition(job, from, to)` alongside `onPersist`.
- New modules: `src/protocol.js`, `src/stuckDetector.js`, `src/requestStore.js`, `src/jobs.js` (`submitJob`, `answerRequest`, `freshRunFromRequest`).
- Docs: `docs/architecture/claude-cli-contract.md`, Dockerfile pin, README.

## Open questions
- Q1: How do your agents get stuck today, and do they already write questions somewhere (a file, a TODO, a final message)? **Recommended default:** introduce the `NEEDS_INPUT:` marker protocol. Assumption: marker protocol.
- Q2: If spike item 4 fails (resume after kill is broken), should timed-out requests offer resume at all? **Recommended default:** show "Resume (experimental)" next to "Fresh run with context". Assumption: both offered.
- Q3: Should `--max-turns` be required by the startup self-check even though it is hidden from `--help`? **Recommended default:** no; it is verified by the spike and listed as "hidden but verified" in the contract; the self-check covers listed flags only. Assumption: listed flags only.
- Q4: Should the self-check fail startup or only warn when a flag is missing? **Recommended default:** fail fast (project rule: fail fast with one error). Assumption: fail.
- Q5: May public-API callers use `force`? **Recommended default:** yes (same trust level as the API key), audited with actor `api`. Assumption: yes.
- Q6: What actor names are stored? **Recommended default:** `api` for the public API, `config.adminUser` for admin and web chat, `<channel>:<user id>` for external channels. Assumption: as listed.
- Q7: Should a resume job that itself fails or asks again create a new request? **Recommended default:** yes, the normal detection applies and the new request supersedes nothing (the old one is already answered). Assumption: yes.
- Q8 (suggested ADR): "Resume jobs skip git sync, use explicit service-created session ids, and the needs-input protocol is appended to every new run". **Recommended default:** write it in task 007. Assumption: written in task 007 as [ADR-0002](../adr/0002-resume-jobs-skip-git-sync.md).
- Q9: Should `failed` and `timeout` requests block new runs with a 409? **Recommended default:** no; only `asked` and `max_turns` requests block. `failed`/`timeout` requests are advisory: listed, notified and resumable, auto-abandoned (actor `system`) when the next new run actually starts. Assumption: advisory.
- Q10: What happens to a non-resume job that was queued before a blocking request opened, or before a request was answered (so it sits ahead of the resume job in the FIFO): fail it or hold it until the resume job finishes? **Recommended default:** fail it at dequeue with "project waits for an answer to #N" (simple, visible, no hidden queue state; the caller can resubmit). Assumption: fail.
- Q11: Do answers given on the dashboard job page to a `deploy` project's request need an extra confirmation or a deploy approver? **Recommended default:** no extra card on the job page: the admin is authenticated and task 010 already shows the exact project and text before sending. In chat, answers on deploy projects go through a confirm card, and on external channels they need a deploy approver ([orchestrator-chat](orchestrator-chat.md), [chat-channel-zalo](chat-channel-zalo.md)). Assumption: as stated.
- Q12: Does a plain-text reply in the project chat answer advisory (`failed`/`timeout`) requests too, or only blocking ones? **Recommended default:** any open request (resume is offered for both today); for a fresh start the admin uses `/run <prompt>` or the Run modal, which auto-abandon an advisory request. Assumption: any open request (orchestrator-chat task 012).

## Completion checklist
- [x] [developer] All tasks in [docs/tasks/agent-resume-needs-input/](../tasks/agent-resume-needs-input/) are `Done` — 11/11 tasks Done in progress.md · 2026-12-08
- [x] [developer] Every acceptance criterion (AC1–AC18) is met and ticked — all 18 ticked with evidence; unit `npm test` 773/773 · 2026-12-14
- [x] [tester] All E2E scenarios (E2E-1 to E2E-11) pass against the real service and claude CLI — `E2E=1 E2E_BRANCHES=develop E2E_SOURCE_ROOT=/var/tmp/e2e-roots node --test test/e2e.test.js` 84/84 (1 skipped) and `test/e2e-attention-reply`, `e2e-repo-run-modal`, `e2e-project-chat-drawer`, `e2e-project-chat-reply-or-new-run` 28/28 in headless Chrome; local claude CLI 2.1.332 (Dockerfile pin 2.1.336) · 2026-12-14
- [x] [developer] Open questions resolved; adopted defaults recorded as `Assumption:` (Q1–Q12) — all 12 questions carry an `Assumption:` · 2026-12-14
- [x] [developer] `docs/architecture/claude-cli-contract.md` and the ADR exist and are linked above — both files exist and are listed under "Related ADRs / architecture" · 2026-12-08
- [x] [developer] `progress.md`, README (including the repo-page Chat button and replying in the project chat), Dockerfile and `docs/architecture/ARCHITECTURE.md` are up to date — README (Chat button, project chat), `ARCHITECTURE.md` (needs-input and resume), Dockerfile pin 2.1.336 match the code; `progress.md` updated · 2026-12-14
- [x] [developer] [orchestrator-chat](orchestrator-chat.md) tasks 010 and 012, which deliver AC17–AC18, are `Done` — both Done in progress.md · 2026-12-14
