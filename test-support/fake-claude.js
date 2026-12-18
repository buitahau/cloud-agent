#!/usr/bin/env node
// test-support/fake-claude.js — stand-in for the `claude` CLI in tests (set CLAUDE_BIN / claudeBin to this path).
// Lives outside test/ because Node 18's `node --test test/` executes EVERY .js file under a dir named "test".
// This file is COMPLETE (not a stub) — it is part of the test contract. Mirrors claude 2.1.x output shapes.
//
// Supported invocations:
//   fake-claude --version                      -> "0.0.0-fake (Claude Code)", exit 0
//   fake-claude --help                         -> option lines for DEFAULT_HELP_FLAGS (like 2.1.336, no --max-turns), exit 0
//                                                 FAKE_CLAUDE_HELP_FLAGS="--a,--b" -> list exactly these
//                                                 FAKE_CLAUDE_HELP=fail -> stderr "fake help failure", exit 1
//   fake-claude auth status --json             -> {"loggedIn":true,"authMethod":"claude.ai",...}, exit 0
//                                                 FAKE_CLAUDE_AUTH=logged_out -> loggedIn:false, exit 1
//                                                 FAKE_CLAUDE_AUTH=api_key -> loggedIn:true, authMethod "api_key", exit 0
//   fake-claude -p [flags...]  (prompt on stdin, or as last positional arg)
//
// -p behaviour is chosen by a directive in the prompt "[[fake:<mode>]]" or else env FAKE_CLAUDE_MODE (default "success"):
//   success          result = "echo: <prompt>", exit 0
//   cat=<relpath>    result = contents of <cwd>/<relpath> (T5: "[[fake:cat=MARKER.txt]]"), exit 0; missing file -> error
//   error            is_error:true, subtype "error_during_execution", exit 1
//   max_turns        is_error:true, subtype "error_max_turns", no result text, errors[], exit 1
//   needs_input      result ends with "NEEDS_INPUT: <question>" + "OPTIONS: a | b"; needs_input=no_options omits OPTIONS
//   usage_limit[=<iso>]  is_error:true, api_error_status 429, result "Claude usage limit reached. Your limit resets at <iso>" (no time without =<iso>), exit 1
//   garbage          non-JSON on stdout, "boom" on stderr, exit 2
//   stderr           3 lines on stderr ("fake stderr line 1..3"), then success
//   sleep=<sec>      spawns a grandchild `sleep <sec>` (same process group), writes "<selfPid> <grandchildPid>"
//                    to $FAKE_CLAUDE_PIDFILE if set, waits for it, then success. Used for T10 tree-kill.
//   idle=<sec>       prints the init line, then nothing for <sec> s, then success (idle-timeout tests)
//   active=<sec>     the stream prelude (init, two assistant lines with usage, a Bash tool_use), then silent for <sec> s, then success
//                    (a running job with turns, tokens and a last tool, for the progress line: interactive-long-running-jobs 013)
//   long=<n>         n assistant lines, 100 ms apart, then success (long run that keeps streaming)
//   compact[=<trigger>]  like stream, with the system/compact_boundary line (contract item 14) after the first assistant line
//   junk             creates junk.txt, junkdir/a.txt, node_modules/keep.txt in cwd and modifies a tracked
//                    file README.md (appends a line) if present, then success. Used for T12.
//   pwd              result = process.cwd()
//   stream           (with --output-format stream-json) prints the event lines ONE BY ONE with ~150ms gaps,
//                    so tests can observe live SSE delivery; then the result line.
//   background=<open|done|open-orphan|orphan|orphan-hang>  (contract item 15 shapes, no pids in the stream)
//                    open: reports a background task (system/background_tasks_changed) and leaves it open at the result line,
//                      with a detached sleeper (own process group) that a sweep must kill; done: the task completes
//                      (empty list) before the result line; open-orphan: like open, but the sleeper is re-parented away
//                      from fake claude (`setsid sleep 600 &`); open-orphan-hang: open-orphan but with the init line printed first, then hangs
//                      like orphan-hang (an interrupt test: a started run with a task open); orphan: no background task is reported, only the
//                      re-parented sleeper (an agent-started `nohup`); orphan-hang: orphan, then hangs (timeout tests). The sleeper pid goes to $FAKE_CLAUDE_PIDFILE.
// `--input-format stream-json` (task 027, contract item 11): the prompt is NDJSON user lines on stdin, read until EOF. A line that arrives
//   while a turn runs is folded into it (no second result); a line after a result starts a new turn. Each turn prints init (first turn only),
//   one assistant text "got: <text>", then a result "echo: <texts of the turn>". A "[[fake:slow=<sec>]]" line makes the turn last <sec> s.
//   The process exits 0 once stdin ended and the running turn is done; SIGINT exits 130. The record line's `stdin` is the first line's text.
//   "[[fake:linger=<sec>]]" (E2E, live-input 027 AC3): after the result line the process stays alive for <sec> s with stdin already at EOF, so a
//   message sent in that window finds the stream closed. If $FAKE_CLAUDE_RESULT_MARK is set, the file is written right after the result line.
// With `--output-format stream-json` every mode prints NDJSON: system/init, assistant (thinking + text + tool_use),
// user (tool_result), then the result line. With `--output-format json` (auth probe) only the result object.
// FAKE_CLAUDE_AUTH=invalid makes every -p call return the real 401 shape (is_error:true, exit 1) — T1.
// Session and structured-output behaviour (see docs/architecture/claude-cli-contract.md, claude 2.1.336):
//   --session-id <id> / --resume <id> (or -r <id>)   <id> is reported as session_id (init and result), and the result line
//                    carries fake_session_flags { session_id, resume, append_system_prompt } (value or null).
//                    Like the real CLI, --resume works from any cwd.
//   --json-schema <s>  success mode only: structured_output = $FAKE_CLAUDE_STRUCTURED (JSON, default {}; for a schema with a
//                    `reply` field, {reply: "fake reply: <last prompt line>"}),
//                    result = the same object as a JSON string. The schema is not validated.
//   Headless claude has no AskUserQuestion tool, so no mode emits it.
// SIGINT (contract item 12, task 017): the process stops at once with exit 130 and prints NO result line (the real CLI exits 0 with
//   an error_during_execution or success result line; the service classifies by "we sent SIGINT", so both must work). Only the
//   leader gets the signal; its grandchildren (sleep, background sleepers) are left for the orphan sweep, as with a real tool child.
// If $FAKE_CLAUDE_SESSION_DIR is set, every -p run records its session in <dir>/<session id>.json { session_id, runs, interrupted }
//   (runs counts the invocations, interrupted is true once a run of it got SIGINT), and the result line carries
//   fake_session { runs, resumed, previous_interrupted }: so a test can tell that `--resume <id>` continued the interrupted session.
// If $FAKE_CLAUDE_RECORD is set, appends one JSON line per invocation:
//   { argv, cwd, stdin, env: { CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY, CLAUDECODE }, envKeys }
//   (env: values or null; envKeys: sorted names of every variable in its environment, never values)

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const argv = process.argv.slice(2);

