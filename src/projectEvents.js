// src/projectEvents.js
// In-process project event bus (interactive-long-running-jobs 014). Small "something changed" events per project,
// fed by job transitions, request changes, message delivery and chat messages, and streamed over SSE so clients
// stop polling. No replay: a client refetches its state on (re)connect.

import { clipBytes } from './lib/clip.js';
import { TERMINAL_STATUSES } from './jobStore.js';
import { projectOfConversation } from './chat/conversations.js';

export const MAX_FRAME_BYTES = 2000;
export const MAX_QUESTION_BYTES = 1024;
const MAX_ERROR_PREVIEW_CHARS = 200;
const MAX_DETAIL_BYTES = 200;
const MAX_OPTIONS = 10;
const MAX_OPTION_BYTES = 100;

/** Event types only the admin stream carries. */
export const ADMIN_ONLY_TYPES = Object.freeze(new Set(['chat.message']));

/**
 * Whether a terminal run hands off to a chain run: auto-continue (`continued_by` set) or a delivered message
 * (`interrupted_for = 'message'`). Such a run publishes no `job.finished`; the chain's last run does.
 * @param {{ continued_by?: string|null, interrupted_for?: string|null }} job
 */
export const isHandoff = (job) => Boolean(job?.continued_by) || job?.interrupted_for === 'message';

const clipChars = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const jsonBytes = (data) => Buffer.byteLength(JSON.stringify(data));

/** Shrink a payload so its JSON stays under MAX_FRAME_BYTES: question to 1 kB, then options, then detail go. */
export function fitFrame(data) {
  const out = { ...data };
  if (typeof out.question === 'string') out.question = clipBytes(out.question, MAX_QUESTION_BYTES);
  if (typeof out.detail === 'string') out.detail = clipBytes(out.detail, MAX_DETAIL_BYTES);
  if (typeof out.error_preview === 'string') out.error_preview = clipChars(out.error_preview, MAX_ERROR_PREVIEW_CHARS);
  if (Array.isArray(out.options)) out.options = out.options.slice(0, MAX_OPTIONS).map((o) => clipBytes(String(o), MAX_OPTION_BYTES));
  for (const key of ['options', 'detail']) {
    if (jsonBytes(out) < MAX_FRAME_BYTES) break;
    if (key in out) out[key] = key === 'options' ? [] : null;
  }
  while (typeof out.question === 'string' && out.question.length > 0 && jsonBytes(out) >= MAX_FRAME_BYTES) {
    out.question = clipBytes(out.question, Math.max(0, Buffer.byteLength(out.question) - 200));
  }
  return out;
}

/**
 * @param {{ logger?: { error: Function } }} [opts]
 */
export function createProjectEvents({ logger = console } = {}) {
  /** @type {Map<string, Set<(evt: { type: string, data: object }) => void>>} */
  const listeners = new Map();
  return {
    /** Deliver an event to every subscriber of the project; a throwing listener never affects the others or the caller. */
    publish(repoId, type, data) {
      const set = listeners.get(repoId);
      if (!set || set.size === 0) return;
      const evt = { type, data: fitFrame(data) };
      for (const fn of [...set]) {
        try {
          fn(evt);
        } catch (err) {
          logger.error(`[events] listener for ${repoId} failed on ${type}: ${err?.message ?? err}`);
        }
      }
    },
    /** @returns {() => void} unsubscribe */
    subscribe(repoId, fn) {
      let set = listeners.get(repoId);
      if (!set) listeners.set(repoId, (set = new Set()));
      set.add(fn);
      return () => {
        set.delete(fn);
        if (set.size === 0 && listeners.get(repoId) === set) listeners.delete(repoId);
      };
    },
    /** Number of subscribers of a project (tests, diagnostics). */
    size: (repoId) => listeners.get(repoId)?.size ?? 0,
  };
}

/** @typedef {ReturnType<typeof createProjectEvents>} ProjectEvents */

/**
 * Publish the events of one job transition (the job store's onTransition). Never throws.
 * Every transition gives `job.status`; a terminal one also gives `job.finished` unless the run hands off to a chain run
 * (then `job.status` carries `continued_by` instead).
 */
export function publishJobTransition(events, job, from, to) {
  try {
    const handoff = TERMINAL_STATUSES.has(to) && isHandoff(job);
    const status = { job_id: job.id, status: to, from };
    if (handoff) status.continued_by = job.continued_by ?? null;
    events.publish(job.repo_id, 'job.status', status);
    if (TERMINAL_STATUSES.has(to) && !handoff) {
      events.publish(job.repo_id, 'job.finished', {
        job_id: job.id, status: to, error_preview: job.error ? clipChars(String(job.error), MAX_ERROR_PREVIEW_CHARS) : null,
      });
    }
  } catch { /* the bus already isolates listeners; building the payload must not break a transition either */ }
}

/**
 * Chat store `onAppend` hook: project chats (`project:<id>`) publish `chat.message` on the project; the global chat publishes nothing.
 * @param {ProjectEvents} events
 */
export const chatAppendPublisher = (events) => ({ conversationId, id }) => {
  const repoId = projectOfConversation(conversationId);
  if (repoId) events.publish(repoId, 'chat.message', { conversation_id: conversationId, id });
};

/** `request.opened` payload of a stored request. */
export const requestOpenedData = (r) => ({
  request_id: r.id, code: r.code, job_id: r.job_id, reason: r.reason, detail: r.detail ?? null, question: r.question ?? '', options: r.options ?? [],
});
