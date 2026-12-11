// Browser E2E for project metadata fields (project-status-digest task 001): project type, description, status file.
// Opt-in: E2E=1 node --test test/e2e-project-metadata-fields.test.js
//
// How it runs: starts one service instance (child process, temp DB/JOBS/WORKSPACE folders, never the project .env or DB)
// on E2E_META_PORT (default 3922) with EXISTING_SOURCE_ROOTS=<temp roots>. Projects are in-place git folders under that
// root, so no network and no claude run is needed. The dashboard (/admin/) is driven in headless Chrome over the
// DevTools protocol, with no browser test dependency. Needs the dashboard build (npm run build).
//
// Knobs (env):
//   CHROME_BIN=/usr/bin/google-chrome        browser binary
//   E2E_META_PORT=3922                       port of the service instance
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
const PORT = Number(process.env.E2E_META_PORT || 3922);
const API_KEY = 'e2e-api-key-0123';
const ADMIN_USER = 'admin';
const ADMIN_PASS = 'e2e-admin-password-0123';
const BASIC = `Basic ${Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64')}`;
const MODAL = '.ant-modal';
const DESCRIPTION = 'Shop front end, deployed by the release agent.';
const STATUS_MSG = 'The status file must be a relative path inside the project';
const SERVER_STATUS_MSG = 'statusFile must be a relative path inside the project';

let tmp = '';
let artifacts = '';
let roots = '';
const projects = {};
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

async function startService({ port, name }) {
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
    EXISTING_SOURCE_ROOTS: roots,
    ALLOW_LOCAL_REPOS: 'true', // the create-form scenario clones from a local bare repo (custom-workspace-path 005)
  };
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

/** Creates an in-place project through the admin API (the same call the dashboard makes). */
async function createInPlace(origin, id, sourcePath, extra = {}) {
  const created = await api(origin, 'POST', '/admin/api/repos', { id, sourcePath, ...extra });
  assert.ok(created.status === 200 || created.status === 201, `create ${id} failed: ${created.status} ${JSON.stringify(created.body)}`);
}

async function repoOf(origin, id) {
  return (await api(origin, 'GET', `/admin/api/repos/${encodeURIComponent(id)}`)).body;
}

// ---- Chrome over the DevTools protocol ----------------------------------------------------------------------------

class Cdp {
  #id = 0;
  #pending = new Map();
  #waiters = new Set();
  constructor(ws) {
    this.ws = ws;
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (!m.id) {
        for (const w of this.#waiters) {
          if (w.method !== m.method || w.sessionId !== m.sessionId) continue;
          this.#waiters.delete(w);
          w.resolve(m.params);
        }
        return;
      }
      if (!this.#pending.has(m.id)) return;
      const p = this.#pending.get(m.id);
      this.#pending.delete(m.id);
      if (m.error) p.reject(new Error(`${m.error.message}`));
      else p.resolve(m.result);
    };
  }
  /** Resolves on the next event of that name in that session. Call before the action that triggers it. */
  waitForEvent(method, sessionId, timeout = 15000) {
    return new Promise((resolve, reject) => {
      const w = { method, sessionId };
      const timer = setTimeout(() => {
        this.#waiters.delete(w);
        reject(new Error(`timed out waiting for ${method}`));
      }, timeout);
      w.resolve = (params) => { clearTimeout(timer); resolve(params); };
      this.#waiters.add(w);
    });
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
    targetId,
    send,
    /** Navigates and waits for the new page to load, so later checks cannot match the previous page. */
    async goto(url) {
      const loaded = cdp.waitForEvent('Page.loadEventFired', sessionId);
      const { errorText } = await send('Page.navigate', { url });
      if (errorText) throw new Error(`navigate ${url}: ${errorText}`);
      await loaded;
    },
    async eval(expr) {
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    },
  };
}

async function bodyText(p) {
  return p.eval('document.body.innerText');
}

async function exists(p, selector) {
  return p.eval(`document.querySelector(${q(selector)}) !== null`);
}

/** Types into a field with real key events, so React sees the change. */
async function typeIn(p, selector, value) {
  await until(() => p.eval(`(() => { const el = document.querySelector(${q(selector)}); if (!el) return false; el.focus(); el.select?.(); return true; })()`),
    { what: `field ${selector}` });
  await p.send('Input.insertText', { text: value });
}

