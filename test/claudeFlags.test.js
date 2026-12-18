// Startup flag self-check and CLI version pin (agent-resume-needs-input task 002).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkClaudeFlags, listedFlags, ClaudeFlagsError, REQUIRED_CLAUDE_FLAGS, HELP_TIMEOUT_MS } from '../src/claudeFlags.js';
import { FAKE_CLAUDE } from '../test-support/gitFixture.js';

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const contract = read('docs/architecture/claude-cli-contract.md');
const flagsIn = (title) => contract.split(`\n### ${title}`)[1].split(/\n##/)[0].match(/--[a-z][a-z-]*/g)
  .filter((f) => f !== '--help');
const pinned = /\*\*CLI version tested:\*\* (\d+\.\d+\.\d+)/.exec(contract)[1];

const without = (...drop) => ({ ...process.env, FAKE_CLAUDE_HELP_FLAGS: REQUIRED_CLAUDE_FLAGS.filter((f) => !drop.includes(f)).join(',') });
const rejectsAt = (p, step, check) => assert.rejects(p, (err) => {
  assert.ok(err instanceof ClaudeFlagsError, String(err));
  assert.equal(err.step, step);
  assert.match(err.message, new RegExp(`^Claude flag check failed at ${step}: `));
  check?.(err.message);
  return true;
});

test('AC1: Dockerfile default CLAUDE_CODE_VERSION is the contract version and is still a build arg', () => {
  const dockerfile = read('Dockerfile');
  assert.equal(/^ARG CLAUDE_CODE_VERSION=(\S+)$/m.exec(dockerfile)[1], pinned);
  assert.match(dockerfile, /@anthropic-ai\/claude-code@\$\{CLAUDE_CODE_VERSION\}/);
});

test('AC2/AC3: required flags equal the contract "listed" flags, frozen, without the hidden ones', () => {
  assert.ok(Object.isFrozen(REQUIRED_CLAUDE_FLAGS));
  assert.deepEqual([...REQUIRED_CLAUDE_FLAGS].sort(), flagsIn('Listed in `--help`').sort());
  for (const f of flagsIn('Hidden but verified')) assert.ok(!REQUIRED_CLAUDE_FLAGS.includes(f), f);
});

test('AC2/AC3: all listed flags present, hidden --max-turns absent -> ok', async () => {
  assert.ok(!REQUIRED_CLAUDE_FLAGS.includes('--max-turns'));
  await checkClaudeFlags({ claudeBin: FAKE_CLAUDE, baseEnv: without() });
});

test('long-run spike AC4: --input-format (stream input, contract item 11) is required and listed', async () => {
  assert.ok(REQUIRED_CLAUDE_FLAGS.includes('--input-format'));
  assert.ok(flagsIn('Listed in `--help`').includes('--input-format'));
  await rejectsAt(
    checkClaudeFlags({ claudeBin: FAKE_CLAUDE, baseEnv: without('--input-format') }),
    'flags', (m) => assert.match(m, /does not list --input-format;/),
  );
});

test('AC2: two missing flags -> one error naming both', async () => {
  await rejectsAt(
    checkClaudeFlags({ claudeBin: FAKE_CLAUDE, baseEnv: without('--session-id', '--json-schema') }),
    'flags', (m) => assert.match(m, /does not list --session-id, --json-schema;/),
  );
});

test('AC2: only option lines count, not flags mentioned in descriptions or longer flag names', () => {
  const help = [
    'Usage: claude [options]',
    'Options:',
    '  --allowedTools, --allowed-tools <tools...>',
    '      Comma-separated list, see --tools',
    '  -p, --print                  Print and exit, unlike --verbose',
    '                               --safe-mode, --model',
    '  --resume-all                 Not the same as --restricted',
  ].join('\n');
  assert.deepEqual([...listedFlags(help)], ['--allowedTools', '--allowed-tools', '--print', '--resume-all']);
});

test('AC2: runs `claude --help` once with a 10 s timeout and secrets stripped', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flags-'));
  try {
    const rec = path.join(dir, 'rec.jsonl');
    await checkClaudeFlags({
      claudeBin: FAKE_CLAUDE,
      baseEnv: { ...process.env, FAKE_CLAUDE_RECORD: rec, API_KEY: 'k', MY_PAT: 'x', ANTHROPIC_API_KEY: 'y' },
      secretEnvNames: ['MY_PAT'],
    });
    const entries = fs.readFileSync(rec, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(entries.length, 1);
    assert.deepEqual(entries[0].argv, ['--help']);
    for (const k of ['API_KEY', 'MY_PAT', 'ANTHROPIC_API_KEY']) assert.ok(!entries[0].envKeys.includes(k), k);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }

  assert.equal(HELP_TIMEOUT_MS, 10_000);
  let seen;
  await assert.rejects(checkClaudeFlags({ claudeBin: 'x', run: async (o) => { seen = o; return { code: 0, stdout: '', stderr: '' }; } }));
  assert.equal(seen.timeoutMs, 10_000);
});

test('AC4: missing binary, non-zero exit or timeout -> error at "help" with the reason', async () => {
  await rejectsAt(checkClaudeFlags({ claudeBin: '/nonexistent/claude' }), 'help', (m) => {
    assert.match(m, /cannot run \/nonexistent\/claude --help: .*ENOENT.*set CLAUDE_BIN/);
  });
  await rejectsAt(
    checkClaudeFlags({ claudeBin: FAKE_CLAUDE, baseEnv: { ...process.env, FAKE_CLAUDE_HELP: 'fail' } }),
    'help', (m) => assert.match(m, /fake help failure/),
  );
  await rejectsAt(
    checkClaudeFlags({ claudeBin: 'x', run: async () => ({ code: null, signal: 'SIGTERM', timedOut: true, stdout: '', stderr: '' }) }),
    'help', (m) => assert.match(m, /timed out/),
  );
});

test('AC5: README documents the pinned version and the bump procedure', () => {
  const section = read('README.md').split('\n### Claude CLI version')[1]?.split(/\n##/)[0] ?? '';
  assert.ok(section.includes(pinned), 'pinned version');
  assert.match(section, /claude-cli-contract\.md/);
  assert.match(section, /re-run/i);
  assert.match(section, /CLAUDE_CODE_VERSION/);
});

test('task 027 AC4: stream mode relies on --input-format, which startup always requires (a CLI without it is refused at startup)', async () => {
  assert.ok(REQUIRED_CLAUDE_FLAGS.includes('--input-format'));
  await rejectsAt(
    checkClaudeFlags({ claudeBin: FAKE_CLAUDE, baseEnv: without('--input-format') }),
    'flags', (m) => assert.match(m, /does not list --input-format;/),
  );
});
