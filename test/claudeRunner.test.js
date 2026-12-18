// Covers: T9 (failure reported), T10 (timeout -> status timeout + process killed), JSON parsing, flags/env.
// Two styles: stub `run` (pure classification) and real runProcess + test-support/fake-claude.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  createClaudeRunner, buildClaudeArgs, buildClaudeEnv, parseClaudeJson, classifyClaudeRun,
} from '../src/claudeRunner.js';
import { PROTOCOL, PROTOCOL_VERSION } from '../src/protocol.js';
import { FAKE_CLAUDE } from '../test-support/gitFixture.js';
import { detectAttention } from '../src/stuckDetector.js';

/** @returns {import('../src/lib/processRunner.js').RunResult} */
const R = (over = {}) => ({
  code: 0, signal: null, stdout: '', stderr: '', timedOut: false, aborted: false,
  truncated: false, spawnError: null, durationMs: 1, ...over,
});
const resultJson = (over = {}) => ({
  type: 'result', subtype: 'success', is_error: false, result: 'hi', session_id: 's1',
  total_cost_usd: 0.01, num_turns: 1, duration_ms: 10, ...over,
});

function tmpdir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'cr-')); }
const baseOpts = { claudeBin: FAKE_CLAUDE, permissionMode: 'bypassPermissions', maxTurns: 50, timeoutMs: 10_000, killGraceMs: 200 };

test('buildClaudeArgs exact vector (prompt NOT in argv)', () => {
  assert.deepEqual(buildClaudeArgs({ permissionMode: 'bypassPermissions', maxTurns: 50 }),
    ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'bypassPermissions', '--max-turns', '50']);
});

test('buildClaudeEnv strips API key / auth token / OAuth token / nesting vars so the machine login is used; no mutation', () => {
  const base = {
    PATH: '/bin', ANTHROPIC_API_KEY: 'a', ANTHROPIC_AUTH_TOKEN: 'b', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli',
    CLAUDE_CODE_OAUTH_TOKEN: 'pre', KEEP: 'x',
  };
  const snapshot = { ...base };
  const env = buildClaudeEnv(base);
  assert.deepEqual(env, { PATH: '/bin', KEEP: 'x' });
  assert.deepEqual(base, snapshot);
});

test("buildClaudeEnv hides service secrets and the repos' tokenEnv names; no mutation", () => {
  const base = {
    PATH: '/bin', API_KEY: 'k', ADMIN_PASSWORD: 'p', MASTER_KEY: 'm', MASTER_KEY_PREVIOUS: 'mp', GIT_TOKEN: 't',
    GIT_TOKEN_WEB: 'w', MY_PAT: 'x', ADMIN_USER: 'admin', GIT_AUTHOR_NAME: 'a', KEEP: 'x',
  };
  const snapshot = { ...base };
  assert.deepEqual(buildClaudeEnv(base, ['MY_PAT']), { PATH: '/bin', ADMIN_USER: 'admin', GIT_AUTHOR_NAME: 'a', KEEP: 'x' });
  assert.equal(buildClaudeEnv(base).MY_PAT, 'x');
  assert.deepEqual(base, snapshot);
});

test('parseClaudeJson: single object; warning lines before JSON; garbage -> null; non-result object -> null', () => {
  const obj = resultJson();
  assert.deepEqual(parseClaudeJson(JSON.stringify(obj)), obj);
  assert.deepEqual(parseClaudeJson(`\n  ${JSON.stringify(obj)}  \n`), obj);
  assert.deepEqual(parseClaudeJson(`Warning: something\n{not json\n${JSON.stringify(obj)}\n`), obj);
  assert.equal(parseClaudeJson('this is not json\nstill not'), null);
  assert.equal(parseClaudeJson(''), null);
  assert.equal(parseClaudeJson(JSON.stringify({ type: 'assistant', is_error: false })), null);
  assert.equal(parseClaudeJson(JSON.stringify({ type: 'result' })), null);
  assert.equal(parseClaudeJson('[1,2]'), null);
});

test('classify: exit 0 + is_error false -> succeeded with result + meta', () => {
  const parsed = resultJson({ result: 'all good' });
  const out = classifyClaudeRun(R(), parsed, 1000);
  assert.equal(out.outcome, 'succeeded');
  assert.equal(out.result, 'all good');
  assert.equal(out.error, null);
  assert.deepEqual(out.meta, {
    session_id: 's1', total_cost_usd: 0.01, num_turns: 1, duration_ms: 10, subtype: 'success', is_error: false,
  });
});

test('classify: exit 1 + is_error true (auth 401 shape, subtype "success") -> failed, error contains result text', () => {
  const parsed = resultJson({ is_error: true, result: 'Failed to authenticate. API Error: 401' });
  const out = classifyClaudeRun(R({ code: 1 }), parsed, 1000);
  assert.equal(out.outcome, 'failed');
  assert.equal(out.error, 'claude reported an error (success): Failed to authenticate. API Error: 401');
  assert.equal(out.result, 'Failed to authenticate. API Error: 401');
  // is_error false but non-zero exit is also a failure
  assert.equal(classifyClaudeRun(R({ code: 1 }), resultJson(), 1000).outcome, 'failed');
  // long error text truncated to 2000 chars
  const long = classifyClaudeRun(R({ code: 1 }), resultJson({ is_error: true, result: 'x'.repeat(5000) }), 1000);
  assert.equal(long.error.length, 2000);
});

test('classify: error_max_turns -> failed', () => {
  const parsed = resultJson({ subtype: 'error_max_turns', is_error: true, result: undefined });
  const out = classifyClaudeRun(R({ code: 1 }), parsed, 1000);
  assert.equal(out.outcome, 'failed');
  assert.equal(out.error, 'claude reported an error (error_max_turns): no result text');
  assert.equal(out.result, null);
  assert.equal(out.meta.subtype, 'error_max_turns');
});

test('classify: unparseable + stderr -> failed, error mentions exit code and last stderr line', () => {
  const out = classifyClaudeRun(R({ code: 2, stdout: 'garbage', stderr: 'first\nboom\n\n' }), null, 1000);
  assert.equal(out.outcome, 'failed');
  assert.equal(out.error, 'claude exited with 2; unparseable output: boom');
  assert.equal(out.meta, null);
  assert.equal(out.result, null);
  const noStderr = classifyClaudeRun(R({ code: null, signal: 'SIGSEGV' }), null, 1000);
  assert.equal(noStderr.error, 'claude exited with SIGSEGV; unparseable output: no stderr');
});

test('classify: spawnError -> failed "Failed to start claude"', () => {
  const out = classifyClaudeRun(R({ code: null, spawnError: new Error('spawn claude ENOENT') }), null, 1000);
  assert.equal(out.outcome, 'failed');
  assert.equal(out.error, 'Failed to start claude: spawn claude ENOENT');
  // precedence: timedOut beats everything, aborted next
  assert.equal(classifyClaudeRun(R({ timedOut: true, code: 0 }), resultJson(), 10_000).error,
    'Timed out after 10s; claude process killed');
  assert.equal(classifyClaudeRun(R({ timedOut: true }), null, 10_000).outcome, 'timeout');
  assert.equal(classifyClaudeRun(R({ aborted: true }), null, 1000).error, 'Aborted: service shutting down');
});

