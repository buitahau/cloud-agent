---
name: implement-ticket
description: Implement one ticket/task through the full cycle by running the `implement-ticket` workflow — github-flow start, developer ⇄ reviewer loop (3 rounds), tester writes/runs E2E in a real browser, failures go back to the developer (up to 3 cycles), docs-placement updates, then github-flow finish (PR, CI, merge). Use when the user wants a ticket or a `docs/tasks/...` task implemented end to end. Invoke as `/implement-ticket <task file | issue number | ticket text>`.
argument-hint: <task file | issue # | ticket text> [reviewRounds=N] [testCycles=N]
---

# Implement ticket

Run the saved workflow `.claude/workflows/implement-ticket.js`. Invoking this skill is the user's opt-in to running it.

## Steps

1. **Get the ticket.** Use the skill arguments. With no argument, take the next `Todo` task from `docs/features/progress.md` (respecting **Depends on**) and confirm it with the user.
2. **Preflight** (in the main session, so you can ask the user):
   - `CLAUDE.md` §3 (commands), §4 (E2E), §5 (base branch): if any needed field is `TBD`, ask the user and write the answer into `CLAUDE.md` first.
   - `git status --porcelain`: if there are uncommitted changes, ask the user whether to commit, stash, or leave them.
   - `gh auth status` and `git remote get-url origin` must succeed.
3. **Run the workflow:** call the Workflow tool with `name: "implement-ticket"` and
   `args: { "ticket": "<path | #n | text>", "reviewRounds": 3, "testCycles": 3 }`.
4. **When it finishes, report to the user:**
   - branch, PR URL, CI result, merge commit, final task status — or the stage where it stopped and why
   - loop history table: step → review verdict and 🔴/🟡/🟢 counts, or E2E passed/failed
   - completion checklist: final status and any unticked items
   - final E2E table: case id, ACs, status, and **evidence paths** for anything not passing
   - unit/lint/type-check/build results, declined review comments, E2E coverage gaps
   - If it stopped at the gate (checklist not fully ticked, E2E still failing after 3 cycles, unresolved 🔴, failing checks), the branch is left as-is: ask the user whether to run more cycles (re-run with the same ticket; the branch already exists, so tell `github-flow start` to reuse it) or take over manually.

## Flow inside the workflow

```
github-flow start (task → In progress)
└─ cycle 1..3:
     ├─ round 1..3: developer (implement / fix) → reviewer (🔴/🟡/🟢)
     │    (stops early once no 🔴/🟡 remain; otherwise final fix → confirming review)
     ├─ review clean → developer re-runs checks, ticks [developer] + [reviewer] checklist items
     └─ tester: write/update E2E from "## E2E scenarios", run in a real browser
          → passed / failed + evidence; ticks [tester] items only if all pass
          → whoever ticks the last checklist item sets Status: Done
          all passed → exit, failures → next cycle's developer (with still-open review comments)
docs-placement: verify checklist consistency (never ticks), sync feature + progress.md
gate: checklist fully ticked + Status Done, no failing E2E, no unresolved 🔴, checks green
  → github-flow finish (commit, PR, CI, merge)
```
