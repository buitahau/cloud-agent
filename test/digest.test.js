// AC1-AC5 of project-status-digest task 002: buildDigest (admin + external views) and renderDigestText.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildDigest, redactExternal, renderDigestText } from '../src/digest.js';
import { createJobStore } from '../src/jobStore.js';
import { createRepoRegistry } from '../src/repoRegistry.js';
import { readStatusFile } from '../src/lib/statusFile.js';

const NOW = Date.parse('2026-12-09T12:00:00.000Z');
const ago = (s) => new Date(NOW - s * 1000).toISOString();

const job = (repo_id, status, extra = {}) => ({
  id: `job_${repo_id}_${status}_${Math.random()}`, repo_id, status,
  started_at: ago(600), finished_at: ['queued', 'pulling', 'running'].includes(status) ? null : ago(60),
  result: null, claude: null, workspace: null, ...extra,
});
const repoStatus = (extra = {}) => ({
  project_type: 'dev', description: null, enabled: true, health: 'ok', queued: 0, in_place: false, ...extra,
});
const request = (repo_id, extra = {}) => ({
  repo_id, id: 3, code: '#3', job_id: `job_${repo_id}`, reason: 'asked', blocking: true, question: 'Which DB?', options: ['pg', 'sqlite'],
  cwd: '/srv/x', prompt: 'secret prompt', ...extra,
});

/** Fixture deps: `projects` = { id: status overrides }. */
function fixture({ projects, jobs = [], running = [], queued = 0, lastEvents = {}, statusFiles = [], ...rest }) {
  return {
    repos: {
      ids: () => Object.keys(projects),
      status: (id) => repoStatus(projects[id]),
      hasStatusFile: (id) => statusFiles.includes(id),
    },
    store: {
      list: () => jobs,
      get: (id) => jobs.find((j) => j.id === id),
      lastEventAt: (id) => lastEvents[id] ?? null,
    },
    worker: { stats: () => ({ running, queued }) },
    jobsPersisted: true,
    now: () => NOW,
    ...rest,
  };
}
const byId = (digest) => Object.fromEntries(digest.projects.map((p) => [p.id, p]));

test('AC1: running / queued / idle / stuck / in-place projects get the full per-project shape', () => {
  const run = job('run', 'running', { started_at: ago(720) });
  const done = job('idle', 'succeeded', { result: `line one\nline two ${'x'.repeat(300)}`, claude: { total_cost_usd: 0.25 } });
  const older = job('idle', 'failed', { finished_at: ago(3600), claude: { total_cost_usd: 0.5 } });
  const deps = fixture({
    projects: {
      run: {}, wait: { queued: 2 }, idle: { project_type: 'deploy', description: 'Prod', health: 'sync_error', enabled: false },
      stuck: {}, place: { in_place: true }, fresh: {},
    },
    jobs: [older, done, run],
    running: [{ repoId: 'run', jobId: run.id }],
    queued: 2,
    lastEvents: { [run.id]: ago(5) },
    listOpenRequests: () => [request('stuck')],
    gitInfo: (id) => (id === 'place' ? { branch: 'main', head: 'abc1234', dirty: 2 } : null),
  });
  const p = byId(buildDigest(deps));
  assert.deepEqual(p.run.run, { state: 'running', job_id: run.id, elapsed_seconds: 720, silent_seconds: 5 });
  assert.deepEqual(p.wait.run, { state: 'queued', count: 2 });
  assert.deepEqual(p.fresh, {
    id: 'fresh', type: 'dev', description: null, enabled: true, health: 'ok', run: { state: 'idle' },
    last_job: null, cost_today_usd: 0, open_request: null, started: false,
  });
  assert.deepEqual([p.idle.type, p.idle.description, p.idle.enabled, p.idle.health], ['deploy', 'Prod', false, 'sync_error']);
  assert.equal(p.idle.last_job.status, 'succeeded');
  assert.equal(p.idle.last_job.finished_at, done.finished_at);
  assert.equal(p.idle.last_job.total_cost_usd, 0.25);
  assert.equal(p.idle.last_job.edited_tree, false);
  assert.equal(p.idle.last_job.result.length, 200);
  assert.ok(p.idle.last_job.result.startsWith('line one line two'));
  assert.equal(p.idle.cost_today_usd, 0.75);
  assert.equal(p.idle.started, true);
  assert.deepEqual(p.stuck.open_request, { code: '#3', job_id: 'job_stuck', reason: 'asked', blocking: true, question: 'Which DB?', options: ['pg', 'sqlite'] });
  assert.deepEqual(p.place.git, { branch: 'main', head: 'abc1234', dirty: 2 });
  assert.equal(p.place.started, true, 'a commit counts for in-place projects');
  assert.ok(!('git' in p.fresh));
});

