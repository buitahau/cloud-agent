// Browser E2E for the in-place dashboard (existing-source-folder task 007, E2E-1..5 plus one AC3 gap).
// Opt-in: E2E=1 node --test test/e2e-in-place-dashboard.test.js
//
// How it runs: starts two service instances (child processes, temp DB/JOBS/WORKSPACE folders, never the project .env or DB):
//   instance A on E2E_SECOND_PORT (default 3901) with EXISTING_SOURCE_ROOTS=<temp roots> and JOB_TIMEOUT_SECONDS=E2E_TIMEOUT_SECONDS,
//   instance B on E2E_NOROOT_PORT (default 3902) without EXISTING_SOURCE_ROOTS,
// then drives the built dashboard (/admin/) in headless Chrome over the DevTools protocol. No browser test dependency is added:
// Chrome is started with --remote-debugging-port and driven with Node's built-in WebSocket. The API parts (job run, repo state)
// are checked over HTTP exactly like a caller would. Needs the dashboard build (npm run build:web) and a real claude login for E2E-4.
//
// Knobs (env):
//   CHROME_BIN=/usr/bin/google-chrome        browser binary
//   E2E_SECOND_PORT=3901, E2E_NOROOT_PORT=3902
//   E2E_TIMEOUT_SECONDS=20                   JOB_TIMEOUT_SECONDS of the instances (E2E-4)
//   E2E_TIMEOUT_PROMPT=...                   prompt that edits the tree then sleeps past the timeout (E2E-4)
//   E2E_JOB_WAIT_SECONDS=240                 max wait for the E2E-4 job to finish
//   E2E_ARTIFACTS=<dir>                      where failure screenshots are written (default: a temp dir, kept)
import { test, describe, before, after } from 'node:test';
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
const PORT = Number(process.env.E2E_SECOND_PORT || 3901);
const NOROOT_PORT = Number(process.env.E2E_NOROOT_PORT || 3902);
const TIMEOUT_SECONDS = Number(process.env.E2E_TIMEOUT_SECONDS || 20);
const TIMEOUT_PROMPT = process.env.E2E_TIMEOUT_PROMPT
  || 'Create the file e2e-timeout.txt with the text x, then run the shell command "sleep 600".';
const JOB_WAIT_MS = Number(process.env.E2E_JOB_WAIT_SECONDS || 240) * 1000;
const API_KEY = 'e2e-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
// The checkbox is inverted: ticked (the default) = clone into the default workspace, unticked = an in-place folder.
const IN_PLACE_LABEL = 'Use default workspace';
const IN_PLACE_TOOLTIP = 'Set EXISTING_SOURCE_ROOTS on the server to use another folder';
const PATH_LABEL = 'Source folder on the server';
const SOURCE_FIXED_TOOLTIP = "The source location can't be changed after the repo is added. Delete and add the repo again to switch.";
// The create form's editable folder is the custom clone folder (`workspacePath`); `#sourcePath` is only in the legacy edit form.
const EDITABLE_PATH = `!!document.querySelector('#workspacePath:not([disabled])')`;

let tmp = '';
let artifacts = '';
let roots = '';
const projects = {};
const services = [];
let chrome = null;
let cdp = null;
let page = null;
let base = '';
let noRootBase = '';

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

function git(cwd, ...args) {
  execFileSync('git', ['-C', cwd, '-c', 'user.email=e2e@example.invalid', '-c', 'user.name=e2e', ...args], { stdio: 'ignore' });
}

