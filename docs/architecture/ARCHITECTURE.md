# Architecture

`cloud-agent` is a small Node/Express service. A caller submits a prompt for one of the configured repos;
the service pulls the latest commit of that repo into the repo's own workspace, runs `claude -p` headless
inside it, and exposes the job's status, result and live progress over HTTP. An admin dashboard
shows every repo's health and jobs, manages repos and starts runs. A run that cannot go on without a human
decision leaves a durable **input request**; an admin answers it and the same Claude session resumes (see
[Needs input and resume](#needs-input-and-resume)).

Sequence diagrams: [diagram/sequence-diagram.md](diagram/sequence-diagram.md) and
[needs-input and resume flow](../diagram/needs-input-resume-flow.md).

Verified `claude` CLI behaviour (sessions, resume, flags): [claude-cli-contract.md](claude-cli-contract.md).

## Components

```mermaid
flowchart LR
    Client([Client]) -->|"POST /&lt;repo&gt;/run-agent<br/>GET /&lt;repo&gt;/run-agent[/:id[/events]]<br/>GET /repos"| Server
    Admin([Admin browser]) -->|"/admin/ (Basic auth)<br/>/admin/api/*, SSE"| AdminR

    subgraph Service["cloud-agent (single Node process)"]
        Server["server.js<br/>Express + x-api-key auth<br/>repo routing, SSE"]
        AdminR["admin.js<br/>dashboard + JSON API"]
        Store[("jobStore.js<br/>jobs, history, log ring,<br/>event ring, subscribers")]
        Persist[("jobPersistence.js<br/>JOBS_FILE (JSONL)")]
        Worker["worker.js<br/>FIFO, 1 job per repo,<br/>MAX_CONCURRENT_JOBS"]
        Registry["repoRegistry.js<br/>repos + one gitSync each,<br/>derived health"]
        Git["gitSync.js<br/>clone / origin check /<br/>fetch / reset / clean"]
        Runner["claudeRunner.js<br/>stream-json -> events"]
        Proc["lib/processRunner.js<br/>spawn, timeout, kill group"]
    end

    Server -->|get / query / subscribe| Store
    Server -->|submitJob| Jobs["jobs.js<br/>submit, answer, fresh run,<br/>open-request guard"]
    AdminR -->|"submitJob / answer / fresh run"| Jobs
    Jobs -->|create| Store
    Jobs -->|enqueue id| Worker
    Jobs --> Requests[("requestStore.js<br/>input requests (SQLite)")]
    AdminR -->|list / abandon| Requests
    Worker -->|insert / guard| Requests
    Worker --> Stuck["stuckDetector.js<br/>needs a human?"]
    AdminR -->|list / query / readLog| Store
    AdminR -->|status| Registry
    Store -->|onPersist snapshot| Persist
    Worker -->|transition / appendLog / appendEvent| Store
    Worker -->|"get(repo_id)"| Registry
    Registry --> Git
    Worker --> Runner
    Git --> Proc
    Runner --> Proc
    Git -->|git| Origin[(Origin repos<br/>from the repo DB)]
    Git --> WS[("workspaces/&lt;id&gt;<br/>one clone per repo")]
    Proc -->|"claude -p ... (cwd = repo workspace)"| CLI["claude CLI<br/>machine login"]
    CLI --> WS
```

| Module | Responsibility |
|---|---|
| `src/index.js` | Load config, check Claude login, load the jobs file, wire modules, listen, graceful shutdown. |
| `src/config.js` | Parse and validate env (fail fast; retired repos.json-era vars rejected). |
| `src/repoRegistry.js` | The configured repos, one `gitSync` each; repo health/status derived from job history. Refuses a URL, `sourcePath` or `workspacePath` change and a delete with 409 while the project has any open input request, blocking or advisory (`hasOpenRequest`, wired from `requestStore.openAny` in `index.js`). |
| `src/server.js` | API routes (`/repos`, `/<repo>/run-agent...`), `x-api-key` auth, `createSseHandler` (shared with admin), `closeStreams`. |
| `src/projectEvents.js` | In-process project event bus (`publish(repoId, type, data)`, `subscribe(repoId, fn)`; a throwing listener never breaks a publisher). Fed by job transitions (`isHandoff(job)` suppresses `job.finished` for a run that hands off to a chain run), input requests (buffered inside `requests.tx()`, published after commit) and project chat appends (`chatAppendPublisher`, admin stream only). Served as `GET /admin/api/repos/:id/stream` (Basic auth) and `GET /<repo>/events` (x-api-key): no replay, `retry: 3000` + `hello`, `: ping` every 15 s, at most `SSE_MAX_STREAMS` open streams per client identity (429). |
| `src/admin.js` + `web/` | Admin dashboard (React + Ant Design app built into `web/dist`) and its JSON API, behind HTTP Basic auth. |
| `src/digest.js` | Pure `buildDigest()` (all inputs and the clock injected), `redactExternal()` (the only place that decides what project data may leave the server) and `renderDigestText()` (one line per project, 20 projects within 4 kB). Served as the admin view by `GET /admin/api/digest`; open requests and git info are wired in `index.js`. A single-project admin digest adds the status-file head through the injected `readStatusFile` (`src/lib/statusFile.js`: realpath confined to the workspace, regular files only, 4 kB), wired in `admin.js`. |
| `src/jobStore.js` | In-memory jobs; the **only** code allowed to change status. Status history, listing/paging, retention, per-job log ring and event ring with subscribers, snapshot/hydrate for persistence, optional `onTransition(job, from, to)` hook (a failing listener is logged and ignored). |
| `src/stuckDetector.js` | Pure `detectAttention()`: whether a finished claude run needs a human (`asked`, `max_turns`, `timeout`, `failed`). The worker stores the result as `job.attention` in the terminal transition. |
| `src/requestStore.js` | Durable input requests (SQLite `input_requests`, at most one open per project). The worker inserts one synchronously with the terminal transition of a job that needs attention; the admin API lists and abandons them. |
| `src/jobs.js` | `submitJob()`, the one way the public API and `POST /admin/api/repos/:id/run` create a job: validation, the open-request guard (409 while an `asked`/`max_turns` request is open; `force` abandons it), create + enqueue, `job.create` audit (no prompt text). `answerRequest()` (`POST /admin/api/requests/:id/answer`) queues the resume job of an open request, marks it answered and audits `job.resume` in one transaction; the worker runs it without git sync ([ADR-0002](../adr/0002-resume-jobs-skip-git-sync.md)). `freshRunFromRequest()` (`POST /admin/api/requests/:id/fresh-run`) queues a new run (new session, normal git sync, `fresh_run_of` = request) whose prompt carries the original prompt, question and answer; it is also accepted for an answered request whose answer job failed before claude reported a session. Both share one helper: create the job, claim the request and write the audit row (`job.create` for a fresh run) in one transaction, then enqueue. |
| `src/jobPersistence.js` | Optional append-only JSONL of job snapshots (`JOBS_FILE`), compacted atomically. |
| `src/worker.js` | Scheduler: global FIFO, at most one job per repo, at most `MAX_CONCURRENT_JOBS` overall. Repeats the open-request guard on every pump pass (a non-resume job is failed before any git call if a blocking request is open or it is queued ahead of an unfinished answer job), and abandons an advisory request when a new run starts. |
| `src/gitSync.js` | Bring a repo's workspace to a pristine checkout of `origin/<branch>`; refuse a workspace cloned from another repo; report the short commit. `createNoSync` is the in-place variant: it never writes (only `rev-parse` and `status --porcelain`), re-checks the folder's realpath on every sync and returns `commit: null` for a non-git folder. `inspectFolder` is the read-only content check of a custom `workspace_path` at create time (only `rev-parse --show-toplevel` and `config --get-all remote.origin.url`, capped at 10 s): a missing or empty folder or a clone of the same remote passes; an origin with embedded credentials, another remote, no origin, a non-clone or a git error is refused. `repoRegistry.checkCreateFolder` runs it before the synchronous `create`, and `checkUpdateFolder` before the synchronous `update` of a custom-path repo. At job time a custom-path `gitSync` first runs its guard (the path rules including writability still hold and the folder still normalizes to the stored path); then the same `inspectFolder` read instead of `remote get-url`, so no destructive git command runs in a folder that is not a clone of the repo. `checkWorkspace()` is the resume-job form: the guard and the same read, with no git write, and a missing or empty folder refused. A failed clone empties a folder that existed and removes only a folder it created. |
| `src/claudeRunner.js` | Run `claude -p --output-format stream-json --verbose`, map each NDJSON line to a live event (`toEvents`), classify the outcome. Args are built per call: a new run adds `--session-id <job.session_id> --append-system-prompt <PROTOCOL>`, a resume run (`resume_of` set) adds `--resume <session_id>` only. |
| `src/protocol.js` | Versioned needs-input protocol (`PROTOCOL`, `PROTOCOL_VERSION`) appended to the system prompt of every new run. |
| `src/lib/processRunner.js` | The only place that spawns processes: timeout, abort, process-group kill, output capture. |
| `src/claudeAuth.js` | Startup check that the machine is logged in to a Claude subscription. |
| `src/claudeFlags.js` | Startup check, after the auth check, that `claude --help` lists the required flags ([contract](claude-cli-contract.md#required-flags)). |
| `src/chatStore.js` | Chat messages (SQLite `chat_messages`), pending-reply flag, action state, pruning to the newest 5000 per conversation (startup and daily). |
| `src/chat/core.js` | Channel-agnostic chat core: authorize, store, run the handler chain, pass replies to outbound listeners. |
| `src/chat/commands.js` | Slash commands and `#<code>` answers, no claude process. |
| `src/chat/actions.js` | Pending action cards (`run`, `answer`, `abandon`): proposal validation, confirm/cancel, 24 h expiry, `chat.confirm` / `chat.cancel` audit. |
| `src/notifier.js` | Templated chat messages from live job transitions. `web` gets needs input, failed, timed out and resolved; `project:<id>` gets the same plus the result text (8 kB cap) and a "job succeeded" result message for ordinary succeeded jobs. |
| `src/orchestrator.js` | Free-text lane: one tool-less `claude -p` turn at a time over the digest, with a daily cap ([ADR-0003](../adr/0003-stateless-tool-less-orchestrator.md)). |

## Sync modes

| Mode | Repo kind | Sync | claude `cwd` |
|---|---|---|---|
| Clone (`createGitSync`) | `source_path` is null | clone/fetch, `checkout -f -B`, `reset --hard`, `clean -fdx` (keeps `node_modules`, `.env`, `.env.*`) of `origin/<branch>` | `workspace_path` when set (a custom folder, path rules and folder content checked at create time; format, deny-list and overlap rules re-checked at startup, where a violation is fatal and a missing folder only logs one line, [ADR-0004](../adr/0004-custom-workspace-paths.md)), else `WORKSPACE_ROOT/<id>`. A custom folder is guarded at the start of every job, see [Workspaces](#workspaces) |
| In place (`createNoSync`) | `source_path` set | none: read-only `rev-parse` + `status --porcelain`; folder realpath must equal the stored path, be inside `EXISTING_SOURCE_ROOTS` and be a directory, else the job fails in `pulling` | the realpath |

In-place jobs carry `workspace: {in_place, dirty_before, dirty_after}` (porcelain line counts, read before claude starts and again after it ends, whatever the outcome; both are null for resume jobs). `branch` overrides are rejected at the API. Repo status for in-place projects adds `git: {branch, head, dirty}|null` from a per-project cache in `repoRegistry` (30 s TTL, stale-while-revalidate with a single-flight background refresh; `gitInfo(id)` exposes the cached value to other consumers; the worker force-refreshes it after each in-place job; removing a project or changing its path drops the entry). The wipe guard lives in the single `wipe` helper of `repoRegistry`: it deletes only when the realpath is strictly inside the realpath of `WORKSPACE_ROOT` (otherwise it logs a refusal), so removing an in-place project keeps its folder (audit `workspace: 'kept (external)'`). The mode is immutable after create (400), `sourcePath` can change only while no job is queued or running and no input request is open (409), and `setToken` returns 400 for in-place projects.

## Workspaces

A clone project works in `WORKSPACE_ROOT/<id>`, or in its custom `workspace_path`. Both run the same sync; a custom
folder differs because it is outside `WORKSPACE_ROOT` and belongs to the admin
([custom-workspace-sync-flow](../diagram/custom-workspace-sync-flow.md)):

- **Guard first.** Before the first git command of every sync, and before a resume job starts claude, the path rules
  (including writability) are re-checked and the normalized path must equal the stored one. Otherwise the job fails in
  `pulling` with `git validate failed: <reason>`.
- **Origin check.** A folder with a `.git` must be its own git root and have an `origin` equal to the repo URL with no
  embedded credentials, read with `rev-parse --show-toplevel` and `config --get-all remote.origin.url` as at create
  time. A refused folder is left as it is, and the error never says to delete it.
- **Resume jobs.** They run the guard and the origin check (read-only git, no sync) before claude starts. A missing or
  empty folder fails the job in `pulling`, because a resume job does not clone.
- **No removal.** A failed clone empties a folder that existed (a created one is removed, created parents stay), and
  `wipe()` never deletes anything outside `WORKSPACE_ROOT`.
- **Lifecycle.** Deleting the repo keeps the folder (audit `workspace: 'kept (custom path)'`). A URL change to another
  remote wipes nothing: it is refused (400) unless the folder is missing or empty, already holds a clone of the new URL,
  or the same PATCH sets a new `workspacePath`. `workspacePath` can change only while no job is queued or running and no
  input request is open (409); the new folder is checked as on create and the old one is left as it is. Switching
  between default workspace, custom path and in place is refused.
- **Docker.** The path is a path inside the container. The folder must be bind-mounted read-write (commented example in
  `docker-compose.yml`) and writable by uid 1000. If git reports "dubious ownership", run
  `git config --global --add safe.directory <folder>` as the service user.

## Job lifecycle

```mermaid
stateDiagram-v2
    [*] --> queued: POST /<repo>/run-agent
    queued --> pulling: worker picks the job (its repo is free)
    queued --> failed: shutdown / restart before start / unknown or disabled repo / project waits for an answer
    pulling --> running: git sync ok / resume (no sync)
    pulling --> failed: git error / shutdown
    running --> succeeded: claude exit 0, is_error=false
    running --> failed: claude error / unparseable / aborted
    running --> timeout: JOB_TIMEOUT_SECONDS exceeded or no stdout for JOB_IDLE_TIMEOUT_SECONDS
    succeeded --> [*]
    failed --> [*]
    timeout --> [*]
```

Every transition is recorded by `jobStore.transition`, which appends to the job's `history`, emits a
`status` event and (with `JOBS_FILE`) persists a snapshot; entering a terminal state additionally emits the
terminal `result` event. Jobs that were not finished when the process died are loaded back as `failed`.

## Request flow

1. **Submit.** `POST /<repo>/run-agent` checks the API key, then that `<repo>` is configured (else 404),
   validates the body, refuses with 409 while an input request blocks the project (unless `force`), creates a `queued` job with `repo_id` and the branch (default: the repo's
   `defaultBranch`), a pre-assigned `session_id` and `actor: 'api'`, enqueues its id and returns `202 {id, status}` immediately (it never waits for the run).
2. **Schedule.** The worker walks its FIFO and starts every job whose repo is not busy, up to
   `MAX_CONCURRENT_JOBS`. A job behind a busy repo keeps its place; other repos' jobs go ahead of it.
3. **Pull.** The job moves to `pulling`. The repo's `gitSync` clones on first use (otherwise checks that the
   workspace's `origin` is this repo; a custom folder is guarded and inspected first, see [Workspaces](#workspaces)), then fetches `origin/<branch>` and does checkout / reset / clean so
   every new run on a clone project starts from a pristine tree. Resume jobs skip the sync (`commit` stays null) and only run the folder check of an in-place or custom-path project (read-only git for the latter).
4. **Run.** The job moves to `running`. `claudeRunner` spawns `claude -p` with the prompt on stdin and
   `cwd = workspaces/<repo>` (the custom folder when `workspace_path` is set, the source folder for an in-place project), so the repo's own `.claude/` agents,
   skills and commands apply.
5. **Stream.** Each stdout line of the stream-json output becomes a live event
   (`init`, `thinking`, `assistant_text`, `tool_use`, `tool_result`) appended to the job's event ring;
   git/stderr lines become `log` events.
6. **Finish.** The final `result` line decides the outcome (`succeeded` / `failed` / `timeout`). If the run needs
   a human, `attention` is set and an input request is stored first. The
   store emits the terminal `result` event and SSE streams close.
7. **Observe.** Clients either poll `GET /<repo>/run-agent/:id` (status, result, `logs_tail`) or subscribe to
   `GET /<repo>/run-agent/:id/events` for live progress. Admins use the dashboard.

## Needs input and resume

- **Detection:** every new run gets the protocol of `src/protocol.js`. `detectAttention()` takes the first match of:
  `NEEDS_INPUT:` marker (`asked`), `max_turns`, `timeout`, `failed` after claude reported a session.
- **Requests:** one open request per project in SQLite (`input_requests`), so it survives restarts and job eviction.
  `open` becomes `answered`, `abandoned` or `superseded`. `asked` / `max_turns` are **blocking**; `failed` /
  `timeout` are **advisory** and are abandoned by `system` when the next new run starts.
- **Guards:** a blocking request refuses new runs (409, or `force`) at submit and again at dequeue; a job queued
  ahead of an unfinished answer job is also refused. Any open request refuses a repo URL/path change and a delete.
- **Resume:** the answer is a normal queued job that skips git sync and runs `claude --resume <session_id>` in the
  folder the session ran in ([ADR-0002](../adr/0002-resume-jobs-skip-git-sync.md)). A fresh run with context is the
  fallback: a new session after a normal sync.
- **Persistence:** requests are in `DB_FILE`; job history needs `JOBS_FILE`; Claude sessions live in the Claude config
  directory (`$HOME/.claude`, the `claude-home` volume in Docker). Resume needs the session file.

## Live progress (SSE)

```mermaid
flowchart LR
    CLI["claude (stdout NDJSON)"] --> PR["processRunner<br/>splits lines"]
    PR --> CR["claudeRunner<br/>toEvents()"]
    CR -->|onEvent| W["worker"]
    W -->|appendEvent| JS[("jobStore<br/>event ring + subscribers")]
    JS -->|subscribe callback| SSE["server.js SSE handler"]
    JS -->|"readEvents(Last-Event-ID)"| SSE
    SSE -->|"id / event / data frames"| C([Client])
```

- **Replay + live:** the handler subscribes first, then replays buffered events with `seq >
  Last-Event-ID` (both synchronous, so nothing slips between them). If older events were evicted it
  sends a `gap {dropped}` event first.
- **Termination:** the stream ends right after the `result` event; a finished job replays and closes.
- **Safety:** `: ping` heartbeat every 15 s, slow readers are dropped (they resume via
  `Last-Event-ID`), `X-Accel-Buffering: no` for proxies, `app.closeStreams()` on shutdown.
- **Auth:** the API stream uses the same `x-api-key` header as the other routes, so browsers must use
  `fetch()` with a streaming reader. The dashboard's copy (`/admin/api/jobs/:id/events`, same handler) is
  behind Basic auth, which browsers resend automatically, so it uses plain `EventSource`.

## Admin dashboard

- React + Ant Design single-page app in `web/` (Vite, TanStack Query, react-router), built into `web/dist` by
  `npm run build:web` and served by Express: hashed `/admin/assets/*` cached for a year, `index.html` never cached,
  and every other extension-less `GET /admin/*` falls back to `index.html` for client-side routing. Without a
  build, pages answer 503. Lists poll every 5 s; job detail uses SSE (`web/src/hooks/useJobEvents.ts`).
- All job text (prompts, logs, tool output, results) is untrusted and rendered through React's escaping only;
  `dangerouslySetInnerHTML` is banned (a test scans `web/src`).
- CSP allows `style-src 'unsafe-inline'` because antd injects its styles at runtime; scripts stay `'self'` only.
- Repo health is derived, not stored: the newest job that entered `pulling` decides it (`running` next =
  `ok`, `failed` next = `sync_error`, still pulling = `syncing`, none = `never_synced`).
- Not mounted unless `ADMIN_PASSWORD` is set. CSP `default-src 'self'`, `frame-ancestors 'none'`,
  `Cache-Control: no-store` on the API.
- Input requests: the job page of the asking job shows the request (answer, abandon, fresh run with context; the project
  and exact text are confirmed before sending) and polls while it is open. `admin.js` derives `input_request` and
  `resumed_by` for job detail and `needs_input` for job list rows from `requestStore`; none of these are stored on the job.
- Run: the repo page's "Run" modal posts to `POST /admin/api/repos/:id/run`. It reads the project's open request to warn
  about it and to offer "Force (abandon #N)" for a blocking one; the server guard in `submitJob()` stays authoritative.

## Chat

`/admin/chat` posts to `POST /admin/api/chat/messages` and polls for new messages. The core hands each message to the
command handler first; anything it does not take goes to the orchestrator lane, which never takes a job slot. Replies,
notifications and action cards are all rows of `chat_messages`. The LLM has no tools: it can only reply and propose one
action, which is validated and stored as a pending card. A human Confirm re-validates it and runs it through the same
`submitJob()` / `answerRequest()` / abandon paths as the REST routes. On `deploy` projects, typed commands also need a
card. Channels other than `web` are refused by the default `authorize` hook. The notifier posts job outcomes to `web` and to
the job's `project:<id>` conversation (skipped when the repo is gone); deleting a project deletes its conversation.

## Key design decisions

| Decision | Reason |
|---|---|
| One clone per repo, one job per repo at a time | Two jobs in the same folder would interfere. Different repos are independent, so they may run in parallel (`MAX_CONCURRENT_JOBS`, default 1). Parallel jobs on the same repo would need a worktree per job (future work). |
| Repos live in SQLite, managed by the admin API | Only the admin can add a repo, URLs are validated (git URLs like `ext::` can run commands), tokens are write-only, and a repo can't be deleted while it has jobs or an open input request. |
| A credential per repo, no shared fallback | A shared token would be sent to every repo's host. Tokens are stored encrypted (AES-256-GCM) and scoped to the repo's own origin; `GIT_ALLOW_PROTOCOL=https:ssh:file`. |
| Repo in the URL path | Every request says which repo it targets; a job is only visible under its own repo. |
| Basic auth for the dashboard | Separate secret from `API_KEY`; the browser prompts and resends it (also for `EventSource`), so no login page or sessions. |
| `claude` runs in its own process group | A timeout or shutdown kills the whole tree (bash tools, test runners, subagents). |
| Subscription login, not API key | `ANTHROPIC_API_KEY` / OAuth env vars are stripped from the child env so the machine login is always used. |
| Prompt on stdin | Avoids argv limits and prompts starting with `-` being parsed as flags. |
| JSONL job file; SQLite for repos and input requests | Job history is append-only and filtered in memory (fine for thousands of jobs); what must be transactional and durable is in `node:sqlite`. Live events are not persisted. |
| Result taken from the stream | The `result` line is captured while streaming, so the 10 MB capture cap can't lose it. |

## Configuration

See `.env.example`. Repos and their encrypted tokens live in `DB_FILE` (admin API/dashboard, or
`node src/cli.js import`); `MASTER_KEY`, `WORKSPACE_ROOT`, `EXISTING_SOURCE_ROOTS`, `SSH_KEYS_DIR`, `ALLOW_LOCAL_REPOS`,
`MAX_CONCURRENT_JOBS`, `JOBS_FILE`, `JOB_RETENTION_MAX`, `ADMIN_USER` / `ADMIN_PASSWORD`,
`CLAUDE_PERMISSION_MODE`, `CLAUDE_MAX_TURNS`, `JOB_TIMEOUT_SECONDS`, `JOB_IDLE_TIMEOUT_SECONDS`, `PORT`, `API_KEY`,
`ORCHESTRATOR_MODEL`, `ORCHESTRATOR_TIMEOUT_SECONDS`, `ORCHESTRATOR_DAILY_TURNS`.
