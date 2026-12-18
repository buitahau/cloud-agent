# Feature progress

_Last updated: 2026-12-16_

Statuses: `Todo` · `In progress` · `In review` · `Done` · `Blocked`

## Summary

| Feature | Status | Tasks done | Owner | Spec |
|---|---|---|---|---|
| existing-source-folder | Done | 7 / 7 | | [spec](existing-source-folder.md) |
| agent-resume-needs-input | Done | 11 / 11 | Signed off 2026-12-14 (reopened for AC17–AC18, delivered by orchestrator-chat 010 and 012); E2E-1..11 passed | [spec](agent-resume-needs-input.md) |
| project-status-digest | Done | 4 / 4 | | [spec](project-status-digest.md) |
| orchestrator-chat | Done | 13 / 13 | Project chat (009–013) signed off 2026-12-14; E2E-1..17 passed | [spec](orchestrator-chat.md) |
| chat-channel-zalo | Todo | 0 / 5 | | [spec](chat-channel-zalo.md) |
| default-workspace-option | Done | 2 / 2 | | [spec](default-workspace-option.md) |
| custom-workspace-path | Done | 7 / 7 | Signed off 2026-12-11; resume jobs now check the folder's `origin` (AC8) | [spec](custom-workspace-path.md) |
| interactive-long-running-jobs | In progress | 19 / 27 | | [spec](interactive-long-running-jobs.md) |

Priority (MoSCoW) and suggested order: existing-source-folder (Must, MVP) and agent-resume-needs-input 001 (CLI spike) can start in parallel; then agent-resume-needs-input (Must, MVP) and project-status-digest (Must, MVP; can start after its 001, inputs from the other features are injected) → orchestrator-chat (Must; 001–006 MVP, 007–008 LLM right after) → chat-channel-zalo (Could, later). default-workspace-option (Must; UI redesign of the existing-source-folder checkbox, no backend change beyond `workspace_root` in the summary) is Done (001 then 002). custom-workspace-path (Must; reverses the 2026-12-10 "unticked = in place" decision: unticked clones into or reuses any custom folder): MVP 001–007: 001 → 002 and 007 (parallel) → 003 and 004 (parallel, after 002) → 005 → 006; release to `main` only after 006 and 007. Project chat extension (2026-12-14, orchestrator-chat 009–013, also closes agent-resume-needs-input AC17–AC18): 009 first → 010 and 011 (parallel) → 012 → 013; 009–012 Must (MVP), 013 Should. Design notes and E2E knobs: [in-place-projects-and-orchestrator](../architecture/in-place-projects-and-orchestrator.md). interactive-long-running-jobs (Must; 2026-12-15): 001 spike first (blocks 002, 017, 023, 027); M1 002–010, M2 011–016, M3 017–022 (017 interrupt → 018 message delivery → 019–022), M4 023–026, 027 Could. MVP: 001–003, 005–012, 014–022; Should: 004, 013, 023–026. Tasks 003, 005, 007, 008, 011, 014 and 020 can start beside the spike.

## existing-source-folder

| # | Task | Status | Assignee | Notes |
|---|---|---|---|---|
| 001 | [Add the `EXISTING_SOURCE_ROOTS` setting](../tasks/existing-source-folder/001-existing-source-roots-config.md) | Done | | |
| 002 | [Store `source_path` without rebuilding the repos table](../tasks/existing-source-folder/002-source-path-migration.md) | Done | | Depends on 001; ADR |
| 003 | [Create an in-place project through the admin API](../tasks/existing-source-folder/003-create-in-place-project-api.md) | Done | `feat/create-in-place-project` | Depends on 001, 002 |
| 004 | [Run jobs in place with a read-only sync](../tasks/existing-source-folder/004-in-place-safe-sync-and-run.md) | Done | | Depends on 003 |
| 005 | [Cached git info for in-place repo status](../tasks/existing-source-folder/005-in-place-git-info-cache.md) | Done | | Depends on 004 |
| 006 | [Guard edit, delete, token and wipe for in-place projects](../tasks/existing-source-folder/006-in-place-lifecycle-guards.md) | Done | | Depends on 003 |
| 007 | [Dashboard: in-place checkbox, path field and status](../tasks/existing-source-folder/007-in-place-dashboard-ui.md) | Done | `feat/in-place-dashboard-ui` | Depends on 004, 005, 006 |

