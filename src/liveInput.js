// src/liveInput.js
// Messages a person sent to a running job (task 018). They wait here, in memory, between the moment the job accepted
// them and the moment the worker hands them to the resume run as its prompt. The durable copy is the job's
// `pending_message` (written by the worker next to every add), so a kill in between never drops a 202.

/**
 * @typedef {Object} PendingMessage
 * @property {string} actor      sender of the first message (the prompt's "Message from <actor>" header)
 * @property {string[]} texts    the messages, in arrival order (this is what `job.pending_message` stores)
 * @property {Array<{ actor: string, text: string }>} items   who sent each text (memory only, for the `user_message` events)
 */

/**
 * Append one message to a buffer in place. A later message from another sender gets its own "Message from <actor>" header.
 * @param {PendingMessage} buffer
 */
export function appendMessage(buffer, actor, text) {
  buffer.texts.push(actor === buffer.actor ? text : `Message from ${actor}:\n${text}`);
  buffer.items.push({ actor, text });
  return buffer;
}

/** The part of a buffer that is stored on the job. */
export const storedPending = (buffer) => ({ actor: buffer.actor, texts: [...buffer.texts] });

export function createLiveInput() {
  /** @type {Map<string, PendingMessage>} */
  const pending = new Map();
  return {
    /** Append one message to the job's buffer. @returns {PendingMessage} the buffer */
    add(id, actor, text) {
      let buf = pending.get(id);
      if (!buf) pending.set(id, (buf = { actor, texts: [], items: [] }));
      return appendMessage(buf, actor, text);
    },
    /** @returns {PendingMessage|null} the buffer, which is emptied */
    take(id) {
      const cur = pending.get(id) ?? null;
      pending.delete(id);
      return cur;
    },
    clear(id) { pending.delete(id); },
  };
}
