// Browser E2E for the custom workspace path in the "Add repository" form (custom-workspace-path task 005, E2E-1..4)
// and in the edit form, repo page, card and delete dialog (custom-workspace-path task 006, "006 E2E-1..5").
// Opt-in: E2E=1 node --test test/e2e-custom-workspace-dashboard.test.js
//
// How it runs: starts two service instances (child processes, temp DB/JOBS/WORKSPACE folders, never the project .env or DB):
//   instance A on E2E_NOROOT_PORT (default 3911) without EXISTING_SOURCE_ROOTS, ALLOW_LOCAL_REPOS=true,
//   instance B on E2E_ROOTS_PORT (default 3912) with EXISTING_SOURCE_ROOTS=<temp roots>,
// then drives the dashboard (/admin/) in headless Chrome over the DevTools protocol (Node's built-in WebSocket, no browser
// test dependency). Clone sources are local bare repos from test-support/gitFixture.js. Two tests run one real claude CLI
// job each (the default CLAUDE_BIN, the machine's subscription login): "E2E-1 (job)" and "E2E-9"; the others run no job.
// Needs the dashboard build (npm run build:web).
//
// Knobs (env):
//   CHROME_BIN=/usr/bin/google-chrome        browser binary
//   E2E_NOROOT_PORT=3911, E2E_ROOTS_PORT=3912
//   E2E_ARTIFACTS=<dir>                      where failure screenshots are written (default: a temp dir, kept)
import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGitFixture } from '../test-support/gitFixture.js';

const SKIP = process.env.E2E === '1' ? false : 'set E2E=1 to run the browser flows';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
const NOROOT_PORT = Number(process.env.E2E_NOROOT_PORT || 3911);
const ROOTS_PORT = Number(process.env.E2E_ROOTS_PORT || 3912);
const API_KEY = 'e2e-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
const DEFAULT_WS_LABEL = 'Use default workspace';
const PATH_LABEL = 'Source folder on the server';
const WARNING_TEXT = 'Before every job this folder is reset to the latest pushed commit';
const IN_PLACE_WARNING = 'Nothing is reset or cleaned';
const IN_PLACE_TOOLTIP = 'Set EXISTING_SOURCE_ROOTS on the server to use another folder';
const RELATIVE_MSG = 'The path must be an absolute path (start with /)';

let tmp = '';
let artifacts = '';
let roots = '';
const services = [];
let chrome = null;
let cdp = null;
let page = null;
let noRootBase = '';
let rootsBase = '';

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
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: json ?? text };
}

/** Waits until the repo exists on the server and returns its record. */
const repoOf = (origin, id) => until(async () => {
  const r = await api(origin, 'GET', `/admin/api/repos/${id}`);
  return r.status === 200 ? r.body : null;
}, { what: `repo ${id} to be created` });

async function startService({ port, rootsList, name }) {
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
    PORT: String(port),
    ALLOW_LOCAL_REPOS: 'true', // clone sources are local bare repos
  };
  if (rootsList) env.EXISTING_SOURCE_ROOTS = rootsList;
  const proc = spawn(process.execPath, ['src/index.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });
  const origin = `http://127.0.0.1:${port}`;
  services.push({ proc, name, log: () => log });
  await until(async () => (await fetch(`${origin}/admin/api/summary`, { headers: { Authorization: BASIC } })).ok,
    { timeout: 30000, what: `${name} to answer on ${origin}` }).catch((err) => {
    throw new Error(`${err.message}\n${log}`);
  });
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
    goto: (url) => send('Page.navigate', { url }),
    async eval(expr) {
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    },
  };
}

// In-page lookups (as JS expressions).
const findField = (label) => `(() => { const l = [...document.querySelectorAll('label')].find((x) => x.textContent.trim().startsWith(${q(label)})); return l && l.htmlFor ? document.getElementById(l.htmlFor) : null; })()`;
const findCheckbox = (text) => `(() => { const w = [...document.querySelectorAll('label.ant-checkbox-wrapper')].find((x) => x.textContent.includes(${q(text)})); return w || null; })()`;
const findButton = (name) => `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === ${q(name)})`;

const bodyText = (p) => p.eval('document.body.innerText');

async function waitText(p, text, timeout = 15000) {
  await until(async () => (await bodyText(p)).includes(text), { timeout, what: `text "${text}"` });
}

async function clickButton(p, name) {
  await until(() => p.eval(`(() => { const b = ${findButton(name)}; if (!b || b.disabled) return false; b.click(); return true; })()`),
    { what: `button "${name}"` });
}

