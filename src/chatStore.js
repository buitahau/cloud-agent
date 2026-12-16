// src/chatStore.js
// Chat messages (table chat_messages, src/db/migrations.js). A thin synchronous store: the channel-agnostic core
// (src/chat/core.js) decides what to store. `meta` is small JSON (never secrets); `meta.pending` marks a user
// message whose reply has not been stored yet.

import { tx } from './db.js';

export const MAX_LIST_LIMIT = 200;
export const DEFAULT_KEEP = 5000;
export const ACTION_STATES = Object.freeze(['pending', 'confirmed', 'cancelled', 'expired', 'failed']);
const DAY_MS = 24 * 3600 * 1000;

/**
 * @typedef {Object} ChatMessage
 * @property {number} id
 * @property {string} conversation_id
 * @property {string} at
 * @property {'user'|'assistant'|'system'} role
 * @property {string|null} author
 * @property {string} text
 * @property {Record<string, any>} meta
 * @property {'pending'|'confirmed'|'cancelled'|'expired'|'failed'|null} action_state
 */

/** @returns {ChatMessage} */
function toMessage(row) {
  let meta = {};
  try {
    const parsed = JSON.parse(row.meta);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) meta = parsed;
  } catch { /* keep {} */ }
  return { ...row, id: Number(row.id), meta };
}

/**
 * Create the store. Call AFTER migrate(db).
 * @param {Object} opts
 * @param {import('node:sqlite').DatabaseSync} opts.db
 * @param {() => string} [opts.now]
 * @param {((m: { conversationId: string, id: number }) => void)|null} [opts.onAppend]  called after each stored message (task 014 project events); errors are swallowed
 */
