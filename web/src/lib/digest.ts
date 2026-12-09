// What the Overview shows from the digest. Only type imports: test/overviewDigest.test.js loads this file in Node.
import type { Digest, DigestRun } from '../api/types';

const QUESTION_CHARS = 80;
/** A running job with no event for this long is highlighted. */
export const SILENT_WARN_SECONDS = 10 * 60;

export interface StuckProject { project: string; code: string; question: string; jobId: string }

/** Projects waiting for an answer, by id; the question is one line of at most 80 characters (plus "…"). */
export function stuckProjects(digest: Pick<Digest, 'projects'>): StuckProject[] {
  return digest.projects
    .flatMap(({ id, open_request: r }) => {
      if (!r) return [];
      const chars = [...r.question.replace(/\s+/g, ' ').trim()]; // code points, so no surrogate pair is cut
      const question = chars.length > QUESTION_CHARS ? `${chars.slice(0, QUESTION_CHARS).join('')}…` : chars.join('');
      return [{ project: id, code: r.code, question, jobId: r.job_id }];
    })
    .sort((a, b) => a.project.localeCompare(b.project));
}

export const stuckTitle = (n: number) => (n === 1 ? '1 project needs your answer' : `${n} projects need your answer`);

/** "running 12m, silent 5m" (whole minutes) and whether the silence deserves a highlight; null when not running. */
export function runTimes(run: DigestRun | undefined): { text: string; stale: boolean } | null {
  if (run?.state !== 'running') return null;
  const minutes = (s: number) => `${Math.floor(s / 60)}m`;
  return {
    text: `running ${minutes(run.elapsed_seconds)}, silent ${minutes(run.silent_seconds)}`,
    stale: run.silent_seconds >= SILENT_WARN_SECONDS,
  };
}
