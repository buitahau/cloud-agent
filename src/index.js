// src/index.js
// Entry point: load .env -> validate config -> database (repos) -> Claude auth check (T1) -> CLI flag check -> wire modules -> listen.
// Exit code 1 with a clear message on any startup failure.

import 'dotenv/config'; // populates process.env from ./.env (does not override already-set vars)
import { loadConfig, redactConfig, ConfigError } from './config.js';
import { openDb, closeDb } from './db.js';
import { migrate } from './db/migrations.js';
import { createRepoStore, verifyAndRotateSecrets, checkStoredRepos, findEnvVarsHoldingTokens } from './repoStore.js';
import { checkClaudeAuth, ClaudeAuthError } from './claudeAuth.js';
import { checkClaudeFlags, ClaudeFlagsError } from './claudeFlags.js';
import { createJobStore, TERMINAL_STATUSES } from './jobStore.js';
import { createEventLog, wireEventLog } from './eventLog.js';
import { createRepoRegistry } from './repoRegistry.js';
import { createJobPersistence } from './jobPersistence.js';
import { createAdminRouter, adminConfigFrom } from './admin.js';
import { createClaudeRunner } from './claudeRunner.js';
import { createWorker } from './worker.js';
import { createRequestStore, abandonRequest } from './requestStore.js';
import { hydrateWithRestarts } from './interrupted.js';
import { createUsageResume } from './usageResume.js';
import { answerRequest, cancelJob, sendToJobNow, submitJob } from './jobs.js';
import { createChatStore, startChatPruning } from './chatStore.js';
import { createChatCore } from './chat/core.js';
import { createCommandHandler } from './chat/commands.js';
import { createChatActions } from './chat/actions.js';
import { createReminders } from './reminders.js';
import { createNotifier } from './notifier.js';
import { createProjectAgentHandler, activeJobOf } from './chat/projectAgent.js';
import { createOrchestrator } from './orchestrator.js';
import { buildDigest } from './digest.js';
import { readStatusFile } from './lib/statusFile.js';
import { createProjectEvents, publishJobTransition, chatAppendPublisher } from './projectEvents.js';
import { createApp, startServer } from './server.js';

/**
 * Startup sequence (exact log lines in quotes are part of the contract — T1 greps for "Claude auth OK"):
 *
 *  1. config = loadConfig(process.env)
 *       ConfigError -> console.error(err.message); process.exit(1)
 *       REPOS_FILE / GIT_TOKEN / GIT_TOKEN_* (and the single-repo vars) set -> ConfigError (no longer read; nothing
 *         to import at startup: node src/cli.js import fills an empty DB)
 *     console.log('Config:', JSON.stringify(redactConfig(config)))
 *  2. if process.getuid?.() === 0 && config.claudePermissionMode === 'bypassPermissions':
 *       console.warn — claude refuses bypassPermissions as root; run as a non-root user.
 *  3. database, all BEFORE the Claude probe (any failure -> console.error(message); process.exit(1)):
 *       db = openDb(DB_FILE); migrate(db); repoStore = createRepoStore(...)
 *       verifyAndRotateSecrets: every stored token must decrypt with MASTER_KEY / MASTER_KEY_PREVIOUS; tokens
 *         on a previous key are re-encrypted to MASTER_KEY ("Re-encrypted N secret(s) to key <kid>")
 *       checkStoredRepos: invalid rows are fatal (incl. a stored custom workspace path that breaks the path or overlap
 *         rules); missing ssh key / missing https token only warn; a missing custom folder logs one "[startup]" line
 *     console.log(`Database: <file> (schema vN[, migrated from vM], key <kid>)`)
 *       tokenVars = findEnvVarsHoldingTokens(repoStore, process.env): env vars holding a stored token -> one WARNING each
 *     secretEnvNames = their names (hidden from claude and git; GIT_TOKEN* are always stripped)
 *  4. auth = await checkClaudeAuth({ claudeBin, probe: config.claudeAuthProbe, secretEnvNames })
 *       ClaudeAuthError -> console.error(err.message); process.exit(1)
 *     console.log(`Claude auth OK (${auth.authMethod}, ${auth.version}${auth.probed ? ', probe passed' : ', probe skipped'})`)
 *     await checkClaudeFlags({ claudeBin, secretEnvNames }): `claude --help` must list the required flags
 *       ClaudeFlagsError -> console.error(err.message); process.exit(1)
 *     console.log('Claude CLI flags OK')
 *  5. persistence = JOBS_FILE ? createJobPersistence(...) : null
 *     store  = createJobStore({ logsTailLines, retentionMax: jobRetentionMax, onPersist: persistence?.append })
 *     if persistence: store.hydrate(persistence.load()); persistence.compact(...)
 *       console.log(`Jobs file: <file> (<n> jobs loaded, <m> interrupted)`)
 *     else console.warn (job history is lost on restart; input requests, stored in the database, survive)
 *     requests = createRequestStore({ db, insertAudit: repoStore.insertAudit })   (given to worker, app and admin router)
 *     repos  = createRepoRegistry({ repoStore, jobs: store, hasOpenRequest, workspaceRoot, gitTimeoutMs, secretEnvNames, allowLocal, sshKeysDir,
 *                                   existingSourceRoots, protectedPaths, homeDir, homeDenied })
 *              (one GitSync per stored repo; mutable at runtime through the admin API, which needs the job store to
 *              refuse changes while jobs are active and the validation rules for new/edited repos)
 *     runner = createClaudeRunner({ claudeBin, permissionMode, maxTurns, timeoutMs: jobTimeoutMs, idleTimeoutMs: jobIdleTimeoutMs, secretEnvNames })   (shared)
 *     worker = createWorker({ store, repos, claudeRunner: runner, maxConcurrent: maxConcurrentJobs })
 *     app    = createApp({ config, store, worker, repos, requests, adminRouter? })   (admin only if ADMIN_PASSWORD is set)
 *     console.log(`Repos: <id>, <id>` or `Repos: (none)`) and `Admin dashboard: /admin/` or `Admin dashboard: disabled ...`
 *  6. server = await startServer(app, config.port)
 *     console.log(`Listening on :${server.address().port}`)
 *  7. SIGINT/SIGTERM (once): console.log('Shutting down'); server.close(); await worker.shutdown();
 *     closeDb(db); process.exit(0). Needed because claude runs in its own process group (detached) and would
 *     otherwise outlive us.
 *  8. process.on('unhandledRejection') -> console.error, do NOT exit (service must stay up, T9).
 *
 * Workspaces are NOT cloned at startup; a repo's first job clones it (keeps startup fast, and a bad
 * repo URL shows up as a failed job per T9 instead of a crash).
 *
 * @returns {Promise<void>}
 */
