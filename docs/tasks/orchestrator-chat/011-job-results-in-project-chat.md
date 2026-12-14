# 011. Job results and notifications in the project chat

- **Feature:** [orchestrator-chat](../../features/orchestrator-chat.md)
- **Status:** Done
- **Assignee:** developer
- **Depends on:** 009 (010 is needed only for the browser E2E)
- **Branch / PR:** `feat/job-results-in-project-chat` (PR not opened yet)

## Description
When a job of a project finishes, post the outcome to that project's conversation. A succeeded job posts the agent's final result text. A job that asks for input, fails or times out posts the same templated message the global chat already gets, with the same request card; in the project chat it also shows the agent's result text, so the admin can understand the question without opening the job page. The global `web` conversation keeps exactly its current events. In particular, it still gets no message for an ordinary succeeded job. Deleting a project also deletes its conversation (moved here from task 009 to keep 009 small).

## Acceptance criteria
- [x] AC1: Given a job of project P ends `succeeded` with no `attention`, then exactly one system message (author `notifier`) is posted to `project:P`. Its text is "job <id> succeeded" followed by a blank line and the job's `result` text, and it has `meta.job_id` (rendered as an "Open job" link). This applies to new runs and resume jobs, whoever started them (chat, Run modal, public API). For a resume job, the first line is "#N resolved (job <id>)".
- [x] AC2: A result longer than 8 kB (UTF-8) is cut at 8 kB on a character boundary and ends with "… (truncated; open the job for the full result)". A null or empty result shows "(no result text)".
- [x] AC3: Given a job of P ends with a new input request, or ends `failed` or `timeout` without one, then the same message the `web` conversation gets (text, `meta.request_id`, `meta.options`, `meta.job_id`) is also posted to `project:P`, and the request card works there. In `project:P` only, when the job has a non-empty `result`, that result is appended under the message after a blank line (same 8 kB truncation as AC2); `web` keeps the short form (Assumption, feature Q18).
- [x] AC4: The `web` conversation receives exactly the events it received before this task (needs input, failed or timed out, resolved), and no "succeeded" result messages. Notifications are still sent only on live transitions: a restart does not repost results of jobs that finished before it.
- [x] AC5: The notifier skips the `project:P` post when `repos.get(P)` returns nothing, and still posts to `web`. This is a defensive guard, checked by unit tests only: `repoRegistry.remove()` refuses deletes while P has queued, pulling or running jobs or an open request. A post that throws for one conversation is logged and does not stop the other post or affect the job.
- [x] AC6: `DELETE /admin/api/repos/:id` (when it succeeds) deletes every message of `project:<id>`, and a later project created with the same id starts with an empty conversation. A refused delete (409) keeps the conversation. Retention pruning (5000 per conversation) also applies to project conversations.

## Implementation notes
- `src/notifier.js`: replace the fixed `conversations` list with a per-event target list: `['web', 'project:' + job.repo_id]` for the existing events, and `['project:' + job.repo_id]` for the new succeeded-result event. Inject `repos` (`get(id)`) for the AC5 guard. Keep `describe()` deterministic; add `describeResult(job)` for AC1–AC2 and use the same truncation for the AC3 project-only suffix. The project-chat message for AC3 is built per target (same `meta`, longer `text`).
- AC3 duplicate question: for an `asked` request the result usually contains the `NEEDS_INPUT:` block, which repeats `request.question`. Strip that `NEEDS_INPUT:` block, together with the `OPTIONS:` line that follows it (if any), from the suffix when its text equals `request.question` (trimmed), so the options are not shown twice (as card buttons and as raw text); if nothing else remains, add no suffix. Otherwise keep the result as is (feature Q18).
- Truncate by bytes (`Buffer.byteLength`) without splitting a multi-byte character, and reuse a helper if `src/lib/` has one. `MAX_TEXT_BYTES` limits only inbound messages, so outbound truncation is this task's rule.
- The result text is untrusted agent output. It is rendered as plain text (the existing `MessageList` does this), and it is never fed back as an instruction except as quoted history in task 013.
- `src/index.js`: the notifier is currently built before `const repos = createRepoRegistry(...)`, so passing `repos` directly would hit the temporal dead zone. Either build the notifier after `createRepoRegistry` (still after `hydrate()`, so AC4 holds), or pass a getter `getRepo: (id) => repos.get(id)`. Do not move it before `hydrate()`.
- AC6: `src/chatStore.js` gets `deleteConversation(id)`. Call it from the repo-delete route in `src/admin.js` after `repos.remove` succeeds (or from a registry `onRemove` hook if one exists). Do not delete when removal fails with 409. Check that `pruneAll` iterates every conversation id, project ones included.
- `MessageList` already renders `meta.job_id` links and preserves newlines. Check that a long result wraps and scrolls inside the drawer. A collapse for results over about 40 lines is optional UI polish, not an AC.
- Existing `test/notifier.test.js` cases for `web` must keep passing unchanged (AC4).

