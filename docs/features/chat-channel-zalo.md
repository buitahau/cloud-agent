# Zalo group chat channel

- **Slug:** `chat-channel-zalo`
- **Status:** Todo
- **Ticket:** N/A (tasks are tracked under `docs/tasks/chat-channel-zalo/`)
- **Tasks:** [docs/tasks/chat-channel-zalo/](../tasks/chat-channel-zalo/)
- **Related ADRs / architecture:** [in-place-projects-and-orchestrator](../architecture/in-place-projects-and-orchestrator.md) (decisions, risks, backlog); [orchestrator-chat](orchestrator-chat.md) (channel seam); [project-status-digest](project-status-digest.md) (external view); `docs/architecture/zalo-channel.md` and an ADR on the platform choice (both written in task 001)

## Summary
Let a small group of real people talk to the orchestrator from a Zalo group on their phones: ask for status, get "needs your answer" notifications, answer stuck projects and confirm actions. It is a channel adapter on the chat core from [orchestrator-chat](orchestrator-chat.md) (inbound webhook or polling, outbound send), not an MCP server: MCP gives an LLM tools, it does not receive group messages. Because a group member's text can become the prompt of a `bypassPermissions` agent, v1 adds config-based allow-lists for who may answer, run and approve deploys, and only a redacted digest ever leaves the server.

**Priority:** Could (later, after orchestrator-chat). Task 001 (platform check, docs only) can run earlier.

## User stories
- As a team member in the project Zalo group, I want to ask "status of all projects" and get a short answer, so that I can follow progress from my phone.
- As a confirmer, I want to answer "#12 1" in the group, so that the stuck agent resumes without opening the dashboard.
- As a deploy approver, I want deploy actions, including answers to a deploy project's questions, to need my confirmation specifically, so that nobody else can trigger a deployment from the group.
- As the admin, I want messages from unknown groups ignored and nothing sensitive (paths, URLs, code, logs, tokens) sent to Zalo, so that the bot cannot leak data or be driven by outsiders.

