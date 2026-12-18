# Claude CLI contract architecture

- **Last updated:** 2026-12-18
- **CLI version tested:** 2.1.336 (Claude Code) for all items 1-15, pinned in the Dockerfile (task 002). Items 11-15 (interactive-long-running-jobs task 001, 2026-12-16) were first run on 2.1.332 and then re-run on 2.1.336 (installed locally with `npm install --prefix <tmpdir>` of the `@anthropic-ai/claude-code` package, version 2.1.336, same subscription login); no behaviour differed. Item 13 could not be run on purpose (see there).
- **Related ADRs:** [ADR-0002](../adr/0002-resume-jobs-skip-git-sync.md); [ADR-0006](../adr/0006-long-runs-are-chains-of-resumable-runs.md); plan: [in-place-projects-and-orchestrator](in-place-projects-and-orchestrator.md)

## Overview
The behaviour of the `claude` CLI that resume, stuck detection and the orchestrator rely on, verified with real `claude -p` runs on a subscription login (`authMethod: claude.ai`). `test-support/fake-claude.js` emulates it. Re-run this checklist before changing the pinned version.

## Components
| Component | Responsibility | Tech |
|---|---|---|
| `claude` CLI | Headless agent runs, session storage, resume | 2.1.336 |
| `src/claudeRunner.js` | Spawns the CLI and parses the result line | Node |
| `test-support/fake-claude.js` | Emulates this contract in unit tests | Node |

## Data flow
The prompt goes in on stdin; the CLI prints NDJSON (`stream-json`) or one object (`json`) ending in a `type: "result"` line.

### Method
- Throwaway folders only, never a real project. `<dir-a>`, `<dir-b>` are such folders; `<uuid>` is a fresh UUID.
- `CLAUDE*` and `ANTHROPIC*` env vars were removed from the child.
- Unless a command shows otherwise: `<base>` = `--output-format stream-json --verbose --model haiku --strict-mcp-config --permission-mode dontAsk --max-turns 5`.
- Not covered: the service's usual `bypassPermissions` mode and default model (the spike did not need to widen permissions). Item 1 is to be re-verified under `bypassPermissions` and the default model by the task 007 E2E resume scenario (E2E-1); no planned scenario re-verifies items 4 and 5 there.

## Verified items

### Item 1: new session then resume in the same cwd
- **Command:** `claude -p --session-id <uuid> <base>`, then `claude -p --resume <uuid> <base>` (both in `<dir-a>`, prompt on stdin)
- **Outcome:** Verified
- **Evidence:** first run told "codeword PINEAPPLE-42"; the resume answered `"result":"PINEAPPLE-42"` with the same `session_id`.
- Related: reusing an id with `--session-id` exits 1 with `Error: Session ID <uuid> is already in use.` (plain text, no result line). Resuming an unknown id exits 1 with `subtype:"error_during_execution"`, `startup_failure_reason:"resume_target_not_found"`, `errors:["No conversation found with session ID: <uuid>"]`.

### Item 2: resume from a different cwd fails
- **Command:** `claude -p --resume <uuid> <base> --allowedTools "Bash(pwd)"` in `<dir-b>` (tried with plain folders and with two separate git repos)
- **Outcome:** Failed. The resume **succeeds**: context is kept and tools run in the new cwd.
- **Evidence:** `exit 0`; `pwd` printed `<dir-b>`; "The codeword is MANGO-7."
- **Fallback:** the CLI gives no protection, so the service must enforce it: store the realpath with the request and refuse to resume (409, offer "fresh run with context") when the current workspace realpath differs (feature AC9, task 007).

### Item 3: `--max-turns` and `error_max_turns`
- **Command:** `claude -p --session-id <uuid> <base> --max-turns 1 --allowedTools Read` with a two-step Read prompt
- **Outcome:** Verified
- **Evidence:** `exit 1`, `"subtype":"error_max_turns","is_error":true,"num_turns":2,"terminal_reason":"max_turns","errors":["Reached maximum number of turns (1)"]`; no `result` field.

### Item 4: resume after SIGKILL during a tool call
- **Command:** `claude -p --session-id <uuid> <base> --allowedTools "Bash(./slow.sh)"`, SIGKILL of claude's process group while the script slept, then `claude -p --resume <uuid> <base>`
- **Outcome:** Verified
- **Evidence:** killed run returned -9 with no result line; the resume exited 0: "The codeword is KIWI-9. The last command, `./slow.sh`, was interrupted."
- **Warning:** the Bash tool's child runs in its own process group. After SIGKILL it kept running (orphan); after SIGTERM claude exited 143 and no child survived. `processRunner` sends SIGTERM first; if the SIGKILL escalation is ever reached, a tool process may still be changing the folder. Tracked as the "orphaned tool processes" item in the [backlog](in-place-projects-and-orchestrator.md#backlog-not-planned-as-tasks-yet).

### Item 5: `--append-system-prompt` survives a resume, not doubled
- **Command:** `claude -p --session-id <uuid> <base> --append-system-prompt "ZZMARK-ALPHA: ..."`, then three `--resume <uuid>` runs: without the flag, with the same text, with `ZZMARK-BETA` text
- **Outcome:** Verified
- **Evidence:** every resume quoted `ZZMARK-ALPHA` exactly once; BETA never appeared. The first text is snapshotted and later text is ignored.
- Limit (from `--help`, not tested): the snapshot lasts "until the conversation is compacted".

### Item 6: `permission_denials` in the result line
- **Command:** `claude -p <base>` asked to run `touch denied.txt` with Bash not allowed
- **Outcome:** Verified. Always present (`[]` when nothing was denied).
- **Evidence:** `"permission_denials":[{"tool_name":"Bash","tool_use_id":"toolu_...","tool_input":{"command":"touch denied.txt","description":"..."}}]`; the run still ends `subtype:"success"`.

### Item 7: headless runs call `AskUserQuestion`
- **Command:** `claude -p <base>` asked to use `AskUserQuestion`; and `claude -p --tools AskUserQuestion --permission-mode bypassPermissions --output-format stream-json --verbose --model haiku`
- **Outcome:** Failed. The tool does not exist in headless runs.
- **Evidence:** absent from the `init` tool list; ToolSearch returned "No matching deferred tools found"; with `--tools AskUserQuestion` the list was `[]`. No `tool_use` input shape could be recorded.
- **Fallback:** no `AskUserQuestion` rule in the stuck detector (task 004 AC2); rely on the `NEEDS_INPUT:` marker. The fake does not emit it.

### Item 8: orchestrator command line and structured output
- **Command:** `claude -p --tools "" --safe-mode --no-session-persistence --strict-mcp-config --permission-mode dontAsk --output-format json --json-schema <s> --model haiku`
- **Outcome:** Verified
- **Evidence:** `exit 0`, `"subtype":"success","num_turns":2,"result":"{\"answer\":\"4\"}","structured_output":{"answer":"4"}`. Read the object from **`structured_output`**.

### Item 9: `--max-budget-usd` under subscription login
- **Command:** item 8 line plus `--max-budget-usd 0.000001`, and plus `--max-budget-usd 5`
- **Outcome:** Verified. Enforced against the notional `total_cost_usd`.
- **Evidence:** tiny budget: `exit 1`, `"subtype":"error_max_budget_usd","terminal_reason":"budget_exhausted","errors":["Reached maximum budget ($0.000001)"]`; budget 5 succeeded. The check runs after a request is billed, so spend can overshoot by one request.

### Item 10: `--restricted` with the item 8 line
- **Command:** item 8 line plus `--restricted`
- **Outcome:** Verified
- **Evidence:** `exit 0`, `"structured_output":{"answer":"6"}`. With `--permission-mode bypassPermissions` it refuses: `Error: bypassPermissions not supported in restricted mode`.

### Item 11: stream input (`--input-format stream-json`)
- **Command:** `claude -p --input-format stream-json --output-format stream-json --verbose --model haiku --strict-mcp-config --permission-mode bypassPermissions --max-turns 8` in a throwaway git repo; user lines written to stdin by a small Node script: `{"type":"user","message":{"role":"user","content":"<text>"}}` (the array form `"content":[{"type":"text","text":"<text>"}]` also works; both verified).
- **Outcome:** Partly verified. Lines written after a result start a new turn, and EOF ends the run (Verified). Lines written while a turn is running are queued as the next turn (Failed: folded into the running turn).
- **Evidence:**
  - Idle stdin: after a turn the `result` line is printed and the process **stays alive** waiting for the next line (observed open for 70 s). A line written after a result starts its own turn: a new `system/init`, one assistant message, one `result` per line (three lines, three results, `num_turns:1` each).
  - **A line written while a turn is running is not a separate next turn.** Run: line 1 asked for `sleep 15; echo first-done` then `FIRST-OK`; line 2 (written at +5 s, during the tool call) asked for `SECOND-OK`. Output: one `system/task_started`, a `user` line (tool result) at +16.9 s, one assistant text `SECOND-OK`, **one** `result` (`num_turns:2`, `result:"SECOND-OK"`). The mid-turn line was folded into the running turn at its next model step; the agent answered only it and dropped line 1's `FIRST-OK`. There is no per-line acknowledgement (see `--replay-user-messages` in `--help`, not tested).
  - EOF while claude is **idle after a result**: `exit 0` about 0.4 s later. The same holds for a single-line prompt piped from a file.
  - EOF **during a running turn** (closed 2 s into a 30 s foreground tool call): claude does **not** abort; it finishes the turn, prints its `result` (`success`, `DONE-RUN`) and exits 0 at +33.5 s.
  - EOF **with a background workflow still open** (stdin closed right after the first `result`, workflow of item 15): claude stays alive until the workflow ends, starts its follow-up turn, prints the second `result` and exits 0 at +108 s. So EOF never cuts a background task off, and it is the safe way to say "no more input".
- **Used by:** `LIVE_INPUT_MODE=stream` (task 027, built): runs start with `--input-format stream-json`, the prompt is the first user line (array form) and a message to a running job is written as a further user line. The default `interrupt` mode (ADR-0006) is unchanged.
- **Fallback:** if stream input is unusable on a later CLI, leave `LIVE_INPUT_MODE=interrupt` (the default) and keep the interrupt-and-resume chain (ADR-0006); `--input-format` is checked against `--help` at startup in both modes.
- **Re-run on 2.1.336:** idle-line, mid-turn-line (folded: `SECOND-OK` only, `num_turns:2`) and EOF cases reproduced the 2.1.332 results.
- **Notes for task 027 (as built):** a mid-turn message changes the running turn's instructions instead of queueing, so the UI and README word it as "sent to the running agent". The runner closes stdin (EOF only) when it reads the `result` line, on timeout, cancel and abort, and always waits for the process to exit, so it never ends a run at the first `result` (item 15: EOF lets a running turn and open background tasks finish). A message that arrives after stdin was closed falls back to the interrupt/resume path (item 12).

### Item 12: SIGINT to the claude leader (`--resume` afterwards) and a still-open background task
- **Command (b):** `claude -p --session-id <uuid> --output-format stream-json --verbose --model haiku --strict-mcp-config --permission-mode bypassPermissions --max-turns 6` in `<dir-a>`; prompt: remember a codeword, then run a foreground `node -e "setTimeout(()=>console.log(1),60000)"`. 6 s after the Bash `tool_use`, `kill -INT <claude pid>` (the leader only, not the group). Then `claude -p --resume <uuid> ... ` asking for the codeword and what happened to the command.
- **Command (b2):** same flags, no `--session-id`, in `<dir-bg>` (a throwaway repo with `.claude/workflows/bg.js`, a one-agent workflow whose agent runs `sleep 100` then writes a marker file). Prompt: "Call the Workflow tool with name bg now, then give a one-line answer, do not wait". 8 s after the workflow's first `system/task_started` (the sleeper is running), `kill -INT <claude pid>`. Then `claude -p --resume <uuid>` with "What happened to your background task?".
- **Outcome:** Verified. SIGINT works, so the SIGTERM fallback was not needed (SIGTERM behaviour is in item 4: exit 143, no result line).
- **Evidence (b):**
  - SIGINT arrived while the Bash tool ran: the run ended within 0.6 s, **`exit 0`**, and a `result` line **was printed**: `"subtype":"error_during_execution","is_error":true,"terminal_reason":"aborted_tools","num_turns":3`, no `result` text. The tool's process (its own process group) was gone afterwards (`ps` empty).
  - `--resume <uuid>` kept the context: exit 0, `"The codeword is PAPAYA-11, and your rejection of the node -e command stopped it from running, so I haven't run it."` The agent is told the command was rejected, so a resume prompt should say "continue".
  - SIGINT while claude was only waiting for a background task (b2, no tool of its own running): also **`exit 0`** within 0.7 s, `result` line `subtype:"success"`, `is_error:false`, `terminal_reason:"completed"`. So the exit code and subtype cannot tell an interrupted run from a finished one; the service must remember that it sent the signal.
- **Evidence (b2):** the open workflow died with claude: **"background task dies with claude"**. Right after the signal the stream had `system/task_updated` with `patch.status:"killed"` for the subagent's `sleep` task, then `background_tasks_changed`; `ps` showed no `sleep 100`, and after 105 s the marker file did **not** exist (the run is not continued by anyone). No orphan. On `--resume`, the stream starts with a `system/task_notification` for the workflow: `"status":"stopped"`, `"summary":"Background workflow \"bg\" (run wf_<id>) didn't finish before the previous session..."`. The agent then answered "reported as stopped: it never finished ... it can be resumed with the run ID". So the resumed session **is told** (line shape: `type:"system", subtype:"task_notification", task_id, status:"stopped", summary`). The first `result` line of that resume has `num_turns:0` and `result:""` (the notification turn); the real answer is the **second** `result` line.
- **Re-run on 2.1.336:** (b) SIGINT during the foreground tool: `exit 0` within 0.6 s, `error_during_execution`/`aborted_tools`, `num_turns:3`, tool process gone, resume answered the codeword and said the command was declined. (b2): `task_notification` `status:"stopped"` for the subagent task right after the signal, `result` `success`, `exit 0` at +0.6 s, no `node` sleeper left, marker file absent after 100 s; resume's first line is a `task_notification` `status:"stopped"` ("didn't finish before the previous session ended"), first `result` `num_turns:0`, second `result` carries the answer. Same as 2.1.332.
- **Fallback:** if a future CLI leaves background processes alive after SIGINT, run the sweep of task 002 AC6 (processes marked with `CLOUD_AGENT_RUN_ID`) after every signal, which the plan already has.
- **Grace period (task 017):** the spike saw exits within 1 s, so `processRunner` waits `DEFAULT_INTERRUPT_GRACE_MS` = 10 s after the SIGINT (sent to the leader pid only, not the group) before it escalates to SIGTERM on the group and, after the kill grace (5 s), SIGKILL, the same path as a timeout.
- **Classification rule for tasks 017/018:** a run that ended after the service sent SIGINT is `cancelled`/handed off regardless of the `result` subtype (`error_during_execution`/`aborted_tools` or `success`); the session is resumable in both cases. Feature Q20 ("stop and tell") is confirmed: SIGINT itself stops the background task; the service still sweeps as a safety net and the resume prompt names the stopped task.