## agent-resume-needs-input

| # | Task | Status | Assignee | Notes |
|---|---|---|---|---|
| 001 | [Spike: verify the Claude CLI contract](../tasks/agent-resume-needs-input/001-claude-cli-spike.md) | Done | `docs/claude-cli-contract` | Half-day; uses subscription |
| 002 | [Pin the Claude CLI version and self-check its flags](../tasks/agent-resume-needs-input/002-pin-cli-and-flag-self-check.md) | Done | `chore/pin-claude-cli` | Depends on 001 |
| 003 | [Per-run claude args, session id and protocol](../tasks/agent-resume-needs-input/003-per-run-claude-args-and-session-id.md) | Done | `feat/per-run-claude-args` | Depends on 001 |
| 004 | [Detect "needs input" and set `attention`](../tasks/agent-resume-needs-input/004-stuck-detector-attention.md) | Done | `feat/stuck-detector` | Depends on 003 |
| 005 | [Durable input requests](../tasks/agent-resume-needs-input/005-input-requests-store.md) | Done | `feat/input-requests` | Depends on 004 |
| 006 | [Admin run endpoint and the open-request guard](../tasks/agent-resume-needs-input/006-admin-run-and-open-request-guard.md) | Done | `feat/admin-run-and-request-guard` | Depends on 005; submit and dequeue guards (backend) |
| 007 | [Answer a request and resume without git sync](../tasks/agent-resume-needs-input/007-answer-request-resume-job.md) | Done | `feat/answer-and-resume` | Depends on 006; ADR |
| 008 | ["Fresh run with context" fallback](../tasks/agent-resume-needs-input/008-fresh-run-with-context.md) | Done | `feat/fresh-run-with-context` | Depends on 007 |
| 009 | [Block repo edits and deletes while a request is open](../tasks/agent-resume-needs-input/009-registry-guards-open-request.md) | Done | `feat/registry-open-request-guard` | Depends on 005, existing-source-folder 006 |
| 010 | [Job page: needs-input panel, reply and resume chain](../tasks/agent-resume-needs-input/010-job-page-attention-reply-ui.md) | Done | `feat/job-page-reply-ui` | Depends on 007, 008 |
| 011 | [Repo page "Run" modal](../tasks/agent-resume-needs-input/011-repo-page-run-modal.md) | Done | `feat/repo-page-run-modal` | Depends on 006; frontend only |

## project-status-digest

| # | Task | Status | Assignee | Notes |
|---|---|---|---|---|
| 001 | [Project type, description and status file fields](../tasks/project-status-digest/001-project-metadata-fields.md) | Done | `feat/project-metadata-fields` | Review approved (cycle 2); E2E 6/6 passed (2 runs) |
| 002 | [Build the digest and expose `GET /admin/api/digest`](../tasks/project-status-digest/002-build-digest-and-api.md) | Done | `feat/project-digest` | Review approved (cycle 1); E2E 2/2 passed. Depends on 001; open requests and git info wired in `index.js`; E2E-2 needs existing-source-folder 004 |
| 003 | [Include the status file in single-project digests](../tasks/project-status-digest/003-status-file-in-digest.md) | Done | `feat/digest-status-file` | Review approved (cycle 1); E2E 4/4 passed (E2E-1 plus 3 gap tests). Depends on 002 |
| 004 | [Overview banner for projects that need an answer](../tasks/project-status-digest/004-overview-stuck-banner.md) | Done | `feat/overview-stuck-banner` | Review approved (cycle 1); E2E 4/4 passed (E2E-1..3 plus polling gap). Depends on 002; E2E-1 needs agent-resume-needs-input 005 |

