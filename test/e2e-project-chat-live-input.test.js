// Browser E2E for project chat plain text while a job runs (interactive-long-running-jobs 021, E2E-1..4 plus gaps AC3-failure, AC4).
// Opt-in: E2E=1 node --test test/e2e-project-chat-live-input.test.js
//
// How it runs: starts one service instance (child process, temp DB/JOBS/WORKSPACE folders, never the project .env or DB)
// on an ephemeral port with EXISTING_SOURCE_ROOTS=<temp folder>. Every test creates its own in-place projects through the
// admin API. The "running" job is a fake-claude run with the directive [[fake:idle=<sec>]]: it prints its init line (so the
// worker can interrupt it) and then stays silent, so the job is `running` long enough for the browser to act. No subscription
// run is needed. The browser is headless Chrome driven over the DevTools protocol. Needs the dashboard build (npm run build).
//
// Knobs (env):
//   CHROME_BIN=/usr/bin/google-chrome        browser binary
//   E2E_ARTIFACTS=<dir>                      where failure screenshots are written (default: a temp dir, kept)
//   E2E_JOB_WAIT_SECONDS=60                  max wait for a fake-claude job to finish
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run project chat live input in headless Chrome';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const FAKE_CLAUDE = path.join(ROOT, 'test-support', 'fake-claude.js');
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 60) * 1000;
const API_KEY = 'e2e-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
// Keeps the free-text LLM path off: any plain text that is not routed to a job would get this fixed reply, not a job action.
const DRAWER = '[data-testid="project-chat"]';
// web/src/lib/chat.ts runningJobBanner (task 021 AC5)
const banner = (jobId) => `Job ${jobId} is running: messages go to the agent. Use /run for a new job, /cancel to stop it.`;

let tmp = '';
let artifacts = '';
let roots = '';
const services = [];
let chrome = null;
let cdp = null;
let page = null;
let base = '';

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

/** Admin request as the dashboard sends it: Basic auth, JSON, X-Admin-Request on writes. */
async function api(origin, method, apiPath, body) {
  const res = await fetch(origin + apiPath, {
    method,
    headers: { Authorization: BASIC, 'X-Admin-Request': '1', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: json ?? text };
}

/** Posts a message into a conversation through the admin API (the same call the composer makes). */
async function postMessage(origin, conversation, text) {
  const r = await api(origin, 'POST', '/admin/api/chat/messages', { conversation, text });
  assert.equal(r.status, 202, `POST chat message should be 202, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body.id;
}

function git(cwd, ...args) {
  execFileSync('git', ['-C', cwd, '-c', 'user.email=e2e@example.invalid', '-c', 'user.name=e2e', ...args], { stdio: 'ignore' });
}

/** A clean git folder under the roots (in-place projects need a git folder). */
function makeProject(id) {
  const dir = path.join(roots, id);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'README.md'), `${id}\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

let projectSeq = 0;
/** Creates an in-place project with a unique id through the admin API. Returns the id. `extra` is merged into the body (e.g. projectType). */
async function newProject(origin, label, extra = {}) {
  const id = `e2e-${label}-${Date.now().toString(36)}-${++projectSeq}`;
  const dir = makeProject(id);
  const created = await api(origin, 'POST', '/admin/api/repos', { id, sourcePath: dir, ...extra });
  assert.ok(created.status === 200 || created.status === 201, `create ${id} failed: ${created.status} ${JSON.stringify(created.body)}`);
  return id;
}

/** Starts a run through the public API (the same call a caller makes). Returns the job id. */
async function startRun(origin, repoId, prompt) {
  const run = await fetch(`${origin}/${repoId}/run-agent`, {
    method: 'POST',
    headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt }),
  });
  assert.ok(run.ok, `run-agent on ${repoId} failed: ${run.status}`);
  return (await run.json()).id;
}

/** The admin view of one job. */
async function jobOf(origin, id) {
  return (await api(origin, 'GET', `/admin/api/jobs/${id}`)).body;
}

/** Waits until the job is `running` (claude has started: the init line has been printed). */
async function waitRunning(origin, id) {
  return until(async () => (await jobOf(origin, id))?.status === 'running' ? true : null, { timeout: JOB_WAIT_MS, what: `job ${id} to run` });
}

/** Waits until the job reaches one of the given statuses and returns it. */
async function waitStatus(origin, id, statuses, timeout = JOB_WAIT_MS) {
  return until(async () => {
    const j = await jobOf(origin, id);
    return statuses.includes(j?.status) ? j : null;
  }, { timeout, what: `job ${id} to reach ${statuses.join('/')}` });
}

/** Starts the service instance (temp folders, never the project .env or DB) and waits until it answers. */
async function startService(name) {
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
    ORCHESTRATOR_DAILY_TURNS: '0',
    PORT: '0',
  };
  const proc = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  proc.stdout.setEncoding('utf8').on('data', (c) => { log += c; });
  proc.stderr.setEncoding('utf8').on('data', (c) => { log += c; });
  services.push({ proc, name });
  const m = await until(() => /Listening on :(\d+)/.exec(log), { timeout: 30000, what: `${name} to listen` }).catch((err) => {
    throw new Error(`${err.message}\n${log}`);
  });
  const origin = `http://127.0.0.1:${m[1]}`;
  await until(async () => (await api(origin, 'GET', '/admin/api/summary')).status === 200, { timeout: 30000, what: `${name} admin API` });
  return origin;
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
    targetId,
    goto: (url) => send('Page.navigate', { url }),
    async eval(expr) {
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    },
  };
}

/** Wraps a test body: on failure, saves a screenshot and adds its path to the error. */
function withShot(name, fn) {
  return async () => {
    try {
      await fn();
    } catch (err) {
      const file = path.join(artifacts, `${name.replace(/[^a-z0-9]+/gi, '-').slice(0, 80)}.png`);
      try {
        if (page) {
          const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
          fs.writeFileSync(file, Buffer.from(data, 'base64'));
          err.message += `\nScreenshot: ${file}`;
        }
      } catch { /* no screenshot */ }
      throw err;
    }
  };
}

// ---- page helpers -------------------------------------------------------------------------------------------------

/** Opens a URL in a fresh tab (the previous tab is closed first: Chrome allows six HTTP/1.1 connections per host). */
async function openPage(url) {
  if (page?.targetId) await cdp.send('Target.closeTarget', { targetId: page.targetId }).catch(() => {});
  const p = await newPage();
  page = p;
  await p.goto(url);
  return p;
}

/** Opens the repo page and waits for its Chat button. */
async function openRepo(origin, id) {
  const p = await openPage(`${origin}/admin/repos/${id}`);
  await until(() => p.eval(`document.querySelector('[data-testid="repo-chat-button"]') !== null`), { what: 'repo page with the Chat button' });
  return p;
}

async function clickChat(p) {
  await p.eval(`document.querySelector('[data-testid="repo-chat-button"]').click()`);
  await until(() => p.eval(`document.querySelector('${DRAWER}') !== null`), { what: 'project chat drawer' });
  await loaded(p);
}

/** Waits until the drawer's first history load has finished. */
async function loaded(p, scope = DRAWER) {
  await until(() => p.eval(`document.querySelector('${scope} [data-testid="chat-loading"]') === null`), { what: 'chat history to load' });
}

/** Types into the composer with real input events, so React sees the change. */
async function typeIn(p, value, scope = DRAWER) {
  await until(() => p.eval(`document.querySelector('${scope} [data-testid="chat-send"]:not(.ant-btn-loading)') !== null`), { what: 'composer idle' });
  await until(() => p.eval(`(() => { const el = document.querySelector('${scope} [data-testid="chat-input"]'); if (!el) return false; el.focus(); return true; })()`),
    { what: 'composer focus' });
  await p.send('Input.insertText', { text: value });
}

async function pressEnter(p) {
  await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
}

/** innerText of every message of any role inside scope, in order. */
async function allMessages(p, scope = DRAWER) {
  return p.eval(`[...document.querySelectorAll('${scope} [data-testid^="chat-message-"]')].map((e) => e.innerText)`);
}