function readStdin() {
  if (process.stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { data += c; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

function record(stdin) {
  const file = process.env.FAKE_CLAUDE_RECORD;
  if (!file) return;
  const pick = (k) => (process.env[k] === undefined ? null : process.env[k]);
  fs.appendFileSync(file, JSON.stringify({
    argv,
    cwd: process.cwd(),
    stdin,
    env: {
      CLAUDE_CODE_OAUTH_TOKEN: pick('CLAUDE_CODE_OAUTH_TOKEN'),
      ANTHROPIC_API_KEY: pick('ANTHROPIC_API_KEY'),
      CLAUDECODE: pick('CLAUDECODE'),
    },
    envKeys: Object.keys(process.env).sort(),
  }) + '\n');
}

const STREAM = argv.includes('stream-json');
const flagValue = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : null;
};
const SESSION_FLAGS = {
  session_id: flagValue('--session-id'),
  resume: flagValue('--resume') ?? flagValue('-r'),
  append_system_prompt: flagValue('--append-system-prompt'),
};
const SESSION_ID = SESSION_FLAGS.resume ?? SESSION_FLAGS.session_id ?? '00000000-0000-4000-8000-000000000000';
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const line = (o) => process.stdout.write(JSON.stringify(o) + '\n');

/** The intermediate stream-json lines (everything except the final result). */
function streamLines(prompt) {
  return [
    { type: 'system', subtype: 'init', session_id: SESSION_ID, model: 'fake-model', tools: ['Bash', 'Read'] },
    { type: 'assistant', message: { content: [
      { type: 'thinking', thinking: 'I should look at the repo first.' },
      { type: 'text', text: `Working on: ${String(prompt).slice(0, 80)}` },
      { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } },
    ], usage: { input_tokens: 10, output_tokens: 7 } } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'README.md\n' }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Done looking.' }], usage: { input_tokens: 5, output_tokens: 3 } } },
  ];
}

function emit(obj, code) {
  if (STREAM && !emit.skipPrelude) for (const l of streamLines(emit.prompt)) line(l);
  const full = {
    type: 'result',
    subtype: 'success',
    is_error: false,
    duration_ms: 5,
    num_turns: 1,
    session_id: SESSION_ID,
    total_cost_usd: 0,
    permission_denials: [],
    ...(emit.extra ?? {}),
    ...(Object.values(SESSION_FLAGS).some((v) => v !== null) ? { fake_session_flags: SESSION_FLAGS } : {}),
    ...obj,
  };
  process.stdout.write(STREAM ? JSON.stringify(full) + '\n' : JSON.stringify(full));
  process.exitCode = code;
}

const sessionFile = () => (process.env.FAKE_CLAUDE_SESSION_DIR ? path.join(process.env.FAKE_CLAUDE_SESSION_DIR, `${SESSION_ID}.json`) : null);
function readSession() {
  const f = sessionFile();
  if (!f) return null;
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; }
}
function writeSession(rec) {
  const f = sessionFile();
  if (!f) return;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(rec));
}

