// Covers: T10 core mechanics (timeout kills the WHOLE process tree), spawn errors, stdin delivery.
// Uses real processes: test-support/fake-claude.js and `sh`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { runProcess, killGroup, killGroups, markedGroups } from '../src/lib/processRunner.js';
import { FAKE_CLAUDE } from '../test-support/gitFixture.js';

const isAlive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
};
async function waitDead(pid, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!isAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return !isAlive(pid);
}

test('captures stdout/stderr and exit code (sh -c "echo a; echo b 1>&2; exit 3")', async () => {
  const r = await runProcess({ cmd: 'sh', args: ['-c', 'echo a; echo b 1>&2; exit 3'] });
  assert.equal(r.code, 3);
  assert.equal(r.signal, null);
  assert.equal(r.stdout, 'a\n');
  assert.equal(r.stderr, 'b\n');
  assert.equal(r.timedOut, false);
  assert.equal(r.aborted, false);
  assert.equal(r.truncated, false);
  assert.equal(r.spawnError, null);
  assert.ok(r.durationMs >= 0);
});

test('stdin is delivered and closed (fake-claude -p echoes it)', async () => {
  const r = await runProcess({ cmd: FAKE_CLAUDE, args: ['-p', '--output-format', 'json'], stdin: 'hello there' });
  assert.equal(r.code, 0);
  assert.equal(JSON.parse(r.stdout).result, 'echo: hello there');
});

test('stdin undefined -> child sees EOF immediately (does not hang)', async () => {
  const r = await runProcess({ cmd: 'cat', args: [], timeoutMs: 3000, killGraceMs: 200 });
  assert.equal(r.timedOut, false);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '');
});

test('onLine receives stderr lines; stdout lines only when lineStdout !== false', async () => {
  const script = 'printf "o1\\no2"; printf "e1\\ne2\\n" 1>&2';
  const seen = [];
  await runProcess({ cmd: 'sh', args: ['-c', script], onLine: (l, s) => seen.push(`${s}:${l}`) });
  assert.deepEqual(seen.filter((x) => x.startsWith('stdout:')), ['stdout:o1', 'stdout:o2']);
  assert.deepEqual(seen.filter((x) => x.startsWith('stderr:')), ['stderr:e1', 'stderr:e2']);

  const seen2 = [];
  const r = await runProcess({
    cmd: 'sh', args: ['-c', script], lineStdout: false,
    onLine: (l, s) => { seen2.push(`${s}:${l}`); throw new Error('ignored'); },
  });
  assert.deepEqual(seen2, ['stderr:e1', 'stderr:e2']);
  assert.equal(r.stdout, 'o1\no2');
});

test('ENOENT binary -> resolves with spawnError, never rejects', async () => {
  const r = await runProcess({ cmd: '/nonexistent/definitely-not-here', args: [] });
  assert.ok(r.spawnError instanceof Error);
  assert.equal(/** @type {any} */ (r.spawnError).code, 'ENOENT');
  assert.equal(r.code, null);
});