export function createChatStore({ db, now = () => new Date().toISOString(), onAppend = null }) {
  const q = {
    insert: db.prepare('INSERT INTO chat_messages (conversation_id,at,role,author,text,meta,action_state) VALUES (?,?,?,?,?,?,?)'),
    get: db.prepare('SELECT * FROM chat_messages WHERE id = ?'),
    list: db.prepare('SELECT * FROM chat_messages WHERE conversation_id = ? AND id > ? ORDER BY id ASC LIMIT ?'),
    setState: db.prepare('UPDATE chat_messages SET action_state = ? WHERE id = ? AND action_state = ?'),
    setMeta: db.prepare('UPDATE chat_messages SET meta = ? WHERE id = ?'),
    prune: db.prepare(
      `DELETE FROM chat_messages WHERE conversation_id = ? AND id <= COALESCE(
         (SELECT id FROM chat_messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?), 0)`,
    ),
    deleteConv: db.prepare('DELETE FROM chat_messages WHERE conversation_id = ?'),
    conversations: db.prepare('SELECT DISTINCT conversation_id FROM chat_messages'),
    recent: db.prepare('SELECT * FROM (SELECT * FROM chat_messages WHERE conversation_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC'),
    recentUpTo: db.prepare('SELECT * FROM (SELECT * FROM chat_messages WHERE conversation_id = ? AND id <= ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC'),
    pending: db.prepare("SELECT * FROM chat_messages WHERE role = 'user' AND json_extract(meta, '$.pending') = 1 ORDER BY id ASC"),
  };

  /** @param {number} id @returns {ChatMessage|null} */
  function get(id) {
    const row = q.get.get(id);
    return row ? toMessage(row) : null;
  }

  /** Merge `patch` into a message's meta. Callers needing atomicity with other writes wrap it in tx(). */
  function mergeMeta(id, patch) {
    const m = get(id);
    if (!m) return false;
    q.setMeta.run(JSON.stringify({ ...m.meta, ...patch }), id);
    return true;
  }

  /**
   * Keep the newest `keep` messages of the conversation.
   * @returns {number} rows deleted
   */
  function prune(conversationId, keep = DEFAULT_KEEP) {
    return Number(q.prune.run(conversationId, conversationId, Math.max(0, keep)).changes);
  }

  return {
    get,
    mergeMeta,

    /**
     * Store a message and return its id. With `resolves` (id of a user message) the insert and clearing that
     * message's `meta.pending` happen in one transaction. NOTE: that opens its own tx(), which cannot be nested,
     * so do not call append/post with `resolves` from inside another tx().
     * @param {{ conversationId: string, role: 'user'|'assistant'|'system', author?: string|null, text: string,
     *           meta?: object, actionState?: string|null, resolves?: number }} msg
     * @returns {number}
     */
    append(msg) {
      const insert = () => {
        const r = q.insert.run(
          msg.conversationId, now(), msg.role, msg.author ?? null, msg.text,
          JSON.stringify(msg.meta ?? {}), msg.actionState ?? null,
        );
        return Number(r.lastInsertRowid);
      };
      const id = msg.resolves == null ? insert() : tx(db, () => {
        const newId = insert();
        mergeMeta(msg.resolves, { pending: false });
        return newId;
      });
      if (onAppend) {
        try { onAppend({ conversationId: msg.conversationId, id }); } catch { /* an event hook never breaks an insert */ }
      }
      return id;
    },

    /**
     * Messages of a conversation with id > afterId, in id order.
     * @returns {ChatMessage[]}
     */
    listAfter(conversationId, afterId = 0, limit = 100) {
      const n = Math.min(Math.max(1, Math.trunc(limit) || 1), MAX_LIST_LIMIT);
      return q.list.all(conversationId, afterId, n).map(toMessage);
    },

    /** The newest `limit` messages of a conversation, oldest first. @returns {ChatMessage[]} */
    recent(conversationId, limit = 12) {
      return q.recent.all(conversationId, Math.min(Math.max(1, Math.trunc(limit) || 1), MAX_LIST_LIMIT)).map(toMessage);
    },

    /** The newest `limit` messages up to and including message `upToId`, oldest first. @returns {ChatMessage[]} */
    recentUpTo(conversationId, upToId, limit = 12) {
      return q.recentUpTo.all(conversationId, upToId, Math.min(Math.max(1, Math.trunc(limit) || 1), MAX_LIST_LIMIT)).map(toMessage);
    },

    /** User messages (any conversation) still waiting for a reply. @returns {ChatMessage[]} */
    listPending() {
      return q.pending.all().map(toMessage);
    },

    /**
     * Optimistic action_state change.
     * @returns {boolean} true when exactly one row changed
     */
    setActionState(id, from, to) {
      return Number(q.setState.run(to, id, from).changes) === 1;
    },

    /**
     * Keep the newest `keep` messages of the conversation.
     * @returns {number} rows deleted
     */
    prune,

    /** Delete every message of a conversation. @returns {number} rows deleted */
    deleteConversation(conversationId) {
      return Number(q.deleteConv.run(conversationId).changes);
    },

    /** prune() for every conversation. @returns {number} rows deleted */
    pruneAll(keep = DEFAULT_KEEP) {
      let total = 0;
      for (const { conversation_id: c } of q.conversations.all()) total += prune(c, keep);
      return total;
    },
  };
}

/** @typedef {ReturnType<typeof createChatStore>} ChatStore */

/**
 * Prune now and then every 24 h (AC5). The timer is unref'd.
 * @param {{ chatStore: ChatStore, keep?: number, intervalMs?: number, logger?: { info: Function, error: Function },
 *           setIntervalFn?: typeof setInterval, clearIntervalFn?: typeof clearInterval }} opts
 * @returns {() => void} stop
 */
export function startChatPruning({ chatStore, keep = DEFAULT_KEEP, intervalMs = DAY_MS, logger = console, setIntervalFn = setInterval, clearIntervalFn = clearInterval }) {
  const run = () => {
    try {
      const n = chatStore.pruneAll(keep);
      if (n > 0) logger.info(`[chat] pruned ${n} old message(s)`);
    } catch (err) {
      logger.error(`[chat] prune failed: ${err.message}`);
    }
  };
  run();
  const timer = setIntervalFn(run, intervalMs);
  timer?.unref?.();
  return () => clearIntervalFn(timer);
}
