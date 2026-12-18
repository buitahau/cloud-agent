// Browser and API E2E for the event replay and paging (interactive-long-running-jobs 012, E2E-1, E2E-2, plus gap test G1 for AC3).
// Opt-in: E2E=1 node --test test/e2e-event-replay-and-paging.test.js
//
// How it runs: one service instance with fake claude (CLAUDE_BIN=test-support/fake-claude.js, prompt directive [[fake:...]])
// as a child process, with a temp DB, JOBS_FILE, WORKSPACE_ROOT and EVENTS_DIR (never the project .env or DB).
// E2E-1 drives the job page in headless Chrome (needs the dashboard build: npm run build). E2E-2 and G1 are API-level.
// A long=N run prints one line per 100 ms, so the default long=3000 run takes about 5 minutes per job.
//
// Knobs (env):
//   CHROME_BIN=/usr/bin/google-chrome   browser binary
//   E2E_REPLAY_PORT=3930                port of the service instance
//   E2E_REPLAY_LINES=3000               assistant lines of the long run (must be well above the 2000-event ring)
//   E2E_JOB_WAIT_SECONDS=600            max wait for a job to reach a terminal status
//   E2E_ARTIFACTS=<dir>                 where failure screenshots are written (default: a temp dir, kept)
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the event replay and paging flows';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAKE_CLAUDE = path.join(ROOT, 'test-support', 'fake-claude.js');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const PORT = Number(process.env.E2E_REPLAY_PORT || 3930);
const LINES = Number(process.env.E2E_REPLAY_LINES || 3000);
const RING = 2000; // events kept in memory per job (jobStore eventCapacity default); older ones come from the log
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 600) * 1000;
const API_KEY = 'e2e-replay-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-replay-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
const TERMINAL = ['succeeded', 'failed', 'timeout', 'cancelled', 'asked'];
const REPO = 'replay-e2e';
const OTHER_REPO = 'replay-other';
const COUNT = '[data-testid="events-count"]';
const LOAD_EARLIER = '[data-testid="load-earlier"]';

let tmp = '';
let artifacts = '';
let roots = '';
let base = '';
const projects = {};
const services = [];
const keys = {};
let svc = null;
let chrome = null;
let cdp = null;
let page = null;

// ---- generic helpers ----------------------------------------------------------------------------------------------

/** Polls fn until it returns a truthy value (auto-wait; no fixed sleep). Returns that value or throws on timeout. */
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

const q = (v) => JSON.stringify(v);

