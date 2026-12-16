// Covers: interactive-long-running-jobs task 011 (persistent per-job event log), AC1-AC5.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createEventLog, wireEventLog } from '../src/eventLog.js';
import { createJobStore } from '../src/jobStore.js';

let root;
let dir;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'evlog-')); dir = path.join(root, 'events'); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const evt = (seq, type = 'log', data = { line: `l${seq}` }) => ({ seq, type, at: '2026-12-16T10:00:00.000Z', data });
const quiet = () => { const errors = []; return { errors, logger: { error: (...a) => errors.push(a.join(' ')) } }; };
const parse = (text) => text.trim().split('\n').map((l) => JSON.parse(l));
const readGz = (id) => parse(zlib.gunzipSync(fs.readFileSync(path.join(dir, `${id}.ndjson.gz`))).toString('utf8'));
const mode = (p) => fs.statSync(p).mode & 0o777;
const plain = (id) => path.join(dir, `${id}.ndjson`);

test('AC1: every event is one JSON line {seq,type,at,data}, in seq order', async () => {
  const log = createEventLog({ dir });
  const events = [
    evt(1, 'status', { status: 'queued' }),
    evt(2, 'init', { session_id: 's' }),
    evt(3, 'tool_use', { id: 't', name: 'Bash', input: { command: 'ls' } }),
    evt(4, 'assistant_text', { text: 'hi' }),
    evt(5, 'result', { status: 'succeeded', result: 'ok' }),
  ];
  for (const e of events) log.append('job_a', e);
  await log.finish('job_a');
  assert.deepEqual(readGz('job_a'), events);
});

test('AC1: the data written is the data given (already clipped by the producer), and it works through the job store', async () => {
  const log = createEventLog({ dir });
  const store = createJobStore({ onEvent: (id, e) => { log.append(id, e); if (e.type === 'result') void log.finish(id); } });
  const job = store.create({ prompt: 'p', branch: 'main' });
  store.appendEvent(job.id, 'assistant_text', { text: 'x'.repeat(4000) });
  store.appendLog(job.id, 'a line');
  store.transition(job.id, 'failed', { error: 'boom' });
  await log.finish(job.id);
  const rows = readGz(job.id);
  assert.deepEqual(rows.map((r) => r.seq), [1, 2, 3, 4]);
  assert.deepEqual(rows.map((r) => r.type), ['assistant_text', 'log', 'status', 'result']);
  assert.equal(rows[0].data.text.length, 4000);
  assert.deepEqual(rows, store.readEvents(job.id).events);
});

test('AC2: the directory is created with mode 700 and the file with mode 600', async () => {
  const log = createEventLog({ dir });
  log.append('job_a', evt(1));
  await new Promise((r) => setTimeout(r, 50)); // let the stream open the file
  assert.equal(mode(dir), 0o700);
  assert.equal(mode(plain('job_a')), 0o600);
  await log.finish('job_a');
  assert.equal(mode(path.join(dir, 'job_a.ndjson.gz')), 0o600);
});

test('AC3: finish gzips in the background and removes the plain file', async () => {
  const log = createEventLog({ dir });
  log.append('job_a', evt(1));
  const done = log.finish('job_a');
  assert.ok(done instanceof Promise);
  await done;
  assert.equal(fs.existsSync(plain('job_a')), false);
  assert.equal(readGz('job_a').length, 1);
  assert.equal(fs.existsSync(`${path.join(dir, 'job_a.ndjson.gz')}.tmp`), false);
  await log.finish('job_never_written'); // nothing to do, does not throw
});

