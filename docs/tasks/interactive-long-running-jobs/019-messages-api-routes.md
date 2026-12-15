# 019. Messages API: public and admin routes

- **Feature:** [interactive-long-running-jobs](../../features/interactive-long-running-jobs.md)
- **Status:** Todo
- **Assignee:**
- **Depends on:** 018
- **Branch / PR:** `feat/job-messages-api`

## Description
Expose `sendToJob` (task 018) over HTTP for both API surfaces (decision 6): `POST /<repo>/run-agent/:id/messages` with x-api-key and `POST /admin/api/jobs/:id/messages` with Basic auth and `X-Admin-Request: 1`. Body `{ text }`.

## Acceptance criteria
- [ ] AC1: `POST /<repo>/run-agent/:id/messages` `{ text }` for a running job of that repo answers 202 with `sendToJob`'s contract (task 018 AC1): `{ id: <current job>, status, delivered_via: 'interrupt' | 'stream' (task 027), next_job_id: <resume run id or null> }`, actor `api`; `next_job_id` is null when the handoff had not finished within the request (and always null for `stream`); then it arrives through `message.delivered` (task 014) or the chain refetch; the job events then show the `user_message` and the chain gets the resume run.
- [ ] AC2: `POST /admin/api/jobs/:id/messages` does the same with the admin as actor and requires `X-Admin-Request: 1` (403 without it).
- [ ] AC3: Errors use `sendToJob`'s statuses as JSON `{ error }`: 400 (missing/empty/non-string text, over 8 kB), 404 (unknown job or another repo's job on the public route), 409 (not started yet, not running with `request` id, project disabled); 401 without auth.
- [ ] AC4: README documents both routes with curl examples, limits, the 202 meaning ("accepted; the agent receives it as its next turn") and the audit entry.

## Implementation notes
- `src/server.js` `repoRouter.post('/:id/messages')`, `src/admin.js` `api.post('/jobs/:id/messages')`; both call `sendToJob` from `src/jobs.js` with `ip: req.ip`.
- JSON body limit stays 1 MB; the 8 kB rule is in `sendToJob`.

## Unit tests
- `test/server.test.js`: 202 shape with `next_job_id` set (fake `long` run, handoff completes) and `null` (handoff still pending, forced by injecting `messageHandoffWaitMs: 0`, the `MESSAGE_HANDOFF_WAIT_MS` knob of task 018), 400s, 404 other repo, 409 variants, 401 (AC1, AC3).
- Admin route tests: 202 with admin actor, 403 without `X-Admin-Request` (AC2).

## E2E scenarios
- **E2E-1** (AC1, AC3): As an API client, I want to send a message to a running job with my x-api-key, so that I get 202 with the job id and `next_job_id` (or, when null, `message.delivered` on the project channel names it), and the job's chain shows that resume run with my message (feature E2E-11).
- **E2E-2** (AC3): As an API client, I want to send a message to a finished job, so that I get 409 "job is not running".

## Completion checklist
- [ ] [developer] Every acceptance criterion (AC1–AC4) implemented and ticked in `## Acceptance criteria`
- [ ] [developer] Unit tests written for every AC and passing (`npm test`)
- [ ] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass
- [ ] [tester] Every E2E scenario (E2E-1, E2E-2) automated and passing against the running service (API-level)
- [ ] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments
