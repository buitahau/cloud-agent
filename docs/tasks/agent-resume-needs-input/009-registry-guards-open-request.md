# 009. Block repo edits and deletes while a request is open

- **Feature:** [agent-resume-needs-input](../../features/agent-resume-needs-input.md)
- **Status:** Done
- **Assignee:** developer
- **Depends on:** 005; [existing-source-folder](../../features/existing-source-folder.md) task 006
- **Branch / PR:** `feat/registry-open-request-guard`

## Description
`repoRegistry.update()` and `remove()` only check queued/running jobs today; a paused project waiting for input would be wiped by a remote change or a delete. Add the open-request check.

## Acceptance criteria
- [x] AC1: `PATCH /admin/api/repos/:id` that changes the URL (clone) or `sourcePath` (in-place) returns 409 "project waits for an answer to #12; abandon it first" while any open request exists (blocking or advisory; an edit or delete would destroy the session's tree either way).
- [x] AC2: `DELETE /admin/api/repos/:id` returns 409 with the same message while an open request exists.
- [x] AC3: Changes that do not touch the workspace (enable/disable, branch default, token) are still allowed while a request is open.
- [x] AC4: After the request is abandoned or answered, the same PATCH/DELETE succeeds.

## Implementation notes
- `src/repoRegistry.js` gets a `hasOpenRequest(id)` dependency (from `requestStore`), checked synchronously next to `activity(id)` so there is no race with the worker. Uses `requestStore.openAny(repoId)` from task 005.

## Unit tests
- `test/repoRegistry.test.js`: URL change, path change and delete 409 with an open request (AC1, AC2); enable/disable and token allowed (AC3); success after abandon (AC4).

## E2E scenarios
- **E2E-1** (AC2, AC4): As an admin, I want to delete a project that waits for an answer, so that I get a 409 telling me to abandon request #N first, and after abandoning it the delete succeeds.

## Completion checklist
- [x] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria` — AC1-AC4 implemented in `src/repoRegistry.js` and wired in `src/index.js` · `npm test` · 2026-12-08
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 438/438 passed · `npm test` · 2026-12-08
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — type-check and build passed · `npm run test:web`, `npm run build` · 2026-12-08
- [x] [tester] Every E2E scenario automated in `test/e2e.test.js` and passing against the real service (`npm run test:e2e`) — 4/4 passed (E2E-1 plus AC1, AC3, AC4 gap tests; `test/e2e.test.js` 009 block only, full suite not run) · `E2E=1 node --test --test-name-pattern="009" test/e2e.test.js` · 2026-12-08
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
