# 010. Save uncommitted work to a local `cloud-agent/<chain>` branch

- **Feature:** [interactive-long-running-jobs](../../features/interactive-long-running-jobs.md)
- **Status:** Done
- **Assignee:**
- **Depends on:** 008
- **Branch / PR:** `feat/auto-commit-wip`

## Description
A new run in a clone project runs `git reset --hard origin/<branch>` and `git clean`, which wipes what a previous long job left (uncommitted edits, and local commits that were never pushed). With `AUTO_COMMIT_WIP=true` (default), the service snapshots the full working tree to the local branch `cloud-agent/<chain_id>` at the end of every run and, if still needed, right before a sync resets the workspace. The snapshot never moves HEAD, the index or the working tree, never includes `.env`/`.env.*`, and is never pushed (feature Q2). In-place projects are never touched (feature Q17). Jobs of clone projects also record `head_after` and `dirty_after`.

## Acceptance criteria
- [x] AC1: Given a clone project whose run ends with uncommitted changes (tracked or untracked, not ignored), then `refs/heads/cloud-agent/<chain_id>` points to a new commit whose tree is the working tree minus `.env` and `.env.*` at any depth, whose parent is HEAD, with message "cloud-agent WIP <job id> (<run_index>)" and author "cloud-agent <cloud-agent@localhost>"; `git status`, HEAD and the index are unchanged afterwards.
- [x] AC2: Given a clean tree whose HEAD has commits not on `origin/<branch>`, then `cloud-agent/<chain_id>` points to HEAD; given a clean tree at `origin/<branch>`, no ref is written.
- [x] AC3: Given a new (non-resume) job about to sync a clone workspace that is dirty or whose HEAD is ahead of `origin/<branch>`, when the working tree (minus the excludes) differs from the tree of the newest commit on `cloud-agent/<chain of the last job that used this workspace>` (that job taken from the job store, also after a restart), then a snapshot is written first, the job log says "saved work of <job> to cloud-agent/<chain>", and only then reset/clean run; when the trees match (the end-of-run snapshot of AC1 already holds it), no new commit is written. This catches runs whose end-of-run snapshot was skipped, failed, or never ran (killed). A snapshot failure is a warning and the sync continues.
- [x] AC4: `AUTO_COMMIT_WIP=false` disables AC1–AC3; in-place projects never get a snapshot; no `git push` is ever run.
- [x] AC5: Clone-project jobs store `git: { head_after, dirty_after }` (short sha, porcelain line count) after the claude step, shown in the job API; the job log names the WIP branch when one was written.

## Implementation notes
- `src/gitSync.js`: `snapshotWip({ ref, message }, log, signal)` using a temporary index so the real index is untouched: `GIT_INDEX_FILE=<tmp> git read-tree HEAD`, `git add -A -- . ':(exclude,glob)**/.env' ':(exclude,glob)**/.env.*'`, `git write-tree`, `git commit-tree <tree> -p HEAD -m <msg>` (author/committer env vars), `git update-ref refs/heads/cloud-agent/<chain> <commit>`; skip when the tree equals HEAD's tree and HEAD is not ahead. Remove the temp index in `finally`. All through `run`, no shell, `buildGitEnv`.
- `src/worker.js`: after the claude step (also for resume runs, also on failure/timeout/cancel), call `snapshotWip` when enabled and not in-place. Before `sync()` of a new job, find the last job that used the workspace: the newest job, by `started_at`, of the repo whose run reached the workspace (has `cwd`, `git` or `claude`; works after a restart because jobs are hydrated from `JOBS_FILE`), compare `git write-tree` (temp index) with `cloud-agent/<chain>^{tree}`, and snapshot only on a difference.
- Secret files: only `.env` and `.env.*` are excluded (same rule as `git clean`, ADR-0005). Any other untracked, non-ignored secret file the agent writes (for example `credentials.json`, `*.pem`) would land in a local WIP commit and stay in the object store after deletion, though never pushed. ADR-0007 and the README record this limit; repos should `.gitignore` such files (ignored files are never snapshotted).
- `src/config.js`: `AUTO_COMMIT_WIP` (boolean, default true).
- Suggested ADR-0007 "Auto-commit uncommitted work to local cloud-agent/* branches" (why a separate ref and temp index, why never pushed, retention: branches stay until the workspace is wiped).
- Edge: detached HEAD or an unborn branch → skip with a warning; a repo with a pre-commit hook is not affected (`commit-tree` runs no hooks).

## Unit tests
- `test/gitSync.test.js` (local bare repo fixtures): dirty tree snapshot, `.env` and `sub/.env.local` excluded, an ignored file not included, HEAD/index/status unchanged (AC1); ahead-only points to HEAD; clean writes nothing (AC2); pre-sync snapshot then reset; end-of-run snapshot already matches the tree, so no new commit is written; last job found from a re-hydrated store (AC3); disabled and in-place no-op (AC4).
- `test/worker.test.js`: `git.head_after`/`dirty_after` recorded, WIP branch logged (AC5); snapshot failure does not fail the job (AC3).

## E2E scenarios
- **E2E-1** (AC1, AC3): As an admin, I want to start a new job after a job left uncommitted changes in a clone project (fake `junk` mode), so that the job log says the work was saved to `cloud-agent/<chain>`, that branch holds the changes, and the new job runs on a clean tree (feature E2E-8).
- **E2E-2** (AC4): As an admin, I want a job in an in-place project to finish with uncommitted changes, so that no `cloud-agent/*` branch is created and the folder is untouched.

## Completion checklist
- [x] [developer] Every acceptance criterion (AC1–AC5) implemented and ticked in `## Acceptance criteria` — AC1–AC5 ticked · 2026-12-18
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — pass · `npm test` 1035/1035 · 2026-12-18 (cycle 1 re-run)
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — pass · `npm run test:web` · `npm run build` pass · 2026-12-18 (round 3)
- [x] [developer] ADR-0007 drafted (`Proposed`) and linked from the feature spec; it records the secret-file limit (only `.env`/`.env.*` excluded, ignored files never included) — `docs/adr/0007-auto-commit-wip-branches.md` · 2026-12-18
- [x] [developer] README: `AUTO_COMMIT_WIP`, how to find and restore a WIP branch, never pushed — README.md "AUTO_COMMIT_WIP" · 2026-12-18
- [x] [tester] Every E2E scenario (E2E-1, E2E-2) automated and passing against the running service (API-level plus a git check of the workspace) — 8/8 passed (E2E-1 and E2E-2 plus gap tests, `test/e2e-auto-commit-wip.test.js`, API-level with fake claude, no browser) · `E2E=1 node --test test/e2e-auto-commit-wip.test.js` · 2026-12-18
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments; confirmed no secret file can enter a WIP commit — approve, 0 🔴 / 0 🟡 · cycle 1