async function clickCheckbox(p, text) {
  await until(() => p.eval(`(() => { const w = ${findCheckbox(text)}; if (!w) return false; w.click(); return true; })()`),
    { what: `checkbox "${text}"` });
}

async function checkboxState(p, text) {
  return p.eval(`(() => { const w = ${findCheckbox(text)}; const i = w && w.querySelector('input'); return i ? { checked: i.checked, disabled: i.disabled } : null; })()`);
}

async function hasLabel(p, label) {
  return p.eval(`[...document.querySelectorAll('label')].some((x) => x.textContent.trim().startsWith(${q(label)}))`);
}

/** Replaces the value of a labelled input with real key events (so React sees the change). */
async function fill(p, label, value) {
  await until(() => p.eval(`(() => { const el = ${findField(label)}; if (!el) return false; el.focus(); el.select(); return true; })()`),
    { what: `field "${label}"` });
  await p.send('Input.insertText', { text: value });
}

async function fieldValue(p, label) {
  return p.eval(`(() => { const el = ${findField(label)}; return el ? el.value : null; })()`);
}

async function fieldError(p, label) {
  return p.eval(`(() => { const el = ${findField(label)}; const item = el && el.closest('.ant-form-item'); const err = item && item.querySelector('.ant-form-item-explain-error'); return err ? err.textContent.trim() : ''; })()`);
}

/** The disabled "Source folder on the server" preview shown while the checkbox is ticked (it has an aria-label, no id). */
async function previewBox(p) {
  return p.eval(`(() => { const i = document.querySelector('input[aria-label="${PATH_LABEL}"]'); return i ? { value: i.value, disabled: i.disabled } : null; })()`);
}

/** Unticks "Use default workspace" and waits until the checkbox is unticked and the custom folder field is mounted. */
async function untick(p) {
  await clickCheckbox(p, DEFAULT_WS_LABEL);
  await until(async () => (await checkboxState(p, DEFAULT_WS_LABEL))?.checked === false, { what: 'checkbox unticked' });
  await until(() => p.eval(`!!document.querySelector('#workspacePath:not([disabled])')`), { what: 'editable folder path field' });
}

async function hoverCheckbox(p, text) {
  const pos = await until(() => p.eval(`(() => { const w = ${findCheckbox(text)}; if (!w) return null; const r = w.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`),
    { what: `checkbox "${text}" position` });
  await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pos.x, y: pos.y });
}

/** Opens "Add repo" on `origin` and waits for the create form. */
async function openCreateForm(p, origin) {
  await p.goto(`${origin}/admin/`);
  await clickButton(p, 'Add repo');
  await until(() => hasLabel(p, 'Repo id'), { what: 'create form' });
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

/** A git repo folder holding a clone of `url`, used as "a folder that already holds another repo's clone". */
function cloneInto(dir, url) {
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  execFileSync('git', ['clone', '-q', url, dir], { stdio: 'ignore' });
  return dir;
}

// ---- real claude runs (E2E-1 job, E2E-9) -----------------------------------------------------------------------------
const RUN_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 1800) * 1000;