async function api(origin, method, apiPath, body) {
  const res = await fetch(origin + apiPath, {
    method,
    headers: { Authorization: BASIC, 'X-Admin-Request': '1', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: res.status, body: json };
}

function git(cwd, ...args) {
  execFileSync('git', ['-C', cwd, '-c', 'user.email=e2e@example.invalid', '-c', 'user.name=e2e', ...args], { stdio: 'ignore' });
}

/** A clean git project under the roots (in-place projects need a git folder). */
function makeProject(name) {
  const dir = path.join(roots, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'README.md'), `${name}\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

/**
 * Starts (or restarts) the service instance as a child process. The same name reuses the same folder (DB, JOBS_FILE,
 * event log) and the same MASTER_KEY, so a restart reloads the jobs from disk.
 */
async function startService(name, port) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  keys[name] ??= crypto.randomBytes(32).toString('base64');
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    MASTER_KEY: keys[name],
    API_KEY,
    ADMIN_USER,
    ADMIN_PASSWORD: ADMIN_PASS,
    DB_FILE: path.join(dir, 'db.sqlite'),
    JOBS_FILE: path.join(dir, 'jobs.jsonl'),
    WORKSPACE_ROOT: path.join(dir, 'ws'),
    PORT: String(port),
    EXISTING_SOURCE_ROOTS: roots,
    CLAUDE_BIN: FAKE_CLAUDE,
  };
  // cwd is the instance folder: src/index.js loads ./.env from the cwd, so the project's own .env never reaches this instance.
  const proc = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });
  const origin = `http://127.0.0.1:${port}`;
  const instance = { proc, name, port, origin };
  services.push(instance);
  await until(async () => (await fetch(`${origin}/admin/api/summary`, { headers: { Authorization: BASIC } })).ok,
    { timeout: 30000, what: `${name} to answer on ${origin}` }).catch((err) => {
    throw new Error(`${err.message}\n${log}`);
  });
  return instance;
}

/** Stops the instance with SIGTERM (graceful shutdown, as a deploy does) and starts it again on the same folder. */
async function restart(instance) {
  const exited = new Promise((resolve) => instance.proc.once('exit', resolve));
  instance.proc.kill('SIGTERM');
  await exited;
  return startService(instance.name, instance.port);
}

/** Creates an in-place project through the admin API (the same call the dashboard makes). */
async function createInPlace(origin, id, sourcePath) {
  const created = await api(origin, 'POST', '/admin/api/repos', { id, sourcePath });
  assert.ok(created.status === 200 || created.status === 201, `create ${id} failed: ${created.status} ${JSON.stringify(created.body)}`);
}

/** Submits a prompt as a caller would (x-api-key). Returns the job id. */
async function submitJob(origin, repoId, prompt) {
  const run = await fetch(`${origin}/${repoId}/run-agent`, {
    method: 'POST',
    headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt }),
  });
  assert.equal(run.status, 202, `run-agent on ${repoId} failed: ${run.status}`);
  const { id } = await run.json();
  return id;
}

async function getJob(origin, id) {
  return (await api(origin, 'GET', `/admin/api/jobs/${id}`)).body;
}

/** Waits until the job is terminal and returns it. */
function waitTerminal(origin, jobId) {
  return until(async () => {
    const j = await getJob(origin, jobId);
    return TERMINAL.includes(j?.status) ? j : null;
  }, { timeout: JOB_WAIT_MS, what: `job ${jobId} to finish` });
}

/** GET with the caller key (apiKey) or the admin Basic auth. Returns { status, body }. */
async function get(origin, apiPath, { admin = false } = {}) {
  const res = await fetch(origin + apiPath, {
    headers: admin ? { Authorization: BASIC, 'X-Admin-Request': '1' } : { 'x-api-key': API_KEY },
  });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: res.status, body };
}

