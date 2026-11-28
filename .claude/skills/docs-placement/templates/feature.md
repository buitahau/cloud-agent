# {Feature title}

- **Slug:** `{feature-name}`
- **Status:** Todo | In progress | In review | Done | Blocked
- **Ticket:** {link or ID}
- **Tasks:** [docs/tasks/{feature-name}/](../tasks/{feature-name}/)
- **Related ADRs / architecture:** {links}

## Summary
{What the feature does and why it matters. 2–3 sentences.}

## User stories
- As a {user}, I want {goal} so that {benefit}.

## Requirements
### Functional
- …
### Non-functional
- {performance, security, accessibility, …}

## Acceptance criteria
- [ ] …
- [ ] …

## E2E scenarios
{One line per user flow, written from the user's side. Each covers one or more ACs. N/A — {reason} if E2E is disabled in CLAUDE.md §4 or there is no user-facing flow.}
- **E2E-1** (AC1): As a {user/admin}, I want to {action}, so that {expected visible result}.
- **E2E-2** (AC2): As a {user/admin}, I want to {action with invalid/edge input}, so that {expected error or state}.

## Out of scope
- …

## UI / UX notes
{Screens, states, links to designs or `../diagram/`. N/A if backend-only.}

## API / data changes
{Endpoints, schema changes, migrations. N/A if none.}

## Open questions
- …

## Completion checklist
<!-- Definition of done: the feature is `Done` only when EVERY item below is ticked, each with evidence. Add feature-specific items with an owner. -->
- [ ] [developer] All tasks in [docs/tasks/{feature-name}/](../tasks/{feature-name}/) are `Done`
- [ ] [developer] Every acceptance criterion is met and ticked
- [ ] [tester] All E2E scenarios pass in a real browser (or N/A — {reason})
- [ ] [developer] Open questions resolved; adopted defaults recorded as `Assumption:`
- [ ] [developer] `progress.md`, related ADRs, and architecture docs are up to date
