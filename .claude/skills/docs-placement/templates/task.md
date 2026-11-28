# NNN. {Task title}

- **Feature:** [{feature-name}](../../features/{feature-name}.md)
- **Status:** Todo | In progress | In review | Done | Blocked
- **Assignee:** {name}
- **Depends on:** {other task numbers, or none}
- **Branch / PR:** {link}

## Description
{What to build in this task. Keep it small enough for one PR.}

## Acceptance criteria
- [ ] …

## Implementation notes
{Files/modules likely touched, approach, edge cases.}

## Unit tests
- {what to cover, mapped to ACs}

## E2E scenarios
{One line per user flow, written from the user's side. Each covers one or more ACs. N/A — {reason} if E2E is disabled in CLAUDE.md §4 or there is no user-facing flow.}
- **E2E-1** (AC1): As a {user/admin}, I want to {action}, so that {expected visible result}.
- **E2E-2** (AC2): As a {user/admin}, I want to {action with invalid/edge input}, so that {expected error or state}.

## Completion checklist
<!-- Definition of done: the task is `Done` only when EVERY item below is ticked. Only the [owner] ticks an item, after verifying it, and appends evidence (`— result · command · date`). Whoever ticks the last item sets Status: Done. Add task-specific items with an owner. -->
- [ ] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria`
- [ ] [developer] Unit tests written for every AC and passing
- [ ] [developer] Lint, type-check, and build pass
- [ ] [tester] Every E2E scenario automated and passing in a real browser (or N/A — {reason})
- [ ] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments
