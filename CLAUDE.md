# CLAUDE.md

> **Template setup — read this first, Claude.**
> This file was created from a project template. Any field marked `TBD` has not been filled in yet.
> At the start of a session, if any `TBD` fields remain in the sections below, **ask the user to fill them in before doing other work** (use the AskUserQuestion tool, grouping related fields, max 4 questions per call). Suggest sensible defaults based on the codebase where possible.
> Write the answers into this file, replacing `TBD`. Once nothing is `TBD`, delete this setup block.
> If the user wants to skip a field, write `N/A` so you don't ask again.

---

## 1. Project overview

- **Project name:** TBD
- **Purpose:** TBD <!-- What problem does this project solve? 1–3 sentences. -->
- **Target users:** TBD <!-- e.g. internal ops team, B2B customers, public consumers -->
- **Key features / scope:** TBD
- **Out of scope:** TBD

## 2. Tech stack

- **Frontend:** TBD <!-- e.g. Next.js 15 + React + Tailwind + shadcn/ui, or N/A -->
- **Backend:** TBD <!-- e.g. NestJS, FastAPI, Go + Gin, or N/A -->
- **Database / storage:** TBD <!-- e.g. PostgreSQL + Prisma, Redis -->
- **Language & version:** TBD <!-- e.g. TypeScript 5 / Node 22, Python 3.12 -->
- **Package manager:** TBD <!-- npm / pnpm / yarn / bun / uv / poetry -->
- **Hosting / infra:** TBD <!-- e.g. Vercel, AWS ECS, Docker Compose -->
- **External services / APIs:** TBD

## 3. Commands

| Task | Command |
|---|---|
| Install deps | TBD |
| Run dev server | TBD |
| Unit tests | TBD |
| Single test file | TBD |
| E2E tests | TBD |
| Lint | TBD |
| Type-check | TBD |
| Format | TBD |
| Build | TBD |
| DB migrate | TBD |

## 4. Testing

- **Unit test framework:** TBD <!-- e.g. Vitest + Testing Library, Jest, pytest -->
- **Unit test location / naming:** TBD <!-- e.g. colocated `*.test.ts`, or `tests/` -->
- **Coverage target:** TBD <!-- e.g. 80% lines for new code, or N/A -->
- **E2E test suite needed:** TBD <!-- yes / no -->
- **E2E framework:** TBD <!-- e.g. Playwright, Cypress; N/A if no E2E -->
- **E2E scope:** TBD <!-- e.g. critical user flows only: login, checkout -->

Rules:
- Every ticket ships with unit tests covering its acceptance criteria.
- If E2E is enabled, user-facing flow changes must add or update E2E tests.
- Never skip, weaken, or delete a test just to make it pass.

## 5. Git workflow

- **Base branch:** TBD <!-- usually `main` or `develop`; PRs target this branch -->
- **Branch naming:** TBD <!-- e.g. `feature/<ticket-id>-short-desc`, `fix/<ticket-id>-...` -->
- **Commit convention:** TBD <!-- e.g. Conventional Commits: `feat(scope): ...` -->
- **PR rules:** TBD <!-- e.g. 1 approval required, CI must pass -->
- **Merge method:** TBD <!-- squash / merge / rebase; delete branch after merge? -->

## 6. Tickets

- **Ticket system:** TBD <!-- GitHub Issues / Jira / Linear / pasted text -->
- **Ticket ID format:** TBD <!-- e.g. `PROJ-123`, `#45` -->
- **Definition of done:** TBD <!-- e.g. acceptance criteria met, tests pass, reviewed, docs updated -->

## 7. Code conventions

- **Folder structure:** TBD <!-- brief map of the main directories -->
- **Style / lint rules:** TBD <!-- e.g. ESLint + Prettier config in repo -->
- **Naming:** TBD
- **Error handling / logging:** TBD
- **API style:** TBD <!-- REST / GraphQL / tRPC; versioning; response format -->

## 8. UI / design

- **Design system / component library:** TBD <!-- e.g. shadcn/ui, MUI, custom, or N/A -->
- **Visual style:** TBD <!-- e.g. minimal, glassmorphism, brand guidelines link -->
- **Accessibility target:** TBD <!-- e.g. WCAG 2.1 AA -->
- **Supported devices / browsers:** TBD

## 9. Environments & secrets

- **Environments:** TBD <!-- e.g. local, staging, production -->
- **Env file:** TBD <!-- e.g. copy `.env.example` to `.env.local` -->
- Never commit secrets or `.env` files.

---

## Documentation

All docs live under `docs/`: `adr/`, `architecture/`, `diagram/`, `features/` (feature specs + `progress.md`), `tasks/{feature-name}/`.
**Always use the `docs-placement` skill** when creating, moving, or updating docs, or when a feature or task status changes.

---

## Agent workflow

This project ships five subagents in `.claude/agents/`:

1. **`business-analyst`** (Opus): analyzes a raw requirement, finds gaps and open questions, and breaks it into features and small tasks with acceptance criteria. It writes them to `docs/features/`, `docs/tasks/`, and `progress.md`. It does not write code.
2. **`business-analyst-reviewer`** (Opus): reviews the requirement analysis, feature specs, tasks, and `progress.md` for gaps, testability, sizing, and traceability, and returns prioritized comments. It does not edit files.
3. **`developer`**: implements one task end to end (backend + frontend), writes unit tests, and runs the checks in §3. E2E tests belong to `tester`.
4. **`tester`** (Haiku): writes or updates the E2E suite for a task, runs it in a real browser, and reports which tests passed or failed. It edits test files only.
5. **`reviewer`** (Opus): reviews the changes against the task's acceptance criteria and returns prioritized comments. It does not edit code.

Typical flow:
1. **New requirement:** run **`/requirement-breakdown <requirement>`** (workflow in `.claude/workflows/requirement-breakdown.js`). It creates a `docs/` branch with `github-flow start`, loops `business-analyst` → `business-analyst-reviewer` 5 times (each round the analyst addresses the 🔴 Must fix and 🟡 Should fix comments), runs a final analyst pass and a `docs-placement` structure check, then commits, opens a PR, and merges it with `github-flow finish`. The user answers the open questions, then the docs are updated.
2. **Implement a task:** pick the next `Todo` task from `docs/features/progress.md` and run **`/implement-ticket <task file>`** (workflow in `.claude/workflows/implement-ticket.js`). It runs these steps:
   1. **`github-flow start`**: sync the base branch (§5), create the task branch, and set the task `In progress`.
   2. **Implement and review, up to 3 rounds:** `developer` implements, `reviewer` comments, and `developer` fixes the 🔴 Must fix and 🟡 Should fix comments.
   3. **E2E, up to 3 cycles:** `tester` writes or updates the E2E suite from the task's `## E2E scenarios` and runs it in a real browser (if E2E is enabled in §4). Each case is reported as passed or failed, with evidence. Failures go back to step 2.
   4. **Completion checklist:** every feature and task has a `## Completion checklist`, and a ticket is `Done` only when every item is ticked. Each item has an owner (`[developer]`, `[tester]`, `[reviewer]`). The developer ticks its own items after verifying them, plus the `[reviewer]` items once a review is clean. The tester ticks the `[tester]` items when every E2E case passes. Whoever ticks the last item sets `Done`. `docs-placement` then syncs the feature and `progress.md`.
   5. **`github-flow finish`**: gate on a fully ticked checklist, tests, and CI, then commit, PR to the base branch, and merge. If any checklist item is unticked, E2E still fails, a 🔴 comment is unresolved, or a check fails, the workflow stops before the PR and leaves the branch for follow-up.