const userText = (l) => {
  try {
    const c = JSON.parse(l)?.message?.content;
    return Array.isArray(c) ? c.map((b) => b?.text ?? '').join('') : String(c ?? '');
  } catch { return ''; }
};

/** --input-format stream-json: see the header. */
async function runStreamInput() {
  process.on('SIGINT', () => process.exit(130));
  emit.skipPrelude = true;
  let buf = '';
  let ended = false;
  let turn = null; // { texts, done }
  let turns = 0;
  let first = true;
  const runTurn = async (t) => {
    if (turns === 0) line(streamLines('')[0]);
    turns += 1;
    const slow = /\[\[fake:slow=(\d+(?:\.\d+)?)\]\]/.exec(t.texts.join('\n'));
    const linger = /\[\[fake:linger=(\d+(?:\.\d+)?)\]\]/.exec(t.texts.join('\n'));
    line({ type: 'assistant', message: { content: [{ type: 'text', text: `got: ${t.texts[0]}` }], usage: { input_tokens: 1, output_tokens: 1 } } });
    if (slow) await sleepMs(Number(slow[1]) * 1000);
    emit({ result: `echo: ${t.texts.join('\n')}`, num_turns: t.texts.length }, 0);
    if (linger) {
      if (process.env.FAKE_CLAUDE_RESULT_MARK) fs.writeFileSync(process.env.FAKE_CLAUDE_RESULT_MARK, 'result');
      await sleepMs(Number(linger[1]) * 1000);
    }
    turn = null;
  };
  const exitWhenDone = () => { if (ended && !turn) process.stdin.pause(); };
  const onLine = (l) => {
    if (!l.trim()) return;
    const text = userText(l);
    if (first) { first = false; record(text); }
    if (turn) { turn.texts.push(text); return; }
    turn = { texts: [text] };
    runTurn(turn).then(exitWhenDone);
  };
  process.stdin.setEncoding('utf8');
  await new Promise((resolve) => {
    process.stdin.on('data', (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
    });
    process.stdin.on('end', () => { if (buf.trim()) onLine(buf); ended = true; if (!turn) resolve(); else { const wait = setInterval(() => { if (!turn) { clearInterval(wait); resolve(); } }, 20); } });
    process.stdin.on('error', () => resolve());
  });
}

