// src/protocol.js
// The needs-input protocol, appended to the system prompt of every NEW claude run. A resume run does not send it
// again: the session's system-prompt snapshot already holds it (docs/architecture/claude-cli-contract.md, item 5).
// v2 adds: commit often, the "Message from <actor>" turn, (no "wait for background tasks" line: the CLI waits itself,
// contract item 15). Bump PROTOCOL_VERSION whenever the text changes.

export const PROTOCOL_VERSION = 2;

export const PROTOCOL = 'You run unattended. If you cannot continue without a human decision, stop and end your final message with '
  + '`NEEDS_INPUT: <question>` and optionally a next line `OPTIONS: a | b | c`. Do not guess irreversible or ambiguous decisions. '
  + 'On long tasks, commit your work to git often, and never push unless the task says so. '
  + 'A turn that starts with "Message from <actor> while you were working:" is a user message: take it into account before continuing.';
