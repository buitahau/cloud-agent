// API-level E2E for auto-continue on the turn limit (interactive-long-running-jobs 009, E2E-1, E2E-2, plus gap E2E-3 for AC3).
// Opt-in: E2E=1 node --test test/e2e-auto-continue-max-turns.test.js
//
// How it runs: three service instances (child processes, temp DB/JOBS/WORKSPACE folders, never the project .env or DB),
// each with fake claude (CLAUDE_BIN=test-support/fake-claude.js) and EXISTING_SOURCE_ROOTS pointing at temp git folders:
//   default  AUTO_CONTINUE_ON_MAX_TURNS unset (2), fake claude success: the prompt directive [[fake:max_turns]] applies to
//            run 1 only, the auto-continue prompt "Continue where you stopped." has no directive and succeeds (E2E-1).
//   limit    AUTO_CONTINUE_ON_MAX_TURNS=2, FAKE_CLAUDE_MODE=max_turns: every run hits the limit (E2E-2).
//   off      AUTO_CONTINUE_ON_MAX_TURNS=0, FAKE_CLAUDE_MODE=max_turns: behaviour unchanged (E2E-3, gap test for AC3).
// No browser: the job page chain and the project chat are checked through the admin JSON API that the dashboard reads.
//
// Knobs (env):
//   E2E_JOB_WAIT_SECONDS=300                 max wait for a job to reach a status
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the auto-continue flows (fake claude)';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAKE_CLAUDE = path.join(ROOT, 'test-support', 'fake-claude.js');
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 300) * 1000;
const AUTO_PROMPT = 'Continue where you stopped.';
const API_KEY = 'e2e-autocont-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-autocont-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;

let tmp = '';
let roots = '';
const services = [];
/** Instances by name: { origin, proc, log }. */
const inst = {};
/** Jobs started by a test, cancelled in `after` if still open. */
const opened = [];

// ---- helpers ----------------------------------------------------------------------------------------------------

/** Polls fn until it returns a truthy value (auto-wait; no fixed sleep). Throws on timeout. */
async function until(fn, { timeout = 15000, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  let lastErr = null;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
      lastErr = null;
    } catch (err) {
      lastErr = err;
    }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}${lastErr ? `: ${lastErr.message}` : ''}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

function git(cwd, ...args) {
  execFileSync('git', ['-C', cwd, '-c', 'user.email=e2e@example.invalid', '-c', 'user.name=e2e', ...args], { stdio: 'ignore' });
}

/** A clean git folder under the roots, registered as an in-place project. */
async function freshRepo(name, instance) {
  const dir = path.join(roots, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'README.md'), `${name}\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  const created = await admin(instance, 'POST', '/admin/api/repos', { id: name, sourcePath: dir });
  assert.ok(created.status === 200 || created.status === 201, `create ${name} failed: ${created.status} ${JSON.stringify(created.body)}`);
  return name;
}

async function admin(instance, method, apiPath, body) {
  const res = await fetch(inst[instance].origin + apiPath, {
    method,
    headers: { Authorization: BASIC, 'X-Admin-Request': '1', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: json ?? text };
}

async function caller(instance, method, apiPath, body) {
  const res = await fetch(inst[instance].origin + apiPath, {
    method,
    headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: json ?? text };
}

async function submit(instance, repoId, prompt) {
  const run = await caller(instance, 'POST', `/${repoId}/run-agent`, { prompt });
  assert.equal(run.status, 202, `run-agent on ${repoId} failed: ${run.status} ${JSON.stringify(run.body)}`);
  opened.push({ instance, repoId, id: run.body.id });
  return run.body.id;
}

/** Admin job detail (chain, continued_by, continue_reason, input_request, ...). */
async function adminJob(instance, id) {
  const r = await admin(instance, 'GET', `/admin/api/jobs/${id}`);
  assert.equal(r.status, 200, `admin GET job ${id} failed: ${r.status}`);
  return r.body;
}

/** Waits until the job is in one of the statuses and returns its admin detail. */
function waitStatus(instance, id, statuses, timeout = 60000) {
  return until(async () => {
    const job = await adminJob(instance, id);
    return statuses.includes(job.status) ? job : null;
  }, { timeout, what: `job ${id} to be ${statuses.join(' or ')}` });
}

/** Open or closed input requests of a job (admin list, state=all). */
async function requestsOf(instance, repoId, jobId) {
  const r = await admin(instance, 'GET', `/admin/api/requests?state=all&repoId=${encodeURIComponent(repoId)}`);
  assert.equal(r.status, 200, `list requests failed: ${r.status}`);
  return r.body.requests.filter((x) => x.job_id === jobId);
}

/** Project chat (or web chat) messages of a conversation. */
async function chatOf(instance, conversation) {
  const r = await admin(instance, 'GET', `/admin/api/chat/messages?conversation=${encodeURIComponent(conversation)}&limit=200`);
  assert.equal(r.status, 200, `chat ${conversation} failed: ${r.status}`);
  return r.body.messages;
}

/** Rows of an admin list endpoint (the first array in the body). */
function rowsOf(body) {
  return Object.values(body).find(Array.isArray) ?? [];
}

/** Wraps a test body: on failure, adds the service log tail so the cause is visible. */
function withLog(instance, fn) {
  return async () => {
    try {
      await fn();
    } catch (err) {
      err.message += `\n--- ${instance} service log (tail) ---\n${inst[instance].log.slice(-2000)}`;
      throw err;
    }
  };
}

/** Starts a service instance and returns { origin, proc, log } once the admin API answers. */
async function startService(name, extraEnv = {}) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    MASTER_KEY: crypto.randomBytes(32).toString('base64'),
    API_KEY,
    ADMIN_USER,
    ADMIN_PASSWORD: ADMIN_PASS,
    DB_FILE: path.join(dir, 'db.sqlite'),
    JOBS_FILE: path.join(dir, 'jobs.jsonl'),
    WORKSPACE_ROOT: path.join(dir, 'ws'),
    EXISTING_SOURCE_ROOTS: roots,
    CLAUDE_BIN: FAKE_CLAUDE,
    PORT: '0',
    ...extraEnv,
  };
  const proc = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  services.push(proc);
  const state = { proc, log: '', origin: '' };
  proc.stdout.setEncoding('utf8').on('data', (c) => { state.log += c; });
  proc.stderr.setEncoding('utf8').on('data', (c) => { state.log += c; });
  const m = await until(() => /Listening on :(\d+)/.exec(state.log), { timeout: 30000, what: `${name} service to listen` }).catch((err) => {
    throw new Error(`${err.message}\n${state.log}`);
  });
  state.origin = `http://127.0.0.1:${m[1]}`;
  await until(async () => (await fetch(`${state.origin}/admin/api/summary`, { headers: { Authorization: BASIC } })).ok,
    { timeout: 30000, what: `${name} admin API to answer` });
  return state;
}

// ---- suites ---------------------------------------------------------------------------------------------------------

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-autocont-'));
  roots = path.join(tmp, 'roots');
  fs.mkdirSync(roots);
  inst.default = await startService('default');
  inst.limit = await startService('limit', { AUTO_CONTINUE_ON_MAX_TURNS: '2', FAKE_CLAUDE_MODE: 'max_turns', CLAUDE_AUTH_PROBE: 'false' });
  inst.off = await startService('off', { AUTO_CONTINUE_ON_MAX_TURNS: '0', FAKE_CLAUDE_MODE: 'max_turns', CLAUDE_AUTH_PROBE: 'false' });
});

after(async () => {
  for (const { instance, repoId, id } of opened) {
    try {
      const r = await caller(instance, 'GET', `/${repoId}/run-agent/${id}`);
      if (r.status === 200 && !['succeeded', 'failed', 'timeout', 'cancelled', 'asked'].includes(r.body.status)) {
        await caller(instance, 'POST', `/${repoId}/run-agent/${id}/cancel`);
      }
    } catch { /* best effort */ }
  }
  for (const p of services) p.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 300));
});

describe('auto-continue on the turn limit (interactive-long-running-jobs 009): default limit 2', { skip: SKIP }, () => {
  test('E2E-1 / AC1, AC5: a run that hits the turn limit continues by itself as run 2, with no question card and no web notice for run 1',
    { timeout: JOB_WAIT_MS }, withLog('default', async () => {
      const repo = await freshRepo('autocont-e1', 'default');
      const root = await submit('default', repo, 'Plan the work [[fake:max_turns]]');

      // Run 1 ends failed (as today), but the chain takes over: continued_by is set in the same transition.
      const first = await waitStatus('default', root, ['failed'], JOB_WAIT_MS);
      assert.equal(first.continue_reason ?? null, null, 'run 1 is not an auto-continue run');
      const nextId = await until(async () => (await adminJob('default', root)).continued_by, { timeout: 15000, what: 'run 1 to be continued_by run 2' });

      const next = await waitStatus('default', nextId, ['succeeded', 'failed'], JOB_WAIT_MS);
      assert.equal(next.status, 'succeeded', `auto-continue run failed: ${next.error ?? ''}`);
      assert.equal(next.continue_reason, 'auto_continue');
      assert.equal(next.run_index, 2);
      assert.equal(next.chain_id, root, 'the auto-continue run stays in the root chain');
      assert.equal(next.prompt, AUTO_PROMPT, 'the chain run is started with the auto-continue prompt');
      assert.deepEqual(next.chain.map((e) => e.id), [root, nextId]);
      assert.deepEqual(next.chain.map((e) => e.run_index), [1, 2]);
      assert.deepEqual(next.chain.map((e) => e.continue_reason), [null, 'auto_continue']);

      // The job page of run 1 shows the chain too (persisted link).
      const firstAfter = await adminJob('default', root);
      assert.equal(firstAfter.continued_by, nextId);
      assert.equal(firstAfter.chain.length, 2);

      // No input request for the stopped run: the chain continues instead of asking.
      const reqs = await requestsOf('default', repo, root);
      assert.equal(reqs.length, 0, `run 1 must not open a request, got ${JSON.stringify(reqs)}`);

      // Audit row written by the system actor.
      const audit = await admin('default', 'GET', `/admin/api/audit?repoId=${encodeURIComponent(repo)}`);
      assert.equal(audit.status, 200);
      const row = rowsOf(audit.body).find((r) => r.action === 'job.auto_continue');
      assert.ok(row, `no job.auto_continue audit row: ${JSON.stringify(audit.body).slice(0, 500)}`);
      assert.equal(row.actor, 'system');

      // Project chat gets the continuing line; the web chat gets nothing for run 1.
      const project = await chatOf('default', `project:${repo}`);
      const line = project.find((m) => m.text === `job ${root} hit the turn limit; continuing as run 2 (auto-continue 1/2)`);
      assert.ok(line, `project chat lacks the continuing line: ${JSON.stringify(project.map((m) => m.text))}`);
      const web = await chatOf('default', 'web');
      assert.equal(web.filter((m) => m.meta?.job_id === root).length, 0, 'the auto-continued stop posts nothing to the web chat');
    }));
});