test('T10: timeout kills process group — grandchild from [[fake:sleep=30]] is dead afterwards', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-'));
  const pidfile = path.join(dir, 'pids');
  const t0 = Date.now();
  try {
    const r = await runProcess({
      cmd: FAKE_CLAUDE, args: ['-p'], stdin: '[[fake:sleep=30]]',
      timeoutMs: 500, killGraceMs: 200, env: { ...process.env, FAKE_CLAUDE_PIDFILE: pidfile },
    });
    assert.equal(r.timedOut, true);
    assert.equal(r.aborted, false);
    const [selfPid, grandPid] = fs.readFileSync(pidfile, 'utf8').trim().split(' ').map(Number);
    assert.ok(selfPid > 0 && grandPid > 0);
    assert.equal(await waitDead(selfPid), true, 'fake claude still alive');
    assert.equal(await waitDead(grandPid), true, 'grandchild sleep still alive');
    assert.ok(Date.now() - t0 < 5000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('idle timeout: kills the whole tree (fake claude + grandchild) (AC2)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-'));
  const pidfile = path.join(dir, 'pids');
  try {
    const r = await runProcess({
      cmd: FAKE_CLAUDE, args: ['-p'], stdin: '[[fake:sleep=30]]',
      idleTimeoutMs: 300, killGraceMs: 200, env: { ...process.env, FAKE_CLAUDE_PIDFILE: pidfile },
    });
    assert.equal(r.idleTimedOut, true);
    const [selfPid, grandPid] = fs.readFileSync(pidfile, 'utf8').trim().split(' ').map(Number);
    assert.equal(await waitDead(selfPid), true, 'fake claude still alive');
    assert.equal(await waitDead(grandPid), true, 'grandchild still alive');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('idle timeout: SIGTERM-ignoring child gets SIGKILL after killGraceMs (AC2)', async () => {
  const r = await runProcess({ cmd: 'sh', args: ['-c', 'trap "" TERM; sleep 30'], idleTimeoutMs: 200, killGraceMs: 300 });
  assert.equal(r.idleTimedOut, true);
  assert.equal(r.signal, 'SIGKILL');
});

test('SIGTERM-ignoring child gets SIGKILL after killGraceMs', async () => {
  const t0 = Date.now();
  const r = await runProcess({ cmd: 'sh', args: ['-c', 'trap "" TERM; sleep 30'], timeoutMs: 200, killGraceMs: 300 });
  const elapsed = Date.now() - t0;
  assert.equal(r.timedOut, true);
  assert.equal(r.signal, 'SIGKILL');
  assert.ok(elapsed >= 450, `resolved too early (${elapsed}ms)`);
  assert.ok(elapsed < 3000, `resolved too late (${elapsed}ms)`);
});

test('AbortSignal aborts like a timeout with aborted=true', async () => {
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 100);
  const r = await runProcess({ cmd: 'sleep', args: ['30'], signal: ac.signal, killGraceMs: 200 });
  assert.equal(r.aborted, true);
  assert.equal(r.timedOut, false);
  assert.equal(r.signal, 'SIGTERM');

  const pre = new AbortController();
  pre.abort();
  const r2 = await runProcess({ cmd: 'sleep', args: ['30'], signal: pre.signal, killGraceMs: 200 });
  assert.equal(r2.aborted, true);
});

test('output beyond maxCaptureBytes is dropped and truncated=true', async () => {
  const r = await runProcess({ cmd: 'sh', args: ['-c', 'head -c 5000 /dev/zero | tr "\\0" x'], maxCaptureBytes: 1000 });
  assert.equal(r.code, 0);
  assert.equal(r.stdout.length, 1000);
  assert.equal(r.truncated, true);
});

test('killGroup never throws (bad / gone pids)', () => {
  assert.doesNotThrow(() => killGroup(999999999, 'SIGTERM'));
  assert.doesNotThrow(() => killGroup(/** @type {any} */ (undefined), 'SIGTERM'));
});

// ---- orphan sweep helpers (interactive-long-running-jobs task 002 AC6) ----

const stateOf = (pid) => {
  try { return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1][0]; } catch { return null; }
};

test('markedGroups finds an orphaned process carrying the marker and ignores one with another run id', async () => {
  const mk = (id) => spawn('sh', ['-c', 'setsid sleep 600 & exit'], {
    stdio: 'ignore', env: { ...process.env, CLOUD_AGENT_RUN_ID: id },
  });
  const a = mk('run-a-xyz'); const b = mk('run-b-xyz');
  await Promise.all([a, b].map((c) => new Promise((r) => c.on('exit', r))));
  await new Promise((r) => setTimeout(r, 200));
  const groups = markedGroups('CLOUD_AGENT_RUN_ID=run-a-xyz');
  try {
    assert.equal(groups.length, 1);
    assert.deepEqual(markedGroups('CLOUD_AGENT_RUN_ID=run-a-xy'), [], 'a prefix of the id must not match');
    assert.equal(markedGroups('CLOUD_AGENT_RUN_ID=run-b-xyz').length, 1);
    assert.ok(!groups.includes(process.pid));
  } finally {
    killGroups(groups, 'SIGKILL');
    killGroups(markedGroups('CLOUD_AGENT_RUN_ID=run-b-xyz'), 'SIGKILL');
  }
});

test('idle timeout: silent stdout kills the group, sets idleTimedOut + timedOut (AC2)', async () => {
  const t0 = Date.now();
  const r = await runProcess({ cmd: FAKE_CLAUDE, args: ['-p'], stdin: '[[fake:idle=30]]', idleTimeoutMs: 400, killGraceMs: 200 });
  assert.equal(r.idleTimedOut, true);
  assert.equal(r.timedOut, true);
  assert.equal(r.aborted, false);
  assert.ok(Date.now() - t0 < 5000);
});

test('idle timeout: every stdout chunk resets the timer (AC2)', async () => {
  // prints a line every 100 ms for ~1.5 s with a 600 ms idle timeout -> never idle
  const r = await runProcess({ cmd: FAKE_CLAUDE, args: ['-p'], stdin: '[[fake:long=15]]', idleTimeoutMs: 600, killGraceMs: 200 });
  assert.equal(r.idleTimedOut, false);
  assert.equal(r.timedOut, false);
  assert.equal(r.code, 0);
});

test('idle timeout: stderr output does not reset the timer (AC2)', async () => {
  const r = await runProcess({
    cmd: 'sh', args: ['-c', 'for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do echo e >&2; sleep 0.1; done'],
    idleTimeoutMs: 500, killGraceMs: 200,
  });
  assert.equal(r.idleTimedOut, true);
});

test('idle timeout 0 disables it; the hard cap alone reports timedOut without idleTimedOut (AC2/AC3)', async () => {
  const off = await runProcess({ cmd: FAKE_CLAUDE, args: ['-p'], stdin: '[[fake:idle=1]]', idleTimeoutMs: 0, killGraceMs: 200 });
  assert.equal(off.idleTimedOut, false);
  assert.equal(off.code, 0);
  const cap = await runProcess({ cmd: 'sleep', args: ['30'], timeoutMs: 200, idleTimeoutMs: 5000, killGraceMs: 200 });
  assert.equal(cap.timedOut, true);
  assert.equal(cap.idleTimedOut, false);
});

// ---- interrupt (interactive-long-running-jobs task 017 AC1) ----

test('task 017 AC1: handle.interrupt() sends SIGINT to the leader only; a tool child in the group gets no signal', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-int-'));
  const pidfile = path.join(dir, 'pids');
  // leader: handles SIGINT (exit 130); child: same group, would die of SIGINT if the group got it
  const script = `sleep 30 >/dev/null 2>&1 & echo "$$ $!" > ${pidfile}; trap 'exit 130' INT; wait`;
  let handle;
  try {
    const p = runProcess({ cmd: 'sh', args: ['-c', script], onSpawn: (h) => { handle = h; }, killGraceMs: 200, interruptGraceMs: 5000 });
    for (let i = 0; i < 200 && !(fs.existsSync(pidfile) && fs.readFileSync(pidfile, 'utf8').includes(' ')); i++) await new Promise((r) => setTimeout(r, 25));
    const [, childPid] = fs.readFileSync(pidfile, 'utf8').trim().split(' ').map(Number);
    assert.equal(handle.interrupt(), true);
    const r = await p;
    assert.equal(r.interrupted, true);
    assert.equal(r.code, 130);
    assert.equal(r.timedOut, false);
    assert.equal(r.aborted, false);
    assert.ok(isAlive(childPid), 'the child in the group must not receive the SIGINT');
    killGroup(childPid, 'SIGKILL'); process.kill(childPid, 'SIGKILL');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('task 017 AC1: a leader that ignores SIGINT is escalated to SIGTERM/SIGKILL on the group after the grace period', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-int-'));
  const pidfile = path.join(dir, 'pids');
  // ignores INT and TERM; its child ignores nothing. Only SIGKILL stops the leader.
  const script = `trap '' INT TERM; sleep 30 & echo "$$ $!" > ${pidfile}; while true; do sleep 1; done`;
  let handle;
  try {
    const t0 = Date.now();
    const p = runProcess({ cmd: 'sh', args: ['-c', script], onSpawn: (h) => { handle = h; }, killGraceMs: 300, interruptGraceMs: 400 });
    for (let i = 0; i < 200 && !(fs.existsSync(pidfile) && fs.readFileSync(pidfile, 'utf8').includes(' ')); i++) await new Promise((r) => setTimeout(r, 25));
    const [leaderPid, childPid] = fs.readFileSync(pidfile, 'utf8').trim().split(' ').map(Number);
    handle.interrupt();
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(isAlive(leaderPid), 'still inside the grace period: nothing but the SIGINT was sent');
    const r = await p;
    const took = Date.now() - t0;
    assert.equal(r.interrupted, true);
    assert.equal(r.signal, 'SIGKILL');
    assert.equal(r.timedOut, false);
    assert.equal(r.aborted, false);
    assert.ok(took >= 600, `escalated too early (${took} ms)`);
    assert.ok(await waitDead(leaderPid) && await waitDead(childPid), 'the whole group must be gone');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('task 017 AC1: interrupt() returns false after the process exited; a repeat call is a no-op that returns true', async () => {
  let handle;
  const r = await runProcess({ cmd: 'sh', args: ['-c', 'exit 0'], onSpawn: (h) => { handle = h; } });
  assert.equal(r.interrupted, false);
  assert.equal(handle.interrupt(), false);

  let h2;
  const p = runProcess({ cmd: 'sh', args: ['-c', "trap 'exit 130' INT; while true; do sleep 0.05; done"], onSpawn: (h) => { h2 = h; } });
  await new Promise((res) => setTimeout(res, 150));
  assert.equal(h2.interrupt(), true);
  assert.equal(h2.interrupt(), true);
  assert.equal((await p).interrupted, true);
});

test('task 017 AC1: a throwing onSpawn is swallowed; without interrupt() the result has interrupted false', async () => {
  const r = await runProcess({ cmd: 'sh', args: ['-c', 'echo hi'], onSpawn: () => { throw new Error('boom'); } });
  assert.equal(r.stdout, 'hi\n');
  assert.equal(r.interrupted, false);
});

// ---- stdinMode 'open' (interactive-long-running-jobs task 027 AC1) ----

test('task 027 AC1: stdinMode open keeps stdin open: write(line) reaches the child, end() ends it, write after end is false', async () => {
  let handle;
  const p = runProcess({
    cmd: 'sh', args: ['-c', 'while read l; do echo "got:$l"; done'], stdin: 'first\n', stdinMode: 'open',
    onSpawn: (h) => { handle = h; },
  });
  assert.equal(typeof handle.write, 'function');
  assert.equal(handle.write('second'), true); // a newline is added
  await new Promise((r) => setTimeout(r, 100));
  handle.end();
  handle.end(); // a repeat does nothing
  assert.equal(handle.write('late'), false);
  const r = await p;
  assert.equal(r.code, 0);
  assert.equal(r.stdout, 'got:first\ngot:second\n');
});

test('task 027 AC1: the default (end) mode has no write()/end() on the handle and still ends stdin', async () => {
  let handle;
  const r = await runProcess({ cmd: 'cat', stdin: 'x', onSpawn: (h) => { handle = h; } });
  assert.equal(r.stdout, 'x');
  assert.equal(handle.write, undefined);
  assert.equal(handle.end, undefined);
});

test('task 027 AC1: stdin is closed on idle timeout (write() says false afterwards)', async () => {
  let h;
  const r = await runProcess({ cmd: 'cat', stdin: '', stdinMode: 'open', idleTimeoutMs: 150, killGraceMs: 100, onSpawn: (x) => { h = x; } });
  assert.equal(r.idleTimedOut ?? r.timedOut, true);
  assert.equal(h.write('x'), false);
});

test('task 027 AC1: stdin is closed on timeout and on abort (write() says false, the process is gone)', async () => {
  let h1;
  const t = await runProcess({ cmd: 'cat', stdin: '', stdinMode: 'open', timeoutMs: 150, killGraceMs: 100, onSpawn: (h) => { h1 = h; } });
  assert.equal(t.timedOut, true);
  assert.equal(h1.write('x'), false);
  let h2;
  const ac = new AbortController();
  const p = runProcess({ cmd: 'cat', stdinMode: 'open', killGraceMs: 100, signal: ac.signal, onSpawn: (h) => { h2 = h; } });
  assert.equal(h2.write('x'), true);
  ac.abort();
  assert.equal(h2.write('y'), false);
  assert.equal((await p).aborted, true);
});