export async function main() {
  process.on('unhandledRejection', (reason) => {
    console.error('Unhandled rejection (service keeps running):', reason);
  });

  // 1. config
  let config;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }
  console.log('Config:', JSON.stringify(redactConfig(config)));

  // 2. root warning
  if (process.getuid?.() === 0 && config.claudePermissionMode === 'bypassPermissions') {
    console.warn('WARNING: running as root — claude refuses --permission-mode bypassPermissions as root; run as a non-root user.');
  }

  // 3. database: open, migrate, verify + rotate secrets, check stored repos, find env vars holding tokens (all before the Claude probe)
  const log = { info: (m) => console.log(m), warn: (m) => console.warn(m) };
  /** @type {import('node:sqlite').DatabaseSync|undefined} */
  let db;
  /** @type {import('./repoStore.js').RepoStore} */
  let repoStore;
  /** @type {{ name: string, repoId: string }[]} */
  let tokenVars = [];
  try {
    db = openDb(config.dbFile);
    const { from, to } = migrate(db);
    repoStore = createRepoStore({ db, keyRing: config.keyRing });
    verifyAndRotateSecrets({ store: repoStore, keyRing: config.keyRing, log });
    const checked = checkStoredRepos(repoStore, {
      allowLocal: config.allowLocalRepos,
      sshKeysDir: config.sshKeysDir,
      existingSourceRoots: config.existingSourceRoots,
      pathRules: { protectedPaths: config.protectedPaths, homeDir: config.homeDir, homeDenied: config.homeDenied },
      log,
    });
    for (const w of checked.warnings) console.warn(`WARNING: ${w}`);
    if (checked.problems.length) throw new Error(`Invalid repos in ${config.dbFile}:\n  - ${checked.problems.join('\n  - ')}`);
    tokenVars = findEnvVarsHoldingTokens(repoStore, process.env);
    console.log(`Database: ${config.dbFile} (schema v${to}${from === to ? '' : `, migrated from v${from}`}, key ${config.keyRing.currentKeyId})`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err)); // messages never contain secret values
    if (db) closeDb(db);
    process.exit(1);
  }
  for (const v of tokenVars) {
    console.warn(`WARNING: ${v.name} holds the token of repo "${v.repoId}", which is stored encrypted in the database; it is hidden from claude and git, but remove it from .env`);
  }
  // Env vars holding a stored token (any name); GIT_TOKEN / GIT_TOKEN_* cannot get here (ConfigError) and are stripped anyway.
  const secretEnvNames = tokenVars.map((v) => v.name);

  // 4. auth (T1), then the CLI flag self-check
  let auth;
  try {
    auth = await checkClaudeAuth({
      claudeBin: config.claudeBin,
      probe: config.claudeAuthProbe,
      secretEnvNames,
    });
  } catch (err) {
    if (err instanceof ClaudeAuthError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }
  console.log(`Claude auth OK (${auth.authMethod}, ${auth.version}${auth.probed ? ', probe passed' : ', probe skipped'})`);

  try {
    await checkClaudeFlags({ claudeBin: config.claudeBin, secretEnvNames });
  } catch (err) {
    if (err instanceof ClaudeFlagsError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }
  console.log('Claude CLI flags OK');

  // 5. wiring
  /** @type {ReturnType<typeof createJobPersistence>|null} */
  let persistence = null;
  /** @type {ReturnType<typeof createJobStore>} */
  let store;
  /** @type {ReturnType<typeof createNotifier>|null} */
  let notifier = null;
  if (config.jobsFile) {
    persistence = createJobPersistence({
      file: config.jobsFile,
      getSnapshots: () => store.list().map((j) => store.snapshot(j)),
      compactAfterLines: Math.max(2000, config.jobRetentionMax * 2),
    });
  }
  const projectEvents = createProjectEvents({ logger: console });
  const eventLog = config.eventsDir ? createEventLog({ dir: config.eventsDir, maxBytes: config.eventsMaxBytes, logger: console }) : null;
  if (!eventLog) console.warn('WARNING: EVENTS_DIR is empty: the per-job event log is off (long runs keep only the last 2000 events in memory)');
  store = createJobStore({
    ...(eventLog ? { ...wireEventLog(eventLog), initialSeq: (id) => eventLog.lastSeq(id) } : {}),
    logsTailLines: config.logsTailLines,
    retentionMax: config.jobRetentionMax,
    onPersist: persistence ? (snap) => persistence.append(snap) : undefined,
    // The notifier is attached after hydrate(), so jobs interrupted by a restart do not notify (live transitions only).
    onTransition: (job, from, to) => {
      publishJobTransition(projectEvents, job, from, to);
      return notifier?.onTransition(job, from, to);
    },
  });
  /** @type {ReturnType<typeof createUsageResume>|null} */
  let usageResume = null; // created once the worker exists; the request store reports to it through the hook below
  /** @type {ReturnType<typeof createReminders>|null} */
  let reminders = null;
  const requests = createRequestStore({
    db,
    insertAudit: repoStore.insertAudit,
    onEvent: (repoId, type, data) => {
      projectEvents.publish(repoId, type, data);
      try { // task 023: a usage-limit request gets a timer when it opens, and loses it when it closes
        if (type === 'request.opened' && data.detail === 'usage_limit') usageResume?.arm(requests.get(data.request_id));
        else if (type === 'request.closed') usageResume?.cancel(data.request_id);
      } catch (err) { console.error('[usage-resume] could not update the timer:', err); }
    },
  }); // before hydrate: interrupted jobs get requests
  /** Jobs a restart stopped (task 007); announced in the chat once the notifier exists. */
  const interruptedJobs = [];
  if (persistence) {
    const { loaded, interrupted, interruptedJobs: found } = hydrateWithRestarts({ store, requests, logger: console }, persistence.load());
    interruptedJobs.push(...found);
    persistence.compact(store.list().map((j) => store.snapshot(j)));
    console.log(`Jobs file: ${config.jobsFile} (${loaded} jobs loaded, ${interrupted} interrupted)`);
  } else {
    console.warn('WARNING: JOBS_FILE is not set: job history and paused job context are lost on restart; input requests still survive');
  }
  if (eventLog) {
    const known = new Set(store.list().map((j) => j.id));
    void eventLog.sweep(known, { isTerminal: (id) => TERMINAL_STATUSES.has(store.get(id)?.status) })
      .then(({ deleted, gzipped }) => console.log(`Event log: ${config.eventsDir} (${deleted} orphan files removed, ${gzipped} gzipped)`));
  }
  const chatStore = createChatStore({
    db,
    onAppend: chatAppendPublisher(projectEvents), // project chats only; the global web chat keeps its own polling
  });
  const chat = createChatCore({ chatStore, logger: console });
  const stopChatPruning = startChatPruning({ chatStore, logger: console }); // now and every 24 h
  const repos = createRepoRegistry({
    repoStore,
    jobs: store,
    hasOpenRequest: (id) => requests.openAny(id)?.id ?? null,
    workspaceRoot: config.workspaceRoot,
    gitTimeoutMs: config.gitTimeoutMs,
    secretEnvNames,
    allowLocal: config.allowLocalRepos,
    sshKeysDir: config.sshKeysDir,
    existingSourceRoots: config.existingSourceRoots,
    protectedPaths: config.protectedPaths,
    homeDir: config.homeDir,
    homeDenied: config.homeDenied,
  });
  notifier = createNotifier({ chat, requests, repos, store, autoContinueMax: config.autoContinueOnMaxTurns, logger: console }); // after hydrate(): live transitions only
  for (const job of interruptedJobs) notifier.announceInterrupted(job); // the one exception: once per interrupted job that can be resumed
  const runner = createClaudeRunner({
    claudeBin: config.claudeBin,
    permissionMode: config.claudePermissionMode,
    maxTurns: config.claudeMaxTurns,
    timeoutMs: config.jobTimeoutMs,
    idleTimeoutMs: config.jobIdleTimeoutMs,
    liveInputMode: config.liveInputMode,
    secretEnvNames,
  });
  const worker = createWorker({ store, repos, claudeRunner: runner, requests, maxConcurrent: config.maxConcurrentJobs, longJobSlots: config.longJobSlots, longJobAfterSeconds: config.longJobAfterSeconds, autoContinueOnMaxTurns: config.autoContinueOnMaxTurns, usageLimitRetryMinutes: config.usageLimitRetryMinutes, usageLimitMaxAutoResumes: config.usageLimitMaxAutoResumes, autoCommitWip: config.autoCommitWip, events: projectEvents });
  usageResume = createUsageResume({
    requests,
    answer: (input) => answerRequest({ store, worker, requests, repos, logger: console }, input),
    onRefused: (request, error) => notifier?.announceResumeRefused(request, error),
    logger: console,
  });
  reminders = createReminders({ requests, chat, repos, hours: config.requestReminderHours, intervalMs: config.requestReminderCheckSeconds * 1000, logger: console });
  reminders.start();
  const armed = usageResume.armAll();
  if (armed > 0) console.log(`Usage limit: ${armed} request(s) will resume by themselves`);
  const cancel = (input) => cancelJob({ store, worker, requests, logger: console }, input);
  const sendMessage = (input) => sendToJobNow({ store, worker, requests, repos, logger: console }, input);
  const chatActions = createChatActions({
    chatStore, chat, repos, requests,
    submit: (input) => submitJob({ store, worker, requests, logger: console }, input),
    answer: (input) => answerRequest({ store, worker, requests, repos, logger: console }, input),
    abandon: (id, { actor }) => abandonRequest(requests, id, { actor, log: console }),
    cancel,
    message: sendMessage,
    insertAudit: repoStore.insertAudit,
    logger: console,
  });
  const adminRouter = config.adminPassword
    ? createAdminRouter({
      config: adminConfigFrom(config),
      store,
      worker,
      repos,
      persistence: Boolean(persistence), // true exactly when JOBS_FILE is set
      requests,
      chat,
      chatStore,
      chatActions,
      listOpenRequests: () => requests.listOpen(),
      gitInfo: (id) => repos.gitInfo(id),
    })
    : undefined;
  /** @type {ReturnType<typeof createOrchestrator>|null} */
  let orchestrator = null;
  const digestDeps = {
    repos, store, worker,
    jobsPersisted: Boolean(persistence),
    listOpenRequests: () => requests.listOpen(),
    gitInfo: (id) => repos.gitInfo(id),
    readStatusFile: (repo) => readStatusFile(repo, console),
    orchestratorTurnsLeft: () => orchestrator?.turnsLeft() ?? null,
  };
  chat.addHandler(createCommandHandler({
    requests,
    actions: chatActions,
    jobs: store,
    cancel,
    answer: (input) => answerRequest({ store, worker, requests, repos, logger: console }, input),
    abandon: (id, { actor }) => abandonRequest(requests, id, { actor, log: console }),
    getDigest: ({ project = null } = {}) => buildDigest(digestDeps, { view: 'admin', project }),
    ask: (ctx) => orchestrator.ask(ctx),
  }));
  // Plain text in a project conversation goes to that project's agent: answers its open request or starts a new run.
  chat.addHandler(createProjectAgentHandler({
    requests, actions: chatActions, repos, sendMessage,
    getActiveJob: (id) => activeJobOf(store.list(), id),
    answer: (input) => answerRequest({ store, worker, requests, repos, logger: console }, input),
    getQueueInfo: (id) => worker.stats().running.filter((r) => r.repoId === id).length + worker.queueLength(id),
  }));
  // Free text (anything the commands did not take) goes to the LLM lane; it never takes a job slot.
  orchestrator = createOrchestrator({
    chat, chatStore, db, actions: chatActions,
    getDigest: ({ project = null } = {}) => buildDigest(digestDeps, { view: 'admin', project }),
    claudeBin: config.claudeBin,
    dir: config.orchestratorDir,
    model: config.orchestratorModel,
    timeoutMs: config.orchestratorTimeoutMs,
    dailyTurns: config.orchestratorDailyTurns,
    secretEnvNames,
    logger: console,
  });
  chat.addHandler((ctx) => orchestrator.handler(ctx));
  const recovered = orchestrator.recoverPending();
  if (recovered > 0) console.warn(`[orchestrator] ${recovered} chat message(s) lost their reply in a restart; marked failed`);
  const app = createApp({ config, store, worker, repos, requests, adminRouter, events: projectEvents, eventLog });
  const ids = repos.ids();
  if (ids.length === 0) {
    console.warn(`WARNING: no repos configured (empty database); add one in the admin dashboard, with POST /admin/api/repos${adminRouter ? '' : ' (set ADMIN_PASSWORD to enable them)'}, or import a repos.json with: node src/cli.js import <file> (then restart)`);
  }
  console.log(`Repos: ${ids.length ? ids.join(', ') : '(none)'} (max ${config.maxConcurrentJobs} concurrent job${config.maxConcurrentJobs === 1 ? '' : 's'}; long-job lane: ${config.longJobSlots} slot${config.longJobSlots === 1 ? '' : 's'}, a chain is long after ${config.longJobAfterSeconds}s)`);
  console.log(adminRouter ? 'Admin dashboard: /admin/' : 'Admin dashboard: disabled (set ADMIN_PASSWORD to enable)');

  // 6. listen
  const server = await startServer(app, config.port);

  // 7. graceful shutdown (claude runs in its own process group and would otherwise outlive us)
  let shuttingDown = false;
  const onSignal = async (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('Shutting down');
    stopChatPruning();
    usageResume?.cancelAll();
    reminders?.stop();
    orchestrator?.shutdown();
    server.close();
    try {
      const failedBefore = new Set(store.list().filter((j) => j.status === 'failed').map((j) => j.id));
      await worker.shutdown(`Service shutting down (${sig})`);
      // One chat line per project for the jobs this stop interrupted: only the newest keeps an open request.
      for (const job of store.list()) if (job.status === 'failed' && !failedBefore.has(job.id)) notifier?.announceInterrupted(job);
      await app.closeStreams(); // terminal events were just emitted; flush them and end SSE connections
      if (eventLog) await Promise.race([eventLog.close(), new Promise((r) => setTimeout(r, 5000).unref())]); // flush the event files
    } catch (err) {
      console.error('Error during shutdown:', err);
    }
    try {
      closeDb(/** @type {import('node:sqlite').DatabaseSync} */ (db));
    } catch { /* ignore */ }
    process.exit(0);
  };
  process.once('SIGINT', () => { void onSignal('SIGINT'); });
  process.once('SIGTERM', () => { void onSignal('SIGTERM'); });
  // Announce only once the handlers exist: before that, a SIGTERM gets the OS default action (immediate kill).
  console.log(`Listening on :${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`);
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