test('AC1: open_request.blocking is false for an advisory timeout request', () => {
  const deps = fixture({ projects: { a: {} }, listOpenRequests: () => [request('a', { reason: 'timeout', blocking: false, question: '', options: [] })] });
  assert.equal(buildDigest(deps).projects[0].open_request.blocking, false);
});

test('AC1: edited_tree only for an in-place failed/timeout job that left the tree dirty', () => {
  const ws = (dirty_after) => ({ in_place: true, dirty_before: 0, dirty_after });
  const cases = [
    ['timeout', ws(3), true], ['failed', ws(1), true], ['succeeded', ws(3), false],
    ['timeout', ws(0), false], ['timeout', ws(null), false], ['timeout', null, false], ['timeout', undefined, false],
  ];
  for (const [status, workspace, expected] of cases) {
    const deps = fixture({ projects: { a: { in_place: true } }, jobs: [job('a', status, { workspace })] });
    assert.equal(buildDigest(deps).projects[0].last_job.edited_tree, expected, `${status} ${JSON.stringify(workspace)}`);
  }
});

test('AC1: defaults without listOpenRequests/gitInfo; started via the status file', () => {
  const deps = fixture({ projects: { a: { in_place: true }, b: {} }, statusFiles: ['b'] });
  const p = byId(buildDigest(deps));
  assert.equal(p.a.open_request, null);
  assert.equal(p.a.git, null);
  assert.equal(p.a.started, false);
  assert.equal(p.b.started, true);
});

test('AC1: registry.hasStatusFile accepts a file in the workspace, not a missing one or a symlink out', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const id of ['ok', 'out', 'none', 'unset']) fs.mkdirSync(path.join(root, 'ws', id), { recursive: true });
  fs.writeFileSync(path.join(root, 'ws', 'ok', 'STATUS.md'), 'x');
  fs.writeFileSync(path.join(root, 'secret'), 'x');
  fs.symlinkSync(path.join(root, 'secret'), path.join(root, 'ws', 'out', 'STATUS.md'));
  const rows = ['ok', 'out', 'none', 'unset'].map((id) => ({
    id, url: `/srv/${id}.git`, kind: 'local', defaultBranch: 'main', statusFile: id === 'unset' ? null : 'STATUS.md',
  }));
  const registry = createRepoRegistry({ repoStore: { list: () => rows }, workspaceRoot: path.join(root, 'ws'), gitTimeoutMs: 1000 });
  assert.deepEqual(['ok', 'out', 'none', 'unset', 'nope'].map((id) => registry.hasStatusFile(id)), [true, false, false, false, false]);
});