## orchestrator-chat

| # | Task | Status | Assignee | Notes |
|---|---|---|---|---|
| 001 | [Chat storage, channel-agnostic core and messages API](../tasks/orchestrator-chat/001-chat-store-and-core-seam.md) | Done | | Branch `feat/chat-core`; review approved (cycle 1); E2E 5/5 passed (`test/e2e-orchestrator-chat.test.js`) |
| 002 | [Chat page in the dashboard](../tasks/orchestrator-chat/002-chat-page-ui.md) | Done | | Branch `feat/chat-page`; depends on 001; review approved (cycle 1); E2E 3/3 scenarios passed (9/9 tests, `test/e2e-chat-page.test.js`) |
| 003 | [Read-only slash commands](../tasks/orchestrator-chat/003-read-only-slash-commands.md) | Done | `feat/chat-read-commands` | Review approved (cycle 1); E2E 9/9 passed (E2E-1..3 plus 6 gap tests, `test/e2e-read-only-slash-commands.test.js`). Depends on 001, project-status-digest 002/003 |
| 004 | [Answer and abandon from chat; request cards](../tasks/orchestrator-chat/004-answer-commands-and-request-card.md) | Done | `feat/chat-answer-commands` | Review approved (cycle 1); E2E 3/3 scenarios passed (3/3 tests, `test/e2e-chat-answer-commands.test.js`; chat suites 9/9 and 5/5 still pass). Depends on 003, agent-resume-needs-input 007 |
| 005 | [`/run` command and confirmable action cards](../tasks/orchestrator-chat/005-run-command-and-action-cards.md) | Done | `feat/chat-run-and-actions` | Review approved (cycle 2); E2E 4/4 scenarios passed (6/6 tests: E2E-1..4 plus gap tests E2E-5/6, `test/e2e-chat-run-and-actions.test.js`). Depends on 004, agent-resume-needs-input 006, project-status-digest 001; deploy answers via cards |
| 006 | [Proactive chat notifications](../tasks/orchestrator-chat/006-proactive-notifications.md) | Done | `feat/chat-notifier` | Review approved (cycle 1); E2E 2/2 scenarios passed (3/3 tests incl. AC2 timeout gap, `test/e2e-chat-notifier.test.js`); unit 569/569. Depends on 004, agent-resume-needs-input 005/007 |
| 007 | [LLM orchestrator lane for free-text chat](../tasks/orchestrator-chat/007-llm-orchestrator-lane.md) | Done | `feat/orchestrator-lane` | Developer items done (unit 589/589, ADR-0003); review approved (cycle 2, 0 🔴 / 0 🟡); E2E 2/2 scenarios passed (3/3 tests incl. AC4 FIFO gap, `test/e2e-orchestrator-lane.test.js`; 2 runs). Depends on 003, agent-resume-needs-input 001 |
| 008 | [LLM action proposals with human confirmation](../tasks/orchestrator-chat/008-llm-action-proposals.md) | Done | `feat/orchestrator-actions` | Unit 600/600, review approve cycle 2 (0 🔴 / 0 🟡); E2E 2/2 scenarios passed (3/3 tests incl. AC6 gap, `test/e2e-orchestrator-actions.test.js`); task 007 carry-over: the E2E-1 subtest passed in all 10 recorded runs (one earlier run had an unexplained suite-wrapper `not ok`, see task 008) (`test/e2e-orchestrator-lane.test.js`, id `orch-lane-running`); final full re-run of this suite 3/3 passed (tester cycle 2). Depends on 005, 007 |
| 009 | [Project conversations and project-scoped commands](../tasks/orchestrator-chat/009-project-conversations-and-scoped-commands.md) | Done | `feat/project-chat-api` | Must (MVP of the extension); depends on 005; review 0 🔴 / 0 🟡; E2E 8/8 passed (`test/e2e.test.js`, block "orchestrator-chat 009", 2 runs) |
| 010 | [Repo page "Chat" button and project chat drawer](../tasks/orchestrator-chat/010-repo-page-chat-drawer.md) | Done | `feat/project-chat-drawer` | Must; depends on 009; frontend only; delivers agent-resume-needs-input AC17; review 0 🔴 / 0 🟡; E2E 6/6 passed (E2E-1..4 plus AC4/AC6 gaps, `test/e2e-project-chat-drawer.test.js`); unit 740/740. E2E-3 asks for the request card with `/stuck` because the notifier posts request events to `web` only until task 011 |
| 011 | [Job results and notifications in the project chat](../tasks/orchestrator-chat/011-job-results-in-project-chat.md) | Done | `feat/job-results-in-project-chat` | Must; depends on 009 (010 for the browser E2E); review 0 🔴 / 0 🟡; E2E 2/2 passed (E2E-1..2, `test/e2e-job-results-project-chat.test.js`; one early run failed on a test race (card still loading), fixed and passed on re-run) |
| 012 | [Plain text in the project chat: answer the agent or start a new job](../tasks/orchestrator-chat/012-project-chat-reply-or-new-run.md) | Done | `feat/project-chat-reply` | Must; depends on 009, 011; 010 for the browser E2E; delivers agent-resume-needs-input AC18; unit 762/762, review approve cycle 1 (0 🔴 / 0 🟡); E2E 10/10 passed (E2E-1..6 plus 4 gap tests, `test/e2e-project-chat-reply-or-new-run.test.js`; drawer suite 6/6 re-run) |
| 013 | [`/ask`: the assistant scoped to one project](../tasks/orchestrator-chat/013-project-scoped-assistant.md) | Done | `feat/project-chat-ask` | Should; depends on 012; 010 for the browser E2E; unit 773/773; review 0 🔴 / 0 🟡; E2E 3/3 scenarios passed (7/7 tests incl. 4 gap tests, 2 skipped with reasons, `test/e2e-project-scoped-assistant.test.js`; 2026-12-14) |

