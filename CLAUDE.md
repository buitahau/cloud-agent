# CLAUDE.md

## 1. Project overview

- **Project name:** cloud-agent-v1
- **Purpose:** PoC HTTP service that takes a prompt, pulls the latest commit of the chosen branch of a configured repo, and runs `claude -p` (headless, on a Claude subscription) inside it, so the repo's own `.claude/` agents, skills and commands apply. Callers poll for the job result.
- **Target users:** Developers / internal tooling that trigger Claude Code runs remotely; admins who manage repos through the dashboard.
- **Key features / scope:** `POST /<repo>/run-agent` + job polling (`GET /<repo>/run-agent/{id}`) and live SSE progress; multiple repos stored in SQLite with AES-256-GCM-encrypted per-repo tokens; job queue with concurrency limits and JSONL job history; admin dashboard (`/admin/`) and admin JSON API to add/edit/disable/delete repos, with audit log; CLI (`src/cli.js`) for `import` and `backup`; Docker image + CI/CD deploy to a VPS.
- **Out of scope:** Sandboxing (claude runs as the same OS user as the service); Anthropic API-key auth (only the machine's subscription login is used); multi-user accounts / RBAC.

## 2. Tech stack

- **Frontend:** React 19 + Ant Design 6 + TanStack Query + React Router, built with Vite + TypeScript, in `web/` (served by Express at `/admin/`)
- **Backend:** Node.js + Express 4 (plain ES modules, `src/`)
- **Database / storage:** SQLite via built-in `node:sqlite` (`DB_FILE`, default `./data/cloud-agent.db`); job history in `JOBS_FILE` (JSONL); repo clones under `WORKSPACE_ROOT/<id>`
- **Language & version:** JavaScript (ESM) on Node ≥ 22.13 for the server; TypeScript on Node ≥ 22.22 for building `web/`; git ≥ 2.31
- **Package manager:** npm
- **Hosting / infra:** Docker + Docker Compose on a VPS; image on GHCR; GitHub Actions `.github/workflows/ci-cd.yml` (tests on PRs, build + deploy on push to `main`); TLS via reverse proxy (e.g. Caddy)
- **External services / APIs:** Claude Code CLI (`claude`) logged in to a Claude subscription; git hosts (GitHub, via https token or ssh key)

## 3. Commands

| Task | Command |
|---|---|
| Install deps | `npm install` (dashboard deps: `npm run build:web` installs `web/` deps) |
| Run dev server | `npm run dev` (server, `node --watch`); `npm run dev:web` (dashboard on http://localhost:5173/admin/) |
| Unit tests | `npm test` (fake claude + local bare git repos; no network) |
| Single test file | `node --test test/<name>.test.js` |
| E2E tests | `npm run test:e2e` (real claude CLI, uses subscription; needs `.env` + a repo in the DB) |
| Lint | N/A |
| Type-check | `npm run test:web` (tsc on `web/`) |
| Format | N/A |
| Build | `npm run build` (= `npm run build:web` → `web/dist`); Docker: `docker compose build` |
| DB migrate | N/A (migrations run automatically at startup, `src/db/migrations.js`) |

## 4. Testing

- **Unit test framework:** Node built-in test runner (`node --test`); fake claude in `test-support/fake-claude.js`, git fixtures in `test-support/gitFixture.js`
- **Unit test location / naming:** `test/<module>.test.js`
- **Coverage target:** N/A
- **E2E test suite needed:** yes
- **E2E framework:** Node test runner against the real service + real claude CLI (`test/e2e.test.js`, gated by `E2E=1`)
- **E2E scope:** Acceptance scenarios T1–T8 from the spec (`docs/PROJECT_OVERVIEW.md`) against a real repo (knobs: `E2E_REPO`, `E2E_BRANCHES`, `E2E_T8_PROMPT`, …; see README "Tests")

Rules:
- Every ticket ships with unit tests covering its acceptance criteria.
- If E2E is enabled, user-facing flow changes must add or update E2E tests.
- Never skip, weaken, or delete a test just to make it pass.

## 5. Git workflow

- **Base branch:** `develop` <!-- PRs target this branch -->
- **Branch naming:** `<type>/<short-desc>` with type `feat`, `fix`, `docs`, `chore` (e.g. `feat/dashboard-repo-management`)
- **Commit convention:** Short imperative sentence, capitalized, no prefix (e.g. "Add repo management to the admin dashboard")
- **PR rules:** CI (`npm test`) must pass
- **Merge method:** Merge commit; delete branch after merge
- **Release:** merge `develop` → `main`; every push to `main` builds the image and deploys to the VPS

## 6. Tickets

- **Ticket system:** Task files under `docs/tasks/` tracked in `docs/features/progress.md` (or pasted text)
- **Ticket ID format:** N/A (tasks are referenced by their file path under `docs/tasks/<feature>/`)
- **Definition of done:** Acceptance criteria met, completion checklist fully ticked, unit (and E2E where relevant) tests pass, reviewed, CI green, README/docs updated

## 7. Code conventions

- **Folder structure:** `src/` server (`index.js` entry, `server.js` routes, `admin.js` admin API, `worker.js`/`jobStore.js` jobs, `gitSync.js`, `claudeRunner.js`, `repoStore.js`/`repoRegistry.js`, `secrets.js`, `cli.js`, `db/`, `lib/`); `web/` dashboard (`src/pages`, `components`, `api`, `hooks`, `layout`); `test/` tests; `test-support/` fixtures; `docs/` design docs and plans
- **Style / lint rules:** No linter/formatter configured; follow existing style (ESM, 2-space indent)
- **Naming:** camelCase file and function names in `src/`; repo ids `a-z0-9-`, 1–40 chars
- **Error handling / logging:** Fail fast at startup with one error listing every problem; never log or echo secrets (tokens shown only as `…<last 4>`); strip service secrets from claude/git env; `[audit]` log lines for repo changes
- **API style:** REST/JSON. Job routes `/<repo>/run-agent…` with `x-api-key`; admin API under `/admin/api/` with Basic auth, `X-Admin-Request: 1` on writes; errors as `{"error": "..."}` (+ `problems: [...]` for validation)

## 8. UI / design

- **Design system / component library:** Ant Design 6
- **Visual style:** Clean admin dashboard (Ant Design defaults)
- **Accessibility target:** N/A (internal admin tool)
- **Supported devices / browsers:** Desktop, modern evergreen browsers

## 9. Environments & secrets

- **Environments:** local, production (VPS via Docker Compose; GitHub environment `production`)
- **Env file:** copy `.env.example` to `.env`; set `MASTER_KEY` (`openssl rand -base64 32`), `API_KEY`, `ADMIN_PASSWORD`. Never set `REPOS_FILE`, `GIT_TOKEN` or `GIT_TOKEN_*` (startup refuses). Run as a non-root user logged in to claude (`claude auth status`).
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
1. **New requirement:** run **`/requirement-breakdown <requirement>`** (workflow in `.claude/workflows/requirement-breakdown.js`). It creates a `docs/` branch with `github-flow start`, decides whether the requirement extends one or two existing features (adding tasks there) or needs a new one, loops `business-analyst` → `business-analyst-reviewer` 5 times (each round the analyst addresses the 🔴 Must fix and 🟡 Should fix comments), runs a final analyst pass and a `docs-placement` structure check, then commits, opens a PR, and merges it with `github-flow finish`. The user answers the open questions, then the docs are updated.
2. **Implement a task:** pick the next `Todo` task from `docs/features/progress.md` and run **`/implement-ticket <task file>`** (workflow in `.claude/workflows/implement-ticket.js`). It runs these steps:
   1. **`github-flow start`**: sync the base branch (§5), create the task branch, and set the task `In progress`.
   2. **Implement and review, up to 3 rounds:** `developer` implements, `reviewer` comments, and `developer` fixes the 🔴 Must fix and 🟡 Should fix comments.
   3. **E2E, up to 3 cycles:** `tester` writes or updates the E2E suite from the task's `## E2E scenarios` and runs it in a real browser (if E2E is enabled in §4). Each case is reported as passed or failed, with evidence. Failures go back to step 2.
   4. **Completion checklist:** every feature and task has a `## Completion checklist`, and a ticket is `Done` only when every item is ticked. Each item has an owner (`[developer]`, `[tester]`, `[reviewer]`). The developer ticks its own items after verifying them, plus the `[reviewer]` items once a review is clean. The tester ticks the `[tester]` items when every E2E case passes. Whoever ticks the last item sets `Done`. `docs-placement` then syncs the feature and `progress.md`.
   5. **`github-flow finish`**: gate on a fully ticked checklist, tests, and CI, then commit, PR to the base branch, and merge. If any checklist item is unticked, E2E still fails, a 🔴 comment is unresolved, or a check fails, the workflow stops before the PR and leaves the branch for follow-up.