/** Every event of a job, oldest first, read through the page route page by page. */
async function allEvents(origin, jobId, limit = 1000) {
  let all = [];
  let before = null;
  for (let guard = 0; guard < 1000; guard++) {
    const qs = `limit=${limit}${before === null ? '' : `&before=${before}`}`;
    const r = await get(origin, `/${REPO}/run-agent/${jobId}/events/page?${qs}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    all = [...r.body.events, ...all];
    if (r.body.next_before === null) return all;
    before = r.body.next_before;
  }
  throw new Error('paging did not end');
}

/** Parses one SSE block (`id:`, `event:`, `data:` lines). Comment lines (": ping") carry no data and are skipped. */
function parseFrame(block) {
  let id = null;
  let event = 'message';
  let data = null;
  for (const line of block.split('\n')) {
    if (line.startsWith('id:')) id = Number(line.slice(3).trim());
    else if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data = line.slice(5).trim();
  }
  if (data === null) return null;
  return { id, event, data: JSON.parse(data) };
}

/**
 * Reads a job's SSE stream. Stops when the server closes it (after the terminal result) or after `stopAfter` frames,
 * in which case the connection is aborted. Returns the parsed frames.
 */
async function readSse(origin, jobId, { lastEventId, stopAfter = Infinity }) {
  const headers = { 'x-api-key': API_KEY, accept: 'text/event-stream' };
  if (lastEventId !== undefined) headers['last-event-id'] = String(lastEventId);
  const res = await fetch(`${origin}/${REPO}/run-agent/${jobId}/events`, { headers });
  assert.equal(res.status, 200, `SSE ${jobId} failed: ${res.status}`);
  const frames = [];
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx = buf.indexOf('\n\n');
    while (idx >= 0) {
      const frame = parseFrame(buf.slice(0, idx));
      buf = buf.slice(idx + 2);
      if (frame) frames.push(frame);
      if (frames.length >= stopAfter) {
        await reader.cancel();
        return frames;
      }
      idx = buf.indexOf('\n\n');
    }
  }
  return frames;
}

// ---- Chrome over the DevTools protocol ----------------------------------------------------------------------------

class Cdp {
  #id = 0;
  #pending = new Map();
  constructor(ws) {
    this.ws = ws;
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (!m.id || !this.#pending.has(m.id)) return;
      const p = this.#pending.get(m.id);
      this.#pending.delete(m.id);
      if (m.error) p.reject(new Error(`${m.error.message}`));
      else p.resolve(m.result);
    };
  }
  send(method, params = {}, sessionId) {
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
}

async function launchChrome() {
  const profile = path.join(tmp, 'chrome-profile');
  chrome = spawn(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  const portFile = path.join(profile, 'DevToolsActivePort');
  const [port, wsPath] = await until(() => (fs.existsSync(portFile) ? fs.readFileSync(portFile, 'utf8').trim().split('\n') : null),
    { timeout: 30000, what: 'Chrome DevTools port' });
  const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('could not open the Chrome DevTools websocket'));
  });
  cdp = new Cdp(ws);
}

async function newPage() {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => cdp.send(method, params, sessionId);
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Network.setExtraHTTPHeaders', { headers: { Authorization: BASIC, 'X-Admin-Request': '1' } });
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  return {
    send,
    goto: (url) => send('Page.navigate', { url }),
    async eval(expr) {
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    },
  };
}

async function exists(p, selector) {
  return p.eval(`document.querySelector(${q(selector)}) !== null`);
}

/** Clicks the tab whose label starts with the given text (antd Tabs render role="tab"). Waits until it exists. */
async function clickTab(p, label) {
  await until(() => p.eval(`(() => {
    const t = [...document.querySelectorAll('[role="tab"]')].find((x) => x.textContent.trim().startsWith(${q(label)}));
    if (!t) return false;
    t.click();
    return true;
  })()`), { what: `tab "${label}"` });
}

/** Number shown next to the Activity tab (the events held in the page). */
async function eventCount(p) {
  return p.eval(`Number(document.querySelector(${q(COUNT)})?.textContent ?? NaN)`);
}

/** True when an element of the event stream has exactly this text (leaf element). */
async function hasStreamText(p, text) {
  return p.eval(`[...document.querySelectorAll('[role="log"] *')].some((e) => e.children.length === 0 && e.textContent.trim() === ${q(text)})`);
}

async function streamScroll(p) {
  return p.eval(`(() => { const el = document.querySelector('[role="log"]'); return el ? { top: el.scrollTop, height: el.scrollHeight } : null; })()`);
}

/** Wraps a test body: on failure, saves a screenshot and adds its path to the error. */
function withShot(name, fn) {
  return async () => {
    try {
      await fn();
    } catch (err) {
      const file = path.join(artifacts, `${name.replace(/[^a-z0-9]+/gi, '-').slice(0, 80)}.png`);
      try {
        const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(file, Buffer.from(data, 'base64'));
        err.message += `\nScreenshot: ${file}`;
      } catch { /* no screenshot */ }
      throw err;
    }
  };
}

// ---- the suite ----------------------------------------------------------------------------------------------------

describe('event replay and paging (interactive-long-running-jobs 012)', { skip: SKIP }, () => {
  before(async () => {
    if (LINES <= RING + 500) throw new Error(`E2E_REPLAY_LINES must be well above ${RING} (got ${LINES})`);
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-replay-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-replay-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
    roots = path.join(tmp, 'roots');
    fs.mkdirSync(roots);
    projects.main = makeProject('proj-replay');
    projects.other = makeProject('proj-replay-other');
    svc = await startService('instance-replay', PORT);
    base = svc.origin;
    await createInPlace(base, REPO, projects.main);
    await createInPlace(base, OTHER_REPO, projects.other);
    await launchChrome();
    page = await newPage();
  });

  after(async () => {
    try { cdp?.ws.close(); } catch { /* ignore */ }
    chrome?.kill();
    for (const s of services) s.proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
  });

  test(`E2E-2 / AC1: a reconnect with an old Last-Event-ID to a running job gets every missing event from the log, in order, with no gap`,
    { timeout: JOB_WAIT_MS + 120000 }, async () => {
      const jobId = await submitJob(base, REPO, `Stream ${LINES} lines [[fake:long=${LINES}]]`);
      // Wait until the ring has dropped the start of the run: the newest seq is past the ring size.
      await until(async () => {
        const j = await getJob(base, jobId);
        if (TERMINAL.includes(j?.status)) throw new Error(`run ended before the ring was full (status ${j.status})`);
        const r = await get(base, `/${REPO}/run-agent/${jobId}/events/page?limit=1`);
        return r.body?.events?.[0]?.seq > RING + 100;
      }, { timeout: JOB_WAIT_MS, what: 'the run to pass the ring size' });
      assert.equal((await getJob(base, jobId)).status, 'running', 'the job must still be running when the client reconnects');

      // First connection: Last-Event-ID 1 is older than the ring, so seq 2.. come from the log.
      const first = await readSse(base, jobId, { lastEventId: 1, stopAfter: 300 });
      assert.equal(first[0].id, 2, `first replayed seq ${first[0].id}`);
      assert.ok(!first.some((f) => f.event === 'gap'), 'no gap event while the log has the events');

      // Reconnect with the last id seen: the stream continues from there until the terminal result.
      const lastSeen = first.at(-1).id;
      const second = await readSse(base, jobId, { lastEventId: lastSeen });
      const all = [...first, ...second];
      assert.equal(second[0]?.id, lastSeen + 1, `second connection starts at ${second[0]?.id}, expected ${lastSeen + 1}`);
      assert.ok(!all.some((f) => f.event === 'gap'), 'no gap event on either connection');
      all.forEach((f, i) => assert.equal(f.id, i + 2, `event ${i} has seq ${f.id}: duplicate or missing event`));
      assert.equal(all.at(-1).event, 'result', `last event is ${all.at(-1).event}`);
      const job = await waitTerminal(base, jobId);
      assert.equal(job.status, 'succeeded', JSON.stringify(job));
    });

  test(`E2E-1 / AC2, AC5: after a restart the job page shows the newest ${RING} events, and "Load earlier events" brings back the first events of the run`,
    { timeout: JOB_WAIT_MS * 2 + 120000 }, withShot('E2E-1', async () => {
      const jobId = await submitJob(base, REPO, `Long run [[fake:long=${LINES}]]`);
      const done = await waitTerminal(base, jobId);
      assert.equal(done.status, 'succeeded', JSON.stringify(done));
      const total = (await allEvents(base, jobId)).length;
      assert.ok(total > RING, `the run has ${total} events, not more than the ring`);

      svc = await restart(svc);
      base = svc.origin;
      assert.equal((await getJob(base, jobId))?.status, 'succeeded', 'the job is loaded from JOBS_FILE after the restart');

      await page.goto(`${base}/admin/jobs/${jobId}`);
      await until(() => exists(page, '[data-testid="job-status"]'), { what: 'job page' });
      await clickTab(page, 'Activity');
      // The page opens on the newest page of events (1000) and never holds more than the ring-sized cap (2000).
      await until(async () => (await eventCount(page)) > 0, { timeout: 60000, what: 'the newest events in the page' });
      await until(() => hasStreamText(page, `step ${LINES}`), { timeout: 60000, what: 'the newest event in the stream' });
      const shown = await eventCount(page);
      assert.ok(shown > 0 && shown <= RING, `the page holds ${shown} events, expected 1..${RING}`);
      assert.ok(shown < total, `the page holds ${shown} of ${total} events: older ones are not loaded yet`);
      assert.equal(await exists(page, LOAD_EARLIER), true, '"Load earlier events" is shown when older events exist');
      assert.equal(await hasStreamText(page, 'step 1'), false, 'the first event is not in the page yet');
      assert.equal(await hasStreamText(page, `step ${LINES}`), true, 'the newest event is shown');

      // Scroll to the top so the load keeps the reader at the top: the scroll position must move by the height added.
      await page.eval(`(() => { document.querySelector('[role="log"]').scrollTop = 0; return true; })()`);
      let loads = 0;
      while (await exists(page, LOAD_EARLIER)) {
        loads += 1;
        assert.ok(loads <= 10, 'too many pages');
        const before = await eventCount(page);
        const beforeScroll = await streamScroll(page);
        await page.eval(`(() => { document.querySelector(${q(LOAD_EARLIER)}).click(); return true; })()`);
        await until(async () => (await eventCount(page)) > before || !(await exists(page, LOAD_EARLIER)),
          { timeout: 30000, what: `page ${loads} of older events` });
        if (loads === 1) {
          await until(async () => {
            const s = await streamScroll(page);
            return Math.abs(s.top - (s.height - beforeScroll.height)) <= 5;
          }, { timeout: 10000, what: 'the scroll position kept after loading earlier events' });
        }
      }
      assert.equal(await hasStreamText(page, 'step 1'), true, 'the first event of the run is shown after loading earlier events');
      assert.equal(await eventCount(page), total, 'every event of the run is in the page');
    }));

  test(`G1 / AC3: the page route returns contiguous pages (newest first, next_before), 400 for bad bounds and 404 for unknown or other repo's jobs`,
    { timeout: JOB_WAIT_MS + 60000 }, async () => {
      const jobId = await submitJob(base, REPO, 'Reply with hello [[fake:success]]');
      const done = await waitTerminal(base, jobId);
      assert.equal(done.status, 'succeeded', JSON.stringify(done));

      // Walk the whole run with limit=2: the seqs must be unique and contiguous from 1.
      const seqs = (await allEvents(base, jobId, 2)).map((e) => e.seq);
      assert.ok(seqs.length > 2, `expected several events, got ${seqs.length}`);
      seqs.forEach((s, i) => assert.equal(s, i + 1, `seq ${s} at position ${i}`));

      const first = await get(base, `/${REPO}/run-agent/${jobId}/events/page?limit=2`);
      assert.equal(first.status, 200);
      assert.equal(first.body.events.length, 2);
      assert.equal(first.body.next_before, first.body.events[0].seq, 'next_before is the oldest seq of the page');

      const admin = await get(base, `/admin/api/jobs/${jobId}/events/page?limit=2`, { admin: true });
      assert.equal(admin.status, 200, JSON.stringify(admin.body));
      assert.equal(admin.body.events.at(-1).seq, seqs.at(-1), 'the admin route returns the same newest events');

      for (const qs of ['limit=0', 'limit=1001', 'before=abc']) {
        const r = await get(base, `/${REPO}/run-agent/${jobId}/events/page?${qs}`);
        assert.equal(r.status, 400, `${qs} gives ${r.status}`);
      }
      const unknown = await get(base, `/${REPO}/run-agent/job_00000000000000000000000000000000/events/page`);
      assert.equal(unknown.status, 404, 'unknown job');
      const crossRepo = await get(base, `/${OTHER_REPO}/run-agent/${jobId}/events/page`);
      assert.equal(crossRepo.status, 404, "another repo's job");
    });
});