### Item 13: result shape at the subscription usage limit
- **Command (strings):** `strings "$(readlink -f "$(which claude)")" | grep -iE 'usage limit|limit resets|rate_limit'` (on 2.1.336 the binary is `node_modules/@anthropic-ai/claude-code/bin/claude.exe`). No limit-hit run was made on purpose: hitting the limit would exhaust the owner's real subscription (the weekly window was at 86 % when checked). Observed instead: the `rate_limit_event` lines every run prints, and the strings of the installed CLI binary.
- **Outcome:** Not reproduced (limit-hit result shape unverified). Reset-time field verified from the event stream.
- **Evidence:** every run prints `{"type":"rate_limit_event","rate_limit_info":{"status":"allowed_warning","resetsAt":<epoch seconds>,"rateLimitType":"seven_day","utilization":0.86,"surpassedThreshold":0.75,"unifiedWindows":{"five_hour":{"utilization":0.1,"resetsAt":<epoch s>,"status":"allowed"},"seven_day":{...}},"overageStatus":"rejected","isUsingOverage":false}}`. `status` is `allowed` or `allowed_warning` in these runs; a blocked value is not observed. Every `result` line has the keys `is_error`, `api_error_status`, `terminal_reason`, `subtype`, `result`. Strings in the CLI binary (not a captured run; on 2.1.336 the `strings` hit is `function ra(e){return e.apiErrorStatus===429&&e.error==="rate_limit"&&e.apiErrorIsTransient!==!0}`, and the other messages below were seen on 2.1.332) show that a non-transient HTTP 429 is classified as `error:"rate_limit"`, that the interactive UI says "your limit resets <time>", and that a billing error reads "usage limit reached - check plan"; the exact headless result text was not captured.
- **Expected shape (not verified):** `type:"result"`, `is_error:true`, `api_error_status:429`, `result` text mentioning the limit and a reset time; the reset instant is `rate_limit_info.resetsAt` (epoch seconds) of the window named by `rateLimitType` in the last `rate_limit_event`.
- **Fallback for task 023:** treat a stop as a usage-limit stop when `is_error` is true, `subtype` is not `error_max_turns` or `error_max_budget_usd`, and either `api_error_status === 429` or the result text matches `/usage limit|rate limit|limit reached|limit resets/i`. The last `rate_limit_event` is a **supporting** signal only (a blocked status was never observed, so do not require it): when its `status` is not `allowed*`, trust the detection more and take `resetsAt` from it. Reset time order: the last `rate_limit_event.rate_limit_info.resetsAt` (the window named by `rateLimitType`), else the time parsed from the result text, else a fixed wait of `USAGE_LIMIT_RETRY_MINUTES` (default 60) followed by a re-check, at most `USAGE_LIMIT_MAX_AUTO_RESUMES` timed resumes per chain. Re-verify when a limit is hit naturally (log the raw result line then).
### Item 14: context compaction line and the appended system prompt
- **Command:** `claude -p --input-format stream-json --output-format stream-json --verbose --model haiku --strict-mcp-config --permission-mode bypassPermissions --append-system-prompt "SPIKE-MARKER: the secret marker word is ZZMARK-DELTA. If asked for the marker word, answer with exactly that word."`; stream lines: ask the marker word and give a codeword, then `/compact`, then ask for both again. Then two `claude -p --resume <uuid> --output-format json ...` runs asking for the marker word: without the flag, and with `--append-system-prompt` carrying a different marker.
- **Outcome:** Verified for a manual `/compact` sent as a stream-input line; the automatic trigger was not forced (needs a context of roughly the model's window).
- **Evidence:** the stream shows, in order: `system/status {"status":"compacting"}`; `system/status {"status":null,"compact_result":"success"}`; `system/init`; **`system/compact_boundary {"compact_metadata":{"trigger":"manual","pre_tokens":24813,"post_tokens":7300,"cumulative_dropped_tokens":17513,"duration_ms":3723},"logical_parent_uuid":"<uuid>"}`**; a `user` line ("This session is being continued from a previous conversation that ran out of context ... summary"); a `user` line `<local-command-stdout>Compacted </local-command-stdout>`; a `result` with `subtype:"success"` and `result:""`. After compaction the agent still answered "Marker word: ZZMARK-DELTA. Codeword: KUMQUAT-5". The resume runs after compaction (no flag, and with a different marker) both answered `ZZMARK-DELTA`: the first appended text stays in force and later text is ignored, as in item 5.
- **Re-run on 2.1.336:** same sequence (`status compacting`, `status success`, `compact_boundary {trigger:"manual",pre_tokens:24865,post_tokens:7412,...}`, empty `result`); the marker and codeword were still answered after compaction.
- **Expected (not verified):** an automatic compaction emits the same `compact_boundary` with `compact_metadata.trigger:"auto"`.
- **Fallback:** none needed; the spec's Q16 default ("re-state the protocol on resume if lost") is not triggered. Task 013 maps `system/compact_boundary` to a `compact` event (fields `trigger`, `pre_tokens`, `post_tokens`) and ignores the `status` lines.

### Item 15: does `claude -p` wait for a background Workflow tool?
- **Command:** `claude -p --output-format stream-json --verbose --model haiku --strict-mcp-config --permission-mode bypassPermissions --max-turns 10` in `<dir-bg>` (item 12 setup, `sleep 100` then marker file); prompt on stdin: "Call the Workflow tool with name bg now (it runs in the background). After it has started, give a one-line final answer saying it started. Do not wait for it." The process was only watched, never signalled.
- **Outcome:** Verified: **waits for background tasks**. `claude -p` does not exit after the agent's answer; it stays alive until the workflow ends.
- **Evidence (timing):** workflow started at +1.6 s (`tool_result` "Workflow launched in background. Task ID: <id>"), the agent's one-line answer at +3.2 s, the sleeper subagent finished at +106.2 s, the workflow at +107.9 s, then claude **starts a new turn by itself** (`system/init` at +108.0 s) in which the agent reports the outcome; the process **exited 0 at +110.3 s** and the marker file existed. **stdout was silent from +11.5 s to +106.2 s** (about 95 s with no line at all, only an earlier burst of `task_progress`), so an idle timeout shorter than the longest background step would kill a healthy run (task 003). stdout closed at exit, so a `close`-based runner resolves normally.
- **Re-run on 2.1.336:** same result: workflow started at +1.9 s, sleeper finished at +103 s, `exit 0` at +105.7 s, marker file present, two `result` lines (first "running in the background", then the final), stdout silent for 97 s (+6.1 s to +103.1 s), no `pid`/`pgid` in the stream (0 hits).
- **Two `result` lines:** the run printed **two** `type:"result"` lines (both flushed at +109.8 s): first `num_turns:2` "workflow is running in the background...", then `num_turns:1` "workflow finished successfully". The **last** `result` line is the final one (`claudeRunner` keeps the last, which is correct); a runner that stopped at the first result would cut the run off.
- **Where background tasks appear in stream-json (no pids):** `system/background_tasks_changed` (`tasks:[{task_id, run_id, task_type:"local_workflow", description}]`, an empty list when all are done), `system/task_started` (`task_id, run_id, tool_use_id, task_type, workflow_name, prompt, owned_by_subagent`), `system/task_progress`, `system/task_updated` (`patch:{status, end_time}`), `system/task_notification` (`task_id, status, summary, output_file`). **No line contains a pid or pgid** (grep for "pid" over the whole stream: 0 hits). Task 002 AC6 therefore uses its descendant-process fallback (children of the claude leader, plus processes carrying `CLOUD_AGENT_RUN_ID`), and the open-task list from `background_tasks_changed` for the warning text.
- **Recommendation for task 002:** keep the run open: no change to the process, no "wait" instruction in protocol v2. Do **not** treat an early `result` as final (take the last one; there may be several). Keep the `background_cut` request only as a defence if claude exits while the last `background_tasks_changed` still listed a task (not observed on this version). Run E2E-13 as written.
- **Fallback:** if a later CLI exits and cuts workflows off, protocol v2 tells the agent to run workflow steps inline or wait before its final message (feature Q15 default).

## Impact on later tasks
| Where | Finding | Consequence |
|---|---|---|
| [Task 004](../tasks/agent-resume-needs-input/004-stuck-detector-attention.md) AC2, spec stuck-detection rule 5 | Item 7 failed | The `AskUserQuestion` rule is absent. |
| [Task 007](../tasks/agent-resume-needs-input/007-answer-request-resume-job.md) AC3 | Item 2 failed | The service's realpath check is the only guard against resuming in another folder; task 007 E2E-4 covers it. |
| [Task 010](../tasks/agent-resume-needs-input/010-job-page-attention-reply-ui.md) AC3 and E2E-4, [spec](../features/agent-resume-needs-input.md) AC15 and Q2 | Item 4 passed (under `dontAsk`, haiku) | The reason for the "Resume (experimental)" label no longer holds. Dropping it is a decision for the user; until then those requirements stand as written. |
| [orchestrator-chat task 008](../tasks/orchestrator-chat/008-llm-action-proposals.md) AC1 | Item 8 verified | `--json-schema` is usable: read `structured_output`; the `ACTION: {...}` line fallback is not needed. |
| [Interactive-long-running-jobs task 002](../tasks/interactive-long-running-jobs/002-protocol-v2-and-background-workflows.md) AC1-AC6 | Item 15: waits for background tasks; no pids in the stream; several `result` lines | Run stays open by itself; use the last `result`; AC6 uses descendant/`CLOUD_AGENT_RUN_ID` sweep; E2E-13 default stands. |
| [Task 003](../tasks/interactive-long-running-jobs/003-hard-cap-idle-timeout-and-turns.md) (Q10) | Item 15: ~95 s without any stdout line during a background step | The idle timeout must be far above the longest silent background step; default 1800 s stays. |
| [Task 013](../tasks/interactive-long-running-jobs/013-progress-and-compact-events.md) | Items 14, 15: `system/compact_boundary.compact_metadata`; `task_*`/`background_tasks_changed` lines | Map `compact_boundary` to a compact event; background lines feed progress. |
| [Tasks 017](../tasks/interactive-long-running-jobs/017-interrupt-running-claude-run.md), [018](../tasks/interactive-long-running-jobs/018-deliver-message-as-resume-run.md) (AC8), Q20 | Item 12: SIGINT exits 0 with `error_during_execution`/`aborted_tools` (or `success` when idle); background task dies with claude; resume gets a `task_notification` "stopped" | Classify by "we sent SIGINT", not by subtype; the stop-and-tell decision is confirmed; keep the sweep as a safety net. |
| [Task 023](../tasks/interactive-long-running-jobs/023-usage-limit-auto-resume.md) | Item 13 not reproduced; `rate_limit_event.rate_limit_info.resetsAt` verified | Detect by `is_error` + (429 or limit text), excluding max-turns/budget; the event is a supporting signal; reset time and backoff as in item 13; re-verify on a natural limit hit. |
| [Task 027](../tasks/interactive-long-running-jobs/027-live-input-stream-mode.md) | Item 11 partly verified: lines after a result start new turns; a mid-turn line is folded into the running turn (not queued); EOF ends the run only after the running turn and open background tasks finish | Task 027 was built on this finding: wording "sent to the running agent"; stdin closed with EOF (never a kill) and the run ends when the process exits, not at the first `result`; a late message falls back to interrupt/resume. |
| Feature Q16 | Item 14: marker survives manual compaction and resume | No re-statement of the protocol on resume. |

## Required flags
Used by the startup self-check (task 002). An unknown flag makes the CLI exit 1 with `error: unknown option '<flag>'`.

### Listed in `--help`
Checked at startup: `--print`, `--output-format`, `--verbose`, `--permission-mode`, `--session-id`, `--resume`, `--append-system-prompt`, `--tools`, `--safe-mode`, `--no-session-persistence`, `--strict-mcp-config`, `--json-schema`, `--model`, `--max-budget-usd`, `--restricted`, `--input-format`.

### Hidden but verified
Not checked against `--help`: `--max-turns`.

## Data model
Sessions are saved as `<config dir>/projects/<encoded cwd>/<session id>.jsonl`. Resume depends on that file, so the config directory must persist across restarts and deploys.

## Integrations
Claude subscription login stored on the machine; no API key.

## Non-functional concerns
- Security: a session can be resumed from any folder (item 2), so only service-created session ids and a matching realpath may be resumed.
- Failure modes: see the orphan warning in item 4 and the error shapes in items 1, 3 and 9.
