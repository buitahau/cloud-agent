# 004. Overview banner for projects that need an answer

- **Feature:** [project-status-digest](../../features/project-status-digest.md)
- **Status:** Done
- **Assignee:** developer
- **Depends on:** 002; [agent-resume-needs-input](../../features/agent-resume-needs-input.md) 005 (for E2E-1 only)
- **Branch / PR:** `feat/overview-stuck-banner` (PR not opened yet)

## Description
Use the digest on the Overview page: a banner listing projects waiting for an answer, and running/silent times on repo cards.

## Acceptance criteria
- [x] AC1: When at least one project has an open request, the Overview shows a warning banner "N project(s) need your answer" listing `project — #code — question (first 80 chars)`, each linking to the stuck job.
- [x] AC2: With no open requests the banner is not rendered.
- [x] AC3: Repo cards of running projects show "running Xm, silent Ym" from the digest; silent ≥ 10 min is highlighted.
- [x] AC4: Data refreshes with the existing 5 s polling; text is rendered as plain text.

## Implementation notes
- `web/src/components/StuckBanner.tsx`, `web/src/pages/OverviewPage.tsx`, `RepoCard.tsx`; `useDigest` query in `api/queries.ts`; types for the digest.
- The 10 min highlight threshold is a UI constant.
- E2E-1 needs real open requests, so it runs once [agent-resume-needs-input](../../features/agent-resume-needs-input.md) task 005 is merged (the request is made with `E2E_NEEDS_INPUT_PROMPT`; see [E2E harness and knobs](../../architecture/in-place-projects-and-orchestrator.md#e2e-harness-and-knobs)); the banner code can be built and type-checked before then, but the task is not `Done` until E2E-1 passes (completion checklist).

## Unit tests
- `npm run test:web` (tsc) for digest types and components; `test/server.test.js` "no `dangerouslySetInnerHTML`" still passes.

## E2E scenarios
- **E2E-1** (AC1): As an admin, I want to open the Overview while a project waits for an answer, so that the banner shows the project and code and the link opens the job.
- **E2E-2** (AC2): As an admin, I want to open the Overview with no open requests, so that no banner is shown.
- **E2E-3** (AC3): As an admin, I want to view the Overview while a job runs, so that its card shows running and silent times.

## Completion checklist
- [x] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria` — AC1–AC4 implemented; `test/overviewDigest.test.js`, tsc · 2026-12-09
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 491/491 passed · `npm test` · 2026-12-09
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — type-check and build passed · `npm run test:web`, `npm run build` · 2026-12-09
- [x] [tester] Every E2E scenario passing in a real browser driven by the tester agent's browser tool against the running service ([existing-source-folder](../../features/existing-source-folder.md) Q7), with evidence recorded in the task — 4/4 passed (E2E-1, E2E-2, E2E-3 and the polling gap test) · `E2E=1 node --test test/e2e-overview-stuck-banner.test.js` · 2026-12-09
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
