// Browser E2E for job results in the project chat (orchestrator-chat task 011): E2E-1 (AC1), E2E-2 (AC3, AC4).
// Opt-in: E2E=1 node --test test/e2e-job-results-project-chat.test.js
//
// How it runs: starts one service instance (child process, temp DB/JOBS/WORKSPACE folders, never the project .env or DB)
// on an ephemeral port with EXISTING_SOURCE_ROOTS=<temp folder>. Every test creates its own in-place projects through the
// admin API. Jobs run the REAL claude CLI (subscription usage), so agent wording is never asserted, only structure
// (author, job link, non-empty result text, which conversation got which message, relative lengths). The browser is
// headless Chrome over the DevTools protocol. Needs the dashboard build (npm run build) and a logged-in claude.
//
// Knobs (env):
//   CHROME_BIN=/usr/bin/google-chrome        browser binary
//   E2E_NEEDS_INPUT_PROMPT=...               prompt that makes the agent end with NEEDS_INPUT / OPTIONS lines (E2E-2)
//   E2E_JOB_WAIT_SECONDS=300                 max wait for each job to finish
//   E2E_ARTIFACTS=<dir>                      where failure screenshots are written (default: a temp dir, kept)
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the job results in the project chat (real claude CLI, headless Chrome)';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
// The default also tells the agent that, after the answer, it must not ask anything else (so the resume succeeds), and
// asks for one sentence before the two lines, so the result carries text beyond the question (AC3 suffix).
const ASKED_PROMPT = process.env.E2E_NEEDS_INPUT_PROMPT
  || 'Do not change any file. In one sentence, say that you need the colour before you can continue. Then end your final message with exactly these two lines:\nNEEDS_INPUT: Which colour should I use?\nOPTIONS: red | blue\nWhen I answer, reply in one sentence with the colour I chose and do not ask anything else.';
const SUCCEED_PROMPT = 'say hello'; // the T1 prompt of test/e2e.test.js: a short run that succeeds
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 300) * 1000;
const API_KEY = 'e2e-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
const DRAWER = '[data-testid="project-chat"]';
const MODAL_PROMPT = '.ant-modal textarea';
const FINISHED = ['succeeded', 'failed', 'timeout'];
const TEST_TIMEOUT = 3 * JOB_WAIT_MS + 180000; // E2E-2 waits for up to three jobs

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
/** Creates an in-place project with a unique id through the admin API. Returns the id. */
async function newProject(origin, label) {
  const id = `e2e-${label}-${Date.now().toString(36)}-${++projectSeq}`;
  const dir = makeProject(id);
  const created = await api(origin, 'POST', '/admin/api/repos', { id, sourcePath: dir });
  assert.ok(created.status === 200 || created.status === 201, `create ${id} failed: ${created.status} ${JSON.stringify(created.body)}`);
  return id;
}

/** Submits a prompt as a caller would (x-api-key) and returns the job id. Does not wait. */
async function startRun(origin, repoId, prompt) {
  const run = await fetch(`${origin}/${repoId}/run-agent`, {
    method: 'POST',
    headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt }),
  });
  assert.ok(run.ok, `run-agent on ${repoId} failed: ${run.status}`);
  return (await run.json()).id;
}

/** Waits until the job reached a final status; returns the job JSON. */
async function waitForJob(origin, jobId) {
  return until(async () => {
    const j = (await api(origin, 'GET', `/admin/api/jobs/${jobId}`)).body;
    return FINISHED.includes(j?.status) ? j : null;
  }, { timeout: JOB_WAIT_MS, what: `job ${jobId} to finish` });
}

/** Waits until the job finished and opened an input request; returns the request. */
async function waitForRequest(origin, jobId) {
  return until(async () => {
    const j = (await api(origin, 'GET', `/admin/api/jobs/${jobId}`)).body;
    return FINISHED.includes(j?.status) && j.input_request ? j.input_request : null;
  }, { timeout: JOB_WAIT_MS, what: `job ${jobId} to ask for input` });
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
    PORT: '0',
  };
  const proc = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  services.push(proc);
  let log = '';
  proc.stdout.setEncoding('utf8').on('data', (c) => { log += c; });
  proc.stderr.setEncoding('utf8').on('data', (c) => { log += c; });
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

/** A new tab with the admin headers set (Basic auth, X-Admin-Request) and a fixed viewport. */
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

/** Wraps a test body: on failure, saves a screenshot of the last tab and adds its path to the error. */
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

const q = (s) => JSON.stringify(s);