test('AC3: at the size cap one truncated event is written, later events are dropped, terminal events still land', async () => {
  const log = createEventLog({ dir, maxBytes: 600 });
  for (let i = 1; i <= 20; i++) log.append('job_a', evt(i, 'log', { line: 'x'.repeat(50) }));
  log.append('job_a', evt(21, 'status', { status: 'failed', from: 'running' }));
  log.append('job_a', evt(22, 'result', { status: 'failed', result: null, error: 'e' }));
  await log.finish('job_a');
  const rows = readGz('job_a');
  const truncated = rows.filter((r) => r.type === 'truncated');
  assert.equal(truncated.length, 1);
  const lastKept = rows.filter((r) => r.type === 'log').at(-1).seq;
  assert.ok(lastKept < 20);
  assert.deepEqual(truncated[0].data, { dropped_after_seq: lastKept });
  assert.deepEqual(rows.slice(-2).map((r) => r.type), ['status', 'result']);
  assert.equal(rows.filter((r) => r.type === 'log' && r.seq > lastKept).length, 0);
  const seqs = rows.map((r) => r.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
});

test('AC3: the ring and live subscribers still get the events past the cap', () => {
  const log = createEventLog({ dir, maxBytes: 100 });
  const live = [];
  const store = createJobStore({ onEvent: (id, e) => log.append(id, e) });
  const job = store.create({ prompt: 'p', branch: 'main' });
  store.subscribe(job.id, (e) => live.push(e.seq));
  for (let i = 0; i < 10; i++) store.appendEvent(job.id, 'assistant_text', { text: 'y'.repeat(80) });
  assert.equal(live.length, 10);
  assert.equal(store.readEvents(job.id).events.length, 10);
});

test('AC4: remove deletes the plain and the gzipped file; a job dropped by retention triggers it', async () => {
  const log = createEventLog({ dir });
  const store = createJobStore({ retentionMax: 1, onEvent: (id, e) => { log.append(id, e); if (e.type === 'result') void log.finish(id); }, onEvict: (id) => log.remove(id) });
  const a = store.create({ prompt: 'a', branch: 'main' });
  const b = store.create({ prompt: 'b', branch: 'main' });
  store.transition(a.id, 'failed', { error: 'x' });
  await log.finish(a.id);
  assert.ok(fs.existsSync(path.join(dir, `${a.id}.ndjson.gz`)));
  store.transition(b.id, 'failed', { error: 'x' }); // a leaves retention
  assert.equal(fs.existsSync(path.join(dir, `${a.id}.ndjson.gz`)), false);
  await log.finish(b.id);
  assert.ok(fs.existsSync(path.join(dir, `${b.id}.ndjson.gz`)));
  log.append('job_open', evt(1));
  log.remove('job_open'); // a still-open file is removed too
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fs.existsSync(plain('job_open')), false);
});

test('AC4: sweep deletes files of unknown jobs and gzips the plain file of a job that is now terminal', async () => {
  fs.mkdirSync(dir, { recursive: true });
  const line = JSON.stringify(evt(1)) + '\n';
  fs.writeFileSync(plain('job_gone'), line);
  fs.writeFileSync(`${plain('job_old')}.gz`, zlib.gzipSync(line));
  fs.writeFileSync(plain('job_done'), line);
  fs.writeFileSync(plain('job_live'), line);
  fs.writeFileSync(path.join(dir, 'job_x.ndjson.gz.tmp'), 'partial');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'keep');
  const log = createEventLog({ dir });
  const res = await log.sweep(new Set(['job_old', 'job_done', 'job_live']), { isTerminal: (id) => id === 'job_done' });
  assert.deepEqual(res, { deleted: 2, gzipped: 1 });
  assert.equal(fs.existsSync(plain('job_gone')), false);
  assert.equal(fs.existsSync(path.join(dir, 'job_x.ndjson.gz.tmp')), false);
  assert.equal(fs.existsSync(plain('job_done')), false);
  assert.equal(readGz('job_done').length, 1);
  assert.ok(fs.existsSync(path.join(dir, 'job_old.ndjson.gz')));
  assert.ok(fs.existsSync(plain('job_live')));
  assert.ok(fs.existsSync(path.join(dir, 'notes.txt')));
});

test('AC4: sweep on a missing directory is a no-op', async () => {
  const log = createEventLog({ dir: path.join(root, 'nope') });
  assert.deepEqual(await log.sweep(new Set()), { deleted: 0, gzipped: 0 });
});

test('AC5: a write error is logged once per job and never throws', async () => {
  fs.writeFileSync(dir, 'a file where the directory should be'); // mkdir fails with EEXIST/ENOTDIR
  const { errors, logger } = quiet();
  const log = createEventLog({ dir, logger });
  assert.doesNotThrow(() => { for (let i = 1; i <= 5; i++) log.append('job_a', evt(i)); });
  log.append('job_b', evt(1));
  assert.equal(errors.filter((e) => e.includes('job_a')).length, 1);
  assert.equal(errors.filter((e) => e.includes('job_b')).length, 1);
  await assert.doesNotReject(log.finish('job_a'));
  assert.equal(errors.filter((e) => e.includes('job_a')).length, 1);
});

test('AC5: an async stream error (cannot open the file) is logged once and the job store keeps delivering events', async () => {
  fs.mkdirSync(plain('job_a'), { recursive: true }); // a directory where the file should be: open fails with EISDIR
  const { errors, logger } = quiet();
  const log = createEventLog({ dir, logger });
  const store = createJobStore({ genId: () => 'job_a', onEvent: (id, e) => log.append(id, e) });
  const job = store.create({ prompt: 'p', branch: 'main' });
  const live = [];
  store.subscribe(job.id, (e) => live.push(e.type));
  for (let i = 0; i < 5; i++) store.appendEvent(job.id, 'assistant_text', { text: 't' });
  await new Promise((r) => setTimeout(r, 50));
  store.transition(job.id, 'failed', { error: 'x' });
  assert.equal(store.get(job.id).status, 'failed');
  assert.ok(live.length >= 5);
  assert.equal(errors.length, 1);
});