async function runPrint() {
  if (flagValue('--input-format') === 'stream-json') return runStreamInput();
  // Prompt: stdin, else last positional arg that isn't a flag value.
  let prompt = await readStdin();
  if (!prompt.trim()) {
    const last = argv[argv.length - 1];
    if (last && !last.startsWith('-')) prompt = last;
  }
  record(prompt);
  emit.prompt = prompt;

  const before = readSession();
  const session = { session_id: SESSION_ID, runs: (before?.runs ?? 0) + 1, interrupted: false };
  writeSession(session);
  if (sessionFile()) {
    emit.extra = { fake_session: { runs: session.runs, resumed: SESSION_FLAGS.resume !== null && before !== null, previous_interrupted: before?.interrupted === true } };
  }
  process.on('SIGINT', () => {
    writeSession({ ...session, interrupted: true });
    process.exit(130);
  });

  if (process.env.FAKE_CLAUDE_AUTH === 'invalid') {
    return emit({
      subtype: 'success',
      is_error: true,
      api_error_status: 401,
      result: 'Failed to authenticate. API Error: 401 OAuth access token is invalid.',
    }, 1);
  }

  const m = /\[\[fake:([^\]]+)\]\]/.exec(prompt);
  const directive = m ? m[1] : (process.env.FAKE_CLAUDE_MODE || 'success');
  const [mode, arg] = directive.split('=');

  switch (mode) {
    case 'slow': // slow=<sec>: wait in-process, then behave like success
      await sleepMs(Number(arg || '1') * 1000);
    // falls through
    case 'success': {
      if (!argv.includes('--json-schema')) return emit({ result: `echo: ${prompt}` }, 0);
      // Orchestrator turns (schema with a `reply` field): default to a reply echoing the last prompt line.
      const orchestrator = /"reply"/.test(flagValue('--json-schema') ?? '');
      const structured = process.env.FAKE_CLAUDE_STRUCTURED
        ? JSON.parse(process.env.FAKE_CLAUDE_STRUCTURED)
        : orchestrator ? { reply: `fake reply: ${prompt.trim().split('\n').pop()}` } : {};
      return emit({ result: JSON.stringify(structured), structured_output: structured, num_turns: 2 }, 0);
    }
    case 'needs_input': {
      const options = arg === 'no_options' ? '' : '\nOPTIONS: yes | no';
      return emit({ result: `I need a decision.\nNEEDS_INPUT: Use Postgres 16?${options}` }, 0);
    }
    case 'stream': {
      for (const l of streamLines(prompt)) { line(l); await sleepMs(150); }
      emit.skipPrelude = true;
      return emit({ result: `streamed: ${prompt}` }, 0);
    }
    case 'background': {
      const task = { task_id: 'bg-1', run_id: 'run-1', task_type: 'local_workflow', description: 'fake workflow' };
      const changed = (tasks) => line({ type: 'system', subtype: 'background_tasks_changed', tasks });
      const pidfile = process.env.FAKE_CLAUDE_PIDFILE;
      if (arg === 'open-orphan-hang') line(streamLines(prompt)[0]); // init first, so the run counts as started
      if (arg !== 'orphan' && arg !== 'orphan-hang') {
        line({ type: 'system', subtype: 'task_started', task_id: task.task_id, run_id: task.run_id, task_type: task.task_type, workflow_name: 'fake' });
        changed([task]);
      }
      if (arg === 'open') {
        const child = spawn('sleep', ['600'], { stdio: 'ignore', detached: true });
        child.unref();
        if (pidfile) fs.writeFileSync(pidfile, String(child.pid));
      } else if (arg === 'open-orphan' || arg === 'open-orphan-hang' || arg === 'orphan' || arg === 'orphan-hang') {
        const sh = spawn('sh', ['-c', `setsid sleep 600 & echo $! > "$FAKE_PIDFILE"; exit`], {
          stdio: 'ignore', env: { ...process.env, FAKE_PIDFILE: pidfile ?? '/dev/null' },
        });
        await new Promise((resolve) => sh.on('exit', resolve));
        await sleepMs(100);
      }
      if (arg === 'orphan-hang' || arg === 'open-orphan-hang') {
        if (arg === 'open-orphan-hang') emit.skipPrelude = true;
        await sleepMs(60_000); // never reaches the result: the timeout kills it
      }
      if (arg === 'done') changed([]);
      return emit({ result: `background ${arg}` }, 0);
    }
    case 'pwd':
      return emit({ result: process.cwd() }, 0);
    case 'cat': {
      const p = path.join(process.cwd(), arg || '');
      if (!fs.existsSync(p)) return emit({ subtype: 'error_during_execution', is_error: true, result: `no such file: ${arg}` }, 1);
      return emit({ result: fs.readFileSync(p, 'utf8') }, 0);
    }
    case 'error':
      return emit({ subtype: 'error_during_execution', is_error: true, result: 'fake failure: e2e tests failed' }, 1);
    case 'max_turns':
      return emit({
        subtype: 'error_max_turns', is_error: true, num_turns: 50,
        terminal_reason: 'max_turns', errors: ['Reached maximum number of turns (50)'],
      }, 1);
    case 'garbage':
      process.stdout.write('this is not json\nstill not json\n');
      process.stderr.write('boom\n');
      process.exitCode = 2;
      return undefined;
    case 'stderr':
      process.stderr.write('fake stderr line 1\nfake stderr line 2\nfake stderr line 3\n');
      return emit({ result: `echo: ${prompt}` }, 0);
    case 'idle': {
      line(streamLines(prompt)[0]);
      await sleepMs(Number(arg || '1') * 1000);
      emit.skipPrelude = true;
      return emit({ result: `idled ${arg}s` }, 0);
    }
    case 'active': {
      for (const l of streamLines(prompt)) line(l);
      await sleepMs(Number(arg || '1') * 1000);
      emit.skipPrelude = true;
      return emit({ result: `active ${arg}s` }, 0);
    }
    case 'long': {
      const n = Number(arg || '5');
      line(streamLines(prompt)[0]);
      for (let i = 1; i <= n; i++) {
        line({ type: 'assistant', message: { content: [{ type: 'text', text: `step ${i}` }], usage: { input_tokens: 2, output_tokens: 1 } } });
        await sleepMs(100);
      }
      emit.skipPrelude = true;
      return emit({ result: `long ${n}` }, 0);
    }
    case 'compact': { // the compaction line of contract item 14, between two assistant lines
      const [init, ...rest] = streamLines(prompt);
      line(init);
      line(rest[0]);
      line({ type: 'system', subtype: 'status', status: 'compacting' });
      line({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: arg || 'manual', pre_tokens: 24813, post_tokens: 7300, cumulative_dropped_tokens: 17513, duration_ms: 3723 } });
      for (const l of rest.slice(1)) line(l);
      emit.skipPrelude = true;
      return emit({ result: 'compacted' }, 0);
    }
    case 'usage_limit': // usage_limit[=<iso reset>]: the subscription usage limit (contract item 13 fallback shape)
      return emit({
        subtype: 'success', is_error: true, api_error_status: 429,
        result: arg ? `Claude usage limit reached. Your limit resets at ${arg}` : 'Claude usage limit reached.',
      }, 1);
    case 'junk': {
      const cwd = process.cwd();
      fs.writeFileSync(path.join(cwd, 'junk.txt'), 'junk\n');
      fs.mkdirSync(path.join(cwd, 'junkdir'), { recursive: true });
      fs.writeFileSync(path.join(cwd, 'junkdir', 'a.txt'), 'junk\n');
      fs.mkdirSync(path.join(cwd, 'node_modules'), { recursive: true });
      fs.writeFileSync(path.join(cwd, 'node_modules', 'keep.txt'), 'kept by clean -e node_modules\n');
      const readme = path.join(cwd, 'README.md');
      if (fs.existsSync(readme)) fs.appendFileSync(readme, 'dirty change\n');
      return emit({ result: 'made junk' }, 0);
    }
    case 'sleep': {
      const secs = Number(arg || '30');
      const child = spawn('sleep', [String(secs)], { stdio: 'ignore' });
      if (process.env.FAKE_CLAUDE_PIDFILE) {
        fs.writeFileSync(process.env.FAKE_CLAUDE_PIDFILE, `${process.pid} ${child.pid}`);
      }
      await new Promise((resolve) => child.on('exit', resolve));
      return emit({ result: `slept ${secs}s` }, 0);
    }
    default:
      return emit({ subtype: 'error_during_execution', is_error: true, result: `unknown fake mode: ${mode}` }, 1);
  }
}

