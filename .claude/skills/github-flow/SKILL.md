---
name: github-flow
description: Git/GitHub workflow for implementing a ticket or task. START (before implementing): sync the base branch defined in CLAUDE.md and create a new feature branch. FINISH (after implementation is done and reviewed): commit, push, open a PR to the base branch, wait for CI, and merge. Use whenever starting work on a ticket or task, or when implementation is finished and it needs to be committed, PR'd, and merged. Invoke as `/github-flow start <task>` or `/github-flow finish`.
argument-hint: start <ticket/task> | finish
---

# GitHub flow

There are two phases: **START**, before writing any code, and **FINISH**, after the implementation passes its tests and review.
Use `git` for local operations and the `gh` CLI for GitHub.

## 0. Read the settings (both phases)

Read `CLAUDE.md` §5 (Git workflow) and §6 (Tickets):

| Setting | Use | Fallback if `TBD`/missing |
|---|---|---|
| Base branch | branch to start from and PR into | Ask the user. Don't guess between `main` and `develop`. |
| Branch naming | name of the new branch | `feature/<ticket-id>-<short-desc>` or `fix/<ticket-id>-<short-desc>` |
| Commit convention | commit message format | Conventional Commits: `type(scope): summary` |
| PR rules / merge method | how to merge | squash merge, delete the branch after merging |
| Ticket ID format | branch name, commit, PR title | omit the ID if there isn't one |

Preflight checks:
- `git rev-parse --is-inside-work-tree`: must be inside a git repo.
- `gh auth status`: must be logged in. If not, tell the user to run `! gh auth login` and stop.
- `git remote get-url origin`: there must be a remote. If not, stop and tell the user.

---

## START: before implementing

1. **Check the working tree is clean:** `git status --porcelain`.
   - If there are uncommitted changes, **stop and ask the user** whether to commit, stash, or leave them. Never discard them.
2. **Sync the base branch:**
   ```bash
   git fetch origin
   git switch <base>
   git pull --ff-only origin <base>
   ```
   If `--ff-only` fails because the local base branch has diverged, stop and report it. Don't reset or force anything.
3. **Create the branch** from the naming convention. Use a kebab-case slug, keep it under about 50 characters, and include the ticket ID:
   ```bash
   git switch -c <type>/<ticket-id>-<short-desc>
   ```
   - The type comes from the work: `feature` for new behavior, `fix` for a bug, `chore`, `docs`, or `refactor`.
   - If the branch already exists locally or on the remote, ask whether to reuse it (`git switch <branch>`) or choose a new name.
4. If the work maps to a task in `docs/tasks/`, set its status to `In progress` using the `docs-placement` skill.
5. Report the base branch, the new branch, and the commit it starts from (`git rev-parse --short HEAD`).

---

## FINISH: after implementing

### 1. Gate: don't ship broken work
- Run the test, lint, type-check, and build commands from `CLAUDE.md` §3 (and E2E if §4 enables it). **If anything fails, stop.** Report the failure and don't commit.
- If the `reviewer` agent was used, every 🔴 Must fix comment must be resolved.
- The task's `## Completion checklist` must be fully ticked (see step 2). An unticked item means the task isn't done, so don't ship it.
- Confirm you are on the feature branch, not the base branch: `git branch --show-current`.

### 2. Commit
- Review what will be committed with `git status` and `git diff`.
- Stage files **by name** (`git add <paths>`), not `git add -A` blindly.
- **Never commit secrets:** no `.env*`, credentials, keys, `.claude/settings.local.json`, or large build artifacts. If you see any, leave them unstaged and warn the user.
- **Completion checklist gate:** if the work maps to a task file, open its `## Completion checklist` (the definition of done, see `docs-placement`). Every item must be ticked with evidence, and the status must be `Done`, as set by the developer or tester who ticked the last item. **If any item is unticked, stop and report which ones.** Don't tick items yourself to get past this gate. Include the checklist and status changes in the commit; this flow merges the PR, so they land on the base branch together with the code. If the merge ends up blocked (step 5), push one more commit setting the status back to `In review`.
- Write the commit message using the convention. Pass it through a heredoc:
  ```bash
  git commit -F - <<'EOF'
  feat(auth): add login endpoint (PROJ-12)

  - What changed and why, in 1-3 bullets
  EOF
  ```
- Split the work into several logical commits only if the changes really are separate. Otherwise use one commit.

### 3. Push and open the PR
```bash
git push -u origin <branch>
gh pr create --base <base> --head <branch> --title "<commit-style title>" --body-file - <<'EOF'
## Summary
<what and why, 1-3 bullets>

## Ticket
<ticket link/ID> · Task: docs/tasks/<feature>/<NNN-task>.md

## Changes
- Backend: …
- Frontend: …
- Tests: …

## Acceptance criteria
- [x] …

## Test results
<command> → <N passed, 0 failed>
EOF
```
- If a PR already exists for this branch (`gh pr view` succeeds), push to update it instead of creating another one.
- In the PR body, put `@` mentions only for real GitHub usernames.

### 4. Wait for CI
```bash
gh pr checks <pr> --watch --fail-fast
```
- On older `gh` versions without `--watch`/`--fail-fast`, run `gh pr checks <pr>` repeatedly (using the Monitor tool or an until-loop) until no check is pending.
- If there are no checks configured, continue.
- If a check fails, read the logs (`gh run view <run-id> --log-failed`), fix the problem on the branch, commit, push, and watch again. If the failure isn't caused by this change, or you can't fix it, stop and report. **Don't merge.**

### 5. Merge
Merging into the base branch affects shared history. Before merging, confirm that:
- CI is green (or there is no CI)
- the PR is mergeable (`gh pr view <pr> --json mergeable,mergeStateStatus,reviewDecision`)
- the user asked for this flow to merge (invoking `finish` counts as asking)

```bash
gh pr merge <pr> --squash --delete-branch   # or --merge / --rebase per CLAUDE.md PR rules
```
- If merging is blocked (required approvals, branch protection, conflicts), **stop and report** with the PR URL. Never use `--admin` to bypass protection.
- If there are merge conflicts: `git fetch origin && git merge origin/<base>` on the feature branch, resolve them, re-run the tests, push, and wait for CI again. If the resolution isn't obvious, ask the user.

### 6. Clean up and sync
```bash
git switch <base>
git pull --ff-only origin <base>
git branch -d <branch> 2>/dev/null || true
```

### 7. Report
Report the PR URL, the merge commit SHA, the CI result, and the final task status.

---

## Never
- Force push (`--force`) to the base branch, or `git reset --hard` / `git clean -f` / `git checkout -- .` on the user's work.
- Commit directly on the base branch.
- Skip hooks (`--no-verify`) or bypass branch protection (`--admin`).
- Merge with failing CI, unresolved 🔴 review comments, or an unticked completion checklist item.
- Amend or rewrite commits that have already been pushed, unless the user asks.
