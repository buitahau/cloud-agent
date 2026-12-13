# 0004. Custom workspace paths outside `WORKSPACE_ROOT`

- **Status:** Accepted
- **Date:** 2026-12-11
- **Feature:** [custom-workspace-path](../features/custom-workspace-path.md) (task [001](../tasks/custom-workspace-path/001-store-and-validate-custom-path.md))
- **Follow-up (2026-12-11):** the same read-only content and `origin` check also runs before a resume job starts claude (feature AC8). A resume job still runs no sync and no git write ([ADR-0002](0002-resume-jobs-skip-git-sync.md)), and a missing or empty folder fails it. The decision here is unchanged.
- **Amended by:** [ADR-0005](0005-keep-env-files-on-sync.md): the sync's `clean` also keeps `.env` and `.env.*`.

## Context
A clone project is always cloned to `WORKSPACE_ROOT/<id>`, and the existing-source-folder feature guarantees that no destructive git command targets a folder outside `WORKSPACE_ROOT`. On 2026-12-10 the user decided that a custom path always means "run in place" (no git URL, no git writes, under `EXISTING_SOURCE_ROOTS`). Admins who cloned a repo by hand now want the service to use that clone and to sync it like any other repo. This reverses both 2026-12-10 decisions of [default-workspace-option](../features/default-workspace-option.md) and the "destructive commands only inside `WORKSPACE_ROOT`" rule.

## Options considered
Storage:
- **Reuse `source_path` with a mode flag.** No new path column, but every `source_path != null` branch (the in-place rule of ADR-0001) would also have to read the flag, and a missed one would treat a clone as in place or the reverse.
- **New `workspace_path` column.** The meaning of `source_path` stays unchanged and existing in-place projects are unaffected.

Sync in the custom folder:
- **Full sync** (fetch, `checkout -f -B`, `reset --hard`, `clean -fdx -e node_modules`), as for default workspaces. Jobs are reproducible; uncommitted work in the folder is lost.
- **Fetch and fast-forward only**, or refusing a dirty tree or unpushed commits. Keeps local work, but jobs would block after the first one that edits files.

## Decision
- Append migration 6: `repos.workspace_path TEXT` (NULL = `WORKSPACE_ROOT/<id>`) with a partial unique index. Additive only, per ADR-0001. A row never has both `workspace_path` and `source_path`.
- A custom-path project is a normal clone project (URL, branch, token or ssh key) with a **full sync** (Q1). Destructive git commands may run outside `WORKSPACE_ROOT`, but only in the project's own validated folder.
- The path may be any absolute folder except `/`, the service's own folders, `$HOME` or a parent of it, and the credential folders (`~/.claude`, `~/.ssh`, `~/.config`, `CLAUDE_CONFIG_DIR`, including any parent of the last one) (Q3). It must not overlap another project. `EXISTING_SOURCE_ROOTS` is not consulted.
- The folder is guarded before every sync: it must still resolve to the stored path, pass the rules and hold a clone of the repo with no credentials in `origin` (Q4, Q9, Q10).
- The service never deletes the folder with the project, and a change to a different remote is refused unless the folder is ready for the new URL (Q5). `wipe()` stays limited to `WORKSPACE_ROOT`.

## Consequences
- Pointing a project at a hand-made clone discards its uncommitted changes, untracked and ignored files (except `node_modules`) and unpushed commits on the job's branch. The dashboard form must warn about this.
- The deny list is a guard against mistakes, not a sandbox: claude still runs as the service user.
- The existing-folder content check, the job-time guard, the lifecycle rules and the startup re-check are delivered by tasks 002, 003, 004 and 007 of the feature. No release happens before they are merged.
- Existing in-place projects keep working unchanged (Q2).