## Unit tests
- `test/notifier.test.js`: a succeeded new run posts the result only to `project:P` (AC1, AC4). A succeeded resume job posts "#N resolved" with the result to the project and the old message to `web` (AC1, AC4). Truncation at 8 kB with multi-byte text, and null result (AC2). A request, failed or timeout event goes to both conversations with identical meta; the project text has the result suffix and the `web` text does not; an empty result adds no suffix; a result whose `NEEDS_INPUT:` block equals the request question has that block and its following `OPTIONS:` line stripped from the suffix (other result text kept), and no suffix when nothing else remains (AC3). No posts during hydrate (AC4). `repos.get` returning nothing skips the project post, and a throwing post for one conversation still lets the other succeed (AC5).
- `test/server.test.js`: a successful repo delete removes `project:<id>` messages, and a refused delete (409) keeps them (AC6).
- `test/chatStore.test.js`: `deleteConversation` removes only that conversation, and `pruneAll` covers project conversations (AC6).

## E2E scenarios
- **E2E-1** (AC1): As an admin, I want to start a run from project P's repo page (Run modal) and keep P's chat drawer open, so that when the job succeeds, its result text appears in the drawer with an "Open job" link.
- **E2E-2** (AC3, AC4): As an admin, I want a job of P that asks for input to finish, so that the "#N needs your answer" card appears both in P's chat (with the agent's result text under the question) and in the global chat (short form), and the succeeded result of a later ordinary job appears only in P's chat.

E2E setup: E2E-1 uses a short read-only prompt, the same kind the T1 scenario of `test/e2e.test.js` uses (no new knob); E2E-2 uses `E2E_NEEDS_INPUT_PROMPT`. Results are checked on structure (author `notifier`, job link, non-empty text, the project message longer than the `web` one), never on wording. Browser flows follow the headless Chrome pattern of `test/e2e-chat-notifier.test.js`. AC5 and AC6 have no E2E: AC5 cannot be reached through the product, and repo deletion is covered by unit tests. Knobs: [E2E harness and knobs](../../architecture/in-place-projects-and-orchestrator.md#e2e-harness-and-knobs).

## Completion checklist
- [x] [developer] Every acceptance criterion (AC1–AC6) implemented and ticked in `## Acceptance criteria` — 751/751 pass · `npm test` · 2026-12-14
- [x] [developer] Unit tests written for every AC and passing (`npm test`); the existing notifier tests still pass unchanged — 751/751 pass · `npm test` · 2026-12-14 (test/notifier, chatStore, server)
- [x] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass — tsc clean, build ok · `npm run test:web && npm run build` · 2026-12-14
- [x] [developer] README "Chat" section and `docs/architecture/ARCHITECTURE.md` (notifier targets, project conversation deleted with the project) updated — README Project chat + ARCHITECTURE notifier/Chat · 2026-12-14
- [x] [tester] Every E2E scenario (E2E-1, E2E-2) automated and passing in a real browser against the running service and claude CLI, with evidence recorded in the task — 2/2 passed · `E2E=1 node --test test/e2e-job-results-project-chat.test.js` · 2026-12-14
- [x] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments — approve, 0 🔴 / 0 🟡 · cycle 1