describe('auto-continue on the turn limit (interactive-long-running-jobs 009): limit reached and off', { skip: SKIP }, () => {
  test('E2E-2 / AC2: a chain that hits the limit more than N times (N=2) stops at run 3 with the "needs your answer: turn limit" request and starts no run 4',
    { timeout: JOB_WAIT_MS }, withLog('limit', async () => {
      const repo = await freshRepo('autocont-e2', 'limit');
      const root = await submit('limit', repo, 'Plan the work');

      const run3 = await until(async () => {
        const job = await adminJob('limit', root);
        const last = job.chain[job.chain.length - 1];
        return last && last.run_index === 3 && ['failed', 'succeeded'].includes(last.status) ? last.id : null;
      }, { timeout: JOB_WAIT_MS, what: 'run 3 to stop at the limit' });

      const third = await waitStatus('limit', run3, ['failed'], JOB_WAIT_MS);
      assert.equal(third.continue_reason, 'auto_continue');
      assert.equal(third.chain.length, 3, `chain must hold exactly 3 runs, got ${third.chain.length}`);
      assert.deepEqual(third.chain.map((e) => e.continue_reason), [null, 'auto_continue', 'auto_continue']);
      assert.equal(third.continued_by ?? null, null, 'no run 4 starts after the limit');

      const reqs = await until(async () => {
        const list = await requestsOf('limit', repo, run3);
        return list.length ? list : null;
      }, { timeout: 15000, what: 'a blocking max_turns request for run 3' });
      assert.equal(reqs[0].reason, 'max_turns', `request reason: ${reqs[0].reason}`);
      assert.equal(reqs[0].state ?? 'open', 'open');

      // Nothing else starts: the chain stays at 3 runs once the request is open.
      const after3 = await adminJob('limit', root);
      assert.equal(after3.chain.length, 3);
      assert.equal(after3.chain[2].id, run3);

      // Project chat: one continuing line per auto-continue (k/N), none for run 3.
      const project = await chatOf('limit', `project:${repo}`);
      const texts = project.map((m) => m.text);
      assert.ok(texts.includes(`job ${root} hit the turn limit; continuing as run 2 (auto-continue 1/2)`), `missing run 1 line: ${JSON.stringify(texts)}`);
      assert.ok(texts.includes(`job ${chainId(third, 2)} hit the turn limit; continuing as run 3 (auto-continue 2/2)`), `missing run 2 line: ${JSON.stringify(texts)}`);
      assert.ok(!texts.some((t) => t.startsWith(`job ${run3} hit the turn limit; continuing`)), 'run 3 must not say it continues');
    }));

  test('E2E-3 / AC3 (gap): with AUTO_CONTINUE_ON_MAX_TURNS=0 the first turn-limit stop opens the blocking request at once, and no chain run starts',
    { timeout: JOB_WAIT_MS }, withLog('off', async () => {
      const repo = await freshRepo('autocont-e3', 'off');
      const root = await submit('off', repo, 'Plan the work');

      const stopped = await waitStatus('off', root, ['failed'], JOB_WAIT_MS);
      assert.equal(stopped.continued_by ?? null, null, 'no run is started with auto-continue off');
      assert.equal(stopped.chain.length, 1);

      const reqs = await until(async () => {
        const list = await requestsOf('off', repo, root);
        return list.length ? list : null;
      }, { timeout: 15000, what: 'a blocking max_turns request for run 1' });
      assert.equal(reqs[0].reason, 'max_turns');

      const web = await until(async () => {
        const msgs = await chatOf('off', 'web');
        return msgs.some((m) => m.meta?.job_id === root && /turn limit/.test(m.text ?? '')) ? msgs : null;
      }, { timeout: 15000, what: 'the web chat to show the turn-limit request' });
      assert.ok(web, 'the turn-limit question card reaches the web chat');
      const project = await chatOf('off', `project:${repo}`);
      assert.ok(!project.some((m) => /continuing as run/.test(m.text ?? '')), 'no continuing line with auto-continue off');
    }));
});

/** The job id of run `n` in a chain view (the chain list of the given job). */
function chainId(job, n) {
  return job.chain.find((e) => e.run_index === n).id;
}
