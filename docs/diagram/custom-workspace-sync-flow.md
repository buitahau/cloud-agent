# Custom workspace path: sync flow

Feature: [custom-workspace-path](../features/custom-workspace-path.md) (tasks 002, 003, 004 and 007). Shows what happens to a repo's custom folder at create/update time and at the start of each job. A resume job runs the same checks (read-only git), then resumes claude without syncing.

```mermaid
flowchart TD
  A[Admin saves workspacePath] --> B{Path rules F3 + overlap F4}
  B -- broken --> X1[400 / 409, nothing saved]
  B -- ok --> C{Folder state}
  C -- origin has credentials --> X3[400: remove them with git remote set-url]
  C -- missing or empty --> S[Saved]
  C -- clone of same remote --> S
  C -- other remote incl. ssh vs https / no origin / subfolder / non-git files / git error --> X2[400 with workspacePath problem]

  S --> J[Job starts: pulling]
  J --> G{Guard: normalized path == stored and rules still pass}
  G -- no --> F1[Job failed in pulling, no git command run, claude not started]
  G -- yes --> D{Folder has .git?}
  D -- yes --> TL{"folder is its own git root (rev-parse --show-toplevel)?"}
  TL -- git error --> F5[Job failed: workspace could not be read by git]
  TL -- no --> F3[Job failed: folder is not empty and is not a clone of this repo]
  TL -- yes --> OC{"any origin URL (config --get-all remote.origin.url) has credentials?"}
  OC -- yes --> F4[Job failed: origin contains credentials]
  OC -- no --> O{"origin == repo URL (same rule as create)?"}
  O -- no origin --> F6[Job failed: git repo without an origin remote]
  O -- no --> F2[Job failed: clone of a different repo; use that URL or git remote set-url origin]
  O -- yes --> R{Resume job?}
  R -- yes --> CL[claude --resume in the folder, no sync]
  R -- no --> SY[fetch, checkout -f -B, reset --hard, clean -fdx except node_modules and .env files, rev-parse]
  D -- no, non-empty --> F3
  D -- no, missing or empty --> RE{Resume job?}
  RE -- yes --> F7[Job failed: a resume job does not clone]
  RE -- no --> K[git clone --no-checkout into the folder]
  K -- fails --> KF[Guard re-checked; existed before: empty it; created: remove it, intermediate parents stay. Job failed]
  K -- ok --> SY
  SY --> RUN[claude -p with cwd = folder]

  ST[Service starts, task 007] --> SC{Stored path: format, deny-list, overlap}
  SC -- broken --> SX[Startup fails with one error naming the repo, both repos for an overlap]
  SC -- ok --> SM{Folder exists?}
  SM -- no --> SW[One warning line: will be cloned on next job, check bind mount]
  SM -- yes --> SOK[Continue]
```

A PATCH of `url` alone to another remote checks the stored folder against the new URL: a missing or empty folder or a
clone of the new URL is accepted; a clone of another remote or unrelated files get the URL-change 400; any other refused
state returns its folder problem. The folder is never deleted.

Startup does not check existence or writability (they are checked at create, update and by the job-time guard), so a forgotten Docker bind mount cannot stop the whole service.