/** Submits a job through the job API (x-api-key, as a caller would) and returns its id. */
async function submitRun(origin, repoId, body) {
  const res = await fetch(`${origin}/${repoId}/run-agent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': API_KEY },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  assert.equal(res.status, 202, text);
  return JSON.parse(text).id;
}

/** Polls the job (2s interval, RUN_WAIT_MS cap) until it is terminal. */
async function finishRun(origin, repoId, jobId) {
  const end = Date.now() + RUN_WAIT_MS;
  for (;;) {
    const job = await (await fetch(`${origin}/${repoId}/run-agent/${jobId}`, { headers: { 'x-api-key': API_KEY } })).json();
    if (['succeeded', 'failed', 'timeout'].includes(job.status)) return job;
    if (Date.now() > end) throw new Error(`job ${jobId} did not finish, status=${job.status}`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}

const gitOut = (dir, args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A git folder on main with one commit (an in-place project needs git for its HEAD and branch). */
function initGitFolder(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const env = { ...process.env, GIT_AUTHOR_NAME: 'e2e', GIT_AUTHOR_EMAIL: 'e2e@example.invalid', GIT_COMMITTER_NAME: 'e2e', GIT_COMMITTER_EMAIL: 'e2e@example.invalid' };
  execFileSync('git', ['init', '--initial-branch=main'], { cwd: dir, env, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), 'in-place fixture\n');
  execFileSync('git', ['add', '-A'], { cwd: dir, env, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, env, stdio: 'ignore' });
  return dir;
}

// ---- edit form and repo page (custom-workspace-path 006) ----------------------------------------------------------
const SOURCE_FIXED_TOOLTIP = "The source location can't be changed after the repo is added. Delete and add the repo again to switch.";
const URL_NOTE = 'The folder is not deleted. To switch to a different remote, run';
const CUSTOM_TOOLTIP = 'Custom workspace folder on the server';
const CUSTOM_PATH = '[data-testid="custom-path"]';

/** Creates a repo through the admin API on `origin` and asserts 201. */
async function createRepo(origin, body) {
  const res = await api(origin, 'POST', '/admin/api/repos', body);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body;
}

/** Opens the repo page and its Edit dialog, and waits for the form. */
async function openEdit(p, origin, id) {
  await p.goto(`${origin}/admin/repos/${id}`);
  await until(() => p.eval(`!!${findButton('Edit')}`), { what: 'Edit button on the repo page' });
  await clickButton(p, 'Edit');
  await until(async () => (await checkboxState(p, DEFAULT_WS_LABEL)) !== null, { what: 'edit form' });
}

/** Text of the repo page / card custom folder line, or null when it is not shown. */
const customPathText = (p) => p.eval(`document.querySelector(${q(CUSTOM_PATH)})?.textContent ?? null`);

/** Text of the first error alert in the page, or '' (the general alert of a rejected save). */
const errorAlertText = (p) => p.eval(`(() => { const a = document.querySelector('.ant-alert-error'); return a ? a.textContent : ''; })()`);

/** Moves the mouse over the first element matching `selector`, so its tooltip opens. */
async function hoverSelector(p, selector) {
  const pos = await until(() => p.eval(`(() => { const e = document.querySelector(${q(selector)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`),
    { what: `element ${selector}` });
  await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pos.x, y: pos.y });
}

// ---- suite --------------------------------------------------------------------------------------------------------

describe('custom workspace path in the create form, headless Chrome (custom-workspace-path 005)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-custom-ws-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-custom-ws-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
    roots = path.join(tmp, 'roots');
    fs.mkdirSync(roots);
    noRootBase = await startService({ port: NOROOT_PORT, rootsList: null, name: 'instance-no-roots' });
    rootsBase = await startService({ port: ROOTS_PORT, rootsList: roots, name: 'instance-roots' });
    await launchChrome();
  });

  // Each test gets its own tab, so navigations, open connections and the query cache do not carry over.
  beforeEach(async () => {
    page = await newPage();
  });

  afterEach(async () => {
    try { await page?.send('Page.stopLoading'); } catch { /* tab may be gone */ }
  });

  after(async () => {
    try { cdp?.ws.close(); } catch { /* ignore */ }
    chrome?.kill();
    for (const s of services) s.proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    console.log(`E2E artifacts: ${artifacts}`);
  });

  test('E2E-1 / AC1, AC2, AC3: on a server without roots, unticking shows an empty focused folder box and the clone fields; the saved repo shows the folder',
    { timeout: 120000 }, withShot('E2E-1', async () => {
      const id = 'cw-e1';
      const fx = createGitFixture();
      const customDir = path.join(tmp, 'custom-e1', 'app');
      try {
        await openCreateForm(page, noRootBase);
        await fill(page, 'Repo id', id);
        await untick(page);
        // AC2: the box is enabled, empty, required, focused, with the placeholder for the id
        assert.equal(await fieldValue(page, PATH_LABEL), '', 'the box must be empty');
        assert.equal(await page.eval(`document.activeElement && document.activeElement.id`), 'workspacePath', 'the box must be focused');
        assert.equal(await page.eval(`document.getElementById('workspacePath').disabled`), false, 'the box must be enabled');
        assert.equal(await page.eval(`document.getElementById('workspacePath').placeholder`), '/srv/projects/cw-e1');
        assert.equal(await page.eval(`!!document.querySelector('label[for="workspacePath"].ant-form-item-required')`), true, 'the box must be required');
        await waitText(page, 'An existing clone of this repo is reused');
        await waitText(page, WARNING_TEXT);
        assert.match(await bodyText(page), /unpushed local commits/);
        assert.match(await bodyText(page), /checks out the job's branch/);
        assert.equal((await bodyText(page)).includes(IN_PLACE_WARNING), false, 'the in-place warning must not be shown');
        // URL, branch, token fields stay visible
        assert.equal(await hasLabel(page, 'Git URL'), true, 'URL field must stay visible');
        assert.equal(await hasLabel(page, 'Default branch'), true, 'branch field must stay visible');
        await fill(page, 'Git URL', fx.originUrl);
        // The fixture URL is a local bare repo: no token field, the local-path notice instead (the field follows the URL kind).
        await waitText(page, 'Clone from a local path is only accepted');
        assert.equal(await hasLabel(page, 'Access token'), false, 'no token field for a local URL');
        await fill(page, PATH_LABEL, customDir);
        await clickButton(page, 'Add repository');
        const repo = await repoOf(noRootBase, id);
        assert.equal(repo.in_place, false, 'a custom-path repo is a clone, not in-place');
        assert.equal(repo.source_path ?? null, null, 'no sourcePath may be stored');
        assert.equal(repo.workspace_dir, customDir, 'the saved folder is the one typed');
        await until(async () => (await page.eval('location.pathname')).endsWith(`/repos/${id}`), { what: 'navigation to the new repo page' });
        await waitText(page, repo.workspace_dir);
        assert.equal(await page.eval(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.getAttribute('aria-label') === 'Copy workspace path' || x.textContent.trim() === 'Copy workspace path'); return !!b; })()`), true,
          'the workspace folder line must have the copy button');
      } finally {
        fx.cleanup();
      }
    }));

  test('E2E-2 / AC4: a relative path shows the client error without an API call; server path problems show on the box and no repo is added',
    { timeout: 120000 }, withShot('E2E-2', async () => {
      const id = 'cw-e2';
      const fx = createGitFixture();
      const other = createGitFixture();
      const wsRoot = (await api(noRootBase, 'GET', '/admin/api/summary')).body.workspace_root;
      try {
        await openCreateForm(page, noRootBase);
        await fill(page, 'Repo id', id);
        await untick(page);
        await fill(page, 'Git URL', fx.originUrl);
        await fill(page, PATH_LABEL, 'projects/relative');
        await waitText(page, RELATIVE_MSG);
        assert.equal(await fieldError(page, PATH_LABEL), RELATIVE_MSG);
        assert.equal((await api(noRootBase, 'GET', `/admin/api/repos/${id}`)).status, 404, 'no repo may be created');

        // A path inside WORKSPACE_ROOT: the client rule passes (the error clears), the server refuses it on the box.
        await fill(page, PATH_LABEL, path.join(wsRoot, 'inside'));
        await until(async () => (await fieldError(page, PATH_LABEL)) === '', { what: 'client error cleared' });
        await clickButton(page, 'Add repository');
        const inWs = await until(async () => {
          const e = await fieldError(page, PATH_LABEL);
          return /WORKSPACE_ROOT/.test(e) ? e : null;
        }, { what: 'WORKSPACE_ROOT problem on the path field' });
        assert.match(inWs, /^workspacePath /, 'the problem must read as a workspacePath problem');
        assert.equal((await api(noRootBase, 'GET', `/admin/api/repos/${id}`)).status, 404, 'no repo may be created');

        // A folder holding a clone of another repo: refused on the box, nothing saved.
        const otherClone = cloneInto(path.join(tmp, 'custom-e2', 'other'), other.originUrl);
        await fill(page, PATH_LABEL, otherClone);
        // Editing the value resets the previous server problem; wait for it to clear before the new answer is checked.
        await until(async () => (await fieldError(page, PATH_LABEL)) === '', { what: 'previous server problem cleared' });
        await clickButton(page, 'Add repository');
        const foreign = await until(async () => {
          const e = await fieldError(page, PATH_LABEL);
          return e || null;
        }, { what: 'problem for the folder holding another clone' });
        assert.match(foreign, /origin|remote|clone/i);
        assert.equal((await api(noRootBase, 'GET', `/admin/api/repos/${id}`)).status, 404, 'no repo may be created');
      } finally {
        fx.cleanup();
        other.cleanup();
      }
    }));

  test('E2E-3 / AC5: unticking, typing a path, ticking again and unticking once more shows the default path, keeps the URL and empties the box',
    { timeout: 60000 }, withShot('E2E-3', async () => {
      const id = 'cw-e3';
      const fx = createGitFixture();
      try {
        const wsRoot = (await api(noRootBase, 'GET', '/admin/api/summary')).body.workspace_root;
        await openCreateForm(page, noRootBase);
        await fill(page, 'Repo id', id);
        await fill(page, 'Git URL', fx.originUrl);
        await untick(page);
        await fill(page, PATH_LABEL, '/srv/typed-but-not-saved');
        await clickCheckbox(page, DEFAULT_WS_LABEL);
        await until(async () => (await checkboxState(page, DEFAULT_WS_LABEL))?.checked === true, { what: 'checkbox ticked again' });
        await until(async () => (await previewBox(page))?.value === `${wsRoot}/${id}`, { what: 'default path back in the box' });
        assert.equal((await previewBox(page)).disabled, true, 'the default path box is disabled');
        assert.equal(await fieldValue(page, 'Git URL'), fx.originUrl, 'the URL must be kept while ticked');
        await untick(page);
        assert.equal(await fieldValue(page, PATH_LABEL), '', 'the typed path must be dropped');
        assert.equal(await fieldValue(page, 'Git URL'), fx.originUrl, 'the URL must be kept after unticking again');
        assert.equal((await api(noRootBase, 'GET', `/admin/api/repos/${id}`)).status, 404, 'nothing may be saved');
      } finally {
        fx.cleanup();
      }
    }));

  test('E2E-4 / AC1: with EXISTING_SOURCE_ROOTS set, the checkbox is ticked and enabled, no no-roots tooltip, and unticking shows the custom folder box with the clone fields',
    { timeout: 60000 }, withShot('E2E-4', async () => {
      const id = 'cw-e4';
      const fx = createGitFixture();
      try {
        await openCreateForm(page, rootsBase);
        await until(async () => (await checkboxState(page, DEFAULT_WS_LABEL))?.checked === true, { what: 'checkbox ticked on open' });
        assert.equal((await checkboxState(page, DEFAULT_WS_LABEL)).disabled, false, 'the checkbox must be enabled');
        // The no-roots tooltip is only given to a disabled checkbox; hovering the enabled one must not show it.
        await hoverCheckbox(page, DEFAULT_WS_LABEL);
        assert.equal((await bodyText(page)).includes(IN_PLACE_TOOLTIP), false, 'no no-roots tooltip may be shown');
        await fill(page, 'Repo id', id);
        await untick(page);
        assert.equal(await hasLabel(page, 'Git URL'), true, 'clone fields must be shown when unticked');
        assert.equal((await bodyText(page)).includes(IN_PLACE_WARNING), false, 'the in-place form must not be shown');
        await waitText(page, WARNING_TEXT);
        await fill(page, 'Git URL', fx.originUrl);
        await fill(page, PATH_LABEL, path.join(tmp, 'custom-e4', 'app'));
        await clickButton(page, 'Add repository');
        const repo = await repoOf(rootsBase, id);
        assert.equal(repo.in_place, false);
      } finally {
        fx.cleanup();
      }
    }));

  test('006 E2E-1 / AC1, AC2: the edit form of a custom-path repo shows the unticked read-only checkbox with its tooltip and the editable folder box; a new folder saves and the repo page shows it',
    { timeout: 120000 }, withShot('006 E2E-1', async () => {
      const id = 'cw6-e1';
      const fx = createGitFixture();
      const dir = path.join(tmp, 'custom-006-e1', 'app');
      const moved = path.join(tmp, 'custom-006-e1', 'moved');
      try {
        await createRepo(noRootBase, { id, url: fx.originUrl, workspacePath: dir });
        await openEdit(page, noRootBase, id);
        assert.deepEqual(await checkboxState(page, DEFAULT_WS_LABEL), { checked: false, disabled: true }, 'the checkbox must be unticked and read-only');
        await hoverCheckbox(page, DEFAULT_WS_LABEL);
        await waitText(page, SOURCE_FIXED_TOOLTIP);
        assert.equal(await fieldValue(page, PATH_LABEL), dir, 'the box must show the stored folder');
        assert.equal(await page.eval(`document.getElementById('workspacePath').disabled`), false, 'the folder box must be editable');
        await waitText(page, WARNING_TEXT);
        assert.equal(await hasLabel(page, 'Git URL'), true, 'the URL field must be shown');
        assert.equal(await hasLabel(page, 'Default branch'), true, 'the branch field must be shown');

        // AC2: a changed folder is saved with PATCH; the repo page shows it.
        await fill(page, PATH_LABEL, moved);
        await clickButton(page, 'Save changes');
        await until(async () => (await repoOf(noRootBase, id)).workspace_path === moved, { what: 'the new folder to be saved' });
        await until(async () => (await customPathText(page)) === `Custom folder: ${moved}`, { what: 'the repo page to show the new folder' });

        // AC2: an unchanged form saves nothing.
        await openEdit(page, noRootBase, id);
        await clickButton(page, 'Save changes');
        await waitText(page, 'No changes to save');
        assert.equal((await repoOf(noRootBase, id)).workspace_path, moved, 'the stored folder must not change');
      } finally {
        fx.cleanup();
      }
    }));

  test('006 E2E-2 / AC2: a relative folder shows the client error; a folder inside WORKSPACE_ROOT shows the server problem on the box and the stored folder stays',
    { timeout: 120000 }, withShot('006 E2E-2', async () => {
      const id = 'cw6-e2';
      const fx = createGitFixture();
      const dir = path.join(tmp, 'custom-006-e2', 'app');
      try {
        await createRepo(noRootBase, { id, url: fx.originUrl, workspacePath: dir });
        const wsRoot = (await api(noRootBase, 'GET', '/admin/api/summary')).body.workspace_root;
        await openEdit(page, noRootBase, id);

        await fill(page, PATH_LABEL, 'projects/relative');
        await waitText(page, RELATIVE_MSG);
        assert.equal(await fieldError(page, PATH_LABEL), RELATIVE_MSG);

        await fill(page, PATH_LABEL, path.join(wsRoot, 'inside'));
        await until(async () => (await fieldError(page, PATH_LABEL)) === '', { what: 'client error cleared' });
        await clickButton(page, 'Save changes');
        const problem = await until(async () => {
          const e = await fieldError(page, PATH_LABEL);
          return /WORKSPACE_ROOT/.test(e) ? e : null;
        }, { what: 'WORKSPACE_ROOT problem on the folder box' });
        assert.match(problem, /^workspacePath /, 'the problem must read as a workspacePath problem');
        assert.equal((await repoOf(noRootBase, id)).workspace_path, dir, 'the stored folder must not change');
      } finally {
        fx.cleanup();
      }
    }));

  test('006 E2E-3 / AC3: changing the URL of a custom-path repo shows the "not deleted" note; saving a URL that is another remote shows the server refusal in the alert and keeps the URL',
    { timeout: 120000 }, withShot('006 E2E-3', async () => {
      const id = 'cw6-e3';
      const first = createGitFixture();
      const other = createGitFixture();
      const dir = cloneInto(path.join(tmp, 'custom-006-e3', 'app'), first.originUrl);
      try {
        await createRepo(noRootBase, { id, url: first.originUrl, workspacePath: dir });
        await openEdit(page, noRootBase, id);
        await fill(page, 'Git URL', other.originUrl);
        await waitText(page, URL_NOTE);
        assert.equal((await bodyText(page)).includes('the workspace clone is deleted'), false, 'the deleted-clone note must not be shown');
        await clickButton(page, 'Save changes');
        const refusal = await until(async () => (await errorAlertText(page)) || null, { what: 'the server refusal in the alert' });
        assert.match(refusal, /clone of|different remote/, refusal);
        assert.equal((await repoOf(noRootBase, id)).url_display, first.originUrl, 'the stored URL must not change');
        assert.equal(fs.existsSync(path.join(dir, '.git')), true, 'the folder must not be touched');
      } finally {
        first.cleanup();
        other.cleanup();
      }
    }));

  test('006 E2E-4 / AC4: the repo page and card show "Custom folder: <path>" with its tooltip; the delete dialog says the folder is not touched and it stays on disk after delete',
    { timeout: 120000 }, withShot('006 E2E-4', async () => {
      const id = 'cw6-e4';
      const fx = createGitFixture();
      const dir = cloneInto(path.join(tmp, 'custom-006-e4', 'app'), fx.originUrl);
      try {
        await createRepo(noRootBase, { id, url: fx.originUrl, workspacePath: dir });
        await page.goto(`${noRootBase}/admin/repos/${id}`);
        await until(async () => (await customPathText(page)) === `Custom folder: ${dir}`, { what: 'custom folder line on the repo page' });
        await hoverSelector(page, CUSTOM_PATH);
        await waitText(page, CUSTOM_TOOLTIP);

        await page.goto(`${noRootBase}/admin/`);
        await waitText(page, `Custom folder: ${dir}`);

        await page.goto(`${noRootBase}/admin/repos/${id}`);
        await clickButton(page, 'Delete');
        await waitText(page, `The folder ${dir} on the server is not touched.`);
        await until(() => page.eval(`(() => { const i = document.getElementById('confirm-repo-id'); if (!i) return false; i.focus(); return true; })()`), { what: 'confirm field' });
        await page.send('Input.insertText', { text: id });
        await clickButton(page, 'Delete repository');
        await until(async () => (await api(noRootBase, 'GET', `/admin/api/repos/${id}`)).status === 404, { what: 'repo deleted' });
        assert.equal(fs.existsSync(path.join(dir, '.git')), true, 'the custom folder must stay on disk after delete');
      } finally {
        fx.cleanup();
      }
    }));

  test('006 E2E-5 / AC5: a legacy in-place project keeps the "In-place" line, the in-place edit form (read-only unticked checkbox, "Nothing is reset" warning) and no custom-folder text',
    { timeout: 120000 }, withShot('006 E2E-5', async () => {
      const id = 'cw6-e5';
      const dir = path.join(fs.realpathSync(roots), id);
      fs.mkdirSync(dir, { recursive: true });
      await createRepo(rootsBase, { id, sourcePath: dir });
      await page.goto(`${rootsBase}/admin/repos/${id}`);
      await waitText(page, `In-place: ${dir}`);
      assert.equal(await customPathText(page), null, 'no custom folder line may be shown');
      await openEdit(page, rootsBase, id);
      assert.deepEqual(await checkboxState(page, DEFAULT_WS_LABEL), { checked: false, disabled: true }, 'the in-place checkbox must be unticked and read-only');
      await waitText(page, IN_PLACE_WARNING);
      assert.equal((await bodyText(page)).includes(WARNING_TEXT), false, 'the default-workspace reset warning must not be shown');
    }));

  test('E2E-1 (job) / AC2, AC6, AC14: a repo added in the form with a folder that does not exist shows the folder on its page; a real claude run clones into it and writes the file there, and WORKSPACE_ROOT/<id> is not created',
    { timeout: RUN_WAIT_MS + 300000 }, withShot('E2E-1 job', async () => {
      const id = 'cw-e1-job';
      const fx = createGitFixture();
      const customDir = path.join(tmp, 'custom-e1-job', 'app');
      try {
        await openCreateForm(page, noRootBase);
        await fill(page, 'Repo id', id);
        await untick(page);
        await fill(page, 'Git URL', fx.originUrl);
        await fill(page, PATH_LABEL, customDir);
        await clickButton(page, 'Add repository');
        const repo = await repoOf(noRootBase, id);
        assert.equal(repo.workspace_dir, customDir, 'the saved folder is the one typed');
        await until(async () => (await page.eval('location.pathname')).endsWith(`/repos/${id}`), { what: 'navigation to the new repo page' });
        await waitText(page, customDir);
        assert.equal(fs.existsSync(customDir), false, 'nothing is cloned at create time');

        const wsRoot = (await api(noRootBase, 'GET', '/admin/api/summary')).body.workspace_root;
        const jobId = await submitRun(noRootBase, id, { prompt: 'Create a file named e2e-e1.txt in the current directory containing exactly the text form-e1. Do not commit anything.' });
        const job = await finishRun(noRootBase, id, jobId);
        assert.equal(job.status, 'succeeded', `status=${job.status} error=${job.error}\nlogs_tail:\n${job.logs_tail}`);
        assert.ok(fs.existsSync(path.join(customDir, '.git')), 'the job cloned into the folder');
        assert.equal(fs.readFileSync(path.join(customDir, 'e2e-e1.txt'), 'utf8').trim(), 'form-e1', 'claude wrote the file in the folder (cwd)');
        assert.ok(fx.head('main').startsWith(job.commit), `commit ${job.commit} is not the head of main`);
        assert.equal(fs.existsSync(path.join(wsRoot, id)), false, 'WORKSPACE_ROOT/<id> is not created');
      } finally {
        fx.cleanup();
      }
    }));

  test('E2E-3 (server problems) / AC3, AC5: a folder that is $HOME, then a non-empty folder without a clone, each show their server problem on the box; no repo is added',
    { timeout: 120000 }, withShot('E2E-3 problems', async () => {
      const id = 'cw-e3-srv';
      const fx = createGitFixture();
      const notes = path.join(tmp, 'custom-e3-srv', 'notes');
      fs.mkdirSync(notes, { recursive: true });
      fs.writeFileSync(path.join(notes, 'notes.txt'), 'hello\n');
      try {
        await openCreateForm(page, noRootBase);
        await fill(page, 'Repo id', id);
        await untick(page);
        await fill(page, 'Git URL', fx.originUrl);
        await fill(page, PATH_LABEL, os.homedir());
        await clickButton(page, 'Add repository');
        const home = await until(async () => (await fieldError(page, PATH_LABEL)) || null, { what: 'problem for $HOME on the path field' });
        assert.match(home, /^workspacePath /, home);
        assert.equal((await api(noRootBase, 'GET', `/admin/api/repos/${id}`)).status, 404, 'no repo may be created for $HOME');

        await fill(page, PATH_LABEL, notes);
        await until(async () => (await fieldError(page, PATH_LABEL)) === '', { what: 'previous server problem cleared' });
        await clickButton(page, 'Add repository');
        const nonEmpty = await until(async () => (await fieldError(page, PATH_LABEL)) || null, { what: 'problem for the non-empty folder on the path field' });
        assert.match(nonEmpty, /^workspacePath /, nonEmpty);
        assert.match(nonEmpty, /not empty/, nonEmpty);
        assert.equal((await api(noRootBase, 'GET', `/admin/api/repos/${id}`)).status, 404, 'no repo may be created for the non-empty folder');
        assert.equal(fs.existsSync(path.join(notes, 'notes.txt')), true, 'the folder is not touched');
      } finally {
        fx.cleanup();
      }
    }));

  test('E2E-7 / AC12, AC16: editing a cloned custom-path repo shows the read-only unticked checkbox; changing its folder shows "Custom folder: <new path>" on the repo page and the old folder stays on disk',
    { timeout: 120000 }, withShot('E2E-7', async () => {
      const id = 'cw-e7';
      const fx = createGitFixture();
      const oldDir = cloneInto(path.join(tmp, 'custom-e7', 'old'), fx.originUrl);
      const newDir = path.join(tmp, 'custom-e7', 'new');
      try {
        await createRepo(noRootBase, { id, url: fx.originUrl, workspacePath: oldDir });
        await openEdit(page, noRootBase, id);
        assert.deepEqual(await checkboxState(page, DEFAULT_WS_LABEL), { checked: false, disabled: true }, 'the checkbox must be unticked and read-only');
        await fill(page, PATH_LABEL, newDir);
        await clickButton(page, 'Save changes');
        await until(async () => (await repoOf(noRootBase, id)).workspace_path === newDir, { what: 'the new folder to be saved' });
        await until(async () => (await customPathText(page)) === `Custom folder: ${newDir}`, { what: 'the repo page to show the new folder' });
        assert.equal(fs.existsSync(path.join(oldDir, '.git')), true, 'the old folder must stay on disk');
        assert.equal(fs.readFileSync(path.join(oldDir, 'README.md'), 'utf8'), 'main\n', 'the old folder files are unchanged');
      } finally {
        fx.cleanup();
      }
    }));

  test('E2E-9 / AC17: an in-place project created through the API opens with its "In-place" line, an edit saves, and a real claude run succeeds with the folder HEAD and branch unchanged',
    { timeout: RUN_WAIT_MS + 300000 }, withShot('E2E-9', async () => {
      const id = 'cw-e9';
      const dir = initGitFolder(path.join(fs.realpathSync(roots), id));
      const headBefore = gitOut(dir, ['rev-parse', 'HEAD']);
      const branchBefore = gitOut(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
      await createRepo(rootsBase, { id, sourcePath: dir });

      await page.goto(`${rootsBase}/admin/repos/${id}`);
      await waitText(page, `In-place: ${dir}`);
      await openEdit(page, rootsBase, id);
      assert.deepEqual(await checkboxState(page, DEFAULT_WS_LABEL), { checked: false, disabled: true }, 'the in-place checkbox must be unticked and read-only');
      await fill(page, 'Description', 'edited-e9');
      await clickButton(page, 'Save changes');
      await until(async () => (await repoOf(rootsBase, id)).description === 'edited-e9', { what: 'the description to be saved' });

      await page.goto(`${rootsBase}/admin/repos/${id}`);
      await waitText(page, `In-place: ${dir}`);
      assert.equal(await customPathText(page), null, 'no custom folder line may be shown');

      const jobId = await submitRun(rootsBase, id, { prompt: 'Reply with exactly: OK. Do not change, create or commit any file.' });
      const job = await finishRun(rootsBase, id, jobId);
      assert.equal(job.status, 'succeeded', `status=${job.status} error=${job.error}\nlogs_tail:\n${job.logs_tail}`);
      assert.equal(job.workspace?.in_place, true, JSON.stringify(job.workspace));
      assert.equal(gitOut(dir, ['rev-parse', 'HEAD']), headBefore, 'the folder HEAD must not move');
      assert.equal(gitOut(dir, ['rev-parse', '--abbrev-ref', 'HEAD']), branchBefore, 'the folder branch must not change');
    }));
});
