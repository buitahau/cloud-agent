---
name: requirement-breakdown
description: Analyze a new requirement and break it down into features and tasks under docs/ by running the `requirement-breakdown` workflow — business-analyst ⇄ business-analyst-reviewer loop (5 rounds), docs-placement check, then branch/PR/merge via github-flow. Use when the user hands over a new requirement, idea, epic, PRD, or client request to analyze. Invoke as `/requirement-breakdown <requirement text | file path>`.
argument-hint: <requirement text | file path> [rounds=N]
---

# Requirement breakdown

Run the saved workflow `.claude/workflows/requirement-breakdown.js`. Invoking this skill is the user's opt-in to running it.

## Steps

1. **Get the requirement.** Use the skill arguments (text, file path, or URL). If none were given, ask the user for it. If the user wrote `rounds=N`, pass that number; otherwise the workflow runs 5 rounds.
2. **Preflight** (in the main session, so you can ask the user):
   - `CLAUDE.md` §5 base branch: if `TBD`, ask the user and write the answer into `CLAUDE.md` before starting.
   - `git status --porcelain`: if there are uncommitted changes unrelated to the breakdown, ask the user whether to commit, stash, or leave them.
   - `gh auth status` and `git remote get-url origin` must succeed; otherwise tell the user to fix them (e.g. `! gh auth login`).
3. **Run the workflow:** call the Workflow tool with `name: "requirement-breakdown"` and
   `args: { "requirement": "<text or path>", "rounds": 5 }` (optionally `"slug": "<feature-slug>"`).
4. **When it finishes, report to the user:**
   - branch, PR URL, CI result, merge status (or the stage where it stopped and why)
   - placement: which existing features were extended or whether a new one was created, and why
   - features and task files created or updated
   - review loop table: round → verdict, 🔴 / 🟡 / 🟢 counts
   - comments the analyst declined, with reasons
   - **open questions with recommended defaults** — ask the user to answer them (use AskUserQuestion, max 4 per call), then update the docs with the answers via the `docs-placement` skill on a new `docs/` branch with `github-flow`.

## Flow inside the workflow

```
github-flow start (docs/<slug>-breakdown)
  └─ feature placement: extend one or two existing features, or create a new one
  └─ for round 1..5:
       business-analyst   → writes/updates docs/features, docs/tasks, progress.md
       business-analyst-reviewer → 🔴/🟡/🟢 comments → fed to the next round
  └─ business-analyst final pass (applies round-5 comments)
  └─ docs-placement check (structure, naming, links, progress.md)
  └─ github-flow finish (commit docs/, PR, CI, merge)
```