const DEFAULT_HELP_FLAGS = [
  '--print', '--output-format', '--verbose', '--permission-mode', '--session-id', '--resume',
  '--append-system-prompt', '--tools', '--safe-mode', '--no-session-persistence', '--strict-mcp-config',
  '--json-schema', '--model', '--max-budget-usd', '--restricted', '--input-format',
];

async function main() {
  if (argv[0] === '--help') {
    record('');
    if (process.env.FAKE_CLAUDE_HELP === 'fail') {
      process.stderr.write('fake help failure\n');
      process.exitCode = 1;
      return;
    }
    const flags = process.env.FAKE_CLAUDE_HELP_FLAGS?.split(',') ?? DEFAULT_HELP_FLAGS;
    process.stdout.write(`Usage: claude [options] [prompt]\n\nOptions:\n${flags.map((f) => `  ${f} <value>  Fake option\n`).join('')}`);
    return;
  }
  if (argv[0] === '--version') {
    process.stdout.write('0.0.0-fake (Claude Code)\n');
    return;
  }
  if (argv[0] === 'auth' && argv[1] === 'status') {
    record('');
    if (process.env.FAKE_CLAUDE_AUTH === 'logged_out') {
      process.stdout.write(JSON.stringify({ loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' }, null, 2) + '\n');
      process.exitCode = 1;
      return;
    }
    const authMethod = process.env.FAKE_CLAUDE_AUTH === 'api_key' ? 'api_key' : 'claude.ai';
    process.stdout.write(JSON.stringify({ loggedIn: true, authMethod, apiProvider: 'firstParty' }, null, 2) + '\n');
    return;
  }
  if (argv.includes('-p') || argv.includes('--print')) {
    await runPrint();
    return;
  }
  process.stderr.write(`fake-claude: unsupported invocation: ${argv.join(' ')}\n`);
  process.exitCode = 64;
}

main();