/** A clean git project under the roots; dirty = README modified and one untracked file. */
function makeProject(name, { dirty = false } = {}) {
  const dir = path.join(roots, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'README.md'), `${name}\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  if (dirty) {
    fs.writeFileSync(path.join(dir, 'README.md'), `${name} edited\n`);
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'untracked\n');
  }
  return dir;
}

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
    JOB_TIMEOUT_SECONDS: String(TIMEOUT_SECONDS),
    ALLOW_LOCAL_REPOS: 'true', // default-workspace scenarios clone from a local bare repo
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

async function bodyText(page) {
  return page.eval('document.body.innerText');
}

async function waitText(page, text, timeout = 15000) {
  await until(async () => (await bodyText(page)).includes(text), { timeout, what: `text "${text}"` });
}

async function clickButton(page, name) {
  await until(() => page.eval(`(() => { const b = ${findButton(name)}; if (!b || b.disabled) return false; b.click(); return true; })()`),
    { what: `button "${name}"` });
}

async function clickCheckbox(page, text) {
  await until(() => page.eval(`(() => { const w = ${findCheckbox(text)}; if (!w) return false; w.click(); return true; })()`),
    { what: `checkbox "${text}"` });
}

async function checkboxState(page, text) {
  return page.eval(`(() => { const w = ${findCheckbox(text)}; const i = w && w.querySelector('input'); return i ? { checked: i.checked, disabled: i.disabled } : null; })()`);
}

async function hasLabel(page, label) {
  return page.eval(`[...document.querySelectorAll('label')].some((x) => x.textContent.trim().startsWith(${q(label)}))`);
}

/** Unticks "Use default workspace" and waits until the checkbox is unticked and the editable source folder field is mounted. */
async function untick(page) {
  await clickCheckbox(page, IN_PLACE_LABEL);
  await until(async () => (await checkboxState(page, IN_PLACE_LABEL))?.checked === false, { what: 'checkbox unticked' });
  await until(() => page.eval(EDITABLE_PATH), { what: 'editable source folder field' });
}

/** The disabled "Source folder on the server" preview shown while the checkbox is ticked (it has an aria-label, no id). */
async function previewBox(page) {
  return page.eval(`(() => { const i = document.querySelector('input[aria-label="${PATH_LABEL}"]'); return i ? { value: i.value, disabled: i.disabled } : null; })()`);
}

async function fieldValue(page, label) {
  return page.eval(`(() => { const el = ${findField(label)}; return el ? el.value : null; })()`);
}

/** Replaces the value of a labelled input with real key events (so React sees the change). */
async function fill(page, label, value) {
  await until(() => page.eval(`(() => { const el = ${findField(label)}; if (!el) return false; el.focus(); el.select(); return true; })()`),
    { what: `field "${label}"` });
  await page.send('Input.insertText', { text: value });
}

async function hoverCheckbox(page, text) {
  const pos = await until(() => page.eval(`(() => { const w = ${findCheckbox(text)}; if (!w) return null; const r = w.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`),
    { what: `checkbox "${text}" position` });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pos.x, y: pos.y });
}

async function fieldError(page, label) {
  return page.eval(`(() => { const el = ${findField(label)}; const item = el && el.closest('.ant-form-item'); const err = item && item.querySelector('.ant-form-item-explain-error'); return err ? err.textContent.trim() : ''; })()`);
}

/** In-place details on the repo page (data-testid from InPlaceInfo). Resolves once git info has loaded. */
async function repoGitInfo(page) {
  return until(async () => {
    const info = await page.eval(`(() => { const t = (id) => { const e = document.querySelector('[data-testid="' + id + '"]'); return e ? e.textContent.trim() : null; }; return { path: t('in-place-path'), branch: t('in-place-branch'), head: t('in-place-head'), dirty: t('in-place-dirty') }; })()`);
    return info.dirty && /uncommitted change|not a git folder/.test(info.dirty) ? info : null;
  }, { timeout: 30000, what: 'in-place git info on the repo page' });
}

/** Hovers the "Use default workspace" checkbox until the tooltip text is on the page (auto-wait, no fixed sleep). */
async function expectHoverTooltip(page, text) {
  await until(async () => {
    await hoverCheckbox(page, IN_PLACE_LABEL);
    return (await bodyText(page)).includes(text);
  }, { what: `tooltip "${text}"` });
}

/** Opens the repo page of `id` on `origin` and its Edit dialog, and waits for the source folder box. */
async function openEditDialog(page, origin, id) {
  await page.goto(`${origin}/admin/repos/${id}`);
  await clickButton(page, 'Edit');
  await waitText(page, `Edit ${id}`);
  await until(() => hasLabel(page, PATH_LABEL), { what: 'source folder box in the edit dialog' });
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

// ---- suite --------------------------------------------------------------------------------------------------------

describe('in-place dashboard in headless Chrome (existing-source-folder 007)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-in-place-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-in-place-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
    roots = path.join(tmp, 'roots');
    fs.mkdirSync(roots);
    projects.clean = makeProject('proj-clean');
    projects.other = makeProject('proj-other');
    projects.dirty = makeProject('proj-dirty', { dirty: true });
    projects.edit = makeProject('proj-edit'); // own folder: the server refuses a source folder already used by another repo
    base = await startService({ port: PORT, rootsList: roots, name: 'instance-roots' });
    noRootBase = await startService({ port: NOROOT_PORT, rootsList: null, name: 'instance-no-roots' });
    await launchChrome();
    page = await newPage();
  });

  after(async () => {
    try { cdp?.ws.close(); } catch { /* ignore */ }
    chrome?.kill();
    for (const s of services) s.proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    console.log(`E2E artifacts: ${artifacts}`);
  });

  test('E2E-1 / AC1, AC2 (moved to the custom-path form, see custom-workspace-path 005): unticking no longer offers in-place; the URL, branch and token fields stay and a clone saves with its folder',
    { timeout: 120000 }, withShot('E2E-1', async () => {
      const id = 'ip-ui';
      const fx = createGitFixture();
      const customDir = path.join(tmp, 'custom-ip-ui', 'app');
      try {
        await page.goto(`${base}/admin/`);
        await clickButton(page, 'Add repo');
        await fill(page, 'Repo id', id);
        await untick(page);
        for (const shown of ['Git URL', 'Default branch']) {
          assert.equal(await hasLabel(page, shown), true, `"${shown}" must stay visible while unticked`);
        }
        assert.equal(await hasLabel(page, 'SSH key path'), false, 'no ssh field before an ssh URL is typed');
        assert.equal((await bodyText(page)).includes('Nothing is reset or cleaned'), false, 'the in-place warning must not be shown');
        await waitText(page, 'Before every job this folder is reset');
        await fill(page, 'Git URL', fx.originUrl);
        await fill(page, PATH_LABEL, customDir);
        await clickButton(page, 'Add repository');
        const repo = await until(async () => {
          const r = await api(base, 'GET', `/admin/api/repos/${id}`);
          return r.status === 200 ? r.body : null;
        }, { what: `repo ${id} to be created` });
        assert.equal(repo.in_place, false, 'the form must not create an in-place project');
        assert.equal(repo.source_path ?? null, null, 'no sourcePath may be stored');
        assert.equal(repo.workspace_dir, customDir);
        await page.goto(`${base}/admin/repos/${id}`);
        await waitText(page, customDir);
      } finally {
        fx.cleanup();
      }
    }));

  test('E2E-2 / AC3: a relative path shows "must be an absolute path" before submitting', { timeout: 60000 }, withShot('E2E-2', async () => {
    const id = 'ip-rel';
    await page.goto(`${base}/admin/`);
    await clickButton(page, 'Add repo');
    await fill(page, 'Repo id', id);
    await untick(page);
    await fill(page, PATH_LABEL, 'projects/relative');
    await waitText(page, 'The path must be an absolute path (start with /)');
    assert.equal(await fieldError(page, PATH_LABEL), 'The path must be an absolute path (start with /)');
    assert.equal((await api(base, 'GET', `/admin/api/repos/${id}`)).status, 404, 'no repo may be created');
  }));

  test('AC3 (gap, not in the E2E scenarios): a server validation problem is shown on the path field',
    { timeout: 60000 }, withShot('AC3-gap-server-problem', async () => {
      const id = 'ip-outside';
      const fx = createGitFixture();
      try {
        const wsRoot = (await api(base, 'GET', '/admin/api/summary')).body.workspace_root;
        await page.goto(`${base}/admin/`);
        await clickButton(page, 'Add repo');
        await fill(page, 'Repo id', id);
        await untick(page);
        await fill(page, 'Git URL', fx.originUrl);
        // Absolute, so the client rule passes; inside WORKSPACE_ROOT, so the server answers 400 with a workspacePath problem.
        await fill(page, PATH_LABEL, path.join(wsRoot, id));
        await clickButton(page, 'Add repository');
        const msg = await until(async () => {
          const e = await fieldError(page, PATH_LABEL);
          return e || null;
        }, { what: 'server problem shown on the path field' });
        assert.match(msg, /^workspacePath .*WORKSPACE_ROOT/);
        assert.equal((await api(base, 'GET', `/admin/api/repos/${id}`)).status, 404, 'no repo may be created');
      } finally {
        fx.cleanup();
      }
    }));

  test('E2E-3 / AC1: on a server without roots the checkbox is ticked and enabled, with no tooltip, and the clone fields are offered',
    { timeout: 60000 }, withShot('E2E-3', async () => {
      await page.goto(`${noRootBase}/admin/`);
      await clickButton(page, 'Add repo');
      await until(() => hasLabel(page, 'Repo id'), { what: 'create form' });
      await until(async () => (await checkboxState(page, IN_PLACE_LABEL))?.checked === true, { what: 'checkbox ticked' });
      assert.equal((await checkboxState(page, IN_PLACE_LABEL)).disabled, false, 'the checkbox must be enabled without roots');
      await hoverCheckbox(page, IN_PLACE_LABEL);
      assert.equal((await bodyText(page)).includes(IN_PLACE_TOOLTIP), false, 'the no-roots tooltip must not be shown');
    }));

  test('E2E-4 / AC5, AC6: in-place project shows branch, HEAD and dirty count; a timed-out job that left edits shows the warning',
    { timeout: JOB_WAIT_MS + 120000 }, withShot('E2E-4', async () => {
      const id = 'ip-timeout';
      const created = await api(base, 'POST', '/admin/api/repos', { id, sourcePath: projects.dirty });
      assert.ok(created.status === 200 || created.status === 201, `create failed: ${created.status} ${JSON.stringify(created.body)}`);
      const run = await fetch(`${base}/${id}/run-agent`, {
        method: 'POST',
        headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' },
        body: JSON.stringify({ prompt: TIMEOUT_PROMPT }),
      });
      assert.ok(run.ok, `run-agent failed: ${run.status}`);
      const { id: jobId } = await run.json();
      const job = await until(async () => {
        const r = await fetch(`${base}/${id}/run-agent/${jobId}`, { headers: { 'x-api-key': API_KEY } });
        const j = await r.json();
        return ['succeeded', 'failed', 'timeout'].includes(j.status) ? j : null;
      }, { timeout: JOB_WAIT_MS, what: 'the job to finish' });
      assert.equal(job.status, 'timeout', `expected the job to time out, got ${job.status}: ${job.error ?? ''}`);

      await page.goto(`${base}/admin/repos/${id}`);
      const info = await repoGitInfo(page);
      assert.equal(info.path, projects.dirty);
      assert.equal(info.branch, 'main');
      assert.match(info.head, /^[0-9a-f]{7,8}$/);
      assert.match(info.dirty, /^[1-9]\d* uncommitted changes?$/);

      await page.goto(`${base}/admin/`);
      await waitText(page, `In-place: ${projects.dirty}`);

      await page.goto(`${base}/admin/jobs/${jobId}`);
      const warning = await until(async () => {
        const m = (await bodyText(page)).match(/Edited tree, check it \((\d+) uncommitted changes? after the job\)/);
        return m;
      }, { what: 'edited-tree warning on the job page' });
      assert.ok(Number(warning[1]) >= 1, 'warning must report at least one uncommitted change');
      await waitText(page, 'Job timed out');
    }));

  test('E2E-5 / AC4: editing an in-place project keeps the checkbox read-only and saves the new path', { timeout: 120000 },
    withShot('E2E-5', async () => {
      const id = 'ip-edit';
      const created = await api(base, 'POST', '/admin/api/repos', { id, sourcePath: projects.edit });
      assert.ok(created.status === 200 || created.status === 201, `create failed: ${created.status}`);
      await page.goto(`${base}/admin/repos/${id}`);
      await waitText(page, `In-place: ${projects.edit}`);
      await clickButton(page, 'Edit');
      await waitText(page, `Edit ${id}`);
      await until(() => hasLabel(page, PATH_LABEL), { what: 'path field in the edit dialog' });
      const state = await checkboxState(page, IN_PLACE_LABEL);
      assert.deepEqual(state, { checked: false, disabled: true }, 'checkbox must be unticked (in-place) and read-only');
      await expectHoverTooltip(page, SOURCE_FIXED_TOOLTIP); // task 002 / F9: the edit form always explains the read-only checkbox
      assert.equal(await hasLabel(page, 'Access token'), false, 'token section must be hidden');
      assert.equal(await fieldValue(page, PATH_LABEL), projects.edit);
      await fill(page, PATH_LABEL, projects.other);
      await clickButton(page, 'Save changes');
      const saved = await until(async () => {
        const r = await api(base, 'GET', `/admin/api/repos/${id}`);
        return r.body.source_path === projects.other ? r.body : null;
      }, { what: 'the new path to be saved' });
      assert.equal(saved.in_place, true);
      await page.goto(`${base}/admin/repos/${id}`);
      await waitText(page, `In-place: ${projects.other}`);
    }));

  test('feature E2E-4 / AC11, AC16: deleting an in-place project from its page removes it from the dashboard and keeps its folder and files', { timeout: 120000 },
    withShot('feature-E2E-4', async () => {
      const id = 'ip-delete';
      const folder = makeProject('proj-delete');
      const created = await api(base, 'POST', '/admin/api/repos', { id, sourcePath: folder });
      assert.equal(created.status, 201, `create failed: ${created.status} ${JSON.stringify(created.body)}`);
      const files = fs.readdirSync(folder).sort();
      await page.goto(`${base}/admin/repos/${id}`);
      await waitText(page, `In-place: ${folder}`);
      await clickButton(page, 'Delete');
      await waitText(page, 'is not touched');
      await until(() => page.eval(`(() => { const el = document.getElementById('confirm-repo-id'); if (!el) return false; el.focus(); return true; })()`),
        { what: 'delete confirmation field' });
      await page.send('Input.insertText', { text: id });
      await clickButton(page, 'Delete repository');
      await waitText(page, `Deleted ${id}`);
      // Back on the overview: neither a card nor a navigation entry links to the project any more.
      await until(() => page.eval(`['/admin', '/admin/'].includes(location.pathname) && !document.querySelector('a[href$="/repos/${id}"]')`),
        { what: 'the project to leave the dashboard' });
      assert.equal((await api(base, 'GET', `/admin/api/repos/${id}`)).status, 404);
      assert.deepEqual(fs.readdirSync(folder).sort(), files, 'the folder and its files are still on disk');
    }));

  // ---- default-workspace-option (task 001): "Use default workspace" ticked by default, unticked = in-place ----

  test('default-workspace E2E-1 / AC2: with "Use default workspace" ticked the disabled box shows <WORKSPACE_ROOT>/<id>, and a clone repo saves into it',
    { timeout: 120000 }, withShot('default-workspace-E2E-1', async () => {
      const id = 'dw-clone';
      const fx = createGitFixture();
      try {
        const wsRoot = (await api(base, 'GET', '/admin/api/summary')).body.workspace_root;
        assert.equal(typeof wsRoot, 'string', 'the summary must expose workspace_root');
        await page.goto(`${base}/admin/`);
        await clickButton(page, 'Add repo');
        await until(() => hasLabel(page, 'Repo id'), { what: 'create form' });
        await until(async () => (await checkboxState(page, IN_PLACE_LABEL))?.checked === true, { what: 'checkbox ticked on open' });
        assert.equal((await checkboxState(page, IN_PLACE_LABEL)).disabled, false, 'the checkbox itself is enabled when roots are configured');
        await fill(page, 'Repo id', id);
        await until(async () => (await previewBox(page))?.value === `${wsRoot}/${id}`, { what: 'the default workspace path in the box' });
        assert.equal((await previewBox(page)).disabled, true, 'the box is disabled');
        await waitText(page, 'The repo is cloned here; the folder is reset and cleaned before every job.');
        assert.equal(await hasLabel(page, 'Git URL'), true, 'clone fields are shown while ticked');
        await fill(page, 'Git URL', fx.originUrl);
        await clickButton(page, 'Add repository');
        const repo = await until(async () => {
          const r = await api(base, 'GET', `/admin/api/repos/${id}`);
          return r.status === 200 ? r.body : null;
        }, { what: `repo ${id} to be created` });
        assert.equal(repo.in_place, false);
        assert.equal(repo.workspace_dir, `${wsRoot}/${id}`);
        await page.goto(`${base}/admin/repos/${id}`);
        await waitText(page, `${wsRoot}/${id}`);
      } finally {
        fx.cleanup();
      }
    }));

  test('default-workspace E2E-2 / AC3, AC4: unticking keeps the clone fields (no in-place form) and the project saves as a clone in the custom folder',
    { timeout: 120000 }, withShot('default-workspace-E2E-2', async () => {
      const id = 'dw-custom';
      const fx = createGitFixture();
      const folder = path.join(tmp, 'custom-dw', 'folder');
      try {
        await page.goto(`${base}/admin/`);
        await clickButton(page, 'Add repo');
        await fill(page, 'Repo id', id);
        await untick(page);
        for (const shown of ['Git URL', 'Default branch']) {
          assert.equal(await hasLabel(page, shown), true, `"${shown}" must be shown while unticked`);
        }
        assert.equal((await bodyText(page)).includes('Nothing is reset or cleaned'), false, 'the in-place warning must not be shown');
        await fill(page, 'Git URL', fx.originUrl);
        await fill(page, PATH_LABEL, folder);
        await clickButton(page, 'Add repository');
        const repo = await until(async () => {
          const r = await api(base, 'GET', `/admin/api/repos/${id}`);
          return r.status === 200 ? r.body : null;
        }, { what: `repo ${id} to be created` });
        assert.equal(repo.in_place, false);
        assert.equal(repo.workspace_dir, folder);
        await page.goto(`${base}/admin/repos/${id}`);
        await waitText(page, folder);
      } finally {
        fx.cleanup();
      }
    }));

  test('default-workspace E2E-3 / AC3: re-ticking restores the disabled default path and the clone fields and drops the typed path',
    { timeout: 60000 }, withShot('default-workspace-E2E-3', async () => {
      const id = 'dw-toggle';
      const wsRoot = (await api(base, 'GET', '/admin/api/summary')).body.workspace_root;
      await page.goto(`${base}/admin/`);
      await clickButton(page, 'Add repo');
      await fill(page, 'Repo id', id);
      await untick(page);
      assert.equal(await hasLabel(page, 'Git URL'), true, 'clone fields are shown while unticked');
      await fill(page, PATH_LABEL, '/srv/typed-but-not-saved');
      await clickCheckbox(page, IN_PLACE_LABEL);
      await until(async () => (await checkboxState(page, IN_PLACE_LABEL))?.checked === true, { what: 'checkbox ticked again' });
      await until(async () => (await previewBox(page))?.value === `${wsRoot}/${id}`, { what: 'default path back in the box' });
      assert.equal((await previewBox(page)).disabled, true);
      await until(() => hasLabel(page, 'Git URL'), { what: 'clone fields back' });
      await untick(page);
      assert.equal(await fieldValue(page, PATH_LABEL), '', 'the typed path must be dropped when ticked again');
      assert.equal((await api(base, 'GET', `/admin/api/repos/${id}`)).status, 404, 'nothing may be saved');
    }));

  test('default-workspace E2E-4 / AC4: a relative path shows the client error, then a path inside WORKSPACE_ROOT shows the server problem; no repo is added',
    { timeout: 60000 }, withShot('default-workspace-E2E-4', async () => {
      const id = 'dw-bad';
      const fx = createGitFixture();
      try {
        const wsRoot = (await api(base, 'GET', '/admin/api/summary')).body.workspace_root;
        await page.goto(`${base}/admin/`);
        await clickButton(page, 'Add repo');
        await fill(page, 'Repo id', id);
        await untick(page);
        await fill(page, 'Git URL', fx.originUrl);
        await fill(page, PATH_LABEL, 'projects/relative');
        await waitText(page, 'The path must be an absolute path (start with /)');
        assert.equal(await fieldError(page, PATH_LABEL), 'The path must be an absolute path (start with /)');
        await fill(page, PATH_LABEL, path.join(wsRoot, 'dw-bad'));
        // The client rule now passes, so the old "absolute path" error must clear before the server answer is checked.
        await until(async () => (await fieldError(page, PATH_LABEL)) === '', { what: 'client error cleared' });
        await clickButton(page, 'Add repository');
        const msg = await until(async () => {
          const e = await fieldError(page, PATH_LABEL);
          return /WORKSPACE_ROOT/.test(e) ? e : null;
        }, { what: 'server problem on the path field' });
        assert.match(msg, /^workspacePath /);
        assert.equal((await api(base, 'GET', `/admin/api/repos/${id}`)).status, 404, 'no repo may be created');
      } finally {
        fx.cleanup();
      }
    }));

  test('default-workspace E2E-5 / AC5: without EXISTING_SOURCE_ROOTS the checkbox is ticked and enabled with no tooltip, and a clone repo can be added',
    { timeout: 120000 }, withShot('default-workspace-E2E-5', async () => {
      const id = 'dw-noroot';
      const fx = createGitFixture();
      try {
        await page.goto(`${noRootBase}/admin/`);
        await clickButton(page, 'Add repo');
        await until(async () => {
          const st = await checkboxState(page, IN_PLACE_LABEL);
          return st?.checked === true && st.disabled === false;
        }, { what: 'checkbox ticked and enabled' });
        await hoverCheckbox(page, IN_PLACE_LABEL);
        assert.equal((await bodyText(page)).includes(IN_PLACE_TOOLTIP), false, 'the no-roots tooltip must not be shown');
        await fill(page, 'Repo id', id);
        await fill(page, 'Git URL', fx.originUrl);
        await clickButton(page, 'Add repository');
        const repo = await until(async () => {
          const r = await api(noRootBase, 'GET', `/admin/api/repos/${id}`);
          return r.status === 200 ? r.body : null;
        }, { what: `repo ${id} to be created` });
        assert.equal(repo.in_place, false);
      } finally {
        fx.cleanup();
      }
    }));

  // ---- default-workspace-option (task 002): the edit forms show the same checkbox, fixed by the repo's mode ----

  test('E2E-6 / AC1, AC4: editing a clone repo shows the ticked read-only checkbox with its tooltip and the workspace folder; a new description saves and the clone stays a clone',
    { timeout: 120000 }, withShot('E2E-6', async () => {
      const id = 'dw-edit-clone';
      const fx = createGitFixture();
      try {
        const wsRoot = (await api(base, 'GET', '/admin/api/summary')).body.workspace_root;
        const created = await api(base, 'POST', '/admin/api/repos', { id, url: fx.originUrl, defaultBranch: 'main' });
        assert.ok(created.status === 200 || created.status === 201, `create failed: ${created.status} ${JSON.stringify(created.body)}`);
        const before = (await api(base, 'GET', `/admin/api/repos/${id}`)).body;
        assert.equal(before.in_place, false);
        assert.equal(before.workspace_dir, `${wsRoot}/${id}`);
        await openEditDialog(page, base, id);
        assert.deepEqual(await checkboxState(page, IN_PLACE_LABEL), { checked: true, disabled: true }, 'checkbox must be ticked and read-only');
        assert.deepEqual(await previewBox(page), { value: `${wsRoot}/${id}`, disabled: true }, 'box must show the workspace folder, disabled');
        await expectHoverTooltip(page, SOURCE_FIXED_TOOLTIP);
        assert.equal((await bodyText(page)).includes(IN_PLACE_TOOLTIP), false, 'the no-roots tooltip must not appear on the edit form');
        assert.equal(await hasLabel(page, 'Git URL'), true, 'URL field stays on a clone edit');
        assert.equal(await hasLabel(page, 'Default branch'), true, 'branch field stays on a clone edit');
        await fill(page, 'Description', 'E2E-6 new description');
        await clickButton(page, 'Save changes');
        const saved = await until(async () => {
          const r = await api(base, 'GET', `/admin/api/repos/${id}`);
          return r.body.description === 'E2E-6 new description' ? r.body : null;
        }, { what: 'the new description to be saved' });
        assert.equal(saved.in_place, false, 'the repo must stay a clone');
        assert.equal(saved.workspace_dir, before.workspace_dir, 'the clone folder must not change');
        assert.equal(saved.url_display, before.url_display, 'the URL must not change');
      } finally {
        fx.cleanup();
      }
    }));

  test('AC4 (gap, not in the E2E scenarios): on a server without roots the clone edit form shows the read-only tooltip and never the no-roots tooltip',
    { timeout: 120000 }, withShot('AC4-gap-edit-no-roots', async () => {
      const id = 'dw-edit-noroot';
      const fx = createGitFixture();
      try {
        const created = await api(noRootBase, 'POST', '/admin/api/repos', { id, url: fx.originUrl, defaultBranch: 'main' });
        assert.ok(created.status === 200 || created.status === 201, `create failed: ${created.status} ${JSON.stringify(created.body)}`);
        await openEditDialog(page, noRootBase, id);
        assert.deepEqual(await checkboxState(page, IN_PLACE_LABEL), { checked: true, disabled: true });
        await expectHoverTooltip(page, SOURCE_FIXED_TOOLTIP);
        assert.equal((await bodyText(page)).includes(IN_PLACE_TOOLTIP), false, 'the no-roots tooltip must not appear on the edit form');
      } finally {
        fx.cleanup();
      }
    }));

  test('E2E-7 / AC2, AC3, AC4: editing an in-place repo keeps the checkbox unticked and read-only with its tooltip; a changed path saves and shows on the repo page',
    { timeout: 120000 }, withShot('E2E-7', async () => {
      const id = 'ip-edit-7';
      const folder = makeProject('proj-e7');
      const newFolder = makeProject('proj-e7-new');
      const created = await api(base, 'POST', '/admin/api/repos', { id, sourcePath: folder });
      assert.ok(created.status === 200 || created.status === 201, `create failed: ${created.status} ${JSON.stringify(created.body)}`);
      await openEditDialog(page, base, id);
      assert.deepEqual(await checkboxState(page, IN_PLACE_LABEL), { checked: false, disabled: true }, 'checkbox must be unticked and read-only');
      await expectHoverTooltip(page, SOURCE_FIXED_TOOLTIP);
      assert.equal(await fieldValue(page, PATH_LABEL), folder, 'the box shows the stored source_path');
      await fill(page, PATH_LABEL, newFolder);
      await clickButton(page, 'Save changes');
      const saved = await until(async () => {
        const r = await api(base, 'GET', `/admin/api/repos/${id}`);
        return r.body.source_path === newFolder ? r.body : null;
      }, { what: 'the new source folder to be saved' });
      assert.equal(saved.in_place, true);
      await page.goto(`${base}/admin/repos/${id}`);
      await waitText(page, `In-place: ${newFolder}`);
    }));

  test('E2E-8 / AC3: changing an in-place repo path to one outside the allowed roots shows the server problem on the box and keeps the stored path',
    { timeout: 120000 }, withShot('E2E-8', async () => {
      const id = 'ip-edit-8';
      const folder = makeProject('proj-e8');
      const created = await api(base, 'POST', '/admin/api/repos', { id, sourcePath: folder });
      assert.ok(created.status === 200 || created.status === 201, `create failed: ${created.status} ${JSON.stringify(created.body)}`);
      await openEditDialog(page, base, id);
      // Absolute, so the client rule passes; outside EXISTING_SOURCE_ROOTS, so the server answers 400 with problems.
      await fill(page, PATH_LABEL, '/etc');
      await clickButton(page, 'Save changes');
      const msg = await until(async () => {
        const e = await fieldError(page, PATH_LABEL);
        return /outside/i.test(e) ? e : null;
      }, { what: 'server problem shown on the path field' });
      assert.match(msg, /outside/i);
      const stored = (await api(base, 'GET', `/admin/api/repos/${id}`)).body;
      assert.equal(stored.source_path, folder, 'the stored path must be unchanged');
    }));
});