## chat-channel-zalo

| # | Task | Status | Assignee | Notes |
|---|---|---|---|---|
| 001 | [Verify the Zalo platform; decide Zalo vs Telegram pilot](../tasks/chat-channel-zalo/001-zalo-platform-verification.md) | Todo | | Docs only; ADR |
| 002 | [Channel allow-lists, redaction and rate limiting](../tasks/chat-channel-zalo/002-channel-authorization-and-redaction.md) | Todo | | Depends on 001, orchestrator-chat 005/007 |
| 003 | [Zalo adapter: inbound messages](../tasks/chat-channel-zalo/003-zalo-inbound.md) | Todo | | Depends on 001, 002 |
| 004 | [Zalo adapter: outbound messages and notifications](../tasks/chat-channel-zalo/004-zalo-outbound.md) | Todo | | Depends on 003 |
| 005 | [Dashboard: conversation selector for channel conversations](../tasks/chat-channel-zalo/005-dashboard-conversation-selector.md) | Todo | | Depends on 003, orchestrator-chat 002. Before starting: orchestrator-chat Q17. AC4 must allow `project:<id>` posts (only `zalo:*` is read-only), and the selector leaves out `project:*` conversations |

## default-workspace-option

| # | Task | Status | Assignee | Notes |
|---|---|---|---|---|
| 001 | [Create form: "Use default workspace" checkbox and source folder box](../tasks/default-workspace-option/001-create-form-default-workspace.md) | Done | `feat/default-workspace-option` | Adds `workspace_root` to the summary; shared `SourceLocation`; README; `ALLOW_LOCAL_REPOS` in the dashboard E2E; moves the in-place dashboard and project-metadata E2E suites to the new label |
| 002 | [Edit forms: read-only "Use default workspace" and source folder box](../tasks/default-workspace-option/002-edit-form-read-only-mode.md) | Done | `feat/default-workspace-edit-form` | Depends on 001; `inPlacePatch` helper + tests; no API change. Developer items done (unit 606/606); review approved (cycle 1, 0 🔴 / 0 🟡); E2E 16/16 passed (in-place suite, incl. E2E-6..8 and 2 gap tests) |