test('AC1/AC2: cost counts jobs finished since UTC midnight; deleted projects count only globally', () => {
  const c = (usd) => ({ claude: { total_cost_usd: usd } });
  const jobs = [
    job('a', 'succeeded', { finished_at: '2026-12-09T00:00:00.000Z', ...c(0.1) }),
    job('a', 'failed', { finished_at: '2026-12-08T23:59:59.999Z', ...c(5) }),
    job('a', 'timeout', { ...c(0.2) }),
    job('b', 'succeeded', { claude: null }),
    job('gone', 'succeeded', c(1)),
  ];
  const d = buildDigest(fixture({ projects: { a: {}, b: {} }, jobs, running: [{ repoId: 'b', jobId: 'j' }], queued: 4 }));
  assert.deepEqual(d.global, { running: 1, queued: 4, cost_today_usd: 1.3, jobs_persisted: true, orchestrator_turns_left: null });
  assert.equal(byId(d).a.cost_today_usd, 0.3);
  assert.equal(byId(d).b.cost_today_usd, 0);
  assert.deepEqual(d.projects.map((p) => p.id), ['a', 'b']);
  assert.ok(d.global.cost_today_usd > d.projects.reduce((s, p) => s + p.cost_today_usd, 0));
});

test('AC2: the text digest labels in-memory cost', () => {
  const deps = fixture({ projects: { a: {} } });
  const persisted = renderDigestText(buildDigest(deps));
  assert.match(persisted, /cost today \$0\.00/);
  assert.doesNotMatch(persisted, /in memory/);
  const memory = buildDigest({ ...deps, jobsPersisted: false });
  assert.equal(memory.global.jobs_persisted, false);
  assert.match(renderDigestText(memory), /cost today \(jobs in memory\) \$0\.00/);
});

test('AC3: silent_seconds comes from the last event, and status changes are events', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW - 900_000 });
  const store = createJobStore();
  const j = store.create({ prompt: 'p', branch: 'main', repoId: 'a' });
  assert.equal(store.lastEventAt(j.id), null);
  assert.equal(store.lastEventAt('nope'), null);
  store.transition(j.id, 'pulling');
  t.mock.timers.setTime(NOW - 600_000);
  store.transition(j.id, 'running');
  const deps = { ...fixture({ projects: { a: {} }, running: [{ repoId: 'a', jobId: j.id }] }), store };
  assert.deepEqual(buildDigest(deps).projects[0].run, { state: 'running', job_id: j.id, elapsed_seconds: 900, silent_seconds: 600 });
  t.mock.timers.setTime(NOW - 300_000);
  store.appendEvent(j.id, 'assistant_text', { text: 'hi' });
  assert.equal(buildDigest(deps).projects[0].run.silent_seconds, 300);
  t.mock.timers.setTime(NOW - 7_000);
  store.appendLog(j.id, 'line');
  assert.equal(buildDigest(deps).projects[0].run.silent_seconds, 7);
});

test('task 013: progress ticks are not activity, so silent_seconds keeps growing', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW - 900_000 });
  const store = createJobStore();
  const j = store.create({ prompt: 'p', branch: 'main', repoId: 'a' });
  store.transition(j.id, 'pulling');
  store.transition(j.id, 'running');
  const deps = { ...fixture({ projects: { a: {} }, running: [{ repoId: 'a', jobId: j.id }] }), store };
  t.mock.timers.setTime(NOW - 300_000);
  store.appendEvent(j.id, 'progress', { elapsed_ms: 1 });
  t.mock.timers.setTime(NOW);
  store.appendEvent(j.id, 'progress', { elapsed_ms: 2 });
  assert.equal(buildDigest(deps).projects[0].run.silent_seconds, 900);
});

test('AC4: external view drops result and dirty counts, strips paths/URLs, masks tokens, clips the question', () => {
  const secrets = [
    `ghp_${'a1B2'.repeat(9)}`, `github_pat_${'A1_b'.repeat(8)}`, 'sk-ant-REDACTED',
    'deadbeef'.repeat(5), 'QWxhZGRpbjpvcGVuIHNlc2FtZQ'.repeat(2), 'Ab1_cd-'.repeat(6),
  ];
  const leaks = ['/home/me/work/app', '/etc/passwd', '~/.ssh/id', 'https://x.test/a?b=1', 'git@github.com:org/repo.git', '-I/etc/inc'];
  const text = `see ${leaks.join(' ')} KEY=${secrets.join(' ')} "path=/srv/data"`;
  const deps = fixture({
    projects: { a: { in_place: true, description: text, source_path: '/srv/source', url_display: 'https://u.test/r' } },
    jobs: [job('a', 'timeout', { result: 'RESULT-TEXT', workspace: { in_place: true, dirty_before: 0, dirty_after: 3 } })],
    listOpenRequests: () => [request('a', { question: `${text} ${'why '.repeat(100)}`, options: [text] })],
    gitInfo: () => ({ branch: 'feat/x', head: 'abc1234', dirty: 3 }),
  });
  const external = buildDigest(deps, { view: 'external' });
  const p = external.projects[0];
  const json = JSON.stringify(external);
  for (const s of [...secrets, ...leaks, '/srv/', 'x.test', 'u.test', 'RESULT-TEXT', 'dirty', 'passwd', 'secret prompt']) {
    assert.ok(!json.includes(s), `leaked ${s}`);
  }
  assert.ok(!('result' in p.last_job));
  assert.equal(p.last_job.edited_tree, true);
  assert.deepEqual(p.git, { branch: 'feat/x', head: 'abc1234' });
  assert.ok([...p.open_request.question].length <= 200);
  assert.ok(p.open_request.options.every((o) => [...o].length <= 200));
  assert.match(p.description, /\[path\].*\[url\].*\[token\]/);
  // the admin view is untouched
  const admin = buildDigest(deps).projects[0];
  assert.equal(admin.last_job.result, 'RESULT-TEXT');
  assert.equal(admin.description, text);
});

test('AC4: external view masks JWT, Bearer, Slack, GitLab, npm, AWS and key=value secrets', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig';
  const cases = [
    [`Authorization: Bearer ${jwt}, rotate?`, 'Authorization: Bearer [token] rotate?'],
    [`got ${jwt}`, 'got [token]'],
    ['xoxb-1234567890-abcdefghij', '[token]'],
    ['glpat-abcdefghij1234567890', '[token]'],
    ['npm_abcdefghij1234567890', '[token]'],
    ['AKIAIOSFODNN7EXAMPLE', '[token]'],
    ['token=abc123/def', 'token=[token]'],
    ['GIT_TOKEN=/abc+def', 'GIT_TOKEN=[token]'],
    ['password: hunter2', 'password: [token]'],
    ['{"api_key": "k3y"}', '{"api_key": "[token]"}'],
  ];
  for (const [input, expected] of cases) {
    const deps = fixture({
      projects: { a: { description: input } },
      listOpenRequests: () => [request('a', { question: input, options: [input] })],
    });
    const p = buildDigest(deps, { view: 'external' }).projects[0];
    assert.deepEqual([p.description, p.open_request.question, p.open_request.options[0]], [expected, expected, expected]);
  }
});

test('AC1/AC5: a running project with queued jobs reports them', () => {
  const deps = fixture({ projects: { a: { queued: 2 } }, running: [{ repoId: 'a', jobId: 'j' }] });
  const digest = buildDigest(deps);
  assert.equal(digest.projects[0].run.queued, 2);
  assert.match(renderDigestText(digest), /running 0s, silent 0s \(\+2 queued\)/);
});

test('AC5: the question of a stuck project survives line clipping', () => {
  const deps = fixture({
    projects: { stuck: { in_place: true, description: 'd'.repeat(200) } },
    jobs: [job('stuck', 'timeout', { claude: { total_cost_usd: 12 } })],
    gitInfo: () => ({ branch: `feat/${'b'.repeat(80)}`, head: 'abc1234', dirty: 9 }),
    listOpenRequests: () => [request('stuck', { question: 'Should the migration drop the old table?' })],
  });
  assert.match(renderDigestText(buildDigest(deps)), /Q: Should the migration drop the old table\?/);
});

