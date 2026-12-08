# 011. Repo page "Run" modal

- **Feature:** [agent-resume-needs-input](../../features/agent-resume-needs-input.md)
- **Status:** Done
- **Assignee:** developer
- **Depends on:** 006
- **Branch / PR:** `feat/repo-page-run-modal` (PR not opened yet)

## Description
Add a "Run" button to the dashboard repo page that opens a modal to submit a prompt through the admin run endpoint of task 006, warns when the project waits for an answer, and offers a "Force (abandon #N)" checkbox. Frontend only; the endpoint, the guard and the audit already exist from task 006.

## Acceptance criteria
- [x] AC1: `RepoPage` shows a "Run" button for an enabled project; it is disabled (with a tooltip "Project is disabled") for a disabled project.
- [x] AC2: The button opens a modal with a prompt textarea (required, ≤ 8 kB, counter shown) and a submit button; an empty or too-long prompt cannot be submitted.
- [x] AC3: When the project has an open blocking request #N (from `GET /admin/api/requests?state=open&repoId=`), the modal shows "Project waits for an answer to #N" and a "Force (abandon #N)" checkbox; submitting without the checkbox shows the 409 error text from the server and keeps the modal open with the prompt intact. For an advisory request (`blocking: false`), the modal shows "Project has an open request #N (advisory); it will be abandoned when this run starts" with no Force checkbox, and submitting succeeds without `force`.
- [x] AC4: With "Force" ticked, the request sends `force: true`; on 202 the modal closes and the app navigates to the new job page.
- [x] AC5: Any other error (400, 404, 5xx) is shown in the modal as the server's `error` text; the prompt is not lost.

## Implementation notes
- `web/src/api/queries.ts`: `useRunRepo(id)` mutation (`POST /admin/api/repos/:id/run` with `X-Admin-Request: 1`, via the existing fetch helper) and `useOpenRequests(repoId)`; invalidate the jobs and requests queries on success.
- `web/src/api/types.ts`: `RunRepoRequest {prompt, force?}`, `RunRepoResponse {job_id}`, `InputRequest` (shared with task 010; add it here if 010 is not merged yet).
- `web/src/pages/RepoPage.tsx`: Ant Design `Button` + `Modal` + `Form` (`Input.TextArea` with `showCount`, `maxLength` in bytes checked on submit) + `Checkbox`; navigate with React Router `useNavigate` to `/jobs/:id` (match the existing job route).
- The 8 kB limit is bytes (UTF-8); count with `new TextEncoder().encode(v).length`.
- No new server code. Use `GET /admin/api/requests?state=open&repoId=` (task 005 AC3). After a 409, also refetch it so the warning and Force checkbox appear even if a request opened after the modal was opened.

## Unit tests
- `npm run test:web` (tsc) covers the new hook, types and modal props (AC1–AC5). The project has no web unit-test runner; behaviour is verified by the E2E scenarios below.
- No new server tests (the endpoint is covered by task 006).
- The advisory case of AC3 (open `failed`/`timeout` request, no Force checkbox, submit succeeds without `force`) is verified manually in review against a request seeded through the store, because the real claude CLI cannot produce a `failed`/`timeout` request reliably in E2E; the server side is covered by task 006 AC2/AC6 unit tests.

## E2E scenarios
- **E2E-1** (AC1, AC2, AC4): As an admin, I want to click "Run" on a repo page and submit a prompt, so that I land on the new job page and the job lists me as actor.
- **E2E-2** (AC3, AC4): As an admin, I want to open the Run modal while the project has an open blocking request (from `E2E_NEEDS_INPUT_PROMPT`), see "Project waits for an answer to #N", tick "Force (abandon #N)" and run, so that the job starts and request #N shows as abandoned.
- **E2E-3** (AC3, AC5): As an admin, I want to submit without ticking Force while a blocking request is open, so that the modal stays open and shows the 409 message with my prompt still filled in.
- **E2E-4** (AC1): As an admin, I want to view the repo page of a disabled project, so that the "Run" button is disabled.

## Completion checklist
- [x] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria` — AC1–AC5 implemented and seen working in headless Chrome against the service with the fake claude · 2026-12-08
- [x] [developer] Unit tests: no web unit-test runner exists, so every AC is covered by `npm run test:web` types plus the E2E scenarios; `npm test` still passes — modal rules also unit tested in `test/runPrompt.test.js`; 448/448 passed · `npm test` · 2026-12-08
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — type-check and build passed · `npm run test:web`, `npm run build` · 2026-12-08
- [x] [tester] Every E2E scenario automated and passing in a real browser (E2E-1 to E2E-4 in `test/e2e-repo-run-modal.test.js`, headless Chrome against the real service and claude CLI; AC3 advisory case stays manual, see the developer item) — 6/6 passed · `E2E=1 node --test test/e2e-repo-run-modal.test.js` · 2026-12-08
- [x] [developer] Advisory case of AC3 checked manually against a seeded `failed`/`timeout` open request (advisory text shown, no Force checkbox, run starts without `force`), with the steps noted in the PR — passed 2026-12-08. Steps (copy into the PR): temp service with `CLAUDE_BIN=test-support/fake-claude.js` and an in-place project; run prompt `[[fake:error]]` so the service stores an open `failed` request #1; open the repo page, click Run: advisory text shown, no Force checkbox; submit a prompt: navigated to the new job page and #1 is `abandoned`
- [x] [developer] README dashboard section mentions the "Run" button and the Force option — "Run" and Force described under "Admin dashboard" · 2026-12-08
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