async function exists(p, selector) {
  return p.eval(`document.querySelector(${q(selector)}) !== null`);
}

/** Waits until the drawer's first history load has finished. */
async function loaded(p, scope = DRAWER) {
  await until(() => p.eval(`document.querySelector('${scope} [data-testid="chat-loading"]') === null`), { what: 'chat history to load' });
}

/** Navigates a tab to the repo page (optionally with ?chat=1, which opens the drawer) and waits for the Chat button. */
async function goRepo(p, origin, id, { deep = false } = {}) {
  page = p;
  await p.goto(`${origin}/admin/repos/${id}${deep ? '?chat=1' : ''}`);
  await until(() => p.eval(`document.querySelector('[data-testid="repo-chat-button"]') !== null`), { what: 'repo page with the Chat button' });
}

/** Opens the repo page in a fresh tab. */
async function openRepo(origin, id) {
  const p = await newPage();
  await goRepo(p, origin, id);
  return p;
}

/** Clicks Chat and waits until the drawer and its history are there. */
async function clickChat(p) {
  await p.eval(`document.querySelector('[data-testid="repo-chat-button"]').click()`);
  await until(() => p.eval(`document.querySelector('${DRAWER}') !== null`), { what: 'project chat drawer' });
  await loaded(p);
}

/** Navigates a tab to the global chat (the web conversation) and waits for its history. */
async function goGlobalChat(p) {
  page = p;
  await p.goto(`${base}/admin/chat`);
  await until(() => p.eval(`document.querySelector('[data-testid="chat-input"]') !== null`), { what: 'global chat composer' });
  await loaded(p, 'body');
}

/** Opens the global chat in a fresh tab. */
async function openGlobalChat() {
  const p = await newPage();
  await goGlobalChat(p);
  return p;
}

/** Focuses a field and types into it with real key events, so React sees the change. */
async function typeIn(p, selector, value) {
  await until(() => p.eval(`(() => { const el = document.querySelector(${q(selector)}); if (!el) return false; el.focus(); return true; })()`),
    { what: `field ${selector}` });
  await p.send('Input.insertText', { text: value });
}

/** A button by its exact text, outside or inside the open modal. */
const buttonFinder = (name, inModal) => `[...document.querySelectorAll('button')]
  .find((x) => (${inModal ? '!!x.closest(".ant-modal")' : '!x.closest(".ant-modal")'}) && x.textContent.trim() === ${q(name)})`;

async function buttonDisabled(p, name, inModal = false) {
  return p.eval(`(() => { const b = ${buttonFinder(name, inModal)}; return b ? b.disabled : null; })()`);
}

/** Clicks the button once it exists and is enabled (auto-wait). */
async function clickButton(p, name, inModal = false) {
  await until(() => p.eval(`(() => {
    const b = ${buttonFinder(name, inModal)};
    if (!b || b.disabled) return false;
    b.click();
    return true;
  })()`), { what: `button "${name}"${inModal ? ' in the modal' : ''}` });
}

/**
 * Runs a prompt through the Run modal of the repo page (the same flow an admin uses). On success the app navigates to
 * the new job page; returns that job's id.
 */
async function runFromModal(p, id, prompt) {
  await until(async () => (await buttonDisabled(p, 'Run')) === false, { what: `enabled Run button on ${id}` });
  await clickButton(p, 'Run');
  await until(() => exists(p, MODAL_PROMPT), { what: 'Run modal prompt field' });
  await typeIn(p, MODAL_PROMPT, prompt);
  await until(async () => (await buttonDisabled(p, 'Run', true)) === false, { what: 'Run enabled for a valid prompt' });
  await clickButton(p, 'Run', true);
  const jobPath = await until(async () => {
    const at = await p.eval('location.pathname');
    return at.includes('/jobs/') ? at : null;
  }, { what: 'navigation to the new job page' });
  return decodeURIComponent(jobPath.split('/jobs/')[1]);
}

/** innerText of every message with the given role inside scope. */
async function messagesOf(p, role, scope = DRAWER) {
  return p.eval(`[...document.querySelectorAll('${scope} [data-testid="chat-message-${role}"]')].map((e) => e.innerText)`);
}

/** Waits for a system message (the notifier posts as role system) that contains every given fragment. */
async function waitForSystem(p, fragments, { timeout = 30000, what, scope = DRAWER } = {}) {
  return until(async () => (await messagesOf(p, 'system', scope)).find((t) => fragments.every((f) => t.includes(f))) ?? null,
    { timeout, what: what ?? `system message with ${fragments.join(' + ')}` });
}

