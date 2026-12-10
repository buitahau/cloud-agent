# 002. Check an existing folder's content when a custom path is set

- **Feature:** [custom-workspace-path](../../features/custom-workspace-path.md)
- **Status:** Todo
- **Assignee:** unassigned
- **Depends on:** 001
- **Branch / PR:** not started (suggested `feat/custom-path-folder-check`)

## Description
When an admin creates a repo with a `workspacePath` that already exists and is not empty, check what is in it before saving: an existing clone of the same remote is adopted; a clone whose `origin` embeds credentials, a clone of another remote (with a hint on how to fix a transport mismatch), a checkout without `origin`, a subfolder of a larger checkout, or unrelated files are refused with a clear 400. This is the "checking the repo is existing or not" part of the requirement. The check is read-only, uses the hardened git env, and runs before the synchronous registry mutation. Task 004 reuses it for path changes.

## Acceptance criteria
- [ ] AC1: Given `workspacePath` does not exist or is an empty folder, then no git command runs and the create proceeds (rules of task 001 still apply).
- [ ] AC2: Given `workspacePath` is a git checkout whose top level (`git rev-parse --show-toplevel`, realpath) equals the folder and whose `origin` URL matches the repo URL under `normalizeRemote`, then 201; the folder and its `.git` are not modified (no write command, `GIT_OPTIONAL_LOCKS=0`).
- [ ] AC3: Given the checkout's `origin` is a different remote under `normalizeRemote` (including the same repo over another transport, e.g. a clone made with `git@github.com:org/repo.git` while the repo URL is `https://github.com/org/repo`, or `file:///x/app.git` versus `/x/app.git`), then 400 `workspacePath is a clone of <origin>, not <repo url>; use that URL as the repo URL (with the matching token or ssh key), or change the folder's origin with: git remote set-url origin <repo url>`, where both URLs have any userinfo replaced by `…@`; given the checkout has no `origin`, then 400 `workspacePath is a git repo without an origin remote`. Assumption (Q10): the exact-match rule is kept, because `git fetch origin` uses the folder's origin.
- [ ] AC4: Given the folder is non-empty and is not a git top level (no `.git`, or a subfolder of a larger checkout), then 400 `workspacePath is not empty and is not a clone of this repo`.
- [ ] AC5: Given git fails on the folder (e.g. "dubious ownership", timeout after 10 s, git missing), then 400 `workspacePath could not be read by git: <last stderr line>` and, for dubious ownership, the hint `run: git config --global --add safe.directory <path>` as the service user.
- [ ] AC6: Given two creates race on the same new path, then exactly one succeeds and the other gets 409 (the async check does not bypass the synchronous overlap check of task 001).
- [ ] AC7: Given the folder's `origin` URL contains credentials (an `http(s)://` URL with any user or password, or an `ssh://` URL with a password; the plain ssh user such as `git@` is not a credential), then 400 `workspacePath origin contains credentials; remove them with: git remote set-url origin <origin without userinfo>`, whether or not the remote matches the repo URL (this check runs before the AC2/AC3 comparison); the credentials appear in no response, log line or audit row. Assumption (Q9): refuse, because a token stored in the folder's `.git/config` would bypass the repo's stored token (rotate/drop) and be readable and usable by claude.

## Implementation notes
- `src/gitSync.js`: new `inspectFolder(dir, { repoUrl, secretEnvNames, timeoutMs, run })` → `{ state: 'missing'|'empty'|'same-remote'|'other-remote'|'origin-credentials'|'no-origin'|'not-a-clone'|'git-error', origin?, error? }` (`origin` always redacted), built like `readGitInfo` (`buildGitEnv` with `repoUrl: dir`, `GIT_OPTIONAL_LOCKS=0`, `git -C`-free `cwd`, commands `rev-parse --show-toplevel` and `config --get remote.origin.url`; no `remote get-url`, which can apply `insteadOf` from a planted config, use `config --get` and compare raw + normalized). Never throws.
- `src/admin.js` create handler: after body parsing, when `workspacePath` is given, resolve it with `validateWorkspacePath` (task 001), await `inspectFolder` (capped at 10 s), turn a refusing state into a 400 `RepoMutationError` with `problems`, then call the synchronous `registry.create`. Keep the registry mutation synchronous (see the header comment of `src/repoRegistry.js`).
- Redaction helpers next to `originOf` in `src/secrets.js`: `hasUrlCredentials(url)` (AC7 rule: any userinfo in `http(s)://`, a password in `ssh://`; scp-like `user@host:path` is never a credential) and `redactUrl(url)` (userinfo → `…@`; `stripUrlCredentials(url)` for the `set-url` hint in AC7). The raw origin never leaves `inspectFolder`.
- Export the origin read and comparison as their own functions (e.g. `readFolderOrigin(dir, opts)` running `config --get remote.origin.url`, and `sameRemote(origin, repoUrl)`), plus the AC3/AC7 message builders, so task 003 uses exactly the same rules and hints at job time for custom folders.
- `createGitSync` keeps its own job-time checks (task 003); this task only adds the early, readable refusal.