/** Waits until a drawer message contains `text`; returns that message. */
async function waitMessage(p, text, what) {
  return until(async () => (await allMessages(p)).find((t) => t.includes(text)) ?? null, { timeout: 30000, what: what ?? `message containing "${text}"` });
}

/** Ids (data-testid suffixes) of the action cards in the drawer. */
async function actionCardIds(p) {
  return p.eval(`[...document.querySelectorAll('${DRAWER} [data-testid^="action-card-"]')].map((e) => e.getAttribute('data-testid').slice('action-card-'.length))`);
}

/** The action card whose exact text is `text`: its message id and state. */
async function cardWithText(p, text) {
  return p.eval(`(() => {
    const cards = [...document.querySelectorAll('${DRAWER} [data-testid^="action-card-"]')];
    const card = cards.find((c) => c.querySelector('[data-testid^="action-text-"]')?.innerText === ${JSON.stringify(text)});
    if (!card) return null;
    const id = card.getAttribute('data-testid').slice('action-card-'.length);
    return { id, state: document.querySelector('[data-testid="action-state-' + id + '"]')?.innerText ?? null };
  })()`);
}

// ---- suite --------------------------------------------------------------------------------------------------------

describe('project chat plain text while a job runs, in headless Chrome (interactive-long-running-jobs 021)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-project-chat-live-'));
    roots = fs.mkdtempSync(path.join(tmp, 'roots-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-project-chat-live-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
    base = await startService('instance-live-input');
    await launchChrome();
  });

  after(() => {
    try { cdp?.ws.close(); } catch { /* ignore */ }
    chrome?.kill();
    for (const s of services) s.proc.kill('SIGTERM');
    console.log(`E2E artifacts: ${artifacts}`);
  });

  test('E2E-1 / AC1: plain text in the project chat goes to the running job, and its chain gets a resume run with the message',
    { timeout: 150000 }, withShot('E2E-1', async () => {
      const a = await newProject(base, 'live-a');
      const job = await startRun(base, a, '[[fake:idle=90]] refactor the parser');
      await waitRunning(base, job);

      const p = await openRepo(base, a);
      await clickChat(p);
      const text = `also cover the empty-input case ${Date.now().toString(36)}`;
      await typeIn(p, text);
      await pressEnter(p);

      const reply = await waitMessage(p, `sent to job ${job}`, 'reply "sent to job <id>"');
      assert.match(reply, /the agent continues with your message/, 'the reply says the agent continues with the message');

      // The message reached the running job: it ends `cancelled` (interrupted) and continued_by a chain run with the message.
      const interrupted = await waitStatus(base, job, ['cancelled', 'failed', 'succeeded', 'timeout']);
      assert.ok(interrupted.continued_by, 'the running job is continued by a resume run');
      const resume = await waitStatus(base, interrupted.continued_by, ['succeeded', 'failed']);
      assert.equal(resume.status, 'succeeded', `resume run failed: ${resume.error ?? ''}`);
      assert.equal(resume.resume_of, job, 'the resume run resumes the running job');
      assert.equal(resume.continue_reason, 'message', 'the resume run is a message run');
      assert.equal(resume.run_index, 2, 'the resume run is run 2 of the chain');
      assert.ok(String(resume.prompt).includes(text), 'the resume run prompt carries the typed message');
      assert.equal(await p.eval(`document.querySelector('${DRAWER} [data-testid="chat-input"]').value`), '', 'the composer clears after the send');
    }));

  test('E2E-2 / AC3: plain text in a deploy project while its job runs makes a pending card; only Confirm sends it',
    { timeout: 150000 }, withShot('E2E-2', async () => {
      const d = await newProject(base, 'live-deploy', { projectType: 'deploy' });
      const job = await startRun(base, d, '[[fake:idle=90]] apply the migration');
      await waitRunning(base, job);

      const p = await openRepo(base, d);
      await clickChat(p);
      const text = `also run the smoke test ${Date.now().toString(36)}`;
      await typeIn(p, text);
      await pressEnter(p);

      const card = await until(() => cardWithText(p, text), { timeout: 30000, what: 'pending message card with the exact text' });
      assert.equal(card.state, 'pending', 'the card is pending');
      // Nothing is sent before Confirm: the running job has no resume run yet.
      const before = await jobOf(base, job);
      assert.equal(before.status, 'running', 'the job still runs while the card is pending');
      assert.equal(before.continued_by ?? null, null, 'no resume run exists before Confirm');
      assert.equal(await p.eval(`document.querySelector('[data-testid="action-confirm-${card.id}"]') !== null`), true, 'the card offers Confirm');

      await p.eval(`document.querySelector('[data-testid="action-confirm-${card.id}"]').click()`);
      await until(async () => (await cardWithText(p, text))?.state === 'confirmed', { timeout: 30000, what: 'card to show confirmed' });
      await waitMessage(p, `sent to job ${job}`, 'reply after Confirm');

      const after = await waitStatus(base, job, ['cancelled', 'failed', 'succeeded', 'timeout']);
      assert.ok(after.continued_by, 'Confirm sends the text: the job is continued by a resume run');
      const resume = await waitStatus(base, after.continued_by, ['succeeded', 'failed']);
      assert.equal(resume.continue_reason, 'message');
      assert.ok(String(resume.prompt).includes(text), 'the resume run prompt carries the confirmed text');
    }));

  test('E2E-3 / AC5: the drawer shows a banner naming the running job (with a job link) and it disappears when the job ends',
    { timeout: 150000 }, withShot('E2E-3', async () => {
      const b = await newProject(base, 'live-banner');
      const job = await startRun(base, b, '[[fake:idle=25]] long analysis');
      await waitRunning(base, job);

      const p = await openRepo(base, b);
      await clickChat(p);
      const shown = await until(() => p.eval(`(() => { const e = document.querySelector('[data-testid="running-job-banner"]'); return e ? e.innerText : null; })()`),
        { timeout: 30000, what: 'running job banner in the drawer' });
      assert.ok(shown.includes(banner(job)), `the banner names the job: ${shown}`);
      const href = await p.eval(`document.querySelector('[data-testid="running-job-banner"] a')?.getAttribute('href') ?? null`);
      assert.ok(href && href.endsWith(`/jobs/${job}`), `the banner links to the job page: ${href}`);

      await waitStatus(base, job, ['succeeded', 'failed', 'timeout']);
      // Channel event (task 015) or the 30 s fallback removes it once the job has ended.
      await until(() => p.eval(`document.querySelector('[data-testid="running-job-banner"]') === null`), { timeout: 45000, what: 'banner to disappear after the job ends' });
    }));

  test('E2E-4 / inherited 018 E2E-3: a message sent while the project chat is open shows no "cancelled" line; the job page shows run 2',
    { timeout: 150000 }, withShot('E2E-4', async () => {
      const c = await newProject(base, 'live-chain');
      const job = await startRun(base, c, '[[fake:idle=90]] write the report');
      await waitRunning(base, job);

      const p = await openRepo(base, c);
      await clickChat(p);
      const text = `use the Q3 numbers ${Date.now().toString(36)}`;
      await typeIn(p, text);
      await pressEnter(p);
      await waitMessage(p, `sent to job ${job}`, 'reply "sent to job <id>"');

      const interrupted = await waitStatus(base, job, ['cancelled', 'failed', 'succeeded', 'timeout']);
      const resumeId = interrupted.continued_by;
      assert.ok(resumeId, 'the job is continued by a resume run');
      await waitStatus(base, resumeId, ['succeeded', 'failed']);
      // The chat has caught up with the run's end once its result line arrives; no interrupted-job line may appear.
      await until(async () => (await allMessages(p)).some((t) => t.includes(resumeId) || t.includes(`job ${resumeId}`)), { timeout: 60000, what: 'chat to show the resume run' })
        .catch(() => { /* the result line is optional in the chat; the cancelled-line check below still runs */ });
      const msgs = await allMessages(p);
      assert.equal(msgs.some((t) => t.includes(`cancelled job ${job}`) || t.includes(`job ${job} cancelled`)), false,
        'the chat shows no "job cancelled" line for the interrupted run');

      const q = await openPage(`${base}/admin/jobs/${encodeURIComponent(resumeId)}`);
      await until(() => q.eval(`document.querySelector('[data-testid="chain-panel"]') !== null`), { what: 'chain panel on the resume job page' });
      await until(() => q.eval(`document.querySelectorAll('[data-testid="chain-row"]').length === 2`), { what: 'two chain rows (run 1 and run 2)' });
      assert.equal(await q.eval(`document.querySelector('[data-testid="resumed-from"]') !== null`), true, 'the job page links back to run 1');
    }));

  test('AC3 (gap): a card whose job has ended before Confirm fails with "job is not running"',
    { timeout: 150000 }, withShot('AC3-not-running', async () => {
      const d = await newProject(base, 'live-deploy-gone', { projectType: 'deploy' });
      const job = await startRun(base, d, '[[fake:idle=90]] long deploy prep');
      await waitRunning(base, job);

      const p = await openRepo(base, d);
      await clickChat(p);
      const text = `ship it ${Date.now().toString(36)}`;
      await typeIn(p, text);
      await pressEnter(p);
      const card = await until(() => cardWithText(p, text), { timeout: 30000, what: 'pending message card' });
      assert.equal(card.state, 'pending');

      const cancel = await api(base, 'POST', `/admin/api/jobs/${job}/cancel`, {});
      assert.ok(cancel.status === 200 || cancel.status === 202, `cancel failed: ${cancel.status} ${JSON.stringify(cancel.body)}`);
      await waitStatus(base, job, ['cancelled']);

      await p.eval(`document.querySelector('[data-testid="action-confirm-${card.id}"]').click()`);
      await until(() => p.eval(`(document.querySelector('[data-testid="action-state-${card.id}"]')?.innerText ?? '') === 'failed'`), { timeout: 30000, what: 'card to show failed' });
      const alert = await until(() => p.eval(`document.querySelector('[data-testid="action-card-${card.id}"] [role="alert"]')?.innerText ?? null`), { timeout: 15000, what: 'error text on the card' });
      assert.match(alert, /job is not running/, 'the card says the job is not running');
    }));

  test('AC4 (gap): /run while a job runs starts a new queued job; /help says plain text goes to the running job',
    { timeout: 150000 }, withShot('AC4-run-help', async () => {
      const e = await newProject(base, 'live-run');
      const job = await startRun(base, e, '[[fake:idle=90]] first long task');
      await waitRunning(base, job);

      const p = await openRepo(base, e);
      await clickChat(p);
      const before = (await allMessages(p)).length;
      await typeIn(p, '/run second task');
      await pressEnter(p);
      const runReply = await until(async () => {
        const all = await allMessages(p);
        return all.length > before + 1 ? all.find((t) => t.includes('started job')) ?? null : null;
      }, { timeout: 30000, what: '/run reply in the drawer' });
      const match = /started job (\S+) on /.exec(runReply);
      assert.ok(match, `the /run reply names the new job: ${runReply}`);
      const newId = match[1];
      assert.notEqual(newId, job, '/run starts a new job, not a message to the running one');
      assert.equal((await jobOf(base, job)).continued_by ?? null, null, 'the running job got no message');
      // The new job waits behind the running one (same project, one run at a time).
      const queued = await until(async () => {
        const j = await jobOf(base, newId);
        return j && ['queued', 'pulling', 'running', 'succeeded', 'failed', 'timeout', 'cancelled'].includes(j.status) ? j : null;
      }, { what: 'new job to exist' });
      assert.equal(queued.status, 'queued', `the new job waits behind the running one, got ${queued.status}`);

      const before2 = (await allMessages(p)).length;
      await typeIn(p, '/help');
      await pressEnter(p);
      await until(async () => (await allMessages(p)).length > before2 + 1, { what: '/help reply in the drawer' });
      const helpText = (await allMessages(p)).at(-1);
      assert.ok(helpText.includes('While a job runs, plain text goes to that job.'), '/help says plain text goes to the running job');

      // Stop both jobs so no fake claude process outlives the test.
      await api(base, 'POST', `/admin/api/jobs/${newId}/cancel`, {});
      await api(base, 'POST', `/admin/api/jobs/${job}/cancel`, {});
    }));
});
