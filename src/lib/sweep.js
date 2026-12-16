// src/lib/sweep.js
// Orphan sweep (interactive-long-running-jobs task 002 AC6): when a run ends, kill every process the run left behind.
// Every claude run carries CLOUD_AGENT_RUN_ID=<job id> in its env (buildClaudeEnv), inherited by everything the agent
// starts, so a detached `nohup cmd &` is found even after it was re-parented away from claude.

import { DEFAULT_KILL_GRACE_MS, groupAlive, killGroups, markedProcesses, procGroupOf } from './processRunner.js';

export const RUN_ID_ENV = 'CLOUD_AGENT_RUN_ID';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Kill every process group carrying CLOUD_AGENT_RUN_ID=<job.id>: SIGTERM, then SIGKILL after killGraceMs for the groups
 * still alive. Logs one line per killed group (pgid and first command, no env), nothing when nothing was found. Never throws.
 * @param {{ id: string }} job
 * @param {{ log?: (line: string) => void, killGraceMs?: number }} [opts]
 * @returns {Promise<number[]>} the pgids that were signalled
 */
export async function sweepRunProcesses(job, { log = () => {}, killGraceMs = DEFAULT_KILL_GRACE_MS } = {}) {
  try {
    const marker = `${RUN_ID_ENV}=${job.id}`;
    const found = markedProcesses(marker);
    const own = procGroupOf(process.pid);
    /** @type {Map<number, Array<{ pid: number, comm: string }>>} */
    const byGroup = new Map();
    for (const p of found) {
      if (p.pgid <= 1 || p.pgid === own) continue;
      if (!byGroup.has(p.pgid)) byGroup.set(p.pgid, []);
      byGroup.get(p.pgid).push(p);
    }
    const groups = [...byGroup.keys()];
    if (!groups.length) return [];
    for (const [pgid, ps] of byGroup) {
      log(`[sweep] killing leftover process group ${pgid} (pid ${ps[0].pid}: ${ps[0].comm}${ps.length > 1 ? `, +${ps.length - 1} more` : ''})`);
    }
    killGroups(groups, 'SIGTERM');
    const deadline = Date.now() + killGraceMs;
    while (Date.now() < deadline && groups.some(groupAlive)) await sleep(25);
    killGroups(groups.filter(groupAlive), 'SIGKILL');
    return groups;
  } catch (err) {
    try { log(`[sweep] failed: ${err?.message ?? err}`); } catch { /* ignore */ }
    return [];
  }
}