/** A button in the page (outside the modal) or in the open modal, by its exact text. */
const buttonFinder = (name, inModal) => `[...document.querySelectorAll('button')]
  .find((x) => (${inModal ? '!!x.closest(".ant-modal")' : '!x.closest(".ant-modal")'}) && x.textContent.trim() === ${q(name)})`;

/** Clicks the button once it exists and is enabled (auto-wait). */
async function clickButton(p, name, inModal = false) {
  await until(() => p.eval(`(() => {
    const b = ${buttonFinder(name, inModal)};
    if (!b || b.disabled) return false;
    b.click();
    return true;
  })()`), { what: `button "${name}"${inModal ? ' in the modal' : ''}` });
}

/** Picks an option of the antd Select whose form field has the given id (form items have no name prefix here). */
async function pickOption(p, fieldId, label) {
  await until(() => p.eval(`(() => {
    const i = document.getElementById(${q(fieldId)});
    const box = i && i.closest('.ant-select');
    const s = box && (box.querySelector('.ant-select-selector') ?? box);
    if (!s) return false;
    s.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    return true;
  })()`), { what: `select ${fieldId}` });
  await until(() => p.eval(`(() => {
    const o = [...document.querySelectorAll('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option')]
      .find((x) => x.textContent.trim() === ${q(label)});
    if (!o) return false;
    o.click();
    return true;
  })()`), { what: `option "${label}" of ${fieldId}` });
}

/** The selected label of an antd Select field. */
async function selectedLabel(p, fieldId) {
  return p.eval(`(() => {
    const i = document.getElementById(${q(fieldId)});
    const box = i && i.closest('.ant-select');
    return box ? box.textContent.trim() : null;
  })()`);
}

async function modalText(p) {
  return p.eval(`(() => { const m = document.querySelector('.ant-modal'); return m ? m.innerText : ''; })()`);
}

/** Opens the Edit modal of a repo page and waits until its form is there. */
async function openEdit(p, id) {
  await p.goto(`${base}/admin/repos/${id}`);
  await until(async () => (await buttonFinder2(p, 'Edit')) === true, { what: `Edit button on ${id}` });
  await clickButton(p, 'Edit');
  await until(() => exists(p, '#statusFile'), { what: 'Edit modal status file field' });
}

