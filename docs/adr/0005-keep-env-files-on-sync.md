# 0005. Keep env files when syncing a workspace

- **Status:** Accepted
- **Date:** 2026-12-11
- **Deciders:** repo owner
- **Related:** [ADR-0004](0004-custom-workspace-paths.md), [custom-workspace-path](../features/custom-workspace-path.md)

## Context
Every sync ran `git clean -fdx -e node_modules`, which deletes ignored files too. A job in a custom folder removed that folder's `.env` and `.env.test`. Git does not track them, so it cannot restore them, and jobs that need them cannot run.

## Options considered
1. **Keep the full clean** and tell users to use a separate or in-place folder: jobs stay fully reproducible; env files in a synced workspace are lost on every job.
2. **Also exclude `.env` and `.env.*`**: env files survive; they carry over between jobs.

## Decision
Every sync, in default and custom workspaces, runs `git clean -fdx -e node_modules -e .env -e '.env.*'`. This replaces the clean command of ADR-0004; the rest of that ADR is unchanged.

## Consequences
- **Positive:** env files placed in a workspace stay there, at any depth.
- **Negative / trade-offs:** an env file written or changed by a job (untracked) is seen by later jobs on the same project, whatever their branch. Env files tracked by git are still reset.
- **Follow-ups:** files already deleted must be recreated by hand.
