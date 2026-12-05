# 003. Include the project's status file in single-project digests

- **Feature:** [project-status-digest](../../features/project-status-digest.md)
- **Status:** Todo
- **Assignee:** developer
- **Depends on:** 002
- **Branch / PR:** `feat/digest-status-file` (PR not opened yet)

## Description
When the digest is built for one project, read the head of its `status_file` safely and include it, so "feature status of project B" can be answered from a file the project's agents maintain.

## Acceptance criteria
- [ ] AC1: With `project` set and `status_file` configured, the admin digest entry has `status_text` = the first 4 kB of the file (UTF-8, cut at a character boundary) and `status_truncated: true|false`.
- [ ] AC2: The file is resolved as `realpath(join(workspaceDir, status_file))` and must be inside `realpath(workspaceDir)`; a symlink escaping the workspace, a directory, or a missing file gives `status_text: null` and one log line.
- [ ] AC3: The full (multi-project) digest and the external view never include `status_text`.
- [ ] AC4: `started` is true when the status file exists, even with no jobs.

## Implementation notes
- Read with `fs.openSync` + `readSync` of 4 kB (do not read whole large files). Reuse `isSameOrInside`.
- Inject a `readStatusFile(repo)` function into `buildDigest` so the core stays pure and testable.

## Unit tests
- `test/digest.test.js`: 10 kB file truncated (AC1); symlink escape, directory, missing (AC2); full and external views exclude it (AC3); `started` from file (AC4).

## E2E scenarios
- **E2E-1** (AC1): As an admin, I want to fetch the digest for a project whose folder has `STATUS.md`, so that its status text is shown.

## Completion checklist
- [ ] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria`
- [ ] [developer] Unit tests written for every AC and passing (`npm test`)
- [ ] [developer] Lint (N/A in this project), type-check (`npm run test:web`) and build (`npm run build`) pass
- [ ] [tester] Every E2E scenario automated in `test/e2e.test.js` and passing against the real service (`npm run test:e2e`)
- [ ] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments
