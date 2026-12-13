// src/chat/core.js
// Channel-agnostic chat core. Adapters (web = "stored and polled"; later Zalo) call handleInbound(); commands, the
// notifier and the orchestrator call post() to answer; subscribeOutbound() listeners get every stored
// assistant/system message. A user message is stored with meta.pending = true until a reply that `resolves` it is
// stored (same transaction).

import { projectOfConversation } from './conversations.js';

export const CAPABILITIES = Object.freeze(['chat', 'answer', 'run', 'confirm', 'confirm_deploy']);
export const MAX_TEXT_BYTES = 8 * 1024;
export const STUB_REPLY = 'the assistant is not enabled yet; see /help';

/** Thrown for a rejected inbound message; `status` is the HTTP status. */
export class ChatError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'ChatError';
    this.status = status;
  }
}

/**
 * The web channel is behind the admin Basic auth, so it has every capability; nothing else is allowed yet.
 * @param {string} channel @param {string} _author @param {string} capability
 */
export function defaultAuthorize(channel, _author, capability) {
  return channel === 'web' && CAPABILITIES.includes(capability);
}

/**
 * @typedef {Object} InboundContext
 * @property {import('../chatStore.js').ChatMessage} message   the stored user message
 * @property {string} conversationId
 * @property {string|null} project    repo id when the conversation is `project:<id>`, else null
 * @property {string} channel
 * @property {string} author
 * @property {string} text
 * @property {(capability: string) => boolean} authorize    this channel and author may use the capability
 * @property {(reply: OutboundMessage) => number} reply    store the reply to this message (clears its pending flag)
 *
 * @typedef {Object} OutboundMessage
 * @property {string} text
 * @property {'assistant'|'system'} [role]    default 'assistant'
 * @property {string|null} [author]
 * @property {string[]} [options]
 * @property {object} [action]
 * @property {number} [request_id]
 * @property {object} [meta]
 * @property {string|null} [actionState]
 *
 * A handler is `(ctx: InboundContext) => boolean | Promise<boolean>`: truthy = it took the message (it replies now
 * or later; until it does the message stays pending), falsy = try the next handler unless it already replied.
 */

/**
 * @param {Object} opts
 * @param {import('../chatStore.js').ChatStore} opts.chatStore
 * @param {typeof defaultAuthorize} [opts.authorize]
 * @param {Array<(ctx: InboundContext) => boolean | Promise<boolean>>} [opts.handlers]
 * @param {{ error: Function }} [opts.logger]
 */
export function createChatCore({ chatStore, authorize = defaultAuthorize, handlers = [], logger = console }) {
  const chain = [...handlers];
  /** @type {Array<(conversationId: string, message: import('../chatStore.js').ChatMessage) => void>} */
  const listeners = [];

  function notify(conversationId, message) {
    for (const fn of listeners) {
      try {
        fn(conversationId, message);
      } catch (err) {
        logger.error(`[chat] outbound listener failed: ${err.message}`);
      }
    }
  }

  /**
   * Store an assistant/system message and pass it to the outbound listeners.
   * @param {string} conversationId
   * @param {OutboundMessage} msg
   * @param {{ resolves?: number }} [opts]  user message id this answers (its pending flag is cleared atomically)
   * @returns {number} id
   */
  function post(conversationId, msg, { resolves } = {}) {
    const role = msg.role ?? 'assistant';
    if (role !== 'assistant' && role !== 'system') throw new TypeError('post() stores assistant or system messages only');
    const meta = { ...(msg.meta ?? {}) };
    if (msg.options) meta.options = msg.options;
    if (msg.action) meta.action = msg.action;
    if (msg.request_id != null) meta.request_id = msg.request_id;
    const id = chatStore.append({
      conversationId, role, author: msg.author ?? null, text: msg.text, meta, actionState: msg.actionState ?? null, resolves,
    });
    notify(conversationId, /** @type {any} */ (chatStore.get(id)));
    return id;
  }

  async function dispatch(ctx, hasReplied) {
    try {
      for (const handler of chain) {
        if (await handler(ctx) || hasReplied()) return; // a reply ends the chain even if the handler returned falsy
      }
      if (!hasReplied()) ctx.reply({ role: 'system', text: STUB_REPLY, author: 'system' });
    } catch (err) {
      logger.error(`[chat] handler failed: ${err.message}`);
      if (hasReplied()) return;
      try {
        ctx.reply({ role: 'system', text: 'internal error while handling your message', author: 'system' });
      } catch (e2) {
        logger.error(`[chat] could not store the error reply: ${e2.message}`);
      }
    }
  }

  return {
    post,

    /** Add a handler (tried in order of registration, before the "not available yet" fallback). */
    addHandler(fn) { chain.push(fn); },

    /** @param {(conversationId: string, message: import('../chatStore.js').ChatMessage) => void} fn @returns {() => void} unsubscribe */
    subscribeOutbound(fn) {
      listeners.push(fn);
      return () => {
        const i = listeners.indexOf(fn);
        if (i >= 0) listeners.splice(i, 1);
      };
    },

    /**
     * @param {{ conversationId: string, channel: string, author: string, text: unknown }} input
     * @returns {Promise<{ id: number, done: Promise<void> }>} id of the stored user message; `done` settles when the
     *          handlers finished (an async handler may still reply later and is not awaited by the route)
     * @throws {ChatError} 400 empty/oversized text, 403 not authorized
     */
    async handleInbound({ conversationId, channel, author, text }) {
      if (typeof text !== 'string' || text.trim() === '') throw new ChatError(400, 'text must be a non-empty string');
      if (Buffer.byteLength(text) > MAX_TEXT_BYTES) throw new ChatError(400, `text exceeds ${MAX_TEXT_BYTES} bytes`);
      if (!authorize(channel, author, 'chat')) throw new ChatError(403, 'not allowed to chat');
      const clean = text.trim();
      const id = chatStore.append({ conversationId, role: 'user', author, text: clean, meta: { pending: true } });
      const message = /** @type {import('../chatStore.js').ChatMessage} */ (chatStore.get(id));
      let replied = false;
      const ctx = {
        message, conversationId, project: projectOfConversation(conversationId), channel, author, text: clean,
        authorize: (capability) => authorize(channel, author, capability),
        reply: (msg) => {
          const rid = post(conversationId, msg, { resolves: id });
          replied = true;
          return rid;
        },
      };
      return { id, done: dispatch(ctx, () => replied) };
    },

    authorize,
  };
}

/** @typedef {ReturnType<typeof createChatCore>} ChatCore */
