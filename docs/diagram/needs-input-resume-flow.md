# Needs-input and resume flow

Used by [agent-resume-needs-input](../features/agent-resume-needs-input.md) and [orchestrator-chat](../features/orchestrator-chat.md).

## Sequence

Shipped by agent-resume-needs-input: everything except the **Notifier** and the chat user / chat core, which belong to
orchestrator-chat (not built yet; the job store only offers the `onTransition` hook). Today the admin sees requests in
the dashboard and the admin API.

```mermaid
sequenceDiagram
    participant U as Admin / chat user
    participant API as Admin API / chat core
    participant J as jobs.js (submitJob, answerRequest)
    participant W as Worker (FIFO + busyRepos)
    participant C as claude -p
    participant R as input_requests (SQLite)
    participant N as Notifier

    U->>API: run (prompt)
    API->>J: submitJob (409 if a blocking request is open, unless force)
    J->>W: enqueue new job (session_id = randomUUID)
    W->>R: dequeue guard: open blocking request, or answered request whose resume job is not terminal?
    alt blocking request open, or answered with an answer job enqueued after this job and not terminal
        W->>W: job failed "project waits for an answer to #N" (no git, no claude, no repo lock)
    else advisory request open (failed / timeout)
        W->>R: request abandoned (actor system)
    end
    W->>W: gitSync.sync (clone mode) / no-sync (in-place)
    W->>C: --session-id <uuid> --append-system-prompt PROTOCOL
    C-->>W: result "... NEEDS_INPUT: question / OPTIONS: a | b"
    W->>W: detectAttention -> attention (failed only if claude reported a session; pulling failures -> null)
    W->>R: insert open request #12 (older open one -> superseded)
    W->>N: onTransition
    N-->>U: "#12 project-a needs your answer" + options
    U->>API: answer #12 "a"
    API->>J: answerRequest (UPDATE ... WHERE state='open')
    J->>R: state = answered, answered_by, answer_job_id
    J->>W: enqueue resume job (resume_of, same session_id)
    W->>W: resume job: skip dequeue guard and git sync (in-place: realpath re-check only)
    W->>C: --resume <session_id>, prompt = answer
    C-->>W: result
    W->>N: onTransition -> "#12 resolved" (or a new request)
```

## Input request states

Reasons `asked` and `max_turns` are **blocking** (409 for new runs, dequeue guard). Any request answered with a job enqueued after a queued job (by `enqueue_seq`) also fails that queued job at dequeue until the answer job is terminal; the answer job itself is never refused by its own request. Reasons `failed` and `timeout` are **advisory** (no 409; auto-abandoned by actor `system` when the next new run actually starts, not while it waits for a slot). Any open request blocks repo URL/path changes and deletes.

```mermaid
stateDiagram-v2
    [*] --> open: job ends with attention
    open --> answered: answer / option / fresh run with context
    open --> abandoned: abandon, new run with force, or (advisory only) next new run starts
    open --> superseded: a newer request for the same project
    answered --> [*]
    abandoned --> [*]
    superseded --> [*]
```
