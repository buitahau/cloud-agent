---
name: docs-placement
description: Rules for where and how to write project documentation under docs/ — ADRs, architecture docs, diagrams, feature specs, the feature progress tracker, and per-feature task files. Use whenever creating, moving, renaming, or updating any project documentation file (ADR, architecture note, diagram, feature spec, task breakdown, progress/status update), when starting a new feature, or when a task's status changes.
---

# Docs placement

All project documentation lives under `docs/`. Put every document in the right folder, with the right file name, using the matching template. Never create docs at the repo root or in ad-hoc folders (except the root `README.md` and `CLAUDE.md`).

## Hierarchy

```
docs/
├── adr/                         # Architecture Decision Records
│   └── NNNN-kebab-title.md
├── architecture/                # System architecture docs
│   └── kebab-topic.md
├── diagram/                     # Diagrams (source + exports)
│   └── kebab-name.{md,mmd,drawio,puml,svg,png}
├── features/                    # One spec per feature + the progress tracker
│   ├── progress.md              # Status of ALL features and their tasks
│   └── {feature-name}.md
└── tasks/                       # One folder per feature
    └── {feature-name}/
        └── NNN-kebab-task.md
```

## Where does it go?

| You are writing… | Location | Template |
|---|---|---|
| A decision with trade-offs ("we chose X over Y because…") | `docs/adr/NNNN-kebab-title.md` | `templates/adr.md` |
| How the system or a subsystem is structured (components, data flow, integrations, infra, data model) | `docs/architecture/kebab-topic.md` | `templates/architecture.md` |
| A visual: flowchart, sequence, ERD, C4, deployment | `docs/diagram/kebab-name.*` | Mermaid in `.md` preferred |
| What a feature does for users, its requirements and acceptance criteria | `docs/features/{feature-name}.md` | `templates/feature.md` |
| Status of features and tasks | `docs/features/progress.md` (update, never duplicate) | `templates/progress.md` |
| One implementable unit of work within a feature | `docs/tasks/{feature-name}/NNN-kebab-task.md` | `templates/task.md` |

When in doubt:
- *Why* we decided something → **adr**.
- *How* the system is built → **architecture**.
- *What* the user gets → **features**.
- *Steps* to build it → **tasks**.

## Naming rules

- All file and folder names are **kebab-case**, lowercase, ASCII, with no spaces.
- `{feature-name}` is the **same slug everywhere**: `docs/features/{feature-name}.md` ↔ `docs/tasks/{feature-name}/` ↔ its row in `progress.md`. Example: `user-authentication`.
- **ADR numbers:** 4 digits, sequential, never reused. Find the next one with `ls docs/adr | sort | tail -1`. Example: `0007-use-postgresql.md`.
- **Task numbers:** 3 digits, sequential within the feature folder. Example: `docs/tasks/user-authentication/002-login-api.md`.
- **Diagrams:** use the name of the thing shown, e.g. `checkout-sequence.md`, `system-context.mmd`. If you export an image, keep the source next to it with the same base name.

## Workflows

### Extend an existing feature, or create a new one?
Decide this **before** writing anything for a new requirement or change. The default is to extend: add a feature only when no existing one fits.

Read `progress.md` and the existing feature specs, then:
- **Extend** when the requirement changes, fixes, or adds to what **one or two** existing features already cover (same user goal, screens, endpoints, or modules). This applies whatever their status, `Done` included.
- **New** when no existing feature covers it, when it is a separate capability that users would get and release on its own (sharing code or a screen with a feature is not enough), or when it spreads across three or more features.

If the requirement itself says which feature to use, or asks for a new one, follow it.

### Extending an existing feature
1. Don't create a feature file, tasks folder, or Summary row.
2. In `docs/features/{feature-name}.md`, add to the existing sections: user stories, requirements, acceptance criteria, E2E scenarios, and open questions that the change needs. Continue the existing numbering. If the change replaces an earlier behaviour, update that text and say what it replaces.
3. Create the next-numbered task file(s) in `docs/tasks/{feature-name}/`. A small change is **one task**. When two features are affected, put the task in the main one and link the other from its Description; split into one task per feature only if each part can ship on its own.
4. Leave existing task files as they are.
5. **Reopen the feature:** new acceptance criteria and checklist items start unticked. Untick any feature checklist item that is no longer true (for example, "all tasks `Done`") and remove its evidence; keep the other ticks. Set the status to `In progress` if any task has started, otherwise `Todo`.
6. In `progress.md`, add the task row(s) and update the feature's Summary row (status, "Tasks done").

### New feature
1. Choose the slug `{feature-name}`.
2. Create `docs/features/{feature-name}.md` from `templates/feature.md`.
3. Create the folder `docs/tasks/{feature-name}/` and one task file for each unit of work (`001-…`, `002-…`) from `templates/task.md`.
4. Add the feature and its tasks to `docs/features/progress.md`. Create the file from `templates/progress.md` if it doesn't exist yet.
5. If the feature needs an architectural decision, add an ADR and link it from the feature spec.

### Task status change
A ticket (task or feature) is **`Done` if and only if every item in its `## Completion checklist` is ticked** (`- [x]`). The checklist is the definition of done; nothing else makes a ticket `Done`, and an unticked item means it is not `Done`.

Rules for ticking:
- Each item names its **owner** in brackets: `[developer]`, `[tester]`, or `[reviewer]`. Only the owner ticks it, after verifying it in the current run. Because the `reviewer` agent doesn't edit files, the `developer` ticks `[reviewer]` items, and only once the latest review has no unresolved 🔴 Must fix or 🟡 Should fix comments.
- **Never tick an item that wasn't verified.** Verified means: the code exists, the command was run in this session and passed, or the test was seen to pass.
- When you tick an item, append a short evidence note: ``- [x] [tester] E2E scenarios … — 5/5 passed · `npx playwright test e2e/login.spec.ts` · 2026-11-28``.
- If a ticked item stops being true (a test now fails, review reopened), untick it, remove its evidence, and move the status back from `Done`.
- **Whoever ticks the last unticked item sets `Status: Done`.** Otherwise, use `In progress` while work is ongoing, `In review` once implementation is complete but other items are still open, and `Blocked` with a note when something can't proceed.

Update **both**:
- the `Status` field in the task file
- the task's row in `docs/features/progress.md`

Then recompute the feature: tick each item in the feature's `## Completion checklist` that is now verifiably true (for example, "all tasks `Done`" once every task is `Done`). The feature is `Done` only when its own checklist is fully ticked. It is `In progress` when any task has started, and `Todo` otherwise. Update the Summary row in `progress.md`, including "Tasks done".

Statuses: `Todo` · `In progress` · `In review` · `Done` · `Blocked`

### New decision
Create the next-numbered ADR. Never edit an `Accepted` ADR's decision. Instead, write a new ADR and mark the old one `Superseded by NNNN`.

### Renaming a feature
Rename the feature file, the tasks folder, and the `progress.md` entries together, then fix the links.

## Required structure (features and tasks)

Feature specs and task files **must** contain every item below, with these exact headings, in this order. Never remove, rename, or reorder a section. If a section doesn't apply, keep the heading and write `N/A — {reason}`. Never leave a section empty or with template placeholders (`{…}`, `…`).

### Feature spec — `docs/features/{feature-name}.md`
- `# {Feature title}`
- Metadata bullets: **Slug**, **Status**, **Ticket**, **Tasks**, **Related ADRs / architecture**
- `## Summary`: what it does and why, 2–3 sentences
- `## User stories`: "As a {user}, I want {goal} so that {benefit}."
- `## Requirements` with `### Functional` and `### Non-functional`
- `## Acceptance criteria`: checkbox list, each specific and testable (Given/When/Then where it helps)
- `## E2E scenarios`: one bullet per user flow, `**E2E-n** (ACx): As a {user/admin/role}, I want to {action}, so that {expected visible result}.` Cover the happy path plus key error, edge, and permission flows, and map each to the ACs it covers. `N/A — {reason}` only if `CLAUDE.md` §4 disables E2E or there is no user-facing flow.
- `## Out of scope`
- `## UI / UX notes`: `N/A` if backend-only
- `## API / data changes`: `N/A` if none
- `## Open questions`: each with a recommended default; mark adopted defaults `Assumption:`
- `## Completion checklist`: **required, never `N/A`.** The checkbox list that defines `Done` for the feature (see Task status change). Each item is verifiable and starts with its owner tag, e.g. ``- [ ] [developer] All tasks in … are `Done` ``. It must cover: all tasks `Done`, every AC met, all E2E scenarios pass (or N/A), open questions resolved, and docs up to date. Add feature-specific items where needed. All items start unticked.

### Task — `docs/tasks/{feature-name}/NNN-kebab-task.md`
- `# NNN. {Task title}`
- Metadata bullets: **Feature** (relative link), **Status**, **Assignee**, **Depends on**, **Branch / PR**
- `## Description`: small enough for one PR
- `## Acceptance criteria`: checkbox list, each testable
- `## Implementation notes`: modules likely touched, approach, edge cases
- `## Unit tests`: what to cover, mapped to ACs
- `## E2E scenarios`: one bullet per user flow, `**E2E-n** (ACx): As a {user/admin/role}, I want to {action}, so that {expected visible result}.` Cover the happy path plus key error, edge, and permission flows, and map each to the ACs it covers. `N/A — {reason}` only if `CLAUDE.md` §4 disables E2E or there is no user-facing flow.
- `## Completion checklist`: **required, never `N/A`.** The checkbox list that defines `Done` for the task (see Task status change). Each item is verifiable and starts with its owner tag. It must cover at least: `[developer]` every AC implemented and ticked; `[developer]` unit tests written for every AC and passing; `[developer]` lint, type-check, and build pass; `[tester]` every E2E scenario automated and passing in a real browser (or N/A, with the reason); `[reviewer]` reviewed, with no unresolved 🔴/🟡 comments. Add task-specific items where needed (for example, a migration applied, a feature flag added, docs or ADR updated), each with an owner. All items start unticked.

The templates in `templates/` show this structure; this section is the rule.

## Cross-linking

Use relative links:
- Task → its feature: `[Feature](../../features/{feature-name}.md)`
- Feature → its tasks folder: `[Tasks](../tasks/{feature-name}/)`
- Feature → ADRs: `[ADR-0007](../adr/0007-use-postgresql.md)`
- Embed or link diagrams from architecture and feature docs, e.g. `../diagram/checkout-sequence.md`

## Checklist before finishing
- [ ] The file is in the correct folder, with a kebab-case name and the correct number prefix.
- [ ] It follows the template. Feature and task files have every section from "Required structure", none empty or placeholder.
- [ ] Every feature and task has a `## Completion checklist` whose items have an owner tag. `Status: Done` only if every item is ticked, and every ticked item has evidence.
- [ ] `progress.md` is updated if a feature or task was added or changed status.
- [ ] Relative links resolve.
