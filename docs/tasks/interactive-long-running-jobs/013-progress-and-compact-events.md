# 013. Progress and compaction events, live progress line

- **Feature:** [interactive-long-running-jobs](../../features/interactive-long-running-jobs.md)
- **Status:** Todo
- **Assignee:**
- **Depends on:** 001 (compaction line shape), 011 recommended
- **Branch / PR:** `feat/progress-events`

## Description
On a long run the admin needs to see that it is alive and how far it got. While claude runs, emit a `progress` event every 30 s with elapsed time, turns, tokens so far, the last tool name and the time since the last output. Map the compaction line (shape from contract item 14) to a `compact` event. The job page shows a progress line and renders `compact` as a notice.

## Acceptance criteria
- [ ] AC1: While a job is `running`, a `progress` event `{ elapsed_ms, turns, input_tokens, output_tokens, last_tool, silent_ms }` is emitted every 30 s and once at the end of the run; `turns` counts assistant messages, tokens sum the `usage` of assistant lines; no `progress` events are emitted for queued/pulling jobs.
- [ ] AC2: The last progress snapshot is stored on the job (`progress`) and returned by the job APIs, so a page that opens mid-run shows it at once.
- [ ] AC3: A compaction line in the stream (per contract item 14) becomes a `compact` event `{ trigger, pre_tokens }` (fields as available); unknown shapes yield nothing.
- [ ] AC4: The job page shows under the header "Running 2h 14m · 312 turns · 1.2M tokens · last tool: Bash · silent 12s" for running jobs (updated by `progress` events and a 1 s local clock); `progress` events are not listed in the event stream; `compact` shows as a small notice "Context compacted".
- [ ] AC5: The `/running` chat command shows turns and last tool next to elapsed and silent time.

## Implementation notes
- `src/claudeRunner.js`: track turns, usage and last tool in `onStdoutLine`; `toEvents` maps the compaction line; a `setInterval(30_000)` per run (cleared in `finally`) calls `onEvent('progress', …)`; `src/worker.js` stores the snapshot via `store.update(id, { progress })` (add to patch keys, not persisted on every tick, persisted at transition).
- `web/src/api/types.ts` (`EVENT_TYPES` + data map), `web/src/pages/JobPage.tsx`, `web/src/components/EventStream.tsx`.
- `src/chat/commands.js` `/running` text.
- `test-support/fake-claude.js`: mode `compact` (emits the recorded compaction line), and `usage` fields on assistant lines.

## Unit tests
- `test/claudeRunner.test.js`: progress interval with fake timers, counts and tokens, final progress (AC1); compaction mapping and unknown shape (AC3).
- `test/worker.test.js`: `progress` stored and returned by `toPublic` (AC2).
- `test/chatCommands.test.js`: `/running` text (AC5).
- Web: formatter unit test (durations, token units) (AC4).

## E2E scenarios
- **E2E-1** (AC1, AC4): As an admin, I want to open a running job (fake `long` mode), so that the progress line shows elapsed time, turns and last tool and updates without reload (feature E2E-14).
- **E2E-2** (AC3, AC4): As an admin, I want to see when the agent's context was compacted (fake `compact` mode), so that the event stream shows "Context compacted".

## Completion checklist
- [ ] [developer] Every acceptance criterion (AC1–AC5) implemented and ticked in `## Acceptance criteria`
- [ ] [developer] Unit tests written for every AC and passing (`npm test`)
- [ ] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass
- [ ] [developer] README event types list updated (`progress`, `compact`)
- [ ] [tester] Every E2E scenario (E2E-1, E2E-2) automated and passing in headless Chrome
- [ ] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments
