# cloud-agent-v1

PoC HTTP service: `POST /<repo>/run-agent` with a prompt → the service pulls the latest commit of the
chosen branch of that repo and runs `claude -p` (headless, on a Claude subscription) inside it,
so the repo's own `.claude/` agents, skills and commands apply. Poll `GET /<repo>/run-agent/{id}` for the result.
A run that needs a human decision records an input request that an admin answers to resume the same session
(see [Answering a request](#answering-a-request)).
Several repos can be configured; an admin dashboard at `/admin/` shows each repo's status and jobs, and its JSON API
adds, edits and removes repos.

Spec: [docs/PROJECT_OVERVIEW.md](docs/PROJECT_OVERVIEW.md). Design notes: [docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md).
Multi-repo + dashboard design: [docs/MULTI_REPO_PLAN.md](docs/MULTI_REPO_PLAN.md).
Repos in SQLite + encrypted per-repo tokens: [docs/SQLITE_REPOS_PLAN.md](docs/SQLITE_REPOS_PLAN.md).

## Quick start

You need Node ≥ 22.13 to run the service (≥ 22.22 to build the dashboard), git ≥ 2.31 and the Claude Code CLI
(`claude`, see [Claude CLI version](#claude-cli-version)) on `PATH`. Run everything as a **non-root** user: claude
refuses `bypassPermissions` as root.

> Jobs run with `bypassPermissions` by default and are **not sandboxed**: claude can do anything your OS user can.
> Only add repos you trust.

### 1. Install

```bash
npm install
npm run build:web     # the admin dashboard; run it again after pulling changes in web/
```

### 2. Log in to Claude

```bash
claude auth status    # should show "authMethod": "claude.ai"
claude                # if it does not: run /login inside, then exit
```

The service uses this subscription login. Run it as the same OS user.

### 3. Configure

```bash
cp .env.example .env
openssl rand -base64 32     # MASTER_KEY: encrypts repo tokens; keep a copy somewhere safe
openssl rand -hex 24        # API_KEY: for callers of the job API
openssl rand -hex 24        # ADMIN_PASSWORD: for the dashboard (must differ from API_KEY)
```

Put the three values in `.env`. The other defaults work for a local run.

### 4. Start

```bash
npm start             # or: npm run dev (restarts on code changes)
```

Wait for `Claude auth OK`, `Claude CLI flags OK` and `Listening on :8080`. A warning that no repos are configured is
normal on the first start. Stop with Ctrl-C.

### 5. Add a repo

Open `http://localhost:8080/admin/` and log in as `admin` with your `ADMIN_PASSWORD`. Choose **Overview → Add repo**
and enter:

- an id such as `web` (`a-z`, `0-9`, `-`), used in the API path
- the git URL and default branch
- for https, an access token; for ssh, the path of a key under `SSH_KEYS_DIR`

**Use default workspace** is ticked by default: the repo is cloned to `WORKSPACE_ROOT/<id>`. Untick it to use a
**custom folder** instead: enter any absolute path on the server (the git URL, branch and token or ssh key stay as
above). An existing clone of the repo is reused; a missing or empty folder is cloned into.

> **Warning:** before every job a custom folder is reset to the latest pushed commit of the branch. Unpushed local
> commits on that branch, uncommitted changes and untracked files (including ignored files, except
> `node_modules`, `.env` and `.env.*`) are lost. Each job also checks out the job's branch, so the folder does not stay on the branch you
> had checked out. Deleting the repo leaves the folder on disk.

See [Custom folders](#custom-folders) for the path rules, Docker and the checks on an existing clone.

### 6. Run a prompt

From the dashboard, open the repo and click **Run**. Or call the API:

```bash
read -rs API_KEY      # paste the API_KEY from .env
REPO=web
curl -s -X POST localhost:8080/$REPO/run-agent \
  -H "x-api-key: $API_KEY" -H 'Content-Type: application/json' \
  -d '{"prompt":"Summarize what this project does"}'
# → {"id":"job_...","status":"queued"}

curl -s -H "x-api-key: $API_KEY" localhost:8080/$REPO/run-agent/<id>
```

Repeat the second call until `status` is `succeeded`, `failed`, `timeout` or `cancelled`. The answer is in `result`, and `error`
says why a job failed. More options (branch, live progress) are under [API](#api).

### 7. Day to day

- **Dashboard:** [Overview, jobs and repo settings](#admin-dashboard).
- **When the agent needs a decision:** a warning appears on Overview. Answer it on the job page or in the chat, and
  the same session resumes (see [Answering a request](#answering-a-request)). A resume run continues on the tree the
  session left; in a clone project it first fetches `origin/<branch>` (no reset or merge) and, if the branch moved since the
  task started, logs "[git] warning: origin/<branch> moved from <old> to <new> (<n> commits) …" and shows a yellow
  warning in the job's event stream. In-place projects run no fetch; a failed check only logs a warning.
- **Chat** (`/admin/chat`): type `/status`, `/running`, `/stuck` or `/run <project> <prompt>`, or ask a question in
  your own words (in a project chat, `/ask <question>` does this for that project). `/help` lists the [commands](#chat-commands).
- **Project chat:** the "Chat" button next to "Run" on a repo page (`/admin/repos/<id>?chat=1`) opens a drawer with that
  project's own conversation (a red dot shows an open input request). It is read-only history for disabled projects. When a job of the project finishes, the drawer
  shows its result text with an "Open job" link (results over 8 kB are cut); a job that needs input, fails or times out
  also shows the agent's result under the message. The global chat still gets only the short "needs input / failed /
  resolved" notices. Deleting a project deletes its conversation.
- **Server deployment:** see [Deploy (Docker + VPS)](#deploy-docker--vps).

### If it does not start

| What you see | What to do |
|---|---|
| Startup error listing settings | Fix each line it names in `.env` or your shell; `GIT_TOKEN*` and `REPOS_FILE` must not be set |
| Claude login or flag check fails | Log in again (step 2), or install the [pinned CLI version](#claude-cli-version) |
| `/admin/` returns `503 dashboard not built` | `npm run build:web` |
| `/admin/` returns 404 | Set `ADMIN_PASSWORD` (at least 8 characters) and restart |

### Repos (stored in SQLite)

Repos and their tokens live in a SQLite database, `DB_FILE` (default `./data/cloud-agent.db`, created with mode
0600). Tokens are encrypted with `MASTER_KEY` (see [Master key, backups, rotation](#master-key-backups-rotation)).
Repos are managed in the admin dashboard or through the admin API (see [Managing repos](#managing-repos-admin-api));
changes apply immediately, no restart.

**Importing a `repos.json`.** `node src/cli.js import <file>` creates the repos described in a JSON file in an
**empty** database (it refuses otherwise; after that, manage repos in the dashboard or admin API). Each https repo's
token is read from the env var its `auth.tokenEnv` names, from the shell running the command. The import is atomic:
any problem imports nothing and lists every problem. Restart the service afterwards so it loads the repos. The file
is never read again. Docker: see [4. First deploy](#4-first-deploy-and-claude-login). With an empty database the
service starts with 0 repos.

```bash
cp repos.example.json repos.json                  # edit it
read -rs GIT_TOKEN_WEB && export GIT_TOKEN_WEB    # one per auth.tokenEnv in repos.json; in the shell, NOT in .env
node src/cli.js import repos.json                 # "Imported N repos (...)"
unset GIT_TOKEN_WEB && rm repos.json              # not read again
```

**Variables the service refuses.** The service never reads `REPOS_FILE`, `GIT_TOKEN` or `GIT_TOKEN_*` (nor the
single-repo `REPO_URL`, `REPO_BRANCH`, `WORKSPACE_DIR`, `GIT_SSH_KEY_PATH`). While one is set, startup fails with one
error naming every one to remove from `.env` (or your shell); values are never shown. `node src/cli.js import`
ignores them. Any other variable holding a stored repo token gets a warning and is hidden from claude and git.

```json
{
  "repos": [
    { "id": "web", "url": "https://github.com/your-org/web.git", "defaultBranch": "dev",
      "auth": { "tokenEnv": "GIT_TOKEN_WEB" } },
    { "id": "api", "url": "git@github.com:your-org/api.git",
      "auth": { "sshKeyPath": "/run/ssh-keys/id_ed25519_api" } }
  ]
}
```

- `id`: 1–40 chars of `a-z`, `0-9`, `-`. It is the URL segment (`/web/run-agent`) and the workspace folder name.
  `admin`, `health`, `repos`, `run-agent` are reserved.
- Every remote repo has **its own credential**, with no shared fallback: https URLs need a token (in the
  dashboard/API you paste it; in a `repos.json`, `auth.tokenEnv` is the *name* of an env var holding it during the
  import); ssh URLs need `auth.sshKeyPath`, an absolute path inside
  `SSH_KEYS_DIR` (default `/run/ssh-keys`; for local dev set `SSH_KEYS_DIR=~/.ssh`). Local paths (`/srv/x.git`,
  `file:///...`) take none and are only allowed with `ALLOW_LOCAL_REPOS=true` (tests, local dev). The token is only
  sent to that repo's own host.
- `defaultBranch` (default `main`) is used when a job doesn't name a branch.
- Each repo is cloned to `WORKSPACE_ROOT/<id>` (default `./workspaces/<id>`) by its first job. A `workspaceRoot` in
  `repos.json` is ignored (with a warning if it differs; set `WORKSPACE_ROOT` to that path to keep existing clones).
  If a workspace turns out to be a clone of a different repo, its jobs fail with a "delete it so it is re-cloned"
  error. In the dashboard this is the **Use default workspace** option (ticked); unticking it sets a
  [custom folder](#custom-folders) (`workspacePath` in the admin API).
- `EXISTING_SOURCE_ROOTS` (optional, comma-separated absolute dirs, e.g. `/srv/projects`): needed only for legacy
  **in-place projects** (no git URL; claude works directly on an existing folder). The dashboard no longer creates
  them; existing ones keep working, and the admin API still accepts `sourcePath` under these folders. Each entry must exist and be a directory. It must not be, contain or sit inside the service
  dir, the working directory (which must not be `/`), the DB dir, the `JOBS_FILE` dir (when set), `WORKSPACE_ROOT`, `SSH_KEYS_DIR` (default included) or `$HOME`. Warning: claude edits these
  folders in place. In Docker the folder must also be mounted into the container.
  An in-place project's `sourcePath` is a path on the server (inside the container in Docker), and the folder must be
  writable by the service user (uid 1000 in the image). Jobs never run `fetch`, `checkout`, `reset` or `clean` there:
  the sync only reads the branch, short HEAD and `git status --porcelain`; `branch` on `POST /<repo>/run-agent` is
  rejected with 400. Each job records `workspace: {in_place, dirty_before, dirty_after}` (uncommitted file counts,
  `null` when unknown, and for resume jobs). If git refuses the folder ("dubious ownership"), the job still runs with `commit: null`; fix
  it with `git config --global --add safe.directory <folder>` as the service user.
- Stored repos are re-checked at every startup: an invalid one (e.g. a local repo without `ALLOW_LOCAL_REPOS`) stops
  the service; a missing ssh key file or a missing https token only warns (that repo's jobs fail).
- To add, edit, disable or delete repos, or to set a token, use the dashboard or the admin API. The import only
  fills an empty database.

Migrating from the single-repo version: `REPO_URL`, `REPO_BRANCH`, `WORKSPACE_DIR`, `GIT_SSH_KEY_PATH` and
`GIT_TOKEN` are no longer read (startup fails while they are set). Add the repo with its own token in the dashboard
or admin API (or describe it in a `repos.json` and import it). The old `./workspace` clone is not reused; delete it,
since each repo is re-cloned under `./workspaces/<id>`.

No Claude token or API key is configured. The service uses the subscription login stored in `~/.claude` of
the OS user that runs it, so start it as **that same user** (same `HOME`). `ANTHROPIC_API_KEY`,
`ANTHROPIC_AUTH_TOKEN` and `CLAUDE_CODE_OAUTH_TOKEN` are stripped from claude's environment, so the machine
login is always what gets used and billed. The service's own secrets (`API_KEY`, `ADMIN_PASSWORD`,
`MASTER_KEY`, `MASTER_KEY_PREVIOUS`, and any env variable holding a stored repo token (startup warns about it))
are also removed from the environment of claude and of git; git gets the repo's token only as an origin-scoped
auth header, and always runs with `GIT_TRACE_REDACT=1`. This is not a sandbox: claude runs as the same OS user
as the service.

Repo tokens are encrypted at rest (AES-256-GCM, bound to the repo, the secret name and the repo URL's origin, so a
row copied to another repo or a URL pointed at another host no longer decrypts). Git runs with hooks and fsmonitor
disabled, credential helpers and askPass reset, only the repo's own transport allowed, and an explicit
`--upload-pack`, so a `.git/config` planted in a workspace by a job can't make the next sync run code. Known limit:
filter drivers and `http.*` overrides in a workspace's `.git/config` are not neutralised (same trust level as
claude itself, which runs as the same user).

At startup the service checks `claude --version`, `claude auth status` (must be logged in with
`authMethod: "claude.ai"`), and (with `CLAUDE_AUTH_PROBE=true`,
the default) runs a 1-turn probe prompt to prove the login really works. It costs a little usage per boot;
set `CLAUDE_AUTH_PROBE=false` to skip it.

It then runs `claude --help` (10 s timeout) and stops with one `Claude flag check failed at ...` error naming every
required flag that is not listed. Hidden flags such as `--max-turns` are not checked.

#### Custom folders

A repo can be cloned into a folder you choose instead of `WORKSPACE_ROOT/<id>`: untick **Use default workspace** in the
**Add repo** form, or send `workspacePath` to the admin API. It works without `EXISTING_SOURCE_ROOTS`. Jobs then sync
and run there exactly as in a default workspace.

- **Path:** any absolute path on the server, except `/`, `$HOME` and its parents, `$HOME/.claude`, `$HOME/.ssh`,
  `$HOME/.config`, `CLAUDE_CONFIG_DIR`, the service's own folders (service, working, DB, jobs file, `SSH_KEYS_DIR`,
  `WORKSPACE_ROOT`) with any folder containing or inside them, and folders of other projects. It must be writable by the service user.
- **Reset warning:** before every job the folder is reset to the latest pushed commit of the branch. Unpushed local
  commits on that branch, uncommitted changes and untracked files (including ignored files, except
  `node_modules`, `.env` and `.env.*`) are lost. Each job also checks out the job's branch, so the folder does not stay on the branch you
  had checked out.
- **Delete:** deleting the repo leaves the folder on disk.
- **Existing clone:** a missing or empty folder is cloned into by the first job. An existing clone is reused only if
  its `origin` is the repo URL. A clone made over another transport (ssh instead of https, or the reverse) is refused:
  use the folder's origin URL as the repo URL (with the matching token or ssh key), or run
  `git remote set-url origin <repo url>` in the folder. An `origin` with embedded credentials
  (`https://user:token@host/…`) is also refused; remove them with `git remote set-url origin <url without credentials>`.
- **Docker:** the path is a path inside the container. Bind-mount the folder read-write (see the commented example in
  `docker-compose.yml`) and make it writable by uid 1000.
- **"dubious ownership":** if git refuses the folder because another user owns it, run
  `git config --global --add safe.directory <folder>` as the service user (Docker:
  `docker compose run --rm cloud-agent git config --global --add safe.directory <folder>`).
- **Missing folder at startup:** the service still starts and logs
  `[startup] repo <id>: custom folder <path> does not exist; it will be cloned on the next job (in Docker, check the
  bind mount)`.

### Claude CLI version

The Docker image installs Claude Code **2.1.336** (`ARG CLAUDE_CODE_VERSION` in the `Dockerfile`), the version verified
in [claude-cli-contract.md](docs/architecture/claude-cli-contract.md). Outside Docker, install the same one:
`npm install -g @anthropic-ai/claude-code@2.1.336`.

To bump it:

1. Re-run the spike checklist in the contract (all items and the required flags) with the new version, and update the
   document. If the listed flags change, update `REQUIRED_CLAUDE_FLAGS` in `src/claudeFlags.js`.
2. Change the `Dockerfile` default and the version in this section (`npm test` checks both against the contract).
3. `docker compose build`.

To try another version in one build without changing the pin:
`docker compose build --build-arg CLAUDE_CODE_VERSION=<version>`.

## Run

```bash
npm start        # logs "Claude auth OK (...)", "Claude CLI flags OK", then "Listening on :8080"
npm run dev      # same, with node --watch
```

Ctrl-C / SIGTERM shuts down gracefully: queued jobs are marked failed, running claude process groups are killed.

### Run limits

All three apply to the claude step only (git sync has its own `GIT_TIMEOUT_SECONDS`).

- `JOB_TIMEOUT_SECONDS` (default `21600`, 6 h) is the hard cap per run. Reaching it ends the job `timeout`
  ("Timed out after Ns; claude process killed").
- `JOB_IDLE_TIMEOUT_SECONDS` (default `1800`, or the hard cap if that is lower; `0` = off) kills a run that prints
  nothing on stdout for that long ("No output for Ns; claude process killed"). Every stdout line resets the timer;
  stderr does not. An explicit value above `JOB_TIMEOUT_SECONDS` is a startup error.
  A tool that runs silently longer than this (a long test suite, a background workflow) is killed: raise the value for
  such projects.
- `CLAUDE_MAX_TURNS` (default `300`) is passed as `--max-turns`; `0` means no limit (the flag is left out).
- `AUTO_CONTINUE_ON_MAX_TURNS` (default `2`, `0`-`20`, `0` = off): when a run stops at the turn limit, the service starts a
  resume run of the same session (prompt "Continue where you stopped.") right away, holding the project's lock and
  without a git sync, at most this many times per chain. The next turn-limit stop opens the blocking `max_turns` request.
  Each handoff is audited `job.auto_continue` (actor `system`).

- `REQUEST_REMINDER_HOURS` (default `4`, `0`-`168`, `0` = off): an open request nobody answered for this many hours gets a
  chat reminder ("Reminder: #N <project> is waiting for your answer since <time>: <question>") in `web` and the project chat,
  then again every N hours, at most 3 times. Requests with a usage-limit timer still in the future are not reminded.
  The counters are stored, so a restart does not repeat a reminder. `REQUEST_REMINDER_CHECK_SECONDS` (default `600`) is a
  test-only knob for how often the check runs.

- `USAGE_LIMIT_RETRY_MINUTES` (default `60`, `1`-`1440`) and `USAGE_LIMIT_MAX_AUTO_RESUMES` (default `5`, `0`-`50`, `0` = off):
  a run that stops at the Claude subscription usage limit ends `failed` ("Usage limit reached; resumes at <time>") and opens an
  advisory request (`detail = 'usage_limit'`) with `resume_after` = the reset time from the result, else now + the retry
  minutes. At that time the service answers it itself ("Continue where you stopped.", actor `system`, audited
  `job.auto_resume`) unless it was answered or abandoned meanwhile; timers survive a restart. After the maximum number of
  usage-limit resumes in one chain (a manual "Resume now" counts too) the request stays open without a timer ("auto-resume limit reached"). The dashboard offers
  "Resume now" and Abandon. Other queued jobs are not paused.

- `AUTO_COMMIT_WIP` (default `true`): for clone projects (never in-place), the service saves the whole working tree to the
  local branch `cloud-agent/<chain_id>` (a commit on top of HEAD) at the end of every run, and before a new job's sync
  would reset a dirty or ahead workspace. HEAD, the index and the working tree are not touched, `.env` and `.env.*` (files and directories) are
  left out, ignored files are never included, and nothing is ever pushed. Find the work with
  `git -C <workspace> branch --list 'cloud-agent/*'` (the job log says "saved work to cloud-agent/<chain>") and restore it
  with `git -C <workspace> checkout cloud-agent/<chain> -- .` or `git merge cloud-agent/<chain>`. Other untracked secret
  files (for example `credentials.json`, `*.pem`) and untracked, non-ignored folders such as `node_modules` are included in the local commit: `.gitignore` them
  ([ADR-0007](docs/adr/0007-auto-commit-wip-branches.md)). Clone-project jobs also report `git: { head_after, dirty_after }`.

A project can override all three in the dashboard or admin API (see "Managing repos (admin API)").

Both timeouts end the job `timeout`, which opens an advisory request, so the run can be resumed. Startup prints the
values in its `Config:` line.

### Messages to a running job

`jobs.sendToJob` (behind the two HTTP routes below; the chat/UI follow in later tasks) delivers a message to a `running` job (if claude is still starting, the interrupt waits until it is up). It interrupts the running claude (SIGINT to the leader only) and continues the same session with the
message as the next prompt ("Message from <actor> while you were working: ... Take this into account and continue the task.").
The interrupted run ends `cancelled` (`interrupted_for: "message"`, `cancelled_by` stays empty, no cancel audit row, no chat
line) with `continued_by` pointing at the new run (`continue_reason: "message"`). The new run starts at once through the
worker's handoff: it keeps the project's lock, does no git sync and takes no new slot, so a queued job of the same
project waits until the chain ends.

- Limits: 1 byte to 8 kB of text. 404 unknown job; 409 for a `queued`/`pulling` job ("has not started yet"; a `running` job whose claude is still starting accepts the message and interrupts as soon as it is up), a finished
  job ("job is not running", with the open `request` id when it has one) and a disabled project.
- The answer is `{ id, status, delivered_via: "interrupt", next_job_id }`. `next_job_id` is the new run when the
  handoff finished within 2 s, else `null` (it arrives as the `message.delivered` project event).
- A second message before the new run has started claude is added to the same prompt; one sent later interrupts that run.
- If the run ends by itself first, its outcome is kept and the message still starts the next run (or answers the
  request the run opened).
- `LIVE_INPUT_MODE=stream` (default `interrupt`, as above) runs claude with `--input-format stream-json`: the prompt is the first NDJSON user line,
  stdin stays open while the run is active and is closed when the `result` line is read (also on timeout, cancel and abort; EOF never
  cuts a background task off). A message to a running job is then written to that stdin: the same run goes on (no interrupt, no new run, the
  job stays `running`), `user_message` and `message.delivered` are emitted, `job.message` is audited and the answer is
  `delivered_via: "stream"` with `next_job_id: null`. Claude folds a line written mid-turn into the running turn (contract item 11) rather than
  queueing it, so word it as "sent to the running agent". A message that arrives after stdin was closed falls back to the interrupt/resume path
  above. A message written just before a timeout or restart kills the run is only in the event log, not in the resume prompt. Invalid values stop startup; `claude --help` must list `--input-format` (checked at startup in both modes).
- HTTP: `POST /<repo>/run-agent/<id>/messages` (header `x-api-key`, actor `api`) and `POST /admin/api/jobs/<id>/messages`
  (Basic auth plus `X-Admin-Request: 1`, 403 without it; actor is the admin user). Body `{"text": "..."}` (JSON limit 1 MB, text 1 byte to 8 kB);
  401 without credentials; the public route answers 404 for a job of another repo.
  **202 means accepted: the agent receives the message as its next turn** (not that it has finished). The answer is
  `{ id, status, delivered_via, next_job_id }`; `next_job_id` is null when the handoff had not finished within 2 s; then follow `message.delivered` on `GET /<repo>/events` or refetch the job's chain.
  ```bash
  curl -X POST https://HOST/web/run-agent/$JOB/messages -H "x-api-key: $API_KEY" \
    -H 'content-type: application/json' -d '{"text":"use tabs, not spaces"}'
  curl -X POST https://HOST/admin/api/jobs/$JOB/messages -u admin:$ADMIN_PASSWORD -H 'X-Admin-Request: 1' \
    -H 'content-type: application/json' -d '{"text":"use tabs, not spaces"}'
  ```
  Every accepted message writes the `job.message` audit entry (actor, ip, `{job, next_job, bytes}`, never the text).
- Open background tasks (for example a workflow the agent started) are stopped before the handoff; the old run gets a
  `warning` event and the new prompt ends with "Your background task <name> was stopped; restart it if still needed.".
- Durable: the message is stored on the job (`pending_message`, written to `JOBS_FILE`) before the call returns. If the service
  stops before the handoff, the job's resumable request offers the message as option 1. A cancel drops a waiting message.
- Audit: `job.message` with `{ job, next_job, bytes }`; the text is never logged or audited. The text is recorded as a
  `user_message` event in both runs. The new run's environment strips the Anthropic API-key variables like every run.

### Project event stream (SSE)

`GET /<repo>/events` (`x-api-key`) and `GET /admin/api/repos/<id>/stream` (admin Basic auth) stream small events of one
project so clients need not poll. There is **no replay**: on every (re)connect, refetch the state you show. A disabled
project still streams; an unknown one gives `404`, a missing or wrong key `401`.

On connect the stream sends `retry: 3000` and `hello {at}`, then a `: ping` comment every 15 s. Every frame's data is
under 2 kB (the `question` is clipped to 1 kB).

| Event | Data |
|---|---|
| `job.status` | `{job_id, status, from}` on every transition; a run that hands off to a chain run adds `continued_by` |
| `job.finished` | `{job_id, status, error_preview}`; not sent for a run that hands off to a chain run (the chain's last run sends it) |
| `request.opened` | `{request_id, code, job_id, reason, detail, question, options}` |
| `request.closed` | `{request_id, state}` (`answered`, `abandoned`, `superseded`) |
| `message.delivered` | `{job_id, next_job_id}` |
| `chat.message` | `{conversation_id, id}`; admin stream only, project chats only |

`SSE_MAX_STREAMS` (default `20`) caps the open SSE streams (job and project streams together) per client: the admin
user, or the API key. All `x-api-key` clients share one key, so for the public API the cap is service-wide. The next
stream gets `429 {"error":"too many open streams"}`; closing one frees a place. Slow readers (over 1 MB buffered) are
dropped; the client reconnects.

```bash
curl -N -H "x-api-key: $API_KEY" localhost:8080/$REPO/events
```

### Concurrency and job history

- `MAX_CONCURRENT_JOBS` (default `3`) caps jobs running at once across all repos. A repo never runs two jobs at
  once (it has one working tree); its jobs run in submission order, and a busy repo doesn't hold up other repos.
  Parallel runs share one Claude subscription's rate limits, and each running `claude` process needs memory
  (plan about 0.5-1 GB per running job), so raise this deliberately.
- Long-job lane: at most `LONG_JOB_SLOTS` (default `1`, between 1 and `MAX_CONCURRENT_JOBS`) long jobs run at once, so one
  5-hour job cannot block every project. A job is long when it or its chain root was submitted with `"long": true`
  (`POST /<repo>/run-agent`, the "Long job" box of the dashboard's Run modal; chat `/run` has no flag), or once its
  chain's summed run time (finished runs plus the current run) passes `LONG_JOB_AFTER_SECONDS` (default `21600`, 6 h). Being a
  later run of a chain alone does not make a job long, so a quick answer-resume never waits behind a long job. A queued long
  job waits (keeping its place) while the lane is full; later short jobs start in free slots. Running jobs are never
  stopped by the lane, and interrupt/auto-continue handoffs keep their slot. `GET /admin/api/summary` shows
  `max_concurrent`, `long_slots` and `long` per running job.
- `JOBS_FILE=./data/jobs.jsonl` keeps job history across restarts (append-only JSONL, compacted automatically).
  Without it the service warns at startup; input requests are in the database and survive either way.
  Jobs that were queued/running when the service stopped come back as `failed` ("Service restarted while job
  was running"). Unset = in memory only. Status, result and log are saved here; the event timeline goes to the
  event log below.
- `JOB_RETENTION_MAX` (default `1000`) finished jobs are kept; older ones are dropped. Queued/running jobs never are.
- Event log: every event of a job (status, log lines, assistant text, tool calls and results, result) is appended as
  one JSON line `{seq, type, at, data}` to `EVENTS_DIR/<job id>.ndjson` (default `<dir of DB_FILE>/events`, directory
  mode 700, files mode 600; in Docker this is inside the `data` volume). When the job ends the file is gzipped to
  `<job id>.ndjson.gz` in the background; when the job leaves retention (`JOB_RETENTION_MAX`) the file is deleted, and
  at startup files of unknown jobs are deleted. `EVENTS_MAX_MB` (default `50`, 1-1024) caps one job's file: past it a
  single `truncated` event is written and only the terminal events follow (live streaming is not affected).
  Disk use is roughly 1-5 MB per long job once gzipped, so budget for `JOB_RETENTION_MAX` jobs. `EVENTS_DIR=` (set
  empty) turns the log off with a startup warning. The directory must not be inside `WORKSPACE_ROOT` or an
  `EXISTING_SOURCE_ROOTS` entry. A write error (disk full) is logged once per job and never fails the job.

### Master key, backups, rotation

`MASTER_KEY` (base64 of 32 bytes: `openssl rand -base64 32`) is required; startup fails without it, and also fails
(before the Claude probe) if a stored token can't be decrypted with `MASTER_KEY` / `MASTER_KEY_PREVIOUS`. Keep a copy
of it **outside** your backups (e.g. a password manager): a backup plus its key is a full set of tokens, and losing
the key means re-entering every token (`PUT /admin/api/repos/<id>/token`).

Back up with the built-in command, which takes a consistent copy (a plain `cp` of a live WAL database can miss
committed data). The target must not exist; it is written with mode 0600:

```bash
docker compose exec cloud-agent node src/cli.js backup /app/data/backups/$(date +%F).db   # Docker
node src/cli.js backup ./data/backups/$(date +%F).db                                      # local (reads DB_FILE)
```

Rotate the key:

1. Back up the database.
2. Put the new key in `MASTER_KEY` and the old one in `MASTER_KEY_PREVIOUS` (comma-separated if several).
3. Restart (`docker compose up -d`).
4. Startup re-encrypts every token to the new key in one transaction and logs `Re-encrypted N secret(s) to key <kid>`.
5. Remove `MASTER_KEY_PREVIOUS` (startup warns while it is set but unused) and restart.

## Deploy (Docker + VPS)

### How it fits together

The Docker image holds **only code**: the server, the built dashboard and the Claude Code CLI. Config and state are
never baked in (`.dockerignore` excludes `.env`, `repos.json`, `data`, `workspaces`). They live on the VPS and are
attached when the container starts:

| What | Where on the VPS | Container path | Who puts it there |
|---|---|---|---|
| `docker-compose.yml` | deploy dir (`/opt/cloud-agent`) | — | CI, on every deploy |
| `.env` (secrets, incl. `MASTER_KEY`) | deploy dir | env vars | **you**, once |
| Claude login and sessions (needed to resume) | volume `claude-home` | `/home/node` | **you**, once (`/login`) |
| repo clones | volume `workspaces` | `/app/workspaces` | the app |
| job history (`jobs.jsonl`) | volume `data` | `/app/data/jobs.jsonl` | the app |
| repos + encrypted tokens (`cloud-agent.db`) | volume `data` | `/app/data/cloud-agent.db` | the app |
| ssh keys (optional) | deploy dir `./ssh` (bind mount, read-only) | `/run/ssh-keys` | **you** |

There is no `repos.json` on the VPS: repos live in the database.

So the same image runs anywhere, secrets never reach the registry, and redeploys keep the login and job history.
Don't copy your local `jobs.jsonl` or `workspaces/` to the VPS: the app creates its own.

On every push to `main`, `.github/workflows/ci-cd.yml` runs the tests and builds and pushes
`ghcr.io/<owner>/cloud-agent:<sha>` (and `:latest`). It then copies `docker-compose.yml` to the VPS over SSH and runs
`docker compose pull && docker compose up -d` there. Pull requests only run the tests.

### 1. Prepare the VPS (once)

Install Docker Engine with the compose plugin, then create a deploy user that can run Docker:

```bash
sudo adduser --disabled-password deploy
sudo usermod -aG docker deploy
sudo mkdir -p /opt/cloud-agent && sudo chown deploy: /opt/cloud-agent
```

Generate an SSH key pair for CI (on your machine) and authorize it for that user:

```bash
ssh-keygen -t ed25519 -f cloud-agent-deploy -N '' -C cloud-agent-ci
ssh-copy-id -i cloud-agent-deploy.pub deploy@<vps>     # or append it to ~deploy/.ssh/authorized_keys
```

### 2. Configure GitHub (once)

In the repo, go to **Settings → Secrets and variables → Actions** and add:

| Name | Kind | Value |
|---|---|---|
| `VPS_HOST` | secret | VPS hostname or IP |
| `VPS_USER` | secret | `deploy` |
| `VPS_SSH_KEY` | secret | contents of the **private** key `cloud-agent-deploy` |
| `VPS_PORT` | secret, optional | SSH port (default `22`) |
| `DEPLOY_DIR` | variable, optional | deploy dir (default `/opt/cloud-agent`) |

Then go to **Settings → Environments** and create an environment named `production`. Add required reviewers there if
deploys should wait for approval.

### 3. Put the config on the VPS (once)

Copy the compose file and your config into the deploy dir:

```bash
scp docker-compose.yml .env deploy@<vps>:/opt/cloud-agent/
```

Inside the container, paths are container paths, not paths on your laptop. Check these before copying:

- `.env`: `PORT`, `DB_FILE`, `WORKSPACE_ROOT` and `JOBS_FILE` are overridden by `docker-compose.yml`, so their
  values don't matter. Set real values for `MASTER_KEY`, `API_KEY` and `ADMIN_PASSWORD`. Don't put `REPOS_FILE`,
  `GIT_TOKEN` or `GIT_TOKEN_*` in it: the service refuses to start while one is set.
- **ssh repos**: put the keys in `/opt/cloud-agent/ssh/` on the VPS, then uncomment the `./ssh:/run/ssh-keys:ro` line
  in `docker-compose.yml` and commit that change, since CI overwrites the VPS copy. Point
  the repo's `sshKeyPath` at `/run/ssh-keys/<key>` (keys must be under `/run/ssh-keys`, the default `SSH_KEYS_DIR`). The container runs as uid 1000, so the keys must be readable by it:
  ```bash
  sudo chown -R 1000:1000 /opt/cloud-agent/ssh && chmod 600 /opt/cloud-agent/ssh/*
  ```
  Host keys are accepted on first use and remembered in the `claude-home` volume.

If the GHCR package is private, log the VPS in to the registry once with a GitHub PAT that has `read:packages`:

```bash
echo <PAT> | docker login ghcr.io -u <github-user> --password-stdin
```

### 4. First deploy and Claude login

1. Build the first image: merge to `main`, or open **Actions → CI/CD → Run workflow** on `main`. CI pushes the image
   and starts the container. On this first run the container keeps restarting with a "not logged in" error, because
   Claude isn't logged in yet. That's expected.
2. Log in to the Claude subscription. Run this on the VPS:
   ```bash
   cd /opt/cloud-agent
   docker compose run --rm cloud-agent claude     # type /login, open the URL, paste the code, then /exit
   docker compose restart cloud-agent
   ```
   The login is saved in the `claude-home` volume, so later deploys reuse it.
3. Check that it's up:
   ```bash
   docker compose logs -f cloud-agent              # expect "Claude auth OK (...)" and "Listening on :8080"
   curl -s localhost:8080/health
   ```
4. Add repos: open the dashboard (after step 5, or now through `ssh -L 8080:127.0.0.1:8080 deploy@<vps>` →
   http://localhost:8080/admin/) → Add repo, or `curl` the admin API on the VPS. To import a repos.json once
   (empty database only):
   ```bash
   cd /opt/cloud-agent && chmod 644 repos.json        # no secrets in it; the container runs as uid 1000
   read -rs GIT_TOKEN_WEB && export GIT_TOKEN_WEB     # one per auth.tokenEnv
   docker compose run --rm -e GIT_TOKEN_WEB -v "$PWD/repos.json:/tmp/repos.json:ro" cloud-agent node src/cli.js import /tmp/repos.json
   unset GIT_TOKEN_WEB && rm repos.json
   docker compose restart cloud-agent                  # loads the imported repos
   ```

### Upgrading from a version that used repos.json

CI deploys on merge, and this version refuses to start while `REPOS_FILE`, `GIT_TOKEN` or `GIT_TOKEN_*` is set
(the error names each). It no longer imports `repos.json` at startup, and compose no longer mounts it. You do not
need to deploy an intermediate release first.

**A. The database already has your repos** (an earlier start logged `Imported N repos from /app/repos.json`):
1. Before merging: back up the database, then remove `REPOS_FILE`, `GIT_TOKEN`, every `GIT_TOKEN_*` and any custom
   `auth.tokenEnv` variable from `/opt/cloud-agent/.env` (a forgotten custom one only warns).
2. Merge. Check the log for `Repos: <ids>`. Delete `/opt/cloud-agent/repos.json`.

**B. Coming from the version that read `repos.json` + `GIT_TOKEN_*` directly** (no database yet):
1. Before merging: add `MASTER_KEY` to `.env` (`openssl rand -base64 32`). Keep `repos.json` and the `GIT_TOKEN_*` lines.
2. Merge. The new container exits with "`GIT_TOKEN_WEB, REPOS_FILE … are no longer read`" and keeps restarting;
   the API is down until step 4.
3. Import (the tokens come from `.env` via compose; the import ignores the retired variables):
   `docker compose run --rm -v "$PWD/repos.json:/tmp/repos.json:ro" cloud-agent node src/cli.js import /tmp/repos.json`
4. Back up the database, remove `REPOS_FILE` and the `GIT_TOKEN*` lines from `.env`, run `docker compose up -d`
   (re-reads `.env`), and check the log for `Repos: <ids>`. Keep a copy of `repos.json` and the tokens (password
   manager) until you are sure you won't roll back to that version, which reads only `repos.json` + `GIT_TOKEN_*`.

Rolling back to the previous release (the one with the first-boot import) works as is: it reads the same database.

### 5. Expose it with TLS

The port is bound to `127.0.0.1:8080` only, so put a reverse proxy with TLS in front of it. Example with Caddy
(`/etc/caddy/Caddyfile`), which gets the certificate automatically:

```
agent.example.com {
    reverse_proxy 127.0.0.1:8080 {
        flush_interval -1      # stream SSE (/<repo>/run-agent/<id>/events, /<repo>/events, /admin/api/repos/<id>/stream) without buffering
    }
}
```

With nginx use `proxy_buffering off;` (and a `proxy_read_timeout` above the 15 s `: ping` interval, for example `1h`, since a quiet
stream sends nothing else) for `/admin/api/*/stream`, `/*/events` and `/*/run-agent/*/events`; the service already sends
`X-Accel-Buffering: no`. Other proxies and load balancers need the same two things: no response buffering and an idle timeout
longer than 15 s (clients reconnect with `Last-Event-ID` after a drop).

The API (`x-api-key`) and the dashboard (`https://agent.example.com/admin/`, Basic auth) are then reachable over
HTTPS.

### Day-to-day operations

Run these in `/opt/cloud-agent` on the VPS:

| Task | Command |
|---|---|
| Deploy a new version | push/merge to `main` (CI does the rest) |
| Add/change a repo | dashboard (/admin/ → Add repo, or the repo page) or the admin API (see [Managing repos](#managing-repos-admin-api)) |
| Import repos from a repos.json (empty database only) | see step 4 of [First deploy](#4-first-deploy-and-claude-login) |
| Back up repos + tokens | `docker compose exec cloud-agent node src/cli.js backup /app/data/backups/$(date +%F).db` (copy it off the VPS; keep `MASTER_KEY` separately) |
| Rotate `MASTER_KEY` | new key in `MASTER_KEY`, old in `MASTER_KEY_PREVIOUS`, `docker compose up -d`, then remove `MASTER_KEY_PREVIOUS` (see above) |
| Change `.env` | edit it, then `docker compose up -d` (`restart` does not re-read `.env`) |
| Logs | `docker compose logs -f --tail 100 cloud-agent` |
| Status | `docker compose ps` |
| Roll back | `IMAGE=ghcr.io/<owner>/cloud-agent:<old-sha> docker compose up -d` (the next CI deploy replaces it) |
| Claude login expired | repeat the `docker compose run --rm cloud-agent claude` → `/login` step, then restart |
| Look at job history | `docker compose exec cloud-agent tail -n 5 /app/data/jobs.jsonl` |
| Reset a broken clone | `docker compose exec cloud-agent rm -rf /app/workspaces/<id>` (re-cloned by the next job). First answer or abandon an open input request: its uncommitted work is in this folder |

`docker compose down` keeps the volumes. `docker compose down -v` **deletes** them, including the Claude login, the
job history and the clones.

Notes:
- A deploy or restart stops the service (`stop_grace_period: 30s`; keep it), so jobs that are running, pulling or still
  queued at that moment are killed and end `failed` ("Service restarted while job was running"), whether it was a
  graceful stop (SIGTERM) or a crash (SIGKILL). Each one that has a session to resume (claude had started, or it is a
  resume/chain run, also a queued one) gets an open advisory request with `detail: "interrupted"`, so it is one click
  from resuming: on the job page or in the project chat, click **Resume** (or send `{"option": 1}` to
  `POST /admin/api/requests/<id>/answer`). Option 1 is the answer or message the job had not delivered yet, so it is
  never retyped; without one it is "Continue where you stopped.". A new job that never started claude gets no request.
  If several jobs of a project were interrupted, only the newest keeps an open request. Input requests also
  survive; an answer whose job had not reached claude can be redone with `fresh-run` (admin API).
- Claude jobs run *inside the container*. Add any toolchain the target repos need (browsers for e2e tests, python,
  ...) to the `Dockerfile`.
- To test the image locally: `docker compose build && docker compose up` (uses the `.env` in the repo root).

## Admin dashboard

Set `ADMIN_PASSWORD` (≥ 8 chars, different from `API_KEY`) and open `http://localhost:8080/admin/`; the browser asks
for `ADMIN_USER` (default `admin`) / `ADMIN_PASSWORD`. Without `ADMIN_PASSWORD`, `/admin` does not exist (404).

The dashboard is a React + Ant Design app in `web/` (needs Node ≥ 22.22 to build; the server itself needs
Node ≥ 22.13). Build it once before starting the server — until then `/admin/` answers `503 dashboard not built`:

```bash
npm run build:web      # installs web/ deps and writes web/dist (gitignored), served by Express at /admin/
npm start
```

For UI development, run the server (`npm run dev`) and, in another terminal, `npm run dev:web`, then open
`http://localhost:5173/admin/`. Vite proxies `/admin/api` to `http://localhost:8080` (override with
`ADMIN_API_TARGET`). `npm run test:web` type-checks the app.

- **Overview:** running/queued jobs, 24h outcome counts, and a card per repo: health (`ok`, `sync error`,
  `syncing`, `never synced`), last sync (branch, commit, duration, error), whether it's cloned, what's running now,
  job counts. A warning banner lists the projects waiting for an answer (code, question, link to the job), and the
  card of a running project shows "running Xm, silent Ym", highlighted from 10 silent minutes.
- **Repo** and **Jobs:** job tables filterable by repo and status, with queue/sync/run times, cost and turns. The
  repo page also has enable/disable, token status and an audit log.
- **Run** (on a repo page; disabled for a disabled project): submit a prompt (≤ 8 kB) on the default branch and jump
  to the new job. If the project waits for an answer to a request, tick **Force (abandon #N)** to run anyway; an
  advisory (`failed` / `timeout`) request is only announced, and is abandoned when the run starts.
- **Job detail:** status timeline, prompt, result, error, full log, and the live event stream while it runs.
  A job that opened an input request also shows its question: answer with an option or a reply (you confirm the
  project and text first), abandon it, or start a fresh run with context. Jobs link to the job they resumed from and
  the job that resumed them, and job lists tag open requests as `needs input`.

Repos can be managed from the dashboard (Overview → **Add repo**; on a repo page: **Edit**, **Set/Replace token**, the
**Enabled** switch, **Delete** with typed confirmation, and an **Audit** tab), or through the JSON API below. Tokens are
write-only: the dashboard shows only `…<last 4>`.
`ADMIN_PASSWORD` is now a write credential: use ≥ 16 characters. Pages have real URLs (`/admin/jobs/<id>`, `/admin/repos/<id>?status=failed`), so they can be
bookmarked and shared. Admins can read every job's prompt, result and log. Basic auth sends the password with every
request, so put TLS (a reverse proxy) in front of anything that isn't localhost. The dashboard's JSON API is
under `/admin/api/` (`summary`, `repos`, `repos/<id>`, `jobs?repo=&status=&limit=&before=`, `jobs/<id>`,
`jobs/<id>/events`, `audit?repo=&limit=&before=`; `POST jobs/<id>/cancel` cancels a job like the API route above, answers `202 {id, status}` / 409 / 404, and needs `X-Admin-Request: 1`; `POST jobs/<id>/messages {text}` sends a message to a running job (`202 {id, status, delivered_via, next_job_id}`, same errors as the API route except no repo scoping), also with `X-Admin-Request: 1`). Job rows there add `needs_input`; `jobs/<id>` adds `input_request`
(the request that job opened, else `null`) and `resumed_by`.

`GET /admin/api/digest[?project=<id>]` (404 for an unknown project) returns `{view, global, projects}`. `global` has
`running`, `queued`, `cost_today_usd`, `jobs_persisted` and `orchestrator_turns_left` (chat assistant turns left today). Each project has
`id`, `type`, `description`, `enabled`, `health`, `run` (`state`: `idle`, `queued` with `count`, or `running` with
`job_id`, `elapsed_seconds`, `silent_seconds`, plus `queued` when more jobs wait), `last_job` (the most recently finished job, with `edited_tree: true` when
an in-place job failed or timed out leaving uncommitted changes), `cost_today_usd`, `open_request` (with the `job_id`
of the job that asked), `started`, and `git`
for in-place projects. "Today" starts at UTC midnight; costs cover only jobs still in the job store.
With `?project=<id>` and a configured `statusFile`, the entry also has `status_text` (the first 4 kB of the file, UTF-8)
and `status_truncated`. `status_text` is `null` when the file is missing, is not a regular file or resolves outside the
project folder (the server logs why). The full digest never includes file content.

### Managing repos (admin API)

| Method | Path | Notes |
|---|---|---|
| POST | `/admin/api/repos` | `{id,url,defaultBranch?,sshKeyPath?,workspacePath?,token?,projectType?,description?,statusFile?,jobTimeoutSeconds?,idleTimeoutSeconds?,maxTurns?}` → 201 + repo status (https needs `token`) |
| PATCH | `/admin/api/repos/<id>` | `{url?,defaultBranch?,sshKeyPath?,workspacePath?,enabled?,token?,projectType?,description?,statusFile?,jobTimeoutSeconds?,idleTimeoutSeconds?,maxTurns?}` → 200 (`workspacePath` only for custom-path repos) |
| PUT | `/admin/api/repos/<id>/token` | `{token}` → 204, never echoed back |
| DELETE | `/admin/api/repos/<id>` | 204, or 409 |
| GET | `/admin/api/audit?repo=&limit=&before=` | `{entries, next}` |
| GET | `/admin/api/requests?state=open\|all&repoId=` | `{requests:[…]}`, newest first (default `open`): `id`, `code`, `repo_id`, `job_id`, `reason`, `blocking`, `question`, `options`, `state`, `created_at`, `updated_at`, … |
| POST | `/admin/api/repos/<id>/run` | `{prompt, force?, long?}` (prompt ≤ 8 kB; `long` must be a boolean, else `400 {"error":"long must be a boolean"}`) → `202 {job_id}` on the default branch, actor = the admin user; 404 / 409 `repo disabled` like the public API; 409 while a request blocks (see [Open requests and new runs](#open-requests-and-new-runs)) |
| POST | `/admin/api/requests/<id>/answer` | `{text}` (non-empty, ≤ 8 kB) or `{option: n}` (1-based) → `202 {job_id}`; 400 bad input, 404 unknown, 409 if not open, 409 `{error, fallback:"fresh-run"}` if the project is disabled/deleted or its workspace changed (see [Answering a request](#answering-a-request)); audited `job.resume` |
| POST | `/admin/api/requests/<id>/fresh-run` | same body as `answer` → `202 {job_id}` of a new run (see [Fresh run with context](#fresh-run-with-context)); 400 bad input, 404 unknown, 409 if not open, if the project is disabled/deleted or while another request blocks it; audited `job.create` with `fresh_run_of` |
| POST | `/admin/api/requests/<id>/abandon` | body `{}` → 200 + the request; 409 if not open, 404 if unknown; audited `request.abandon` |
| GET | `/admin/api/chat/messages?conversation=web&after=&limit=` | `{messages:[{id, conversation_id, at, role, author, text, meta, action_state}]}` in id order; `limit` 1..200 (default 100) |
| POST | `/admin/api/chat/messages` | `{text}` (non-empty, ≤ 8 kB) → `202 {id}` of the stored user message; 400 bad text |
| POST | `/admin/api/chat/actions/<id>/confirm` | `<id>` = id of a chat message with `meta.action` (a pending `run`, `answer` or `abandon` card of a `deploy` project) → 200 `{state:"confirmed", job_id?}`; 409 if not `pending`, expired (older than 24 h or its request is no longer open) or the execution failed (`{error, state}`); 403 without the `confirm` / `confirm_deploy` capability; audited `chat.confirm` with `proposed_for` |
| POST | `/admin/api/chat/actions/<id>/cancel` | → 200 `{state:"cancelled"}`; 409 unless `pending`; audited `chat.cancel` |

**Required headers** on every non-GET request: `Content-Type: application/json` and `X-Admin-Request: 1`. A browser
`Origin` must match the host, and `Sec-Fetch-Site` must be `same-origin` or absent; otherwise 403. Errors are
`{"error": "..."}` (validation errors add `problems: [...]`).

**Behind a proxy:** a proxy that rewrites `Host` (nginx's default) needs `proxy_set_header Host $host;` or
`TRUST_PROXY=true` (which also makes the audit IP the real client). Only set `TRUST_PROXY` if the port is reachable
through the proxy alone (compose binds 127.0.0.1).

**Rules:**
- Disabling makes `POST /<id>/run-agent` return 409, fails that repo's queued jobs ("repo disabled") and lets a
  running job finish.
- While a project has an open input request (blocking or advisory), a URL, `sourcePath` or `workspacePath` change and a delete return
  `409 {"error":"project waits for an answer to #12; abandon it first"}`; answer or abandon the request first. Other
  edits (enable/disable, default branch, SSH key, token) still work.
- Project metadata: `projectType` is `dev` (default) or `deploy` (shown as a "deploy" tag); `description` is at most
  500 characters (newlines allowed, no other control characters); `statusFile` is a relative path inside the project,
  at most 200 characters, without `..`. An empty string clears `description` or `statusFile`. Repo status returns
  them as `project_type`, `description`, `status_file`.
- Run limits per project: `jobTimeoutSeconds` (1-86400), `idleTimeoutSeconds` (0-86400, 0 = off) and `maxTurns` (0-10000,
  0 = no limit) override the global `JOB_TIMEOUT_SECONDS`, `JOB_IDLE_TIMEOUT_SECONDS` and `CLAUDE_MAX_TURNS` for that
  project's runs (new, resume and chain runs); `null` clears one (back to the global value). Invalid values give 400 with
  `problems`, as does an idle timeout above the hard cap when both are set on the project (a global hard cap lower than
  a project's idle timeout clamps the idle timeout at run time, with a log line). A change applies to runs that start
  after it. Repo status returns them as `job_timeout_seconds`, `idle_timeout_seconds`, `max_turns` (null = global); the
  summary has the globals as `run_limits`. Changes are audited like other repo edits. In the dashboard, the create and
  edit forms have a collapsed "Run limits" section (empty = global, shown as the placeholder) and the repo page lists
  the non-default values.
- Delete needs no queued or running jobs (disable first). It removes the repo, its token and its clone; job history
  stays. A custom workspace folder (`workspacePath`) is never deleted.
- A URL change is refused while a job runs or a resume job (an answered request) is queued. A different remote wipes the clone (re-cloned by the next job). For a custom workspace folder nothing is
  wiped: a different remote is refused (400) unless the folder is missing or empty, already holds a clone of the new URL
  (run `git remote set-url origin <new url>` in it), or the same PATCH sets a new `workspacePath`. Moving to
  another host (or from ssh/local to https) needs `token` in the same PATCH, because the stored token is bound to the
  old host.
- The `workspacePath` of a custom-path repo can be changed while it has no queued or running job and no open input
  request (409 otherwise); the old folder is left as it is. Switching between default, custom and in-place is refused:
  delete the repo and add it again.
- Every change writes an audit row (`repo.create|repo.update|repo.enable|repo.disable|repo.delete|token.set`; also `job.create` for every submitted
  job, without the prompt, `job.cancel` for every cancel (with `{job, from}`; the project chat gets "job <id> cancelled by <actor>"), `job.resume` for every answer, without its text, and `request.abandon`) and an
  `[audit]` log line; tokens show only as `set …a1b2`.

curl examples (keep the token out of argv and history):

```bash
A="$ADMIN_USER:$ADMIN_PASSWORD"; U=http://localhost:8080/admin/api
H=(-H 'Content-Type: application/json' -H 'X-Admin-Request: 1')
read -rs TOKEN   # paste the GitHub token, no echo
printf '{"id":"web","url":"https://github.com/your-org/web.git","defaultBranch":"dev","token":"%s"}' "$TOKEN" \
  | curl -s -u "$A" "${H[@]}" -X POST "$U/repos" --data-binary @-
curl -s -u "$A" "${H[@]}" -X POST "$U/repos" -d '{"id":"api","url":"git@github.com:your-org/api.git","sshKeyPath":"/run/ssh-keys/id_ed25519_api"}'
printf '{"token":"%s"}' "$TOKEN" | curl -s -u "$A" "${H[@]}" -X PUT "$U/repos/web/token" --data-binary @- -w '%{http_code}\n'
curl -s -u "$A" "${H[@]}" -X PATCH "$U/repos/web" -d '{"enabled":false}'
curl -s -u "$A" "${H[@]}" -X PATCH "$U/repos/web" -d '{"defaultBranch":"main"}'
curl -s -u "$A" "${H[@]}" -X DELETE "$U/repos/web" -w '%{http_code}\n'
curl -s -u "$A" "$U/audit?repo=web&limit=20"
```

(`printf` is a shell builtin, so the token never appears in `ps`.)

### Chat commands

`/admin/chat` takes slash commands, answered from the project digest without starting claude:

| Command | Effect |
|---|---|
| `/status [project]` | status of every project, or one project with its status file |
| `/running` | running and queued jobs with elapsed and silent time |
| `/stuck` | projects waiting for an answer, with the request codes |
| `/answer <code> <text>`, `#<code> <text>`, `#<code> <n>` | answer an open request (a number picks option n) |
| `/abandon <code>` | abandon an open request |
| `/run <project> <prompt>` | start a run |
| `/cancel [job id]` | cancel a job; in a project chat without an id, the project's running job (else its oldest queued job); in the global chat the id is required |
| `/help` | list the commands |

On a `deploy` project, `/run`, `/cancel`, answers and abandons make an action card, and nothing runs until you click Confirm. The
chat also posts a message when a job asks for input, fails or times out, or a resume job succeeds. The newest 5000
messages per conversation are kept.

#### Project conversations

Each project has its own conversation, `project:<repo id>`. Post to it with
`POST /admin/api/chat/messages {"text": "...", "conversation": "project:<id>"}` (`conversation` defaults to `web`; an
unknown project gives 404 `project not found`, any other value 400 `conversation is invalid`) and read it with
`GET /admin/api/chat/messages?conversation=project:<id>&after=<n>`. The `web` and project conversations never mix. In a
project conversation the commands act on that project: `/status` shows it with its status file (`/status <other>`
still shows another one), `/running` and `/stuck` list only it, `/run <prompt>` runs on it (same dev, deploy and
disabled rules as `/run <project> <prompt>`), and `#N`, `/answer N` and `/abandon N` only work for its own requests
(another project's request is refused with a pointer to the global chat). **Plain text goes to the project's agent.** While a job of the
project is `running`, the text (also a repo slash command such as `/implement-ticket …`) is sent to that job: the reply is
"sent to job <id>; the agent continues with your message", no new job is created; a project whose job is only `queued` or
`pulling` replies "job <id> has not started yet; send it when it runs, or /cancel it"; a deploy project gets a `message`
card with the exact text and only Confirm sends it ("job is not running" if the job ended meanwhile). `/run <prompt>` still
starts a new job. The drawer shows a banner "Job <id> is running: messages go to the agent…" while the job runs. Otherwise, if
the project has an open input request, the text answers it (the same session resumes, reply "#N answered; resume job
<id> queued"; a bare number picks an option when the request has options, and a number outside the range is refused;
for a `failed` or `timeout` request the reply says the job was resumed and points to `/run <prompt>` for a fresh job).
If there is no open request, the text becomes the prompt of a new run ("started job <id> on <project>", with "(queued
behind <n> job(s))" when other jobs of the project are active). A `/name` that is not a chat command (`/status`,
`/running`, `/stuck`, `/run`, `/answer`, `/abandon`, `/ask`, `/help`), for example the repo's own `/implement-ticket …`,
is plain text too, so the repo's `.claude/` commands work from the project chat (in the global chat it still gets
"unknown command, see /help"). Deploy projects always get a confirmation card (`answer` or `run`) with the exact text;
nothing runs until Confirm. `/ask <question>` runs one turn of the assistant (the same tool-less lane, timeout and daily
cap as the global chat) with only this project's digest (with its status file) and this conversation's last 12
messages; a proposed action for another project is rejected ("this chat is for <id>"), one for this project becomes a
card to Confirm. At the daily cap `/ask` replies "daily assistant limit reached; slash commands still work" while plain
text still goes to the agent; `/ask` alone replies "usage: /ask <question>", and in the global chat "use plain text in
the global chat". In a disabled project plain text replies "project is disabled"; `/ask` still works there. Known limitation: if plain text queues
run B while job A of the project is running and A then ends with an input request, B fails with "project waits for an
answer to #N"; answer #N and send the instruction again.

### Chat assistant (free text)

Free-text messages in `/admin/chat` (anything that is not a slash command or `#<code>`) are answered by one stateless,
tool-less `claude -p` call per message: `--tools "" --safe-mode --restricted --strict-mcp-config --no-session-persistence
--permission-mode dontAsk --output-format json --json-schema <schema> --model <ORCHESTRATOR_MODEL>`, run in the empty
folder `<dir of DB_FILE>/orchestrator/` with the prompt on stdin. The prompt holds the project digest (never log tails;
one project's digest when the message names exactly one project id) and the last 12 messages. The assistant cannot
act itself: it can propose one `answer`, `run` or `abandon`, shown as an action card that runs only on Confirm. Turns run one at a time and never take a job slot (`MAX_CONCURRENT_JOBS`).

| Variable | Default | Meaning |
|---|---|---|
| `ORCHESTRATOR_MODEL` | `sonnet` | model alias or id |
| `ORCHESTRATOR_TIMEOUT_SECONDS` | `120` | per turn, 10..600; on expiry the chat shows "assistant unavailable (timed out ...)" |
| `ORCHESTRATOR_DAILY_TURNS` | `200` | turns per UTC day (counter in the `meta` table); above it free text gets "daily assistant limit reached; slash commands still work" and no process starts; `0` turns the assistant off |

A message still waiting for its reply when the service restarts is marked failed at startup with a system message.
See [ADR-0003](docs/adr/0003-stateless-tool-less-orchestrator.md).

## API

Every job route names the repo: `/<repo>/run-agent...`, where `<repo>` is a repo `id` (see `GET /repos`). All API
routes need the `x-api-key` header; `GET /health` is unauthenticated. Unknown repo → `404 {"error":"repo not found"}`.

| Method | Path | |
|---|---|---|
| `GET` | `/repos` | `[{id, default_branch}]` |
| `POST` | `/<repo>/run-agent` | body `{prompt, branch?, force?, long?}` (`long` must be a boolean, else `400 {"error":"long must be a boolean"}`) → `202 {id, status:"queued"}`; `409 {"error":"repo disabled"}` if the repo is disabled; `409 {"error":"project waits for an answer to #12","request":12}` while a request blocks |
| `GET` | `/<repo>/run-agent?status=&limit=&before=` | `{jobs:[summary…], next}`, newest first; `next` is the `before` cursor of the next page |
| `GET` | `/<repo>/run-agent/{id}` | the job (404 if it belongs to another repo) |
| `GET` | `/<repo>/run-agent/{id}/events` | live progress (SSE), replays older events from the event log |
| `GET` | `/<repo>/run-agent/{id}/events/page` | older events as JSON (`before`, `limit`) |
| `GET` | `/<repo>/events` | project event stream (SSE), see "Project event stream" below |
| `POST` | `/<repo>/run-agent/{id}/cancel` | cancel the job → `202 {id, status}`; `409 {"error":"job already finished"}` if it is finished; 404 for an unknown job or one of another repo. A queued job is `cancelled` at once; a pulling or running job has its process group killed and ends `cancelled` within seconds (until then `status` is still `pulling`/`running`, and a second cancel answers 202 again). Its `error` is `Cancelled by api`, `cancelled_by` is `api`. A cancelled run opens no input request |
| `POST` | `/<repo>/run-agent/{id}/messages` | `{"text"}` (1 byte to 8 kB) → `202 {id, status, delivered_via, next_job_id}`; 400 bad text; 404 unknown job / other repo; 409 not started / not running (+ `request`) / project disabled. See "Messages to a running job" |
| `GET` | `/<repo>/requests?state=` | input requests of the repo, `{requests:[…]}` newest first, at most 100; `state` = `open`, `answered`, `abandoned` or `superseded` (default all; other value 400). Each has `id, code, job_id, reason, detail, question, options, state, created_at, updated_at, resume_after`, never the folder or the session id |
| `GET` | `/<repo>/requests/{id}` | one request; 404 `{"error":"request not found"}` for an unknown id or one of another repo |
| `POST` | `/<repo>/requests/{id}/answer` | body `{text}` or `{option}` (1-based) → `202 {id, status}` of the resume job (actor `api`, audited `job.resume`); 400 / 404 / 409 as in the admin route, with `"fallback":"fresh-run"` when the session cannot be resumed. The API key is explicit intent, so a `deploy` project's request is answered directly, without the confirmation card the chat needs (like `POST /<repo>/run-agent`). Abandon and fresh-run stay admin-only |

Each job carries `session_id` (the Claude session id, assigned when the job is created), `actor` (`api` for this route),
and `resume_of` / `fresh_run_of` / `request_id` (`null` for an ordinary new run). Every new run also gets a short system-prompt addition
(`src/protocol.js`, version 2, shown as `<needs-input protocol v2>` in the job log) telling the agent to end with
`NEEDS_INPUT: <question>` instead of guessing a decision, to commit to git often on long tasks (never push unless the task says so),
and that a turn starting with `Message from <actor> while you were working:` is a user message to take into account. A resume run
does not send it again (the session keeps it, also across compaction).

Run chains: a long job is a chain of runs on one session. Every job carries `chain_id` (the id of the root run, its own id
for a new run), `run_index` (1 for the root, taken from the previous run), `continued_by` (the next run, `null` while none) and
`continue_reason` (why this run continues the previous one: `answer`, `message`, `auto_continue`, `usage_limit` or `resume`;
`null` for a new run). Answering a request sets them: `answer`, or `resume` when the request was advisory (`failed`/`timeout`/
`interrupted`). A fresh run with context starts a new chain. `GET /<repo>/run-agent/{id}` (and `GET /admin/api/jobs/{id}`) also return
`chain: [{id, status, run_index, continue_reason, started_at, finished_at, num_turns, cost_usd}]` in run order; runs already
evicted from the job history are left out and `chain_truncated: true` is set. Job listings carry `chain_id` and `run_index`.
Jobs saved before this change load as their own chain, or are linked through `resume_of` when that job is still known.

Background tasks and leftovers: `claude -p` waits for background workflows by itself (so a `/implement-ticket` run stays `running`
until the workflow ends). If a run still ends `success` while a background task is reported open, the job is `failed` with
"Run ended while a background task was still running" and can be resumed. On every run end (any outcome) the service kills every
process group carrying the run's marker `CLOUD_AGENT_RUN_ID=<job id>` (set in claude's environment and inherited by everything the
agent starts, so a `nohup ... &` never outlives its run; the job log lists what was killed). The marker is not a secret, but it is
visible in `/proc/<pid>/environ` to the same OS user.

A finished job also has `attention`: `null`, or `{reason, question, options}` when a human is needed. `reason` is `asked`
(the final text ends with `NEEDS_INPUT:`, optionally followed by an `OPTIONS: a | b` line; the job still `succeeded`),
`max_turns`, `timeout`, or `failed` (only after claude reported a session, so a git sync error gives `null`).

Each job with `attention` is also stored in the database as an **input request** with a short code (`#12`), and the job's
`request_id` points to it. Requests survive restarts and job eviction; a project has at most one open request (a newer
one supersedes it). Admins list, answer and abandon them through the admin API (below). A request also has `detail`
(`"interrupted"` for a job a service restart stopped, else `null`) and `resume_after` (reserved for later tasks, `null`).

#### Answering a request

An answer queues a **resume job** (`resume_of` = the asking job, `request_id` = the answered request, same `session_id`)
in the normal queue. It does **not** sync git: the workspace is left as the agent left it (in-place projects only get
the folder check; custom folders get the path and `origin` checks, read-only, and the job fails if the folder is
refused, missing or empty), and claude runs with `--resume <session_id>`, receiving the answer as its prompt.

#### Fresh run with context

When the session cannot be resumed (workspace changed, session lost, timed-out run), a fresh run answers the request
instead. It queues an ordinary new run (`fresh_run_of` = the request, new `session_id`, normal git sync, so a clone
project's workspace is reset). Its prompt is the original prompt (≤ 4 kB), a separator,
`The previous run stopped with: <question>` (the reason if there was no question) and `Answer: <answer>`, at most 16 kB.
A clone project runs on the asking job's branch; if that job is no longer in the job history, it falls back to the
project's default branch (in-place projects have no branch).
It is also accepted for an answered request whose answer job `failed` before claude reported a session. "No claude
session id" is the only signal, so this includes a run cut off by a service restart after claude had started: its
uncommitted edits in a clone project are discarded by the fresh run's sync.

#### Open requests and new runs

A request with reason `asked` or `max_turns` is **blocking**: the agent's uncommitted work waits in the workspace.

- `POST /<repo>/run-agent` and `POST /admin/api/repos/<id>/run` return
  `409 {"error":"project waits for an answer to #12","request":12}`. Send `"force": true` to abandon the
  request (audited `request.abandon` with `forced: true`) and queue the job. A non-boolean `force` is a `400`.
- A job that was already queued (even one submitted with `force`) is checked again when the worker picks it up: it ends
  `failed` with the same message, without touching git or starting claude, if a blocking request is open by then, or if
  it sits ahead of the job that answers a request. Resume jobs are exempt.

A `failed` / `timeout` request is advisory: it does not block, and it is abandoned (actor `system`) when the project's
next new run starts.

```bash
API_KEY=change-me
REPO=web

curl -s -H "x-api-key: $API_KEY" localhost:8080/repos

# submit (returns 202 {"id":"job_...","status":"queued"}); branch defaults to the repo's defaultBranch
ID=$(curl -s -X POST localhost:8080/$REPO/run-agent \
  -H "x-api-key: $API_KEY" -H 'content-type: application/json' \
  -d '{"prompt":"Please use test agent to test e2e test suite of feature A"}' | jq -r .id)

# optional branch override
curl -s -X POST localhost:8080/$REPO/run-agent \
  -H "x-api-key: $API_KEY" -H 'content-type: application/json' \
  -d '{"prompt":"say hello","branch":"main"}'

# poll: status is queued | pulling | running | succeeded | failed | timeout | cancelled
curl -s -H "x-api-key: $API_KEY" localhost:8080/$REPO/run-agent/$ID | jq '{status,repo_id,commit,result,error}'

# full log tail of a job
curl -s -H "x-api-key: $API_KEY" localhost:8080/$REPO/run-agent/$ID | jq -r .logs_tail

# recent failed jobs of this repo
curl -s -H "x-api-key: $API_KEY" "localhost:8080/$REPO/run-agent?status=failed,timeout&limit=10" | jq '.jobs[] | {id,error_preview}'

# live progress (Server-Sent Events); -N disables curl's buffering
curl -N -H "x-api-key: $API_KEY" localhost:8080/$REPO/run-agent/$ID/events
```

### Live progress (SSE)

`GET /<repo>/run-agent/{id}/events` streams what the agent is doing while the job runs. Frames look like
`id: 7\nevent: tool_use\ndata: {"id":"toolu_..","name":"Bash","input":{...}}`. Event types:

| event | data |
|---|---|
| `status` | `{status, from}` on every transition |
| `log` | `{line}` — git / stderr / `[claude]` lines (same as `logs_tail`) |
| `init` | `{session_id, model, tools}` |
| `assistant_text` | `{text, truncated}` |
| `thinking` | `{text, truncated, redacted}` — only when the model emits thinking; may be summarized/redacted |
| `tool_use` | `{id, name, input}` |
| `tool_result` | `{tool_use_id, is_error, text, truncated}` (text clipped to 4000 chars) |
| `progress` | `{elapsed_ms, turns, input_tokens, output_tokens, last_tool, silent_ms}` — every 30 s while claude runs and once at the end of the run; the last one is also the job's `progress` field in the job APIs (`null` before the first). `turns` counts assistant messages, `input_tokens` sums `input_tokens + cache_read_input_tokens + cache_creation_input_tokens` (context use), `output_tokens` the output; progress events go to live subscribers only (not the replay log or the silence clock) |
| `compact` | `{trigger, pre_tokens, post_tokens}` — claude compacted the context (from `system/compact_boundary`; fields only when sent) |
| `result` | `{status, result, error, claude}` — **terminal**: the server closes the stream after it |
| `gap` | `{dropped}` — events that neither the 2000-event buffer nor the event log (see "Event log") still had when you (re)connected |

Reconnect with `Last-Event-ID: <last id>` (or `?since=<id>`) to resume without losing events. Events older than the
in-memory buffer are replayed from the job's event log first (plain or gz, line by line, also after a service restart),
then the buffer, then live events, in order and without duplicates; `gap` is sent only where the log does not have them
(`EVENTS_DIR` off, file deleted or cut by `EVENTS_MAX_MB`). A finished job replays and closes (a job without a log keeps
only its final `result` event after a restart). Older events as plain JSON, newest page first:
`GET /<repo>/run-agent/{id}/events/page?before=<seq>&limit=<n>` (admin: `/admin/api/jobs/{id}/events/page`) returns
`{ events: [...], next_before }` where `events` are the newest `limit` (1-1000, default 500) events with `seq < before`
in ascending order and `next_before` is the `before` for the next older page (`null` when there is none); 404 for an unknown
job (or another repo's job), 400 for a bad `before`/`limit`. The job page loads the newest events, keeps at most 2000 in
memory and offers "Load earlier events". Browsers' `EventSource` cannot send the `x-api-key` header, so
use `fetch` with a streaming reader (or `@microsoft/fetch-event-source`):

```js
const res = await fetch(`/${repo}/run-agent/${id}/events`, { headers: { 'x-api-key': KEY } });
const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
// split on "\n\n", parse `event:` / `data:` lines
```

If you put a reverse proxy in front, disable response buffering and keep its idle timeout above the 15 s `: ping` heartbeat (the service already sends `X-Accel-Buffering: no`; see "5. Expose it with TLS").

## Tests

```bash
npm test            # unit + integration: fake claude (test-support/fake-claude.js) + local bare git repos.
                    # No network, no real claude, no subscription usage.

npm run test:e2e    # = E2E=1 node --test test/e2e.test.js
                    # Starts the real service with the project's .env and the REAL claude CLI (uses subscription)
                    # against a copy of your DB_FILE (decrypted with MASTER_KEY from .env); add the target repo first.
```

The dashboard has browser suites that `npm run test:e2e` does not run. Each starts its own service on temporary
folders (not your `.env` or database) and drives headless Chrome (`CHROME_BIN`, default `/usr/bin/google-chrome`).
They need `npm run build` and a real claude login:

```bash
E2E=1 node --test test/e2e-attention-reply.test.js      # job page: question, reply, abandon, resume links
E2E=1 node --test test/e2e-repo-run-modal.test.js       # repo page: Run modal and Force
E2E=1 node --test test/e2e-in-place-dashboard.test.js   # in-place projects
```

Their extra knobs (ports, prompts, `E2E_ARTIFACTS` for screenshots) are listed at the top of each file.

E2E knobs (env): `E2E_REPO=<id>` (default: the first repo in the database), `E2E_BRANCHES=main,dev`,
`E2E_MARKER_CONTENT=<text>` (T5: push `MARKER.txt` with that content to the repo's `defaultBranch` first), `E2E_T7_EXPECT=<regex>`, `E2E_T8_PROMPT=<prompt that triggers a repo skill/command>`
and `E2E_T8_EXPECT=<regex>` (T8 is skipped unless `E2E_T8_PROMPT` is set), `E2E_JOB_WAIT_SECONDS=1800`.

`E2E_BACKGROUND_PROMPT=<prompt>` (task 002 E2E-1) starts a ~2-minute background workflow in the test repo that writes a marker file at the end;
the job must stay `running` until the file exists and then end `succeeded`.

`E2E_NEEDS_INPUT_PROMPT=<prompt>` is the prompt of the needs-input scenarios; it must make the agent end with a question
and two options. Default (two lines after the first sentence):
`Do not change any file. End your final message with exactly these two lines:`, `NEEDS_INPUT: Which colour should I use?`,
`OPTIONS: red | blue`. Assertions check the structure of `attention`, not the agent's wording.

`E2E_RESUME_EXPECT=<regex>` (default `blue`, matching option 2 of the default prompt) is matched against the result of
the resume job after answering with `{option: 2}`; the scenarios also check that its session id equals the asking job's.

In-place scenarios start a second service instance (child process on `E2E_SECOND_PORT`, default `3901`) with a copy of
`DB_FILE`, temp `JOBS_FILE` and `WORKSPACE_ROOT`, and `EXISTING_SOURCE_ROOTS=$E2E_SOURCE_ROOT`. `E2E_SOURCE_ROOT` is the
folder the test creates its fixture projects in (default: a temp dir under `os.tmpdir()`; it must not be inside `$HOME`).

The assistant-cap scenario runs on a second instance with `ORCHESTRATOR_DAILY_TURNS=$E2E_ORCHESTRATOR_DAILY_TURNS`
(default `1`); the free-text scenarios assert structure (author `orchestrator`, project id present, no job created), never wording.

Timeout scenarios run on a second instance with `JOB_TIMEOUT_SECONDS=$E2E_TIMEOUT_SECONDS` (default `20`) and submit
`E2E_TIMEOUT_PROMPT=<prompt that edits the tree, then runs past the timeout>` (default:
`Create the file e2e-timeout.txt with the text x, then run the shell command "sleep 600".`).