async function buttonFinder2(p, name) {
  return p.eval(`(() => !!${buttonFinder(name, false)})()`);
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

describe('project metadata fields in headless Chrome (project-status-digest 001)', { skip: SKIP }, () => {
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-project-meta-'));
    artifacts = process.env.E2E_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-project-meta-artifacts-'));
    fs.mkdirSync(artifacts, { recursive: true });
    roots = path.join(tmp, 'roots');
    fs.mkdirSync(roots);
    // One folder per scenario so each test owns its state.
    for (const n of ['e1', 'e2', 'e3', 'card', 'api']) projects[n] = makeProject(`proj-meta-${n}`);
    // A clone folder that does not exist yet: the create form clones into it (custom-workspace-path 005).
    projects.create = path.join(tmp, 'custom-meta-create', 'app');
    base = await startService({ port: PORT, name: 'instance-meta' });
    await launchChrome();
  });

  // Each test gets its own tab, so navigations, open connections and the query cache do not carry over.
  beforeEach(async () => {
    page = await newPage();
  });

  afterEach(async () => {
    await cdp.send('Target.closeTarget', { targetId: page.targetId }).catch(() => {});
  });

  after(async () => {
    try { cdp?.ws.close(); } catch { /* ignore */ }
    chrome?.kill();
    for (const s of services) s.proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    console.log(`E2E artifacts: ${artifacts}`);
  });

  test('E2E-1 / AC2, AC3, AC4: admin sets a project to Deployment with a description and STATUS.md; the repo page shows the deploy tag and description after saving',
    { timeout: 120000 }, withShot('E2E-1', async () => {
      const id = 'meta-e1';
      await createInPlace(base, id, projects.e1);
      const before = await repoOf(base, id);
      assert.equal(before.project_type, 'dev', 'a new project is a development project');
      assert.equal(before.description, null);
      assert.equal(before.status_file, null);

      await openEdit(page, id);
      assert.equal(await selectedLabel(page, 'projectType'), 'Development', 'the form starts with Development');
      await pickOption(page, 'projectType', 'Deployment');
      await typeIn(page, '#description', DESCRIPTION);
      await typeIn(page, '#statusFile', 'STATUS.md');
      await clickButton(page, 'Save changes', true);

      await until(() => page.eval(`!document.querySelector(${q(MODAL)})`), { what: 'the edit modal to close after saving' });
      // AC3: the API returns the three fields.
      const saved = await repoOf(base, id);
      assert.equal(saved.project_type, 'deploy');
      assert.equal(saved.description, DESCRIPTION);
      assert.equal(saved.status_file, 'STATUS.md');
      // AC4: the repo page shows the tag and the description.
      await until(async () => (await bodyText(page)).includes(DESCRIPTION), { what: 'description on the repo page' });
      assert.equal(await page.eval(`[...document.querySelectorAll('.ant-tag')].some((t) => t.textContent.trim() === 'deploy')`), true,
        'the "deploy" tag must be on the repo page');
      // AC2: the change is audited.
      const audit = (await api(base, 'GET', `/admin/api/audit?repo=${id}`)).body.entries;
      assert.ok(audit.some((e) => e.action === 'repo.update'), `an audit entry repo.update must exist, got ${JSON.stringify(audit.map((e) => e.action))}`);
    }));

  test('E2E-2 / AC2, AC4: admin enters ../secret as status file; the form rejects it and nothing is saved',
    { timeout: 120000 }, withShot('E2E-2', async () => {
      const id = 'meta-e2';
      await createInPlace(base, id, projects.e2);

      await openEdit(page, id);
      await typeIn(page, '#statusFile', '../secret');
      await clickButton(page, 'Save changes', true);

      await until(async () => (await modalText(page)).includes(STATUS_MSG), { what: 'the status file error message' });
      assert.equal(await exists(page, MODAL), true, 'the modal must stay open after a rejected status file');
      assert.equal(await page.eval(`document.querySelector('#statusFile').value`), '../secret', 'the typed value must stay in the form');
      const unchanged = await repoOf(base, id);
      assert.equal(unchanged.status_file, null, 'a rejected status file must not be saved');
    }));

  test('AC2 (gap, not in the E2E scenarios): the form refuses a description over 500 characters and the server refuses it too',
    { timeout: 120000 }, withShot('AC2-gap-description', async () => {
      const id = 'meta-e3';
      await createInPlace(base, id, projects.e3);

      await openEdit(page, id);
      await typeIn(page, '#description', 'a'.repeat(501));
      await clickButton(page, 'Save changes', true);
      await until(async () => (await modalText(page)).includes('At most 500 characters'), { what: 'description length message' });
      assert.equal((await repoOf(base, id)).description, null, 'a too-long description must not be saved');
    }));

  test('AC2 (gap, API): PATCH and POST refuse invalid metadata with 400 and problems; nothing is saved',
    { timeout: 60000 }, withShot('AC2-gap-api', async () => {
      const id = 'meta-api';
      await createInPlace(base, id, projects.api);

      const abs = await api(base, 'PATCH', `/admin/api/repos/${id}`, { statusFile: '/etc/STATUS.md' });
      assert.equal(abs.status, 400, JSON.stringify(abs.body));
      assert.ok(abs.body.problems.includes(SERVER_STATUS_MSG), `absolute path must be refused, got ${JSON.stringify(abs.body.problems)}`);

      const type = await api(base, 'PATCH', `/admin/api/repos/${id}`, { projectType: 'staging' });
      assert.equal(type.status, 400, JSON.stringify(type.body));
      assert.ok(type.body.problems.some((p) => p.startsWith('projectType')), JSON.stringify(type.body.problems));

      const longDesc = await api(base, 'PATCH', `/admin/api/repos/${id}`, { description: 'x'.repeat(600) });
      assert.equal(longDesc.status, 400, JSON.stringify(longDesc.body));
      assert.ok(longDesc.body.problems.includes('description must be at most 500 characters'), JSON.stringify(longDesc.body.problems));

      const created = await api(base, 'POST', '/admin/api/repos', { id: 'meta-api-new', sourcePath: projects.api, statusFile: '../x' });
      assert.equal(created.status, 400, JSON.stringify(created.body));
      assert.ok(created.body.problems.includes(SERVER_STATUS_MSG), JSON.stringify(created.body.problems));
      assert.equal((await api(base, 'GET', '/admin/api/repos/meta-api-new')).status, 404, 'a rejected create must not create the repo');

      const stored = await repoOf(base, id);
      assert.equal(stored.project_type, 'dev');
      assert.equal(stored.description, null);
      assert.equal(stored.status_file, null);
    }));

  test('AC4 (gap): the overview card of a deployment project shows the deploy tag and its description',
    { timeout: 60000 }, withShot('AC4-gap-card', async () => {
      const id = 'meta-card';
      await createInPlace(base, id, projects.card, { projectType: 'deploy', description: DESCRIPTION });

      await page.goto(`${base}/admin/`);
      await until(() => page.eval(`[...document.querySelectorAll('a')].some((a) => a.textContent.trim() === ${q(id)})`),
        { what: `repo card link ${id}` });
      const card = await page.eval(`(() => {
        const link = [...document.querySelectorAll('a.repo-card-name')].find((a) => a.textContent.trim() === ${q(id)});
        const c = link?.closest('.repo-card');
        return c ? c.textContent : null;
      })()`);
      assert.ok(card, 'the repo card must exist');
      assert.ok(card.includes('deploy'), `the card must show the deploy tag, got: ${card}`);
      assert.ok(card.includes(DESCRIPTION), `the card must show the description, got: ${card}`);
    }));

  test('E2E-1 (create form) / AC4: the Add repo form has the three fields; a deployment project is created with them',
    { timeout: 120000 }, withShot('AC4-create', async () => {
      const id = 'meta-create';
      const fx = createGitFixture();
      try {
        await page.goto(`${base}/admin/`);
        await until(() => page.eval(`[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Add repo')`),
          { what: 'Add repo button' });
        await clickButton(page, 'Add repo');
        await until(() => exists(page, '#statusFile'), { what: 'Add repository form' });
        assert.equal(await selectedLabel(page, 'projectType'), 'Development', 'the create form starts with Development');

        await typeIn(page, '#id', id);
        // "Use default workspace" starts ticked; clicking it unticks it, which mounts the custom folder field (#workspacePath).
        const found = await page.eval(`(() => { const l = [...document.querySelectorAll('.ant-modal .ant-checkbox-wrapper')]
          .find((x) => x.textContent.includes('Use default workspace')); l?.click(); return !!l; })()`);
        assert.equal(found, true, 'the "Use default workspace" checkbox must exist');
        await until(() => page.eval(`(() => { const l = [...document.querySelectorAll('.ant-modal .ant-checkbox-wrapper')]
          .find((x) => x.textContent.includes('Use default workspace')); return !!l && l.querySelector('input').checked === false; })()`),
        { what: 'the "Use default workspace" checkbox unticked' });
        await until(() => page.eval(`!!document.querySelector('#workspacePath:not([disabled])')`), { what: 'editable folder path field' });
        await typeIn(page, '#url', fx.originUrl);
        await typeIn(page, '#workspacePath', projects.create);
        await pickOption(page, 'projectType', 'Deployment');
        await typeIn(page, '#description', DESCRIPTION);
        await typeIn(page, '#statusFile', 'STATUS.md');
        await clickButton(page, 'Add repository', true);

        await until(async () => (await page.eval('location.pathname')).endsWith(`/repos/${id}`), { what: 'navigation to the new repo page' });
        const saved = await repoOf(base, id);
        assert.equal(saved.project_type, 'deploy');
        assert.equal(saved.description, DESCRIPTION);
        assert.equal(saved.status_file, 'STATUS.md');
        assert.equal(saved.in_place, false, 'the create form makes a clone in the custom folder');
        assert.equal(saved.workspace_dir, projects.create);
      } finally {
        fx.cleanup();
      }
    }));
});