## Unit tests
- `test/gitSync.test.js`: `inspectFolder` for each state with real temp git repos from `test-support/gitFixture.js` (AC1–AC4, AC7); a clone made with `file://<bare>` while the repo URL is `<bare>` → `other-remote` (AC3); argv assertion that only `rev-parse` and `config --get` run (AC2); fake `run` returning a dubious-ownership stderr and a timeout (AC5).
- `test/server.test.js` or `test/repoRegistry.test.js` (admin route level): 201 for same remote; 400 texts for other remote (with an origin containing `user:secret@` asserting the secret is absent from body and logs), no origin, non-git, subfolder of a checkout, git error (AC2–AC5); two concurrent creates on one path → one 201, one 409 (AC6); the AC3 message contains both URLs and the `git remote set-url origin <repo url>` hint (AC3); an origin `https://x-access-token:ghp_secret@host/org/repo` → 400 AC7 text with `https://host/org/repo` in the hint, for a matching and a non-matching repo URL, and `ghp_secret`/`x-access-token` absent from body, logs and audit (AC7).
- `test/secrets.test.js`: `hasUrlCredentials` true for `https://u@h/p`, `https://u:p@h/p`, `ssh://u:p@h/p`; false for `git@h:o/r.git`, `ssh://git@h/o/r`, `https://h/p`, a local path; `redactUrl` and `stripUrlCredentials` outputs (AC3, AC7).

## E2E scenarios
- **E2E-1** (AC2): As an admin, I want to `git clone` a local bare repo into a temp folder by hand and create a repo with that `url` and `workspacePath`, so that I get 201 and the folder is unchanged (same HEAD, same files).
- **E2E-2** (AC3, AC4): As an admin, I want to create a repo pointing at a clone of a different bare repo, and then at a folder holding only a `notes.txt`, so that each create returns 400 with the matching `workspacePath …` problem and no repo is added.
- **E2E-3** (AC3): As an admin, I want to clone a bare repo by hand with a `file://` URL and create a repo with the plain-path URL of the same bare repo, then run the `git remote set-url origin <repo url>` command from the error and create again, so that the first create returns 400 with the "use that URL as the repo URL … or change the folder's origin" hint and the second returns 201.
- **E2E-4** (AC7): As an admin, I want to set a hand-made clone's origin to `https://x-access-token:secret123@example.invalid/org/repo` and create a repo pointing at it, so that I get 400 "origin contains credentials" with the hint showing `https://example.invalid/org/repo`, `secret123` appears nowhere in the response, and no repo is added (no network needed; the check is read-only).

## Completion checklist
- [ ] [developer] Every acceptance criterion implemented and ticked in `## Acceptance criteria`
- [ ] [developer] Unit tests written for every AC and passing (`npm test`)
- [ ] [developer] Lint (N/A, none configured), type-check (`npm run test:web`) and build (`npm run build`) pass
- [ ] [developer] A test asserts that no response, log line or audit row contains the credentials of a folder's `origin` (AC3, AC7)
- [ ] [developer] `inspectFolder`, `readFolderOrigin`, `sameRemote`, `hasUrlCredentials` and the AC3/AC7 message builders are exported for reuse by task 003
- [ ] [tester] Every E2E scenario automated in `test/e2e.test.js` ("custom workspace path" block) and passing against the real service (API-level; no browser flow in this task)
- [ ] [reviewer] Reviewed; no unresolved 🔴 Must fix or 🟡 Should fix comments