test('restart: seq continues from disk and a partial last line is not glued to the next event', async () => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(plain('job_a'), [1, 2, 3].map((n) => JSON.stringify(evt(n))).join('\n') + '\n{"seq":4,"ty'); // hard kill mid-line
  const log = createEventLog({ dir });
  assert.equal(log.lastSeq('job_a'), 3);
  assert.equal(log.lastSeq('nope'), 0);
  const src = createJobStore();
  const j = src.create({ prompt: 'p', branch: 'main' });
  src.transition(j.id, 'pulling');
  const store = createJobStore({ ...wireEventLog(log), initialSeq: (id) => (id === j.id ? 3 : 0) });
  fs.renameSync(plain('job_a'), plain(j.id));
  assert.equal(log.lastSeq(j.id), 3);
  store.hydrate([src.snapshot(j)]);
  await log.close();
  await log.finish(j.id);
  const lines = zlib.gunzipSync(fs.readFileSync(path.join(dir, `${j.id}.ndjson.gz`))).toString('utf8').split('\n').filter(Boolean);
  const seqs = [];
  for (const l of lines) { try { seqs.push(JSON.parse(l).seq); } catch { /* the one partial line */ } }
  assert.deepEqual(seqs.slice(0, 3), [1, 2, 3]);
  assert.ok(seqs.length >= 5);
  for (let i = 1; i < seqs.length; i++) assert.ok(seqs[i] > seqs[i - 1], `seq strictly increases: ${seqs}`);
  assert.equal(lines.filter((l) => { try { JSON.parse(l); return false; } catch { return true; } }).length, 1);
});

test('an append after finish() creates no stray plain file and the .gz is unchanged', async () => {
  const log = createEventLog({ dir });
  log.append('job_a', evt(1));
  log.append('job_a', evt(2, 'result', { status: 'succeeded' }));
  await log.finish('job_a');
  const before = fs.readFileSync(path.join(dir, 'job_a.ndjson.gz'));
  log.append('job_a', evt(3));
  await log.finish('job_a');
  assert.equal(fs.existsSync(plain('job_a')), false);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'job_a.ndjson.gz')), before);
});

test('sweep never overwrites an existing .gz with a stray plain file', async () => {
  const log = createEventLog({ dir });
  log.append('job_a', evt(1, 'result', { status: 'succeeded' }));
  await log.finish('job_a');
  const before = fs.readFileSync(path.join(dir, 'job_a.ndjson.gz'));
  fs.writeFileSync(plain('job_a'), JSON.stringify(evt(9)) + '\n');
  const { errors, logger } = quiet();
  const log2 = createEventLog({ dir, logger });
  await log2.sweep(new Set(['job_a']), { isTerminal: () => true });
  assert.deepEqual(fs.readFileSync(path.join(dir, 'job_a.ndjson.gz')), before);
  assert.equal(fs.existsSync(plain('job_a')), false);
  assert.equal(errors.length, 1);
});

test('close() flushes open streams and waits for a running gzip', async () => {
  const log = createEventLog({ dir });
  log.append('job_a', evt(1));
  log.append('job_b', evt(1));
  log.append('job_b', evt(2, 'result', { status: 'failed' }));
  void log.finish('job_b');
  await log.close();
  assert.equal(parse(fs.readFileSync(plain('job_a'), 'utf8')).length, 1);
  assert.equal(readGz('job_b').length, 2);
});

test('a failing mkdir is remembered: one error, no mkdir retry per event', () => {
  fs.writeFileSync(dir, 'file');
  const { errors, logger } = quiet();
  const log = createEventLog({ dir, logger });
  const orig = fs.mkdirSync;
  let calls = 0;
  fs.mkdirSync = (...a) => { calls++; return orig(...a); };
  try { for (let i = 1; i <= 5; i++) log.append(`job_${i}`, evt(1)); } finally { fs.mkdirSync = orig; }
  assert.equal(calls, 1);
  assert.equal(errors.length, 5); // once per job
});

test('wireEventLog: a job run to a terminal state is gzipped with both its status and result events', async () => {
  const log = createEventLog({ dir });
  const store = createJobStore({ genId: () => 'job_w', ...wireEventLog(log) });
  const job = store.create({ prompt: 'p', branch: 'main' });
  store.transition(job.id, 'pulling');
  store.transition(job.id, 'running');
  store.transition(job.id, 'succeeded', { result: 'ok' });
  await log.sweep(new Set(), { isTerminal: () => false }); // no-op, only checks it does not disturb
  await log.close();
  const types = readGz('job_w').map((e) => e.type + ':' + (e.data.status ?? ''));
  assert.ok(types.includes('status:succeeded'));
  assert.equal(types.at(-1), 'result:succeeded');
});