test('AC4: external masking leaves ordinary text alone', () => {
  const text = 'Use and/or keep src/app.js on feature-project-status-digest-and-api? A / B';
  const deps = fixture({ projects: { a: { description: text } } });
  assert.equal(buildDigest(deps, { view: 'external' }).projects[0].description, text);
});

test('AC5: order is open request, running, queued, then idle by id; edited tree is flagged', () => {
  const deps = fixture({
    projects: { zeta: {}, beta: { in_place: true }, queue: { queued: 1 }, run: {}, stuck: {} },
    jobs: [job('beta', 'timeout', { workspace: { in_place: true, dirty_before: 0, dirty_after: 3 } })],
    running: [{ repoId: 'run', jobId: 'j1' }],
    listOpenRequests: () => [request('stuck', { question: 'Which\nDB?' })],
  });
  const lines = renderDigestText(buildDigest(deps)).split('\n');
  assert.equal(lines.length, 6, 'header plus one line per project');
  assert.deepEqual(lines.slice(1).map((l) => l.split(/[: ]/)[0]), ['stuck', 'run', 'queue', 'beta', 'zeta']);
  assert.match(lines[1], /#3 \(asked\).*Which DB\?/);
  assert.match(lines[4], /edited tree, check it/);
  assert.doesNotMatch(lines[5], /edited tree/);
});

test('AC5: 20 projects with the longest content stay within 4 kB, keeping the edited-tree note', () => {
  const ids = Array.from({ length: 20 }, (_, i) => `${'p'.repeat(38)}${String(i).padStart(2, '0')}`);
  const long = 'ü€'.repeat(500);
  const deps = fixture({
    projects: Object.fromEntries(ids.map((id) => [id, { in_place: true, project_type: 'deploy', enabled: false, health: 'sync_error', description: long }])),
    jobs: ids.map((id) => job(id, 'timeout', { claude: { total_cost_usd: 1234.5 }, workspace: { in_place: true, dirty_after: 9999 } })),
    running: ids.map((repoId) => ({ repoId, jobId: `j_${repoId}` })),
    listOpenRequests: () => ids.map((id) => request(id, { question: long, options: [long] })),
    gitInfo: () => ({ branch: long, head: 'abc1234', dirty: 9999 }),
    jobsPersisted: false,
  });
  const text = renderDigestText(buildDigest(deps));
  assert.ok(Buffer.byteLength(text) <= 4096, `${Buffer.byteLength(text)} bytes`);
  const lines = text.split('\n').slice(1);
  assert.equal(lines.length, 20);
  assert.ok(lines.every((l) => l.includes('edited tree, check it')));
});

// ---- task 003: status file in single-project digests --------------------------------------------------------------

/** A temp workspace and a single-project deps object that reads it with the real reader. */
function statusFixture(t, { statusFile = 'STATUS.md' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-status-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = path.join(root, 'ws');
  fs.mkdirSync(ws);
  const logs = [];
  const reads = [];
  const deps = fixture({
    projects: { a: { id: 'a', workspace_dir: ws, status_file: statusFile }, b: {} },
    readStatusFile: (repo) => {
      reads.push(repo);
      return readStatusFile(repo, { error: (m) => logs.push(m) });
    },
  });
  const entry = () => buildDigest(deps, { project: 'a' }).projects[0];
  return { root, ws, deps, logs, reads, entry };
}

test('003 AC1: a 10 kB status file is cut to its first 4 kB', (t) => {
  const f = statusFixture(t);
  fs.writeFileSync(path.join(f.ws, 'STATUS.md'), 'a'.repeat(4096) + 'b'.repeat(6144));
  const p = f.entry();
  assert.equal(p.status_text, 'a'.repeat(4096));
  assert.equal(p.status_truncated, true);
  assert.deepEqual(f.logs, []);
});

test('003 AC1: the cut falls on a character boundary; exactly 4 kB and empty files are not truncated', (t) => {
  const f = statusFixture(t);
  const file = path.join(f.ws, 'STATUS.md');
  fs.writeFileSync(file, `${'a'.repeat(4095)}€ tail`);
  assert.deepEqual([f.entry().status_text, f.entry().status_truncated], ['a'.repeat(4095), true]);
  fs.writeFileSync(file, 'a'.repeat(4096));
  assert.deepEqual([f.entry().status_text.length, f.entry().status_truncated], [4096, false]);
  fs.writeFileSync(file, '');
  assert.deepEqual([f.entry().status_text, f.entry().status_truncated], ['', false]);
});

test('003 AC1: no status fields when no status file is configured', (t) => {
  const f = statusFixture(t, { statusFile: null });
  assert.ok(!('status_text' in f.entry()));
  assert.ok(!('status_truncated' in f.entry()));
  assert.equal(f.reads.length, 0);
});

for (const [name, setup] of [
  ['a missing file', () => {}],
  ['a directory', (f) => fs.mkdirSync(path.join(f.ws, 'STATUS.md'))],
  ['a symlink out of the workspace', (f) => {
    fs.writeFileSync(path.join(f.root, 'secret'), 'top secret');
    fs.symlinkSync(path.join(f.root, 'secret'), path.join(f.ws, 'STATUS.md'));
  }],
  ['a FIFO', (f) => execFileSync('mkfifo', [path.join(f.ws, 'STATUS.md')])],
]) {
  test(`003 AC2: ${name} gives status_text null and one log line`, (t) => {
    const f = statusFixture(t);
    setup(f);
    const p = f.entry();
    assert.equal(p.status_text, null);
    assert.equal(p.status_truncated, false);
    assert.equal(f.logs.length, 1);
    assert.match(f.logs[0], /status file of "a" not read/);
    assert.ok(!f.logs[0].includes(f.root), 'no absolute path in the log');
  });
}

test('003 AC2: a symlink that stays inside the workspace is followed', (t) => {
  const f = statusFixture(t);
  fs.writeFileSync(path.join(f.ws, 'real.md'), 'inside');
  fs.symlinkSync('real.md', path.join(f.ws, 'STATUS.md'));
  assert.equal(f.entry().status_text, 'inside');
});

test('003 AC3: the full digest and the external view never include status_text', (t) => {
  const f = statusFixture(t);
  fs.writeFileSync(path.join(f.ws, 'STATUS.md'), 'private notes');
  for (const opts of [{}, { view: 'external' }, { view: 'external', project: 'a' }]) {
    const digest = buildDigest(f.deps, opts);
    assert.doesNotMatch(JSON.stringify(digest), /private notes|status_text|status_truncated/);
  }
  assert.equal(f.reads.length, 0, 'the file is not even read');
  const redacted = redactExternal(buildDigest(f.deps, { project: 'a' }));
  assert.doesNotMatch(JSON.stringify(redacted), /private notes|status_text|status_truncated/);
});

test('003 AC4: an existing status file makes a project with no jobs started', (t) => {
  const f = statusFixture(t);
  fs.writeFileSync(path.join(f.ws, 'STATUS.md'), 'x');
  const registry = createRepoRegistry({
    repoStore: { list: () => [{ id: 'ws', url: '/srv/a.git', kind: 'local', defaultBranch: 'main', statusFile: 'STATUS.md' }] },
    workspaceRoot: f.root,
    gitTimeoutMs: 1000,
  });
  const deps = fixture({ projects: { ws: {} } });
  deps.repos.hasStatusFile = (id) => registry.hasStatusFile(id);
  assert.equal(buildDigest(deps).projects[0].started, true);
  fs.rmSync(path.join(f.ws, 'STATUS.md'));
  assert.equal(buildDigest(deps).projects[0].started, false);
});