## Requirements
### Functional
- **Step 1, before any code (half a day):** verify against Zalo's current official documentation and record in `docs/architecture/zalo-channel.md`: Zalo Bot Platform vs Official Account; whether a bot can join a normal group and read every message or only mentions; long polling vs webhook only; signature scheme; rate limits, message windows, quotas and paid tiers; token lifetime/refresh. Every item is unverified until then.
- Do not use unofficial libraries that drive a personal Zalo account (ToS breach, ban risk, and a shell-capable agent sits behind the bot).
- **Telegram pilot only if** step 1 shows Zalo groups are blocked, gated, paid, or slow to approve; then the same adapter shape is built for Telegram first (about 1.5 days) to prove the seam. Otherwise go straight to Zalo.
- **Authorization (config only, no user tables):** `CHAT_ZALO_GROUPS` (allowed group ids; others ignored silently), `CHAT_CONFIRMERS` (channel user ids allowed to answer, run, abandon and confirm), `CHAT_DEPLOY_APPROVERS` (subset allowed to confirm actions on `deploy` projects, and the only members allowed to answer or abandon a `deploy` project's input request, since the answer becomes the prompt of an agent that can deploy). Everyone else in an allowed group is read-only (status questions and free text only). Implemented in the core's `authorize(channel, author, capability)`.
- **Confirmation** always uses a request code or action code (`#12 1`, `confirm A7`), never a bare "yes". The confirmer id is stored in the audit log and `answered_by`.
- **Redaction:** external conversations always use the digest's `external` view; outbound text is passed through redaction (token-like patterns masked, no absolute paths, URLs, result text, status-file content or log text).
- **Rate limit:** about 10 messages per minute per user (excess ignored with one notice); LLM turns from Zalo count toward the daily cap.
- **Adapter** (`src/channels/zalo.js`, ~150–250 lines): inbound via long polling or a webhook mounted before `express.json` with a raw body, signature check, replay window and dedupe by event id; conversation id `zalo:<group id>`; outbound send for every message `subscribeOutbound` delivers to a `zalo:` conversation; plain-text formatting with numbered options ("Reply `#12 1` for option 1"); bot token from an env var in v1 (encrypted storage via `src/secrets.js` only if the token must be refreshed).
- The notifier posts to `zalo:<group>` conversations too, once configured.
- **Dashboard:** the chat page gets a conversation selector listing `web` and each `zalo:<group>` conversation; Zalo conversations are read-only there (task 005).

### Non-functional
- Security: webhook signature verified on the raw body; replays older than the window rejected; unknown groups never get a reply (no information leak); secrets never logged.
- Privacy: the admin explicitly accepts that redacted status text goes to Zalo's servers (open question Q3).
- Reliability: inbound dedupe so a redelivered event never answers twice; outbound send failures retried with backoff (max 3) and logged.
- Exposure: only the webhook path is exposed through the reverse proxy (documented), if webhook mode is used.

## Acceptance criteria
- [ ] AC1: `docs/architecture/zalo-channel.md` answers every step-1 question with a link to the official doc section and a dated go/no-go decision (Zalo direct or Telegram pilot), recorded in an ADR.
- [ ] AC2: Given a message from a group not in `CHAT_ZALO_GROUPS`, then nothing is stored and nothing is replied.
- [ ] AC3: Given a read-only member sends `#12 1`, `/run …` or confirms an action, then it is refused with "not allowed" and nothing executes; given a confirmer does it, then it executes and the audit actor is `zalo:<user id>`.
- [ ] AC4: Given an action on a `deploy` project, or an answer/abandon (`#12 1`, `/answer`, `/abandon`) for a `deploy` project's request, then only a member of `CHAT_DEPLOY_APPROVERS` can confirm or send it; a confirmer who is not an approver is refused with "deploy approver needed" and nothing executes.
- [ ] AC5: Given any outbound message to a Zalo conversation, then it contains no absolute path, URL, job result text or token-like string (redaction applied), and `/status` uses the external digest view.
- [ ] AC6: Given a webhook request with a bad signature or outside the replay window, then 401/400 and nothing stored; given the same valid event twice, then it is processed once.
- [ ] AC7: Given a user sends more than 10 messages in a minute, then the extra messages are ignored after one "slow down" notice.
- [ ] AC8: Given a job needs input, then the allowed group receives "#12 project-a needs your answer: … Reply #12 <n> or #12 <text>" with numbered options.
- [ ] AC9: Given an admin opens the dashboard chat page, then a conversation selector lists `web` and every `zalo:<group>` conversation, and a Zalo conversation is shown read-only (author ids visible, composer hidden).

## E2E scenarios
- **E2E-1** (AC8, AC3): As a confirmer in the test Zalo group, I want to receive a "needs your answer" message and reply `#N 1`, so that the resume job starts and "#N resolved" arrives later.
- **E2E-2** (AC3): As a read-only member, I want to reply `#N 1`, so that I am told I am not allowed and nothing runs.
- **E2E-3** (AC5): As a group member, I want to ask `/status`, so that I get project states without any paths, URLs or result text.
- **E2E-4** (AC2): As a member of a group that is not allow-listed, I want to send `/status`, so that the bot stays silent.
- **E2E-5** (AC4): As a confirmer who is not a deploy approver, I want to confirm a deploy action, so that I am refused, while a deploy approver can confirm it.
- **E2E-6** (AC4): As a confirmer who is not a deploy approver, I want to answer `#N 1` for a request of a deploy project, so that I am refused with "deploy approver needed" and no resume job starts; a deploy approver's answer creates the card they then confirm.
- **E2E-7** (AC9): As an admin, I want to open the dashboard chat and pick the `zalo:<group>` conversation, so that I see the group's messages read-only with author ids.

E2E setup: needs a real test Zalo group and the knobs `E2E_ZALO_GROUP`, `E2E_ZALO_CONFIRMER`, `E2E_ZALO_APPROVER`, `E2E_ZALO_READONLY` (scenarios skipped when unset); requests come from `E2E_NEEDS_INPUT_PROMPT`; the dashboard part is driven by the tester agent's browser tool ([existing-source-folder](existing-source-folder.md) Q7). Knobs: [E2E harness and knobs](../architecture/in-place-projects-and-orchestrator.md#e2e-harness-and-knobs).

## Out of scope
- Full user accounts, roles tables, per-project ACLs and group-to-project scoping (only if the allow-lists prove insufficient).
- Four-eyes rule (proposer ≠ confirmer) for deploy projects (optional, after v1).
- Rich interactive buttons in Zalo (plain text in v1).
- An MCP server exposing cloud-agent tools to Claude Desktop.
- Channel secrets table (env var token in v1).

## UI / UX notes
- No dashboard changes beyond a conversation selector on the chat page that shows `zalo:<group>` conversations read-only (author ids shown; task 005). Formatting in Zalo: plain text, numbered options, codes in every actionable message.

## API / data changes
- New env vars: `CHAT_ZALO_GROUPS`, `CHAT_CONFIRMERS`, `CHAT_DEPLOY_APPROVERS`, `ZALO_BOT_TOKEN` (name final after step 1), `ZALO_WEBHOOK_SECRET` (if webhook mode). These must be added to the service-secret strip list for claude/git env.
- New admin route `GET /admin/api/chat/conversations` (distinct conversation ids with last message time).
- Optional route `POST /channels/zalo/webhook` (raw body, no x-api-key, signature-verified), mounted before `express.json`.
- Dedupe store for event ids (small table or in-memory LRU with TTL, decided in task 003).
- `chat_messages.conversation_id` values `zalo:<group id>`; `author` = Zalo user id.

## Open questions
- Q1: Do you already have a Zalo Official Account or a Zalo Bot, and must the bot live in a normal group chat? **Recommended default:** check the Zalo Bot Platform docs first (task 001); Telegram pilot only if Zalo group bots are blocked or paid. Assumption: Zalo Bot Platform, normal group.
- Q2: Who in the group may answer, run, or approve deploys? **Recommended default:** a named confirmer allow-list, a smaller deploy-approver list, everyone else read-only. **Answer (user, 2026-12-06):** allow-lists: named confirmers, a smaller deploy-approver list, everyone else read-only.
- Q3: Is it acceptable that redacted project status text goes to Zalo's servers? **Recommended default:** yes for redacted status and questions only; no code, logs or paths. **Answer (user, 2026-12-06):** yes, redacted status only (no code, logs or paths).
- Q4: Should agent questions (which may contain code snippets) be sent to Zalo? **Recommended default:** yes, clipped to 200 chars and redacted; the full question stays on the dashboard. Assumption: as stated.
- Q5: Webhook or polling? **Recommended default:** polling if Zalo offers it (no public endpoint needed), otherwise a webhook exposed only on its path. Assumption: decided by task 001 findings.
- Q6: May any confirmer answer a `deploy` project's request? **Recommended default:** no; answers and abandons on deploy projects need `confirm_deploy` (a deploy approver), because the answer becomes the prompt of an agent that can deploy. Assumption: approvers only.
- Q7: How does task 005 (conversation selector) treat the project conversations (`project:<id>`) added by [orchestrator-chat](orchestrator-chat.md) tasks 009–013? **Recommended default:** per orchestrator-chat Q17: 005 AC4 allows posts to `project:<id>` (only `zalo:*` is read-only), and the selector leaves out `project:*` conversations (they live on the repo page). Assumption: as stated; update task 005 when it is picked up.

## Completion checklist
- [ ] [developer] All tasks in [docs/tasks/chat-channel-zalo/](../tasks/chat-channel-zalo/) are `Done`
- [ ] [developer] Every acceptance criterion (AC1–AC9) is met and ticked
- [ ] [tester] All E2E scenarios (E2E-1 to E2E-7) pass against the real service with a test Zalo group
- [ ] [developer] Open questions resolved; adopted defaults recorded as `Assumption:`
- [ ] [developer] `docs/architecture/zalo-channel.md` and the platform ADR exist and are linked above
- [ ] [developer] `progress.md`, README (setup, reverse-proxy note), `.env.example` are up to date
