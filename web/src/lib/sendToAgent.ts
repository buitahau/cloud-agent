// Rules of the job page's "Send to agent" composer (task 022). Only type imports: test/sendToAgent.test.js loads this file in Node.
import type { JobStatus } from '../api/types';

/** Server limit of one message (src/jobs.js MAX_ANSWER_BYTES). */
export const MAX_MESSAGE_BYTES = 8 * 1024;

export const COMPOSER_HINT =
  'Sending interrupts the agent; it continues with your message. Background tasks it started (for example a running workflow) are stopped and the agent is told to restart them.';
export const NOT_STARTED_TEXT = 'The agent has not started yet';
export const DEPLOY_CONFIRM = 'Send this to a deploy agent?';
export const SENT_PENDING = 'Sent; the agent continues shortly';

export type ComposerMode = 'enabled' | 'disabled' | 'hidden';

/** Enabled while running, disabled before the agent starts, hidden once the job finished. */
export function composerMode(status: JobStatus): ComposerMode {
  if (status === 'running') return 'enabled';
  if (status === 'queued' || status === 'pulling') return 'disabled';
  return 'hidden';
}

/** The hint is static text shown only while the job runs. */
export const showHint = (status: JobStatus): boolean => status === 'running';

export const byteLength = (text: string): number => new TextEncoder().encode(text).length;

export const counterText = (text: string): string => `${byteLength(text)} / ${MAX_MESSAGE_BYTES} bytes`;
export const overLimit = (text: string): boolean => byteLength(text) > MAX_MESSAGE_BYTES;

/** Sending needs text, a size within the limit and a running job. */
export const canSend = (status: JobStatus, text: string): boolean =>
  composerMode(status) === 'enabled' && text.trim().length > 0 && !overLimit(text);

/** Ctrl+Enter or Cmd+Enter sends. */
export const isSendShortcut = (e: { key: string; ctrlKey: boolean; metaKey: boolean }): boolean =>
  e.key === 'Enter' && (e.ctrlKey || e.metaKey);

/** Text after sending: the resume run's number once known. */
export const sentText = (runIndex: number | null): string =>
  runIndex === null ? SENT_PENDING : `Sent; the agent continues as run ${runIndex}`;

/** Auto-navigate to the resume run once, and only if the admin has not scrolled away since sending. */
export function shouldAutoFollow(s: { sent: boolean; nextId: string | null; navigated: boolean; scrollY: number; sentScrollY: number }): boolean {
  return s.sent && s.nextId !== null && !s.navigated && Math.abs(s.scrollY - s.sentScrollY) < 200;
}

/** Keep the composer mounted after the job finished while there is a sent notice, an error or a draft to show. */
export const composerVisible = (s: { status: JobStatus; sent: boolean; error: boolean; text: string }): boolean =>
  composerMode(s.status) !== 'hidden' || s.sent || s.error || s.text.length > 0;

export const FINISHED_TEXT = 'The job is no longer running';
