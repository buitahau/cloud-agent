// Pure chat helpers. Only type imports: test/chatPage.test.js loads this file in Node.
import type { ActionState, ChatAction, ChatMessage } from '../api/types';

/** Mirrors MAX_TEXT_BYTES in src/chat/core.js. */
export const MAX_CHAT_BYTES = 8 * 1024;
export const CHAT_POLL_FAST_MS = 1500;
export const CHAT_POLL_IDLE_MS = 5000;
/** Messages per request; used by the API call and the paging loop. */
export const CHAT_PAGE_SIZE = 100;
export const EMPTY_HINT = 'Type /help for commands';

export const byteLength = (s: string) => new TextEncoder().encode(s).length;

/** True when the newest user message is still waiting for its reply (task 001 AC6: meta.pending). */
export function hasPending(messages: ChatMessage[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') return messages[i].meta?.pending === true;
  }
  return false;
}

/** 1-2 s while a reply is pending, otherwise 5 s. */
export const pollInterval = (messages: ChatMessage[]) => (hasPending(messages) ? CHAT_POLL_FAST_MS : CHAT_POLL_IDLE_MS);

export const lastId = (messages: ChatMessage[]) => (messages.length ? messages[messages.length - 1].id : 0);

/**
 * Append `incoming` to `current` without duplicates. A message already held is replaced in place (its meta,
 * e.g. pending, may have changed); new ones are added in id order.
 */
export function mergeMessages(current: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  if (!incoming.length) return current;
  const byId = new Map(current.map((m) => [m.id, m]));
  for (const m of incoming) byId.set(m.id, m);
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

/** Replace `action_state` of one held message (the card's new state comes back in the confirm/cancel response). */
export function patchActionState(messages: ChatMessage[], id: number, state: ActionState): ChatMessage[] {
  if (!messages.some((m) => m.id === id && m.action_state !== state)) return messages;
  return messages.map((m) => (m.id === id ? { ...m, action_state: state } : m));
}

/**
 * The pending flag can flip on a message we already hold, so while the newest user message is pending refetch from
 * just before it. Older pending messages are ignored (same rule as hasPending), so a reply that never comes cannot
 * make every poll re-page the whole backlog.
 */
export function afterCursor(messages: ChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'user') return m.meta?.pending === true ? m.id - 1 : lastId(messages);
  }
  return lastId(messages);
}

/** The empty hint is only true once a load succeeded and found nothing. */
export const showEmptyHint = (loaded: boolean, count: number) => loaded && count === 0;

/** Enter sends; Shift+Enter is a newline; Enter while an IME composition is open is not a send. */
export const shouldSubmitOnKey = (e: { key: string; shiftKey: boolean; isComposing?: boolean }) =>
  e.key === 'Enter' && !e.shiftKey && !e.isComposing;

/**
 * Serialises polls. A poll requested while one is running is remembered and re-run when it ends, so a refresh
 * after a send is never lost (the running poll may have fetched data from before the send).
 */
export function createPollGate() {
  let running = false;
  let again = false;
  return {
    /** True: start now. False: one is running; it will be re-run. */
    request(): boolean {
      if (running) { again = true; return false; }
      running = true;
      return true;
    },
    /** Call when a poll ends. 'rerun': poll again at once; 'schedule': wait for the normal interval. */
    done(): 'rerun' | 'schedule' {
      running = false;
      if (again) { again = false; return 'rerun'; }
      return 'schedule';
    },
  };
}

/** Auto-scroll only while the reader is (nearly) at the bottom. */
export const isNearBottom = (el: { scrollHeight: number; scrollTop: number; clientHeight: number }, slack = 48) =>
  el.scrollHeight - el.scrollTop - el.clientHeight <= slack;

export type SendCheck = { ok: true } | { ok: false; reason: 'empty' | 'too_long' };
export function checkSend(text: string): SendCheck {
  if (!text.trim()) return { ok: false, reason: 'empty' };
  if (byteLength(text) > MAX_CHAT_BYTES) return { ok: false, reason: 'too_long' };
  return { ok: true };
}

/** Ids of the input requests a message shows as cards: `meta.request_id` (notifications) or `meta.request_ids` (/stuck). */
export function requestIdsOf(meta: Record<string, unknown>): number[] {
  const ids: unknown[] = [];
  if (meta.request_id !== undefined) ids.push(meta.request_id);
  if (Array.isArray(meta.request_ids)) ids.push(...meta.request_ids);
  return [...new Set(ids.filter((n): n is number => Number.isInteger(n) && (n as number) > 0))];
}

/** The chat commands a request card sends, so a button and the typed command behave identically. */
export const answerCommand = (id: number, answer: string) => `#${id} ${answer.trim()}`;
export const optionCommand = (id: number, n: number) => `#${id} ${n}`;
export const abandonCommand = (id: number) => `/abandon ${id}`;

/** Mirrors ACTION_TTL_MS in src/chat/actions.js: a pending action older than this expires on confirm. */
export const ACTION_TTL_MS = 24 * 3600 * 1000;

/** The confirmable action of a message, or null. */
export function actionOf(meta: Record<string, unknown>): ChatAction | null {
  const a = meta.action as Partial<ChatAction> | undefined;
  if (!a || typeof a !== 'object') return null;
  if (a.type !== 'run' && a.type !== 'answer' && a.type !== 'abandon') return null;
  if (typeof a.project !== 'string' || typeof a.text !== 'string') return null;
  return a as ChatAction;
}

/**
 * The state a card shows: a pending action older than 24 h, or whose request is no longer open, is shown as expired
 * (the server sets it on confirm). `requestState` is undefined while unknown.
 */
export function shownActionState(state: ActionState, action: ChatAction, at: string, nowMs: number, requestState?: string): ActionState {
  if (state !== 'pending') return state;
  if (nowMs - Date.parse(at) > ACTION_TTL_MS) return 'expired';
  if (action.type !== 'run' && requestState !== undefined && requestState !== 'open') return 'expired';
  return 'pending';
}

/** The composer text once `sent` was accepted: whatever was typed after it while the request was in flight stays. */
export function remainingAfterSend(current: string, sent: string): string {
  return current.startsWith(sent) ? current.slice(sent.length) : current;
}
