import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';

// Task orchestrator-chat/010: repo-page Chat button and project chat drawer (source checks + pure helpers).
const source = fs.readFileSync(new URL('../web/src/lib/chat.ts', import.meta.url), 'utf8');
const C = await import(`data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(source))}`);
const read = (p) => fs.readFileSync(new URL(`../web/src/${p}`, import.meta.url), 'utf8');

test('010 AC1: Chat button directly after Run, enabled for disabled projects, red dot on open requests', () => {
  const page = read('pages/RepoPage.tsx');
  const run = page.indexOf('>Run</Button>');
  const chat = page.indexOf('repo-chat-button');
  const token = page.indexOf('Set token');
  assert.ok(run > 0 && chat > run && chat < token, 'Chat sits between Run and the token button');
  assert.match(page, /MessageOutlined/);
  assert.match(page, /<Badge dot=\{\(openRequests\.data\?\.requests\.length \?\? 0\) > 0\}/);
  assert.match(page, /useOpenRequests\(id\)/);
  const btn = page.slice(chat - 120, chat + 200);
  assert.ok(!/disabled=/.test(btn), 'the Chat button is not disabled for a disabled project');
});

test('010 AC2: right-side drawer titled "Chat — <id>" reuses the global chat components', () => {
  const d = read('components/chat/ProjectChatDrawer.tsx');
  assert.match(d, /title=\{`Chat — \$\{repoId\}`\}/);
  assert.match(d, /placement="right"/);
  assert.match(d, /size=\{560\}/);
  assert.match(d, /destroyOnHidden/);
  assert.match(d, /<MessageList/);
  assert.match(d, /<Composer/);
  assert.match(d, /projectConversation\(repoId\)/);
  assert.equal(C.projectConversation('alpha'), 'project:alpha');
  assert.match(read('api/queries.ts'), /URLSearchParams\(\{ conversation, after/);
});

test('010 AC3: composer posts with the project conversation; disabled project locks it with a note', () => {
  assert.match(read('api/queries.ts'), /'POST', '\/chat\/messages', \{ text, conversation \}/);
  assert.match(read('components/chat/ProjectChatDrawer.tsx'), /sendChatMessage\(text, conversation\)/);
  assert.equal(C.DISABLED_PROJECT_NOTE, 'Project is disabled; enable it to send messages');
  const c = read('components/chat/Composer.tsx');
  assert.match(c, /disabled=\{locked\}/);
  assert.match(c, /canSend = checkSend\(text\)\.ok && !busy && !locked/);
  assert.match(read('components/chat/ProjectChatDrawer.tsx'), /disabledNote=\{projectEnabled \? undefined : DISABLED_PROJECT_NOTE\}/);
});

const msg = (id, role = 'assistant', meta = {}) => ({ id, role, text: `m${id}`, meta, at: '2026-01-01T00:00:00Z' });
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const tick = () => new Promise((r) => setImmediate(r));
function harness(fetchAfter, conversation = 'project:a') {
  const timers = [];
  const ui = { messages: [], loaded: false, error: null };
  const p = C.createChatPoller({
    conversation,
    fetchAfter,
    onUpdate: (m) => { ui.messages = m; },
    onSuccess: () => { ui.loaded = true; ui.error = null; },
    onError: (e) => { ui.error = String(e); },
    schedule: (fn, ms) => { const t = { fn, ms, live: true }; timers.push(t); return t; },
    cancel: (t) => { if (t) t.live = false; },
  });
  return { p, ui, timers, live: () => timers.filter((t) => t.live) };
}

test('010 AC4: nothing is fetched before start (disabled), and the cursor starts at 0', async () => {
  const calls = [];
  const h = harness(async (after, conv) => { calls.push([after, conv]); return []; });
  await tick();
  assert.deepEqual(calls, []);
  assert.equal(h.live().length, 0);
  await h.p.start();
  assert.deepEqual(calls, [[0, 'project:a']]);
  assert.equal(h.live().length, 1);
  assert.equal(h.live()[0].ms, 5000);
  const hook = read('hooks/useChatMessages.ts');
  assert.match(hook, /if \(!enabled\) return;/);
  assert.match(hook, /\[conversation, enabled\]/);
});

test('010 AC4: a new poller starts at cursor 0; a response arriving after the old one stopped is dropped', async () => {
  const d = deferred();
  const a = harness(() => d.promise, 'project:a');
  const inflight = a.p.start();
  a.p.stop(); // the conversation switched
  const calls = [];
  const b = harness(async (after, conv) => { calls.push([after, conv]); return [msg(1, 'assistant')]; }, 'project:b');
  await b.p.start();
  assert.deepEqual(calls, [[0, 'project:b']], 'the new conversation starts at cursor 0');
  d.resolve([msg(9, 'assistant')]);
  await inflight;
  assert.deepEqual(a.ui.messages, [], 'the stale response never reaches the UI');
  assert.equal(a.live().length, 0, 'the stale poll schedules no timer');
  assert.equal(b.live().length, 1, 'exactly one timer loop for the live conversation');
  assert.deepEqual(b.ui.messages.map((m) => m.id), [1]);
});

test('010 AC4: stop cancels the timer; a poll requested mid-flight is re-run once, not doubled', async () => {
  const gates = [deferred(), deferred()];
  let n = 0;
  const h = harness(() => gates[n++].promise);
  const first = h.p.start();
  void h.p.poll(); // refresh while running
  gates[0].resolve([msg(1)]);
  await tick();
  assert.equal(n, 2, 'the remembered refresh re-ran');
  gates[1].resolve([msg(2)]);
  await first;
  await tick();
  assert.equal(h.live().length, 1);
  h.p.stop();
  assert.equal(h.live().length, 0);
  assert.deepEqual(h.ui.messages.map((m) => m.id), [1, 2]);
});

test('010 AC4: a pending user message polls fast and rewinds the cursor; errors keep polling', async () => {
  const calls = [];
  let fail = false;
  const h = harness(async (after) => { calls.push(after); if (fail) throw new Error('boom'); return calls.length === 1 ? [msg(1, 'user', { pending: true })] : []; });
  await h.p.start();
  assert.equal(h.live()[0].ms, 1500);
  fail = true;
  await h.p.poll();
  assert.deepEqual(calls, [0, 0]);
  assert.match(h.ui.error, /boom/);
  assert.equal(h.live().length, 1, 'still polling after an error');
});

test('010 AC4: the drawer unmounts its body on close and polls only while open', () => {
  const d = read('components/chat/ProjectChatDrawer.tsx');
  assert.match(d, /destroyOnHidden/);
  assert.match(d, /useChatMessages\(conversation, open, repoId\)/);
});

test('010 AC5: project empty hint; the global page keeps the web conversation', () => {
  assert.match(C.projectEmptyHint('alpha'), /^Messages about alpha appear here\. Plain text goes to the agent: it answers its open question or starts a new job\. Repo slash commands \(e\.g\. \/implement-ticket …\) work too\. Use \/ask <question> to ask the assistant about this project\. Type \/help for commands\.$/);
  assert.equal(C.EMPTY_HINT, 'Type /help for commands');
  assert.match(read('components/chat/MessageList.tsx'), /emptyHint = EMPTY_HINT/);
  assert.match(read('components/chat/ProjectChatDrawer.tsx'), /emptyHint=\{projectEmptyHint\(repoId\)\}/);
  assert.match(read('pages/ChatPage.tsx'), /useChatMessages\(\)/);
  assert.equal(C.WEB_CONVERSATION, 'web');
});

test('010 AC6: ?chat=1 opens the drawer and closing removes it', () => {
  const page = read('pages/RepoPage.tsx');
  assert.match(page, /useSearchParams/);
  assert.match(page, /params\.get\('chat'\) === '1'/);
  assert.match(page, /n\.set\('chat', '1'\)/);
  assert.match(page, /n\.delete\('chat'\)/);
  assert.match(page, /<ProjectChatDrawer[^>]*open=\{chatOpen\}[^>]*onClose=\{\(\) => setChatOpen\(false\)\}/);
});

test('010: the new component has no raw HTML injection', () => {
  assert.ok(!/dangerouslySetInnerHTML|innerHTML/.test(read('components/chat/ProjectChatDrawer.tsx')));
});
