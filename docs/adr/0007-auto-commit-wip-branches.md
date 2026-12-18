# 0007. Auto-commit uncommitted work to local cloud-agent/* branches

- **Status:** Accepted (2026-12-18)
- **Date:** 2026-12-18
- **Deciders:** repo owner
- **Related:** [ADR-0005](0005-keep-env-files-on-sync.md), [ADR-0006](0006-long-runs-are-chains-of-resumable-runs.md), [interactive-long-running-jobs](../features/interactive-long-running-jobs.md) (R7, Q2), task 010

## Context
A new run in a clone project runs `git reset --hard origin/<branch>` and `git clean`, which wipes what a previous long job left: uncommitted edits and local commits that were never pushed. Long jobs are chains of runs, so that work must survive until a person has looked at it.

## Options considered
1. **Do nothing**, tell users to make the agent commit and push: no extra code; work is lost whenever the agent forgets or a run is killed.
2. **Commit on the checked-out branch**: moves HEAD and the index, and the next sync still resets it.
3. **Snapshot to a separate local ref `cloud-agent/<chain_id>` with a temporary index**: HEAD, the index and the working tree are never touched; the work survives the reset.
4. **Push the snapshot**: needs write access and a decision about where to push; rejected for now (feature Q2).

## Decision
With `AUTO_COMMIT_WIP=true` (default), for clone projects only, the service writes a commit of the full working tree (parent = HEAD) to the local branch `cloud-agent/<chain_id>` at the end of every run, and right before a new job's sync when the tree differs from the newest commit on the last using job's branch. The tree is built with `GIT_INDEX_FILE=<tmp> git read-tree HEAD`, `git add -A`, `git write-tree`, `git commit-tree`, `git update-ref`, so the real index is not used and no hook runs. `read-tree HEAD` is used on purpose instead of copying `.git/index` (a staged `.env` can never enter the tree), at the cost of hashing every tracked file again. `.env`/`.env.*` files and directories are excluded at any depth; untracked, non-ignored folders such as `node_modules` are included, so `.gitignore` them. The "last using job" is the newest job (by `started_at`) of the repo whose run reached the workspace. Snapshots are never pushed. In-place projects are never touched.

## Consequences
- **Positive:** work left by a killed or failed run is recoverable with `git branch --list 'cloud-agent/*'`; nothing changes for the agent's own branch.
- **Negative / trade-offs:** only `.env` and `.env.*` (any depth) are excluded, the same rule as `git clean` (ADR-0005); ignored files are never snapshotted. Any other untracked, non-ignored secret file the agent writes (for example `credentials.json`, `*.pem`) lands in a local WIP commit and stays in the object store after deletion, though it is never pushed. Repos should `.gitignore` such files. A detached HEAD or an unborn branch is skipped with a warning.
- **Retention:** branches stay until the workspace is wiped; there is no automatic cleanup.
- **Follow-ups:** an opt-in push, or a cleanup of old branches, would need its own ADR.
- The end-of-run snapshot runs also when the service is stopping and has no separate timeout (each git command is bounded by `GIT_TIMEOUT_SECONDS`). On a huge un-ignored tree this can slow a stop; accepted, because the work is then saved without waiting for the next job's pre-sync snapshot.
- If `origin/<branch>` is missing, HEAD is assumed ahead, so local-only commits are saved rather than discarded.