## custom-workspace-path

| # | Task | Status | Assignee | Notes |
|---|---|---|---|---|
| 001 | [Store and validate a custom workspace path (create API)](../tasks/custom-workspace-path/001-store-and-validate-custom-path.md) | Done | | Branch `feat/custom-workspace-path-api`; migration 6 (`workspace_path`); ADR-0004 (Accepted). Developer items done (unit 632/632); review approved (cycle 1, 0 🔴 / 0 🟡); E2E 4/4 passed (`test/e2e.test.js` "custom workspace path" block, API-level) |
| 002 | [Check an existing folder's content when a custom path is set](../tasks/custom-workspace-path/002-check-existing-folder-content.md) | Done | | Branch `feat/custom-path-folder-check`; depends on 001; refuses an origin with embedded credentials (Q9); transport-mismatch hint (Q10). Developer items done (unit 646/646); review approved (cycle 1, 0 🔴 / 0 🟡); E2E 6/6 passed (`test/e2e.test.js` "custom workspace path" block, API-level; E2E-1..4 plus 2 gap tests) |
| 003 | [Run jobs in a custom workspace path](../tasks/custom-workspace-path/003-run-jobs-in-custom-path.md) | Done | | Branch `feat/custom-path-jobs`; depends on 001, 002; job-time guard and origin checks. Developer items done (unit 680/680); review approved (cycle 1, 0 🔴 / 0 🟡); E2E 5/5 passed against the real claude CLI (`test/e2e.test.js` "custom workspace path run jobs" block, API-level; final full run 18/18 over the custom workspace path blocks, 2026-12-11) |
| 004 | [Delete, URL change and path change for custom-path repos](../tasks/custom-workspace-path/004-custom-path-lifecycle-rules.md) | Done | | Branch `feat/custom-path-lifecycle`; depends on 001, 002. Developer items done (unit 695/695); review approved (cycle 1, 0 🔴 / 0 🟡); E2E 3/3 scenarios passed (5/5 tests: E2E-1..3 plus AC3 and AC5 gap tests, `test/e2e.test.js` "custom workspace path lifecycle" block, API-level; final full re-run 2026-12-11) |
| 005 | [Create form: unticked means "clone into this folder"](../tasks/custom-workspace-path/005-create-form-custom-path.md) | Done | | Branch `feat/custom-path-create-form`; depends on 001–004, 007. Developer items done (unit 701/701, type-check and build pass; README, `.env.example`, compose updated); review approved (cycle 1, 0 🔴 / 0 🟡); E2E 26/26 passed in headless Chrome (`test/e2e-custom-workspace-dashboard.test.js` 4/4 new; moved scenarios in `test/e2e-in-place-dashboard.test.js` 16/16 and `test/e2e-project-metadata-fields.test.js` 6/6; 2026-12-11) |
| 006 | [Edit form and repo page for custom-path repos](../tasks/custom-workspace-path/006-edit-form-and-repo-page.md) | Done | | Branch `feat/custom-path-edit-form`; depends on 004, 005; Must (MVP). Developer items done (unit 708/708, type-check and build pass); review approve-with-fixes (cycle 1, 0 🔴 / 0 🟡); E2E 26/26 passed in headless Chrome and with real claude (`test/e2e-custom-workspace-dashboard.test.js` 9/9 incl. 006 E2E-1..5; `test/e2e-in-place-dashboard.test.js` 16/16; `test/e2e.test.js` 006 E2E-6, needs `E2E_SOURCE_ROOT` outside the temp dir; 2026-12-11) |
| 007 | [Re-check stored custom paths at startup](../tasks/custom-workspace-path/007-startup-check-custom-paths.md) | Done | | Branch `feat/custom-path-startup-check`; depends on 001; Must (MVP), merge before 005; split out of 003. Developer items done (unit 659/659); review approved (cycle 1, 0 🔴 / 0 🟡); E2E 2/2 scenarios passed (3/3 tests incl. AC3 present-folder gap, `test/e2e.test.js` "custom workspace path startup check" block, API-level) |

## interactive-long-running-jobs

| # | Task | Status | Assignee | Notes |
|---|---|---|---|---|
| 001 | [Spike: verify the Claude CLI for long, interactive runs](../tasks/interactive-long-running-jobs/001-long-run-cli-spike.md) | Done | `chore/long-run-cli-spike` | Must (M0); do first; docs + flag list; drafts ADR-0006. Developer and reviewer items ticked (unit 774/774; review approve cycle 1); tester item N/A (research spike, no user-facing flow) · 2026-12-16 |
| 002 | [Protocol v2 and keeping workflow runs alive](../tasks/interactive-long-running-jobs/002-protocol-v2-and-background-workflows.md) | Done | `feat/protocol-v2` | Must (M1); depends on 001; ACs follow the spike outcome; orphan sweep on every run end (`CLOUD_AGENT_RUN_ID`). Developer and reviewer items ticked (unit 790/790); tester: E2E 3/3 passed (`test/e2e-protocol-v2-background.test.js`, E2E-1 real CLI, E2E-2 and E2E-3 headless Chrome with fake claude) · 2026-12-16 |
| 003 | [Hard cap, idle timeout and unlimited turns](../tasks/interactive-long-running-jobs/003-hard-cap-idle-timeout-and-turns.md) | Done | `feat/long-run-timeouts` | Must (M1); developer items done (unit 853/853, type-check, build); review approved (cycle 1, 0 🔴 / 0 🟡); tester: E2E 4/4 passed (E2E-1 idle timeout, E2E-2 `--max-turns 300`, gaps G1 hard cap, G2 idle reset; `test/e2e-long-run-timeouts.test.js`, headless Chrome) · 2026-12-16 |
| 004 | [Per-project timeout and turn overrides](../tasks/interactive-long-running-jobs/004-per-project-timeouts-and-turns.md) | Todo | | Should (M1); depends on 003; migration |
| 005 | [Cancel a job (status `cancelled`, worker and API)](../tasks/interactive-long-running-jobs/005-cancel-jobs-api.md) | Done | `feat/cancel-jobs` | Must (M1); review approved (cycle 1); unit 812/812; tester E2E 6/6 passed (E2E-1..3 plus gap tests G1..G3, `test/e2e-cancel-jobs.test.js`; 2026-12-16) |
| 006 | [Cancel button on the job page and `/cancel` in chat](../tasks/interactive-long-running-jobs/006-cancel-button-and-chat-command.md) | Done | `feat/cancel-ui` | Must (M1); depends on 005; all checklist items ticked (unit 950/950, type-check and build pass; review approve cycle 1, 0 🔴 / 0 🟡); tester: E2E 8/8 passed (E2E-1 job page cancel + 409 gap, E2E-2 project chat `/cancel` + nothing-to-cancel gap, E2E-3 deploy card + other-project gap, E2E-4/5 web chat usage and `/help`; `test/e2e-cancel-button-and-chat.test.js`, headless Chrome with fake claude) · 2026-12-16 |
| 007 | [Interrupted jobs become resumable requests after a restart](../tasks/interactive-long-running-jobs/007-interrupted-jobs-become-resumable-requests.md) | Done | `feat/resumable-after-restart` | Must (M1); migration (`detail`, `resume_after`, `reminded_at`); SIGKILL and SIGTERM (running, pulling, queued resume runs) both give `interrupted` requests; AC3b hydrate safety net for leftover `pending_message`; developer items done (unit 884/884, type-check and build pass); review approved (cycle 1, 0 🔴 / 0 🟡); tester: E2E 7/7 passed (E2E-1 fake and real CLI, E2E-2..5, gap AC5; `test/e2e-interrupted-jobs.test.js`, headless Chrome) · 2026-12-16 |
| 008 | [Run chains: link the runs of one long job](../tasks/interactive-long-running-jobs/008-run-chain-fields.md) | Done | `feat/run-chains` | Must (M1); developer items done, unit 837/837; review approve cycle 1 (0 🔴 / 0 🟡); tester: E2E 3/3 passed (E2E-1 plus gap tests G1, G2, `test/e2e-run-chains.test.js`) · 2026-12-16 |
| 009 | [Auto-continue when a run hits the turn limit](../tasks/interactive-long-running-jobs/009-auto-continue-on-max-turns.md) | Done | `feat/auto-continue-max-turns` | Must (M1); depends on 008, 003, 007; adds the worker handoff (repo lock kept per repo) reused by 018; unit 964/964, type-check and build pass; review approve (0 🔴 / 0 🟡); E2E 3/3 passed at API level (`test/e2e-auto-continue-max-turns.test.js`, no headless Chrome); tester item reworded from "headless Chrome" to "API level" and ticked · 2026-12-16 |
| 010 | [Save uncommitted work to a local `cloud-agent/<chain>` branch](../tasks/interactive-long-running-jobs/010-auto-commit-wip.md) | Done | `feat/auto-commit-wip` | Must (M1); depends on 008; ADR-0007 drafted; developer items done (unit 1035/1035, type-check and build pass); review approve cycle 1 (0 🔴 / 0 🟡); tester: E2E 8/8 passed (E2E-1 and E2E-2 plus gap tests, `test/e2e-auto-commit-wip.test.js`, API-level with fake claude) · 2026-12-18 |
| 011 | [Persistent per-job event log](../tasks/interactive-long-running-jobs/011-persistent-event-log.md) | Done | `feat/persistent-event-log` | Must (M2); developer and reviewer items ticked (unit 909/909); tester item N/A (no user-facing flow; E2E-9 belongs to task 012) · 2026-12-16 |
| 012 | [SSE replay from the event log, paging and lazy loading](../tasks/interactive-long-running-jobs/012-event-replay-and-paging.md) | Done | `feat/event-replay-and-paging` | Must (M2); depends on 011; all checklist items ticked (unit 1056/1056, type-check and build pass, review approve cycle 1, 0 🔴 / 0 🟡); tester: E2E 2/2 scenarios passed (E2E-1 headless Chrome after restart, E2E-2 API-level reconnect; gap G1 page route; `test/e2e-event-replay-and-paging.test.js`) · 2026-12-18 |
| 013 | [Progress and compaction events, live progress line](../tasks/interactive-long-running-jobs/013-progress-and-compact-events.md) | Todo | | Should (M2); depends on 001 |
| 014 | [Project-level SSE channel (server)](../tasks/interactive-long-running-jobs/014-project-sse-channel.md) | Done | `feat/project-event-channel` | Must (M2); developer and reviewer items ticked (unit 934/934); tester: E2E 4/4 passed (E2E-1 real CLI job, E2E-2 cap 429, gap AC3 404/401/disabled; `test/e2e-project-event-channel.test.js`) · 2026-12-16 |
| 015 | [Dashboard follows the project channel instead of polling](../tasks/interactive-long-running-jobs/015-dashboard-uses-project-channel.md) | Done | `feat/dashboard-live-updates` | Must (M2); depends on 014; all checklist items ticked; existing drawer and reply-or-new-run E2E suites re-run and passing (the reply suite now closes the previous tab: streams hold connections); unit 1074/1074, type-check and build pass; review approve (0 🔴 / 0 🟡); tester: E2E 3/3 passed (`test/e2e-project-live-updates.test.js`, headless Chrome) · 2026-12-18 |
| 016 | [Job page: show a chain of runs as one task](../tasks/interactive-long-running-jobs/016-chain-view-ui.md) | Done | `feat/chain-view` | Must (M2); depends on 008; needed by 022; all checklist items ticked (unit 1084/1084, type-check and build pass; review approve-with-fixes cycle 1, 0 🔴 / 0 🟡); tester: E2E 2/2 passed + 3 gap tests (`test/e2e-chain-view.test.js`, headless Chrome) · 2026-12-18 |
| 017 | [Interrupt a running claude run](../tasks/interactive-long-running-jobs/017-interrupt-running-claude-run.md) | Done | `feat/interrupt-claude-run` | Must (M3); depends on 001, 002, 005; all checklist items ticked (unit 988/988, type-check and build pass; review approve cycle 1, 0 🔴 / 0 🟡); tester item N/A (no route or UI; covered by task 018 E2E-1) · 2026-12-18 |
| 018 | [Deliver a message to a running job as a resume run](../tasks/interactive-long-running-jobs/018-deliver-message-as-resume-run.md) | Done | `feat/deliver-message-resume-run` | Must (M3); depends on 017, 002, 008, 009, 007; open background tasks stopped before the handoff (AC8, Q20); E2E-1..4 blocked (no entry point); copied to 019 E2E-3/E2E-4, 021 E2E-4, 022 E2E-4; tester item N/A (deferral approved 2026-12-18); unit 1013/1013, review approve-with-fixes (0 🔴 / 0 🟡) |
| 019 | [Messages API: public and admin routes](../tasks/interactive-long-running-jobs/019-messages-api-routes.md) | Done | `feat/job-messages-api` | Must (M3); depends on 018; all checklist items ticked (unit 1022/1022; tester: E2E 9/9 passed, `test/e2e-messages-api.test.js`, API-level with fake claude plus E2E-3 with the real CLI) · 2026-12-18 |
| 020 | [Public API for input requests](../tasks/interactive-long-running-jobs/020-public-requests-api.md) | Done | `feat/public-requests-api` | Must (M3); all checklist items ticked; tester: E2E 4/4 passed (`test/e2e-public-requests-api.test.js`, API-level with fake claude, no browser) · 2026-12-16 |
| 021 | [Project chat: plain text goes to the running job](../tasks/interactive-long-running-jobs/021-project-chat-routes-text-to-running-job.md) | Done | `feat/project-chat-live-input` | Must (M3); depends on 018; changes orchestrator-chat 012 behaviour while a job runs; unit 1097/1097, type-check and build pass; review approve-with-fixes (0 🔴 / 0 🟡); tester: E2E 6/6 passed (`test/e2e-project-chat-live-input.test.js`); existing project chat E2E suites re-run, 16/16 pass · 2026-12-18 |
| 022 | [Job page: "Send to agent" composer](../tasks/interactive-long-running-jobs/022-job-page-send-to-agent.md) | Todo | | Must (M3); depends on 019, 016 |
| 023 | [Resume after the usage limit resets](../tasks/interactive-long-running-jobs/023-usage-limit-auto-resume.md) | Todo | | Should (M4); depends on 001, 007, 008 |
| 024 | [Reminders for open requests](../tasks/interactive-long-running-jobs/024-request-reminders.md) | Todo | | Should (M4); depends on 007 |
| 025 | [Concurrency: more slots and a long-job lane](../tasks/interactive-long-running-jobs/025-long-job-concurrency-lane.md) | Todo | | Should (M4); depends on 008; feature Q4 (long = `long: true` root or chain time, not `run_index > 1`) |
| 026 | [Warn when the branch moved before a resume](../tasks/interactive-long-running-jobs/026-git-drift-warning-before-resume.md) | Todo | | Should (M4); depends on 008 |
| 027 | [Optional `LIVE_INPUT_MODE=stream`](../tasks/interactive-long-running-jobs/027-live-input-stream-mode.md) | Todo | | Could; depends on 001 (item 11 Verified), 018, 019 |