/** The "Open job" link texts of the system messages that contain the fragment (one entry per message). */
async function jobLinksOf(p, fragment, scope = DRAWER) {
  return p.eval(`[...document.querySelectorAll('${scope} [data-testid="chat-message-system"]')]
    .filter((e) => e.innerText.includes(${q(fragment)}))
    .map((e) => e.querySelector('[data-testid="chat-job-link"]')?.textContent.trim() ?? null)`);
}

/** The part of a notification after its first line (the header with author and time is the first line). */
function bodyOf(text, marker) {
  return text.slice(text.indexOf(marker) + marker.length).trim();
}

// ---- suite --------------------------------------------------------------------------------------------------------

describe('job results in the project chat in headless Chrome (orchestrator-chat 011)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-job-results-'));
    roots = fs.mkdtempSync(path.join(tmp, 'roots-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-job-results-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
    base = await startService('instance-results');
    await launchChrome();
  });

  after(() => {
    try { cdp?.ws.close(); } catch { /* ignore */ }
    chrome?.kill();
    for (const proc of services) proc.kill('SIGTERM');
    console.log(`E2E artifacts: ${artifacts}`);
  });

  test('E2E-1 / AC1: a run started from the Run modal posts "job <id> succeeded" with its result and an Open job link to the project chat, once',
    { timeout: TEST_TIMEOUT }, withShot('E2E-1', async () => {
      const P = await newProject(base, 'run');
      const p = await openRepo(base, P);
      await clickChat(p); // the drawer is open before the job starts

      const jobId = await runFromModal(p, P, SUCCEED_PROMPT);
      // The Run modal leaves the repo page for the job page, so the drawer is reopened (?chat=1) while the job still runs.
      // Either way the notification is read from the stored history, so the check does not depend on the timing.
      await goRepo(p, base, P, { deep: true });
      await until(() => exists(p, DRAWER), { what: 'drawer reopened by ?chat=1' });
      await loaded(p);

      const text = await waitForSystem(p, [`job ${jobId} succeeded`], { timeout: JOB_WAIT_MS, what: `"job ${jobId} succeeded" in the project chat` });
      assert.match(text, /notifier/, 'the notification is authored by the notifier');
      const result = bodyOf(text, `job ${jobId} succeeded`);
      assert.ok(result.length > 0, 'the notification carries the agent result text after a blank line');
      assert.notEqual(result, '(no result text)', 'a succeeded run has result text');
      assert.deepEqual(await jobLinksOf(p, `job ${jobId} succeeded`), ['Open job ' + jobId], 'the message links to its job');

      const job = (await api(base, 'GET', `/admin/api/jobs/${jobId}`)).body;
      assert.equal(job.status, 'succeeded', `job status=${job.status} error=${job.error}`);

      // The message is stored once: a fresh load of the drawer shows it exactly once.
      await goRepo(p, base, P, { deep: true });
      await until(() => exists(p, DRAWER), { what: 'drawer reopened by ?chat=1 (second load)' });
      await loaded(p);
      const count = (await messagesOf(p, 'system')).filter((t) => t.includes(`job ${jobId} succeeded`)).length;
      assert.equal(count, 1, 'exactly one "job succeeded" message for this job');
    }));

  test('E2E-2 / AC3, AC4: a job that asks for input shows the card with the result text in the project chat and the short form in the global chat; a later succeeded job appears only in the project chat',
    { timeout: TEST_TIMEOUT }, withShot('E2E-2', async () => {
      const P = await newProject(base, 'ask');
      const g = await openGlobalChat();
      const p = await openRepo(base, P);
      await clickChat(p); // both chats are open before the job starts, so the posts arrive live

      const jobId = await startRun(base, P, ASKED_PROMPT);
      const req = await waitForRequest(base, jobId);
      const job = (await api(base, 'GET', `/admin/api/jobs/${jobId}`)).body;
      assert.equal(job.status, 'succeeded', 'the asking job finishes with a result before it asks');

      // AC3: project chat gets the question plus the result text; the global chat keeps the short form.
      const projectText = await waitForSystem(p, [`#${req.id} ${P} needs your answer`], { timeout: JOB_WAIT_MS, what: `#${req.id} in the project chat` });
      const globalText = await waitForSystem(g, [`#${req.id} ${P} needs your answer`], { timeout: 30000, what: `#${req.id} in the global chat`, scope: 'body' });
      assert.ok(projectText.includes('Which colour should I use'), 'the project message carries the question');
      assert.ok(globalText.includes('Which colour should I use'), 'the global message carries the question');

      // The request card of each chat loads on its own; compare the texts only once both cards show the question and options.
      for (const [name, target, scope] of [['project', p, DRAWER], ['global', g, 'body']]) {
        const prefix = scope === 'body' ? '' : `${scope} `;
        await until(() => target.eval(`(() => { const c = document.querySelector('${prefix}[data-testid="request-card-${req.id}"]'); return !!c && c.innerText.includes('Which colour should I use'); })()`),
          { what: `${name} request card #${req.id} with its question` });
        for (const i of [1, 2]) {
          assert.equal(await target.eval(`document.querySelector('[data-testid="request-option-${req.id}-${i}"]') !== null`), true,
            `${name} chat: option ${i} button`);
        }
      }
      const projectFull = (await messagesOf(p, 'system')).find((t) => t.includes(`#${req.id} ${P} needs your answer`));
      const globalFull = (await messagesOf(g, 'system', 'body')).find((t) => t.includes(`#${req.id} ${P} needs your answer`));
      assert.ok(projectFull.length > globalFull.length,
        `the project message is longer than the global one (result text appended)\nproject (${projectFull.length}): ${JSON.stringify(projectFull)}\nglobal (${globalFull.length}): ${JSON.stringify(globalFull)}`);

      const firstLine = (job.result ?? '').split('\n').map((s) => s.trim())
        .find((l) => l && !/^(NEEDS_INPUT|OPTIONS):/.test(l));
      if (firstLine) {
        const probe = firstLine.slice(0, 30);
        assert.ok(projectFull.includes(probe), `the project message shows the agent's result text: "${probe}"`);
        assert.ok(!globalFull.includes(probe), 'the global message keeps the short form without the result text');
      }

      // The card works in the project chat: answering option 2 starts the resume job, which succeeds.
      await p.eval(`document.querySelector('[data-testid="request-option-${req.id}-2"]').click()`);
      const reply = await until(async () => (await messagesOf(p, 'assistant')).find((t) => t.includes(`#${req.id} answered; resume job`)),
        { timeout: 30000, what: `#${req.id} answered reply` });
      const resumeId = /resume job (\S+) queued/.exec(reply)?.[1];
      assert.ok(resumeId, `the reply names the resume job: ${reply}`);

      // AC1 (resume) and AC3: the project gets "#N resolved (job X)" with the result; the global chat gets the short form.
      const resolvedProject = await waitForSystem(p, [`#${req.id} resolved (job ${resumeId})`], { timeout: JOB_WAIT_MS, what: `#${req.id} resolved in the project chat` });
      const resolvedGlobal = await waitForSystem(g, [`#${req.id} resolved (job ${resumeId})`], { timeout: 30000, what: `#${req.id} resolved in the global chat`, scope: 'body' });
      assert.ok(resolvedProject.length > resolvedGlobal.length, 'the resolved message in the project chat carries the resume result');
      assert.equal((await waitForJob(base, resumeId)).status, 'succeeded', 'the resume job succeeded');

      // AC1: a later ordinary run that succeeds is posted to the project chat only.
      const ordinaryId = await startRun(base, P, SUCCEED_PROMPT);
      const ordinary = await waitForJob(base, ordinaryId);
      assert.equal(ordinary.status, 'succeeded', `ordinary job status=${ordinary.status} error=${ordinary.error}`);
      const succeeded = await waitForSystem(p, [`job ${ordinaryId} succeeded`], { timeout: 30000, what: `"job ${ordinaryId} succeeded" in the project chat` });
      assert.ok(bodyOf(succeeded, `job ${ordinaryId} succeeded`).length > 0, 'the succeeded message carries result text');
      assert.deepEqual(await jobLinksOf(p, `job ${ordinaryId} succeeded`), ['Open job ' + ordinaryId], 'the succeeded message links to its job');

      // AC4: a fresh load of the global chat keeps its events and has no succeeded result messages at all.
      await goGlobalChat(g);
      const globalMessages = await messagesOf(g, 'system', 'body');
      assert.equal(globalMessages.filter((t) => t.includes(`#${req.id} ${P} needs your answer`)).length, 1, 'global: one needs-your-answer message');
      assert.equal(globalMessages.filter((t) => t.includes(`#${req.id} resolved (job ${resumeId})`)).length, 1, 'global: one resolved message');
      assert.equal(globalMessages.filter((t) => t.includes('succeeded')).length, 0, 'global: no succeeded result messages');
      assert.equal(globalMessages.filter((t) => t.includes(ordinaryId)).length, 0, 'global: the ordinary run is not posted');
    }));
});
