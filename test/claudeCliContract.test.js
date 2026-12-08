// Keeps docs/architecture/claude-cli-contract.md complete and free of secrets / personal paths.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const doc = read('docs/architecture/claude-cli-contract.md');
const section = (title) => doc.split(`\n### ${title}`)[1]?.split(/\n##/)[0] ?? '';

test('contract records version, date and an outcome with command and evidence for all 10 items', () => {
  assert.match(doc, /\*\*CLI version tested:\*\* \d+\.\d+\.\d+/);
  assert.match(doc, /\*\*Last updated:\*\* \d{4}-\d{2}-\d{2}/);
  for (let i = 1; i <= 10; i++) {
    const body = section(`Item ${i}:`);
    assert.match(body, /\*\*Outcome:\*\* (Verified|Failed|Partly)/, `item ${i} outcome`);
    assert.match(body, /\*\*Command:\*\*/, `item ${i} command`);
    assert.match(body, /\*\*Evidence:\*\*/, `item ${i} evidence`);
    if (/\*\*Outcome:\*\* (Failed|Partly)/.test(body)) assert.match(body, /\*\*Fallback:\*\*/, `item ${i} fallback`);
  }
});

test('contract splits the required flags into listed and hidden', () => {
  assert.match(section('Listed in `--help`'), /`--session-id`/);
  assert.match(section('Hidden but verified'), /`--max-turns`/);
  assert.doesNotMatch(section('Listed in `--help`'), /`--max-turns`/);
});

test('contract has no secrets or personal paths and is linked from ARCHITECTURE.md', () => {
  assert.doesNotMatch(doc, /\/home\/|\/Users\/|\/tmp\/claude|sk-ant-|gh[pousr]_[A-Za-z0-9]|github_pat_|[\w.+-]+@[\w-]+\.\w+/);
  assert.match(read('docs/architecture/ARCHITECTURE.md'), /\(claude-cli-contract\.md\)/);
});
