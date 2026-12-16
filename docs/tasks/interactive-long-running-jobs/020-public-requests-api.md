# 020. Public API for input requests

- **Feature:** [interactive-long-running-jobs](../../features/interactive-long-running-jobs.md)
- **Status:** Done
- **Assignee:**
- **Depends on:** none (007 adds `detail`/`resume_after` to the shape when present)
- **Branch / PR:** `feat/public-requests-api`

## Description
Requests can only be listed and answered through the admin API today. Decision 6: the x-api-key API can too. Add `GET /<repo>/requests`, `GET /<repo>/requests/:id` and `POST /<repo>/requests/:id/answer`, reusing `answerRequest` and the admin rules. Abandon and fresh-run stay admin-only (feature Q13).

## Acceptance criteria
- [x] AC1: `GET /<repo>/requests?state=open|answered|abandoned|superseded` returns `{ requests: [...] }` of that repo, newest first (default all states, max 100); each item has `id, code, job_id, reason, detail, question, options, state, created_at, updated_at, resume_after` and never `cwd` or the session id.
- [x] AC2: `GET /<repo>/requests/:id` returns one request of that repo; another repo's request or an unknown id gives 404 `{ error: 'request not found' }`.
- [x] AC3: `POST /<repo>/requests/:id/answer` `{ text }` or `{ option }` behaves like the admin route (202 `{ id, status }` of the resume job; 400/409 with `fallback: 'fresh-run'` as today) with actor `api`, audited `job.resume`.
- [x] AC4: A `deploy` project's request can be answered through this route without a card (the API key is explicit intent, like `POST /run-agent`); README says so.
- [x] AC5: 401 without or with a wrong x-api-key; an unknown repo gives 404 `repo not found`.

## Implementation notes
- `src/server.js`: a second router `/:repo/requests` with the same `auth` + repo check as `/:repo/run-agent`; `deps.requests` and `deps.repos` already exist; the `answer` dependency needs `store`, `worker`, `requests`, `repos`.
- A public request shape helper (`toPublicRequest`) next to `toRequest` in `src/requestStore.js`.

## Unit tests
- `test/server.test.js`: list with state filter and limit, field whitelist (AC1); 404s (AC2); answer text/option, 409 fallback, audit actor `api` (AC3); deploy project (AC4); 401/404 repo (AC5).

## E2E scenarios
- **E2E-1** (AC1, AC3): As an API client, I want to list a project's open requests and answer one with option 2, so that I get 202 with a resume job id and the request becomes `answered` (feature E2E-11).
- **E2E-2** (AC2): As an API client, I want to read a request of another project through my project's URL, so that I get 404.

## Completion checklist
- [x] [developer] Every acceptance criterion (AC1–AC5) implemented and ticked in `## Acceptance criteria` — src/server.js, src/requestStore.js · 2026-12-16
- [x] [developer] Unit tests written for every AC and passing (`npm test`) — 941 pass, 0 fail · `npm test` · 2026-12-16
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — both passed · 2026-12-16
- [x] [developer] README public API section documents the three routes — README.md public API table · 2026-12-16
- [x] [tester] Every E2E scenario (E2E-1, E2E-2) automated and passing against the running service (API-level, fake claude `needs_input`) — 4/4 passed (E2E-1, E2E-2, AC5 and AC2 gap tests) · `E2E=1 node --test test/e2e-public-requests-api.test.js` · 2026-12-16
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