test('T9 via fake: [[fake:error]] -> failed; logs include [claude] summary line', async () => {
  const lines = [];
  const runner = createClaudeRunner(baseOpts);
  const out = await runner.run({ prompt: '[[fake:error]]', cwd: os.tmpdir(), log: (l) => lines.push(l) });
  assert.equal(out.outcome, 'failed');
  assert.match(out.error, /^claude reported an error \(error_during_execution\): fake failure/);
  assert.equal(lines[0], `[claude] $ ${FAKE_CLAUDE} -p --output-format stream-json --verbose --permission-mode bypassPermissions --max-turns 50`);
  assert.ok(lines.some((l) => /^\[claude\] exit=1 subtype=error_during_execution turns=1 cost_usd=0 duration_ms=5$/.test(l)), lines.join('\n'));

  const g = [];
  const garbage = await runner.run({ prompt: '[[fake:garbage]]', cwd: os.tmpdir(), log: (l) => g.push(l) });
  assert.equal(garbage.outcome, 'failed');
  assert.equal(garbage.error, 'claude exited with 2; unparseable output: boom');
  assert.ok(g.includes('[claude:stdout] this is not json'));
  assert.ok(g.includes('[claude:stderr] boom'));
});

test('T10 via fake: [[fake:sleep=30]] with timeoutMs 500 -> outcome timeout, grandchild killed', async () => {
  const dir = tmpdir();
  const pidfile = path.join(dir, 'pids');
  try {
    const runner = createClaudeRunner({
      ...baseOpts, timeoutMs: 500, baseEnv: { ...process.env, FAKE_CLAUDE_PIDFILE: pidfile },
    });
    const t0 = Date.now();
    const out = await runner.run({ prompt: '[[fake:sleep=30]]', cwd: dir });
    assert.equal(out.outcome, 'timeout');
    assert.equal(out.error, 'Timed out after 0.5s; claude process killed');
    assert.ok(Date.now() - t0 < 4000);
    const pids = fs.readFileSync(pidfile, 'utf8').trim().split(' ').map(Number);
    for (const pid of pids) {
      let alive = true;
      for (let i = 0; i < 80 && alive; i++) {
        try { process.kill(pid, 0); await new Promise((r) => setTimeout(r, 25)); } catch { alive = false; }
      }
      assert.equal(alive, false, `pid ${pid} still alive`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('via fake: cwd is passed through ([[fake:pwd]]) and FAKE_CLAUDE_RECORD shows flags + stripped env', async () => {
  const dir = tmpdir();
  const rec = path.join(dir, 'record.jsonl');
  const work = fs.realpathSync(fs.mkdtempSync(path.join(dir, 'ws-')));
  try {
    const runner = createClaudeRunner({
      ...baseOpts,
      permissionMode: 'acceptEdits',
      maxTurns: 7,
      baseEnv: {
        ...process.env, FAKE_CLAUDE_RECORD: rec, ANTHROPIC_API_KEY: 'should-go', CLAUDECODE: '1', CLAUDE_CODE_OAUTH_TOKEN: 'should-go',
        API_KEY: 'k', ADMIN_PASSWORD: 'p', MASTER_KEY: 'm', GIT_TOKEN_OTHER: 'o', MY_PAT: 'x',
      },
      secretEnvNames: ['MY_PAT'],
    });
    const out = await runner.run({ prompt: '-starts with dash [[fake:pwd]]', cwd: work });
    assert.equal(out.outcome, 'succeeded');
    assert.equal(out.result, work);
    const entry = JSON.parse(fs.readFileSync(rec, 'utf8').trim().split('\n').pop());
    assert.deepEqual(entry.argv, ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits', '--max-turns', '7']);
    assert.equal(entry.stdin, '-starts with dash [[fake:pwd]]');
    assert.equal(entry.cwd, work);
    assert.deepEqual(entry.env, { CLAUDE_CODE_OAUTH_TOKEN: null, ANTHROPIC_API_KEY: null, CLAUDECODE: null });
    for (const k of ['API_KEY', 'ADMIN_PASSWORD', 'MASTER_KEY', 'GIT_TOKEN_OTHER', 'MY_PAT']) {
      assert.ok(!entry.envKeys.includes(k), `${k} reached claude`);
    }
    assert.ok(entry.envKeys.includes('PATH'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('via fake: stderr lines are logged as "[claude:stderr] ..."', async () => {
  const lines = [];
  const out = await createClaudeRunner(baseOpts).run({ prompt: '[[fake:stderr]]', cwd: os.tmpdir(), log: (l) => lines.push(l) });
  assert.equal(out.outcome, 'succeeded');
  assert.deepEqual(lines.filter((l) => l.startsWith('[claude:stderr]')),
    ['[claude:stderr] fake stderr line 1', '[claude:stderr] fake stderr line 2', '[claude:stderr] fake stderr line 3']);
  // stdout stream-json lines become events, never log lines
  assert.ok(!lines.some((l) => l.startsWith('[claude:stdout]')));
});

test('stub run: never rejects even if injected run throws; spawnError path', async () => {
  const boom = createClaudeRunner({ ...baseOpts, run: async () => { throw new Error('kaput'); } });
  const out = await boom.run({ prompt: 'x', cwd: '/' });
  assert.equal(out.outcome, 'failed');
  assert.match(out.error, /kaput/);

  const missing = createClaudeRunner({ ...baseOpts, claudeBin: '/nonexistent/claude' });
  const out2 = await missing.run({ prompt: 'x', cwd: os.tmpdir() });
  assert.equal(out2.outcome, 'failed');
  assert.match(out2.error, /^Failed to start claude: .*ENOENT/);
});

test('toEvents: maps stream-json lines; truncates big text/input; ignores unknown shapes', async () => {
  const { toEvents, MAX_EVENT_TEXT, MAX_EVENT_INPUT } = await import('../src/claudeRunner.js');
  assert.deepEqual(toEvents({ type: 'system', subtype: 'init', session_id: 's', model: 'm', tools: ['Bash'] }),
    [['init', { session_id: 's', model: 'm', tools: ['Bash'] }]]);
  const evs = toEvents({ type: 'assistant', message: { content: [
    { type: 'thinking', thinking: 'hmm' }, { type: 'redacted_thinking', data: 'xx' }, { type: 'text', text: 'hello' },
    { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } },
    { type: 'tool_use', id: 't2', name: 'Write', input: { content: 'x'.repeat(MAX_EVENT_INPUT + 10) } },
    { type: 'image' },
  ] } });
  assert.deepEqual(evs.map((e) => e[0]), ['thinking', 'thinking', 'assistant_text', 'tool_use', 'tool_use']);
  assert.deepEqual(evs[0][1], { text: 'hmm', truncated: false, redacted: false });
  assert.equal(evs[1][1].redacted, true);
  assert.deepEqual(evs[3][1], { id: 't1', name: 'Bash', input: { command: 'ls' } });
  assert.equal(evs[4][1].input._truncated, true);
  const tr = toEvents({ type: 'user', message: { content: [
    { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'y'.repeat(MAX_EVENT_TEXT + 5) }], is_error: true },
  ] } });
  assert.equal(tr[0][0], 'tool_result');
  assert.equal(tr[0][1].is_error, true);
  assert.equal(tr[0][1].truncated, true);
  assert.equal(tr[0][1].text.length, MAX_EVENT_TEXT);
  for (const junk of [null, 'x', 5, {}, { type: 'result' }, { type: 'assistant' }, { type: 'assistant', message: { content: 'str' } }]) {
    assert.deepEqual(toEvents(junk), []);
  }
});

test('via fake (stream-json): onEvent receives init/thinking/text/tool_use/tool_result in order; result still parsed', async () => {
  const events = [];
  const out = await createClaudeRunner(baseOpts).run({
    prompt: 'do it', cwd: os.tmpdir(), onEvent: (t, d) => events.push([t, d]),
  });
  assert.equal(out.outcome, 'succeeded');
  assert.equal(out.result, 'echo: do it');
  assert.deepEqual(events.map((e) => e[0]), ['init', 'thinking', 'assistant_text', 'tool_use', 'tool_result', 'assistant_text', 'progress']); // progress: the end-of-run snapshot (task 013)
  assert.equal(events[3][1].name, 'Bash');
});

test('a throwing onEvent never breaks the run', async () => {
  const out = await createClaudeRunner(baseOpts).run({
    prompt: 'x', cwd: os.tmpdir(), onEvent: () => { throw new Error('boom'); },
  });
  assert.equal(out.outcome, 'succeeded');
});

// ---- fake claude emulates the verified CLI contract (docs/architecture/claude-cli-contract.md) ----

const fake = (args, prompt, env = {}) => {
  const r = spawnSync(process.execPath, [FAKE_CLAUDE, '-p', ...args], {
    input: prompt, encoding: 'utf8', env: { ...process.env, ...env },
  });
  const lines = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
  return { code: r.status, lines, result: lines.at(-1) };
};
const STREAM_ARGS = ['--output-format', 'stream-json', '--verbose'];

test('fake claude: echoes --session-id and --append-system-prompt and reports that session id', () => {
  const { result, lines } = fake([...STREAM_ARGS, '--session-id', 'sid-1', '--append-system-prompt', 'proto'], 'hi');
  assert.deepEqual(result.fake_session_flags, { session_id: 'sid-1', resume: null, append_system_prompt: 'proto' });
  assert.equal(result.session_id, 'sid-1');
  assert.equal(lines[0].session_id, 'sid-1');
  assert.deepEqual(result.permission_denials, []);
});

test('fake claude: --resume echoes the flag and keeps the same session_id', () => {
  const { result, lines } = fake([...STREAM_ARGS, '--resume', 'sid-2'], 'hi');
  assert.deepEqual(result.fake_session_flags, { session_id: null, resume: 'sid-2', append_system_prompt: null });
  assert.equal(result.session_id, 'sid-2');
  assert.equal(lines[0].session_id, 'sid-2');
});

test('fake claude: -r is treated like --resume', () => {
  const { result } = fake([...STREAM_ARGS, '-r', 'sid-3'], 'hi');
  assert.equal(result.session_id, 'sid-3');
  assert.equal(result.fake_session_flags.resume, 'sid-3');
});

test('fake claude: needs_input emits the NEEDS_INPUT/OPTIONS marker, with and without options', async () => {
  const runner = createClaudeRunner(baseOpts);
  const out = await runner.run({ prompt: '[[fake:needs_input]]', cwd: os.tmpdir() });
  assert.equal(out.outcome, 'succeeded');
  assert.ok(out.result.endsWith('\nNEEDS_INPUT: Use Postgres 16?\nOPTIONS: yes | no'));
  const bare = await runner.run({ prompt: '[[fake:needs_input=no_options]]', cwd: os.tmpdir() });
  assert.ok(bare.result.endsWith('\nNEEDS_INPUT: Use Postgres 16?'));
});

test('fake claude: max_turns has the verified error_max_turns shape (no result text)', () => {
  const { code, result } = fake(STREAM_ARGS, '[[fake:max_turns]]');
  assert.equal(code, 1);
  assert.equal(result.subtype, 'error_max_turns');
  assert.equal(result.is_error, true);
  assert.equal(result.terminal_reason, 'max_turns');
  assert.equal('result' in result, false);
});

test('fake claude: --json-schema returns the object in structured_output', () => {
  const { code, result } = fake(['--output-format', 'json', '--json-schema', '{"type":"object"}'], 'q',
    { FAKE_CLAUDE_STRUCTURED: '{"answer":"4"}' });
  assert.equal(code, 0);
  assert.deepEqual(result.structured_output, { answer: '4' });
  assert.equal(result.result, '{"answer":"4"}');
});

// ---- per-run args and the needs-input protocol (task 003) ----

const BASE_ARGS = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'bypassPermissions', '--max-turns', '50'];

test('protocol: version and exact text from the feature spec', () => {
  assert.equal(PROTOCOL_VERSION, 2);
  assert.equal(PROTOCOL, 'You run unattended. If you cannot continue without a human decision, stop and end your final message with `NEEDS_INPUT: <question>` and optionally a next line `OPTIONS: a | b | c`. Do not guess irreversible or ambiguous decisions. On long tasks, commit your work to git often, and never push unless the task says so. A turn that starts with "Message from <actor> while you were working:" is a user message: take it into account before continuing.');
  const spec = fs.readFileSync(new URL('../docs/features/agent-resume-needs-input.md', import.meta.url), 'utf8');
  assert.ok(spec.includes(`"${PROTOCOL}"`), 'PROTOCOL differs from the feature spec');
});

test('buildClaudeArgs: new run adds --session-id + protocol; resume adds --resume only; never -c/--continue', () => {
  const p = { permissionMode: 'bypassPermissions', maxTurns: 50 };
  const fresh = buildClaudeArgs({ ...p, sessionId: 'sid-1' });
  assert.deepEqual(fresh, [...BASE_ARGS, '--session-id', 'sid-1', '--append-system-prompt', PROTOCOL]);
  const resume = buildClaudeArgs({ ...p, resumeSessionId: 'sid-2' });
  assert.deepEqual(resume, [...BASE_ARGS, '--resume', 'sid-2']);
  // resume wins if both are given: --session-id and the protocol are never sent with it
  assert.deepEqual(buildClaudeArgs({ ...p, sessionId: 'sid-1', resumeSessionId: 'sid-2' }), resume);
  for (const args of [fresh, resume, buildClaudeArgs(p)]) {
    assert.ok(!args.includes('-c') && !args.includes('--continue'));
  }
});

test('run(): args are built per call; the log line abbreviates the protocol', async () => {
  const calls = [];
  const lines = [];
  const runner = createClaudeRunner({ ...baseOpts, run: async (o) => { calls.push(o.args); return R({ stdout: JSON.stringify(resultJson()) }); } });
  const log = (l) => lines.push(l);
  await runner.run({ prompt: 'x', cwd: '/', sessionId: 'sid-1', log });
  await runner.run({ prompt: 'y', cwd: '/', resumeSessionId: 'sid-1', log });
  assert.deepEqual(calls[0], [...BASE_ARGS, '--session-id', 'sid-1', '--append-system-prompt', PROTOCOL]);
  assert.deepEqual(calls[1], [...BASE_ARGS, '--resume', 'sid-1']);
  const commands = lines.filter((l) => l.startsWith('[claude] $ '));
  assert.ok(commands[0].endsWith('--session-id sid-1 --append-system-prompt <needs-input protocol v2>'), commands[0]);
  assert.ok(commands[1].endsWith('--resume sid-1'), commands[1]);
});

test('a run with an init event but no result line keeps the reported session id in meta', async () => {
  const init = JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-1' });
  for (const [end, outcome] of [[{ timedOut: true }, 'timeout'], [{ code: 1 }, 'failed']]) {
    const runner = createClaudeRunner({
      claudeBin: 'claude', permissionMode: 'dontAsk', maxTurns: 1, timeoutMs: 1000,
      run: async ({ onLine }) => { onLine(init, 'stdout'); return { code: null, stdout: init, stderr: '', durationMs: 1, ...end }; },
    });
    const out = await runner.run({ prompt: 'p', cwd: '.' });
    assert.equal(out.outcome, outcome);
    assert.equal(out.meta.session_id, 'sess-1');
    assert.equal(out.meta.subtype, null);
  }
});

// ---- protocol v2, background tasks and the run-id marker (interactive-long-running-jobs task 002) ----

test('AC1/AC2: v2 text carries commit-often, never-push and the "Message from" turn; resume sends no protocol', () => {
  assert.equal(PROTOCOL_VERSION, 2);
  for (const part of ['commit your work to git often', 'never push unless the task says so', 'Message from <actor> while you were working:']) {
    assert.ok(PROTOCOL.includes(part), part);
  }
  const p = { permissionMode: 'bypassPermissions', maxTurns: 50 };
  assert.ok(buildClaudeArgs({ ...p, sessionId: 's' }).includes(PROTOCOL));
  assert.ok(!buildClaudeArgs({ ...p, resumeSessionId: 's' }).includes('--append-system-prompt'));
});

const bgLine = (tasks) => JSON.stringify({ type: 'system', subtype: 'background_tasks_changed', tasks });
const stubRun = (lines, result = resultJson()) => async ({ onLine }) => {
  for (const l of [...lines, JSON.stringify(result)]) onLine(l, 'stdout');
  return R({ stdout: [...lines, JSON.stringify(result)].join('\n') });
};

test('AC3: a success with a background task still open fails with the cut-off error and an advisory failed attention', async () => {
  const logs = [];
  const runner = createClaudeRunner({ ...baseOpts, run: stubRun([bgLine([{ task_id: 't1', description: 'the workflow' }])]) });
  const out = await runner.run({ prompt: 'p', cwd: '/', log: (l) => logs.push(l) });
  assert.equal(out.outcome, 'failed');
  assert.equal(out.error, 'Run ended while a background task was still running');
  assert.equal(detectAttention(out).reason, 'failed');
  assert.ok(logs.some((l) => l.includes('t1') && l.includes('the workflow')), logs.join('\n'));
});

test('AC3 via fake: background=open fails, the real stream shape is understood', async () => {
  const pidfile = path.join(tmpdir(), 'pid');
  process.env.FAKE_CLAUDE_PIDFILE = pidfile;
  try {
    const out = await createClaudeRunner(baseOpts).run({ prompt: '[[fake:background=open]]', cwd: os.tmpdir() });
    assert.equal(out.outcome, 'failed');
    assert.equal(out.error, 'Run ended while a background task was still running');
  } finally {
    delete process.env.FAKE_CLAUDE_PIDFILE;
    try { process.kill(Number(fs.readFileSync(pidfile, 'utf8')), 'SIGKILL'); } catch { /* gone */ }
  }
});

test('AC4: the background task completes before the result line -> succeeded (via fake and via stub)', async () => {
  const out = await createClaudeRunner(baseOpts).run({ prompt: '[[fake:background=done]]', cwd: os.tmpdir() });
  assert.equal(out.outcome, 'succeeded', out.error ?? '');
  const closed = createClaudeRunner({ ...baseOpts, run: stubRun([bgLine([{ task_id: 't1' }]), bgLine([])]) });
  assert.equal((await closed.run({ prompt: 'p', cwd: '/' })).outcome, 'succeeded');
});

test('a foreground task_started never closed by a notification (contract item 11) does not fail a healthy run', async () => {
  const started = JSON.stringify({ type: 'system', subtype: 'task_started', task_id: 'fg1', task_type: 'local_bash' });
  const out = await createClaudeRunner({ ...baseOpts, run: stubRun([started]) }).run({ prompt: 'p', cwd: '/' });
  assert.equal(out.outcome, 'succeeded', out.error ?? '');
});

test('a task_started closed by task_updated (completed) -> succeeded', async () => {
  const lines = [
    JSON.stringify({ type: 'system', subtype: 'task_started', task_id: 'w1', task_type: 'local_workflow' }),
    JSON.stringify({ type: 'system', subtype: 'task_updated', task_id: 'w1', patch: { status: 'completed' } }),
  ];
  const out = await createClaudeRunner({ ...baseOpts, run: stubRun(lines) }).run({ prompt: 'p', cwd: '/' });
  assert.equal(out.outcome, 'succeeded', out.error ?? '');
});

test('edge: NEEDS_INPUT with a background task open stays asked and the log notes the task', async () => {
  const logs = [];
  const runner = createClaudeRunner({
    ...baseOpts,
    run: stubRun([bgLine([{ task_id: 't1', description: 'wf' }])], resultJson({ result: 'NEEDS_INPUT: Go on?' })),
  });
  const out = await runner.run({ prompt: 'p', cwd: '/', log: (l) => logs.push(l) });
  assert.equal(out.outcome, 'succeeded');
  assert.equal(detectAttention(out).reason, 'asked');
  assert.ok(logs.some((l) => l.includes('background task still running') && l.includes('t1')));
});

test('AC5/AC6: buildClaudeEnv keeps stripping the auth vars for new and resume runs and sets CLOUD_AGENT_RUN_ID', async () => {
  const base = { PATH: '/bin', ANTHROPIC_API_KEY: 'a', ANTHROPIC_AUTH_TOKEN: 'b', CLAUDE_CODE_OAUTH_TOKEN: 'c', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli' };
  assert.deepEqual(buildClaudeEnv(base, [], 'job-1'), { PATH: '/bin', CLOUD_AGENT_RUN_ID: 'job-1' });
  assert.deepEqual(buildClaudeEnv(base), { PATH: '/bin' });
  for (const session of [{ sessionId: 's1' }, { resumeSessionId: 's1' }]) {
    const envs = [];
    const runner = createClaudeRunner({ ...baseOpts, baseEnv: base, run: async (o) => { envs.push(o.env); return R({ stdout: JSON.stringify(resultJson()) }); } });
    await runner.run({ prompt: 'p', cwd: '/', runId: 'job-9', ...session });
    assert.deepEqual(envs[0], { PATH: '/bin', CLOUD_AGENT_RUN_ID: 'job-9' });
  }
});

test('buildClaudeArgs: maxTurns 0 leaves out --max-turns (AC4)', () => {
  assert.deepEqual(buildClaudeArgs({ permissionMode: 'bypassPermissions', maxTurns: 0 }),
    ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'bypassPermissions']);
});

test('classifyClaudeRun: idle kill -> timeout "No output for Ns"; hard cap text unchanged (AC2/AC3)', () => {
  const base = { code: null, signal: 'SIGTERM', stdout: '', stderr: '', aborted: false, truncated: false, spawnError: null, durationMs: 1 };
  const idle = classifyClaudeRun({ ...base, timedOut: true, idleTimedOut: true }, null, 21_600_000, 1_800_000);
  assert.equal(idle.outcome, 'timeout');
  assert.equal(idle.error, 'No output for 1800s; claude process killed');
  const cap = classifyClaudeRun({ ...base, timedOut: true, idleTimedOut: false }, null, 21_600_000, 1_800_000);
  assert.equal(cap.outcome, 'timeout');
  assert.equal(cap.error, 'Timed out after 21600s; claude process killed');
});

test('runner: silent claude with an idle timeout ends timeout "No output for 1s" (AC2)', async () => {
  const dir = tmpdir();
  try {
    const runner = createClaudeRunner({ ...baseOpts, idleTimeoutMs: 1000 });
    const out = await runner.run({ prompt: '[[fake:idle=30]]', cwd: dir });
    assert.equal(out.outcome, 'timeout');
    assert.equal(out.error, 'No output for 1s; claude process killed');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('runner: a streaming run longer than the idle timeout does not time out (AC2)', async () => {
  const dir = tmpdir();
  try {
    const runner = createClaudeRunner({ ...baseOpts, idleTimeoutMs: 1000 });
    const out = await runner.run({ prompt: '[[fake:long=15]]', cwd: dir });
    assert.equal(out.outcome, 'succeeded');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('runner: the hard cap wins when it comes first, keeping its message (AC3)', async () => {
  const dir = tmpdir();
  try {
    const runner = createClaudeRunner({ ...baseOpts, timeoutMs: 1000, idleTimeoutMs: 0 });
    const out = await runner.run({ prompt: '[[fake:idle=30]]', cwd: dir });
    assert.equal(out.outcome, 'timeout');
    assert.equal(out.error, 'Timed out after 1s; claude process killed');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('runner: maxTurns 0 -> logged command line has no --max-turns (AC4)', async () => {
  const dir = tmpdir();
  try {
    const lines = [];
    const runner = createClaudeRunner({ ...baseOpts, maxTurns: 0 });
    await runner.run({ prompt: 'hi', cwd: dir, log: (l) => lines.push(l) });
    const cmd = lines.find((l) => l.includes('--permission-mode'));
    assert.ok(cmd, 'command line not logged');
    assert.ok(!cmd.includes('--max-turns'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---- interrupted runs (interactive-long-running-jobs task 017 AC2, AC5, AC6) ----

import { runProcess } from '../src/lib/processRunner.js';

test('task 017 AC2: classify checks `interrupted` first, whatever the exit code and with or without a result line', () => {
  // contract item 12: the real CLI exits 0 with error_during_execution (tool running) or success (only waiting)
  for (const parsed of [
    null,
    resultJson({ subtype: 'error_during_execution', is_error: true, result: undefined }),
    resultJson(),
  ]) {
    for (const code of [0, 1, 130]) {
      const out = classifyClaudeRun(R({ code, interrupted: true }), parsed, 1000);
      assert.equal(out.outcome, 'interrupted', JSON.stringify({ parsed, code }));
    }
  }
  const sig = classifyClaudeRun(R({ code: null, signal: 'SIGKILL', interrupted: true }), null, 1000);
  assert.equal(sig.outcome, 'interrupted'); // escalated to a kill after the grace period
  assert.equal(classifyClaudeRun(R({ interrupted: true }), resultJson(), 1000).meta.session_id, 's1');
});

test('task 017 AC2: detectAttention returns nothing for an interrupted run, even with a NEEDS_INPUT line or the turn-limit subtype', () => {
  const asked = resultJson({ result: 'NEEDS_INPUT: Use Postgres?' });
  const out = classifyClaudeRun(R({ interrupted: true }), asked, 1000);
  assert.equal(detectAttention(out), null);
  const turns = classifyClaudeRun(R({ interrupted: true }), resultJson({ subtype: 'error_max_turns', is_error: true }), 1000);
  assert.equal(detectAttention(turns), null);
  assert.equal(detectAttention({ outcome: 'interrupted', result: null, meta: null }), null);
});

test('task 017 AC2: an interrupted run with an open background task stays interrupted (not the cut-off failure)', async () => {
  const runner = createClaudeRunner({ ...baseOpts, run: async (o) => {
    o.onLine(bgLine([{ task_id: 't1' }]), 'stdout');
    return R({ interrupted: true, stdout: '' });
  } });
  const out = await runner.run({ prompt: 'p', cwd: '/' });
  assert.equal(out.outcome, 'interrupted');
});

test('task 018 AC8: the outcome names the background tasks still open (description, else id); absent when none', async () => {
  const runner = createClaudeRunner({ ...baseOpts, run: async (o) => {
    o.onLine(bgLine([{ task_id: 't1', description: 'build docs' }, { task_id: 't2' }]), 'stdout');
    return R({ interrupted: true, stdout: '' });
  } });
  assert.deepEqual((await runner.run({ prompt: 'p', cwd: '/' })).background_tasks, ['build docs', 't2']);
  const none = createClaudeRunner({ ...baseOpts, run: async () => R({ interrupted: true, stdout: '' }) });
  assert.equal('background_tasks' in (await none.run({ prompt: 'p', cwd: '/' })), false);
});

test('task 017 AC2: onHandle gets the process handle; interrupting a fake run ends interrupted with the session id and the cwd untouched', async () => {
  const cwd = tmpdir();
  const events = [];
  let handle = null;
  const runner = createClaudeRunner({ ...baseOpts, interruptGraceMs: 5000 });
  const p = runner.run({
    prompt: '[[fake:long=100]]', cwd, sessionId: '11111111-1111-4111-8111-111111111111',
    onHandle: (h) => { handle = h; }, onEvent: (t, d) => events.push([t, d]),
  });
  for (let i = 0; i < 200 && !events.some(([t]) => t === 'init'); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(handle, 'onHandle was not called');
  assert.equal(handle.interrupt(), true);
  const out = await p;
  assert.equal(out.outcome, 'interrupted');
  assert.equal(out.meta.session_id, '11111111-1111-4111-8111-111111111111'); // from init: fake exits 130 without a result line
  assert.equal(out.result, null);
  assert.equal(detectAttention(out), null);
  fs.rmSync(cwd, { recursive: true, force: true });
});

test('task 017 AC6: an interrupted run\'s env still strips ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN and CLAUDE_CODE_OAUTH_TOKEN', async () => {
  const dir = tmpdir();
  const rec = path.join(dir, 'rec.jsonl');
  const events = [];
  let handle = null;
  const runner = createClaudeRunner({
    ...baseOpts,
    baseEnv: { ...process.env, FAKE_CLAUDE_RECORD: rec, ANTHROPIC_API_KEY: 'x', ANTHROPIC_AUTH_TOKEN: 'y', CLAUDE_CODE_OAUTH_TOKEN: 'z' },
  });
  const p = runner.run({ prompt: '[[fake:long=100]]', cwd: dir, onHandle: (h) => { handle = h; }, onEvent: (t) => events.push(t) });
  for (let i = 0; i < 200 && !events.includes('init'); i++) await new Promise((r) => setTimeout(r, 25));
  handle.interrupt();
  assert.equal((await p).outcome, 'interrupted');
  const [entry] = fs.readFileSync(rec, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(entry.env, { CLAUDE_CODE_OAUTH_TOKEN: null, ANTHROPIC_API_KEY: null, CLAUDECODE: null });
  assert.ok(!entry.envKeys.includes('ANTHROPIC_AUTH_TOKEN'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('task 017 AC5: fake claude exits 130 with no result line on SIGINT and records the session so --resume <id> continues it', async () => {
  const dir = tmpdir();
  const sessions = path.join(dir, 'sessions');
  const env = { ...process.env, FAKE_CLAUDE_SESSION_DIR: sessions };
  const sid = '22222222-2222-4222-8222-222222222222';
  const args = (extra) => ['-p', '--output-format', 'stream-json', '--verbose', ...extra];
  let handle = null;
  let sawInit = false;
  const first = runProcess({
    cmd: FAKE_CLAUDE, args: args(['--session-id', sid]), cwd: dir, env, stdin: '[[fake:long=100]]',
    onSpawn: (h) => { handle = h; }, onLine: (l) => { if (l.includes('"init"')) sawInit = true; },
  });
  for (let i = 0; i < 200 && !sawInit; i++) await new Promise((r) => setTimeout(r, 25));
  handle.interrupt();
  const r1 = await first;
  assert.equal(r1.code, 130);
  assert.equal(r1.interrupted, true);
  assert.ok(!r1.stdout.includes('"type":"result"'), 'no result line expected');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(sessions, `${sid}.json`), 'utf8')), { session_id: sid, runs: 1, interrupted: true });

  // resume from a different cwd, like the real CLI
  const r2 = await runProcess({ cmd: FAKE_CLAUDE, args: args(['--resume', sid]), cwd: os.tmpdir(), env, stdin: 'continue' });
  assert.equal(r2.code, 0);
  const result = r2.stdout.trim().split('\n').map((l) => JSON.parse(l)).find((o) => o.type === 'result');
  assert.equal(result.session_id, sid);
  assert.deepEqual(result.fake_session, { runs: 2, resumed: true, previous_interrupted: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- per-call limits (interactive-long-running-jobs 004 AC3) ----------------------------------------------------

function recordingRun() {
  const calls = [];
  const run = async (o) => { calls.push(o); return { code: 0, signal: null, stdout: '', stderr: '', timedOut: false, durationMs: 1 }; };
  return { calls, run };
}

test('per-call timeoutMs / idleTimeoutMs / maxTurns override the factory values; null and absent fall back (004 AC3)', async () => {
  const { calls, run } = recordingRun();
  const runner = createClaudeRunner({ claudeBin: 'claude', permissionMode: 'dontAsk', maxTurns: 50, timeoutMs: 10_000, idleTimeoutMs: 5_000, run });
  await runner.run({ prompt: 'a', cwd: '/w', timeoutMs: 2_000, idleTimeoutMs: 1_000, maxTurns: 0 });
  await runner.run({ prompt: 'b', cwd: '/w', timeoutMs: null, idleTimeoutMs: null, maxTurns: null });
  await runner.run({ prompt: 'c', cwd: '/w' });
  assert.deepEqual([calls[0].timeoutMs, calls[0].idleTimeoutMs], [2_000, 1_000]);
  assert.ok(!calls[0].args.includes('--max-turns'), 'maxTurns 0 = no flag');
  for (const c of calls.slice(1)) {
    assert.deepEqual([c.timeoutMs, c.idleTimeoutMs], [10_000, 5_000]);
    assert.deepEqual(c.args.slice(-2), ['--max-turns', '50']);
  }
});

test('an idle timeout above the hard cap is clamped to the cap with a log line (004 edge)', async () => {
  const { calls, run } = recordingRun();
  const lines = [];
  const runner = createClaudeRunner({ claudeBin: 'claude', permissionMode: 'dontAsk', maxTurns: 5, timeoutMs: 10_000, idleTimeoutMs: 5_000, run });
  await runner.run({ prompt: 'a', cwd: '/w', timeoutMs: 3_000, log: (l) => lines.push(l) });
  assert.equal(calls[0].idleTimeoutMs, 3_000);
  assert.ok(lines.some((l) => /idle timeout 5s is above the hard cap 3s/.test(l)), lines.join('\n'));
});

// ---- task 013: progress and compact events ----

test('task 013 AC1: progress every 30 s with elapsed, turns, tokens, last tool, silent time; once more at the end; timer cleared', async (t) => {
  const { mock } = await import('node:test');
  mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000_000 });
  t.after(() => mock.timers.reset());
  let release;
  const gate = new Promise((r) => { release = r; });
  const stub = async (o) => {
    o.onLine(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }), 'stdout');
    mock.timers.tick(10_000);
    o.onLine(JSON.stringify({ type: 'assistant', message: { id: 'm1', usage: { input_tokens: 100, output_tokens: 20 }, content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } }), 'stdout');
    // the same message split over a second line counts once
    o.onLine(JSON.stringify({ type: 'assistant', message: { id: 'm1', usage: { input_tokens: 100, output_tokens: 20 }, content: [{ type: 'text', text: 'hi' }] } }), 'stdout');
    o.onLine(JSON.stringify({ type: 'assistant', message: { id: 'm2', usage: { input_tokens: 50, output_tokens: 5 }, content: [{ type: 'tool_use', id: 't2', name: 'Read', input: {} }] } }), 'stdout');
    mock.timers.tick(20_000); // 30 s since the start: first tick
    await gate;
    mock.timers.tick(30_000); // second tick
    o.onLine(JSON.stringify(resultJson()), 'stdout');
    return R({ stdout: JSON.stringify(resultJson()) });
  };
  const runner = createClaudeRunner({ ...baseOpts, run: stub });
  const events = [];
  const p = runner.run({ prompt: 'x', cwd: '/w', onEvent: (type, data) => { if (type === 'progress') events.push(data); } });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(events, [{ elapsed_ms: 30_000, turns: 2, input_tokens: 150, output_tokens: 25, last_tool: 'Read', silent_ms: 20_000 }]);
  release();
  const out = await p;
  assert.equal(out.outcome, 'succeeded');
  assert.equal(events.length, 3); // one at 60 s plus the final one
  assert.equal(events[1].elapsed_ms, 60_000);
  assert.equal(events[1].silent_ms, 50_000); // last line at +10 s
  assert.equal(events[2].turns, 2);
  mock.timers.tick(120_000);
  assert.equal(events.length, 3, 'no progress after the run ended');
});

test('task 013 AC1: no progress before the run starts (nothing is emitted for a job that never reaches claude)', async () => {
  const runner = createClaudeRunner({ ...baseOpts, run: async () => R({ stdout: JSON.stringify(resultJson()) }) });
  const events = [];
  await runner.run({ prompt: 'x', cwd: '/w', onEvent: (type) => events.push(type) });
  assert.deepEqual(events, ['progress']); // only the end-of-run snapshot
});

test('task 013 AC1: real fake-claude run reports usage tokens in the final progress', async () => {
  const runner = createClaudeRunner(baseOpts);
  const progress = [];
  const dir = tmpdir();
  const out = await runner.run({ prompt: '[[fake:stream]]', cwd: dir, onEvent: (type, data) => { if (type === 'progress') progress.push(data); } });
  assert.equal(out.outcome, 'succeeded');
  const last = progress[progress.length - 1];
  assert.equal(last.turns, 2);
  assert.equal(last.input_tokens, 15);
  assert.equal(last.output_tokens, 10);
  assert.equal(last.last_tool, 'Bash');
});

test('task 013 AC3: compact_boundary becomes a compact event; status lines and unknown shapes yield nothing', async () => {
  const { toEvents } = await import('../src/claudeRunner.js');
  assert.deepEqual(
    toEvents({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 24813, post_tokens: 7300, duration_ms: 3 } }),
    [['compact', { trigger: 'auto', pre_tokens: 24813, post_tokens: 7300 }]],
  );
  assert.deepEqual(toEvents({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual' } }), [['compact', { trigger: 'manual' }]]);
  assert.deepEqual(toEvents({ type: 'system', subtype: 'compact_boundary' }), []);
  assert.deepEqual(toEvents({ type: 'system', subtype: 'compact_boundary', compact_metadata: 'x' }), []);
  assert.deepEqual(toEvents({ type: 'system', subtype: 'status', status: 'compacting' }), []);
});

test('task 013 AC3: fake-claude compact mode yields one compact event through the runner', async () => {
  const runner = createClaudeRunner(baseOpts);
  const compacts = [];
  const out = await runner.run({ prompt: '[[fake:compact=auto]]', cwd: tmpdir(), onEvent: (type, data) => { if (type === 'compact') compacts.push(data); } });
  assert.equal(out.outcome, 'succeeded');
  assert.deepEqual(compacts, [{ trigger: 'auto', pre_tokens: 24813, post_tokens: 7300 }]);
});

// ---- interactive-long-running-jobs task 023: usage-limit classification (contract item 13) ----

import { isUsageLimit, usageLimitReset, parseResetTime } from '../src/claudeRunner.js';

const limitResult = (over = {}) => resultJson({ is_error: true, subtype: 'success', result: 'Claude usage limit reached.', api_error_status: 429, ...over });

test('task 023 AC1: isUsageLimit: 429 or limit wording on an error; max-turns, budget, success and other errors are not', () => {
  assert.equal(isUsageLimit(limitResult()), true);
  assert.equal(isUsageLimit(limitResult({ api_error_status: undefined })), true);
  assert.equal(isUsageLimit(limitResult({ api_error_status: 429, result: 'something else' })), true);
  assert.equal(isUsageLimit(limitResult({ api_error_status: 500, result: 'Your limit resets at 5pm' })), true);
  assert.equal(isUsageLimit(limitResult({ subtype: 'error_max_turns' })), false);
  assert.equal(isUsageLimit(limitResult({ subtype: 'error_max_budget_usd' })), false);
  assert.equal(isUsageLimit(limitResult({ is_error: false })), false);
  assert.equal(isUsageLimit(limitResult({ api_error_status: 500, result: 'boom' })), false);
  assert.equal(isUsageLimit(resultJson({ is_error: true, result: '' }), 'usage limit reached - check plan'), true);
  assert.equal(isUsageLimit(null, 'usage limit reached'), false);
});

test('task 023 AC1: reset time: blocked rate_limit_event first, an allowed* event is ignored, then the time in the text, else null', () => {
  const now = Date.parse('2026-12-18T10:00:00.000Z');
  const blocked = { status: 'rejected', resetsAt: 1_800_000_000, rateLimitType: 'five_hour', unifiedWindows: { five_hour: { resetsAt: 1_800_000_500 } } };
  assert.equal(usageLimitReset(limitResult(), blocked, now), new Date(1_800_000_500_000).toISOString());
  assert.equal(usageLimitReset(limitResult(), { status: 'rejected', resetsAt: 1_800_000_000 }, now), new Date(1_800_000_000_000).toISOString());
  const warn = { status: 'allowed_warning', resetsAt: 1_800_000_000 };
  assert.equal(usageLimitReset(limitResult({ result: 'limit resets at 2026-12-18T15:00:00Z' }), warn, now), '2026-12-18T15:00:00.000Z');
  assert.equal(usageLimitReset(limitResult(), warn, now), null);
  assert.equal(usageLimitReset(limitResult(), null, now), null);
});

test('task 023 AC1: parseResetTime: ISO timestamps and "resets 3pm" (next local occurrence); nonsense is null', () => {
  const now = new Date(2026, 11, 18, 10, 0, 0).getTime();
  assert.equal(parseResetTime('Your limit resets at 2026-12-18T15:30:00Z', now), '2026-12-18T15:30:00.000Z');
  assert.equal(parseResetTime('limit resets 3pm', now), new Date(2026, 11, 18, 15, 0).toISOString());
  assert.equal(parseResetTime('limit resets at 9:30 am', now), new Date(2026, 11, 19, 9, 30).toISOString());
  assert.equal(parseResetTime('limit resets at 12am', now), new Date(2026, 11, 19, 0, 0).toISOString());
  assert.equal(parseResetTime('limit resets at 13pm', now), null);
  assert.equal(parseResetTime('no time here', now), null);
  assert.equal(parseResetTime(undefined, now), null);
});

test('task 023 AC1: the runner keeps outcome failed and adds meta.usage_limit (time from a blocked rate_limit_event, else the text, else null)', async () => {
  const run = (lines, stderr = '') => createClaudeRunner({ ...baseOpts, run: async ({ onLine }) => {
    for (const l of lines) onLine(JSON.stringify(l), 'stdout');
    return R({ code: 1, stdout: lines.map((l) => JSON.stringify(l)).join('\n'), stderr });
  } }).run({ prompt: 'p', cwd: '/tmp' });
  const blocked = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1_800_000_000, rateLimitType: 'five_hour' } };
  let out = await run([blocked, limitResult()]);
  assert.deepEqual([out.outcome, out.meta.usage_limit], ['failed', { resets_at: new Date(1_800_000_000_000).toISOString() }]);
  out = await run([limitResult({ result: 'Your limit resets at 2030-01-01T00:00:00Z' })]);
  assert.deepEqual(out.meta.usage_limit, { resets_at: '2030-01-01T00:00:00.000Z' });
  out = await run([limitResult()]);
  assert.deepEqual(out.meta.usage_limit, { resets_at: null });
});

test('task 023 AC1: non-limit errors, max-turns and successes carry no usage_limit', async () => {
  const run = (parsed, code) => createClaudeRunner({ ...baseOpts, run: async ({ onLine }) => { onLine(JSON.stringify(parsed), 'stdout'); return R({ code, stdout: JSON.stringify(parsed) }); } }).run({ prompt: 'p', cwd: '/tmp' });
  for (const [parsed, code] of [
    [resultJson({ is_error: true, subtype: 'error_during_execution', result: 'boom' }), 1],
    [resultJson({ is_error: true, subtype: 'error_max_turns', result: undefined }), 1],
    [resultJson(), 0],
  ]) {
    const out = await run(parsed, code);
    assert.equal(out.meta.usage_limit, undefined);
  }
});

test('task 023 AC1: fake-claude usage_limit mode through the real runner and process', async () => {
  const out = await createClaudeRunner(baseOpts).run({ prompt: '[[fake:usage_limit=2030-01-01T00:00:00.000Z]]', cwd: tmpdir() });
  assert.deepEqual([out.outcome, out.meta.usage_limit], ['failed', { resets_at: '2030-01-01T00:00:00.000Z' }]);
  const none = await createClaudeRunner(baseOpts).run({ prompt: '[[fake:usage_limit]]', cwd: tmpdir() });
  assert.deepEqual(none.meta.usage_limit, { resets_at: null });
});

// ---- LIVE_INPUT_MODE=stream (interactive-long-running-jobs task 027 AC1) ----

import { userLine } from '../src/claudeRunner.js';

test('task 027 AC1: buildClaudeArgs adds --input-format stream-json only with streamInput (new and resume runs)', () => {
  const base = { permissionMode: 'bypassPermissions', maxTurns: 50 };
  assert.deepEqual(buildClaudeArgs({ ...base, sessionId: 's1' }).includes('--input-format'), false);
  const fresh = buildClaudeArgs({ ...base, sessionId: 's1', streamInput: true });
  assert.deepEqual(fresh.slice(fresh.indexOf('--input-format'), fresh.indexOf('--input-format') + 2), ['--input-format', 'stream-json']);
  assert.ok(fresh.includes('--session-id'));
  const resume = buildClaudeArgs({ ...base, resumeSessionId: 's1', streamInput: true });
  assert.ok(resume.includes('--input-format') && resume.includes('--resume'));
});

test('task 027 AC1: userLine is the contract item 11 NDJSON shape', () => {
  assert.equal(userLine('hi "there"\nx'), '{"type":"user","message":{"role":"user","content":[{"type":"text","text":"hi \\"there\\"\\nx"}]}}\n');
});

test('task 027 AC1: stream mode sends the prompt as the first user line, closes stdin at the result line, and the run ends by itself', async () => {
  const rec = path.join(tmpdir(), 'rec.jsonl');
  const calls = [];
  const runner = createClaudeRunner({ ...baseOpts, liveInputMode: 'stream', baseEnv: { ...process.env, FAKE_CLAUDE_RECORD: rec } });
  const out = await runner.run({ prompt: 'hello stream', cwd: tmpdir(), sessionId: 'sess-st', onEvent: (t, d) => calls.push([t, d]) });
  assert.equal(out.outcome, 'succeeded');
  assert.equal(out.result, 'echo: hello stream');
  const entry = JSON.parse(fs.readFileSync(rec, 'utf8').trim().split('\n')[0]);
  assert.ok(entry.argv.includes('--input-format') && entry.argv.includes('stream-json'));
  assert.equal(entry.stdin, 'hello stream');
  assert.ok(calls.some(([t]) => t === 'assistant_text'));
});

test('task 027 AC1: stream mode: a line written to the handle during the turn is folded into the same run; resume run gets the flag too', async () => {
  const runner = createClaudeRunner({ ...baseOpts, liveInputMode: 'stream' });
  let handle;
  const p = runner.run({ prompt: '[[fake:slow=0.6]] start', cwd: tmpdir(), resumeSessionId: 'sess-r', onHandle: (h) => { handle = h; } });
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(handle.write(userLine('second')), true);
  const out = await p;
  assert.equal(out.outcome, 'succeeded');
  assert.match(out.result, /start\nsecond/);
  assert.equal(handle.write(userLine('after')), false); // closed at the result line
});

test('task 027 AC1: default mode is unchanged: no --input-format, stdin ended, handle without write()', async () => {
  const rec = path.join(tmpdir(), 'rec.jsonl');
  let handle;
  const runner = createClaudeRunner({ ...baseOpts, baseEnv: { ...process.env, FAKE_CLAUDE_RECORD: rec } });
  const out = await runner.run({ prompt: 'plain', cwd: tmpdir(), sessionId: 's', onHandle: (h) => { handle = h; } });
  assert.equal(out.result, 'echo: plain');
  assert.equal(handle.write, undefined);
  assert.ok(!JSON.parse(fs.readFileSync(rec, 'utf8').trim().split('\n')[0]).argv.includes('--input-format'));
});

test('task 027 AC1: stream mode: a timeout kills the run and closes stdin; the API-key env vars stay stripped', async () => {
  const rec = path.join(tmpdir(), 'rec.jsonl');
  const runner = createClaudeRunner({ ...baseOpts, liveInputMode: 'stream', timeoutMs: 300, baseEnv: { ...process.env, ANTHROPIC_API_KEY: 'sk-x', FAKE_CLAUDE_RECORD: rec } });
  let handle;
  const out = await runner.run({ prompt: '[[fake:slow=30]] x', cwd: tmpdir(), onHandle: (h) => { handle = h; } });
  assert.equal(out.outcome, 'timeout');
  assert.equal(handle.write(userLine('x')), false);
  assert.equal(JSON.parse(fs.readFileSync(rec, 'utf8').trim().split('\n')[0]).env.ANTHROPIC_API_KEY, null);
});
