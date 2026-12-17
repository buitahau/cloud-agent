# Long-run chain flow

Used by [interactive-long-running-jobs](../features/interactive-long-running-jobs.md). A long job is a chain of `claude -p` runs on one session (planned ADR-0006). Each stop ends one run; a resume run continues the session in the same folder without git sync ([ADR-0002](../adr/0002-resume-jobs-skip-git-sync.md)).

## Run status and how a chain continues

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> pulling
    queued --> cancelled: cancel (005)
    queued --> failed: guard / shutdown
    pulling --> running
    pulling --> cancelled: cancel
    pulling --> failed: git error
    running --> succeeded
    running --> failed: error, usage limit (023), restart (007), background cut (002)
    running --> timeout: hard cap / idle (003)
    running --> cancelled: cancel, or interrupted for a message (017)

    state "next run of the chain" as next
    failed --> next: auto-continue on max turns (009, lock handoff)
    cancelled --> next: message (018, lock handoff)
    failed --> next: request answered (button, chat, API) or usage-limit timer (023)
    timeout --> next: request answered
    succeeded --> [*]
    next --> [*]
```

## Message to a running job (interrupt mode, tasks 017 and 018)

```mermaid
sequenceDiagram
    participant U as Admin / API client / project chat
    participant J as jobs.sendToJob
    participant W as Worker
    participant C1 as claude run n
    participant C2 as claude run n+1 (--resume)
    participant L as Event log + project channel

    U->>J: POST …/messages {text}
    J->>W: interject(job, text, actor)
    W->>L: user_message; pending_message stored on run n (JOBS_FILE)
    W->>C1: SIGINT (leader only)
    C1-->>W: exits (no result / interrupted)
    W->>W: sweepRunProcesses (kill open background tasks / orphans, 002 AC6)
    W->>L: warning "background task <name> was stopped" (if any, 018 AC8)
    W->>W: run n -> cancelled, continued_by = n+1
    Note over W: repo lock kept, no git sync, same slot
    W->>C2: --resume <session> "Message from <actor> while you were working: …"
    W->>L: message.delivered {job, next_job}
    J->>L: audit job.message {job, next_job, bytes} (after waiting up to 2 s for the handoff)
    C2-->>W: result (or next stop)
```

If run n ends by itself before the SIGINT lands, its outcome is kept and the message still starts run n+1 (or answers the request run n opened).
