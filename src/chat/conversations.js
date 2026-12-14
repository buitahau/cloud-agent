// src/chat/conversations.js
// Conversation ids: `web` (the global chat) or `project:<repo id>` (one chat per project).

import { isValidRepoId } from '../lib/validate.js';

export const PROJECT_PREFIX = 'project:';

/**
 * @param {unknown} value
 * @returns {{ kind: 'web' } | { kind: 'project', repoId: string } | null}  null when the value is not a conversation id
 */
export function parseConversation(value) {
  if (value === 'web') return { kind: 'web' };
  if (typeof value !== 'string' || !value.startsWith(PROJECT_PREFIX)) return null;
  const repoId = value.slice(PROJECT_PREFIX.length);
  return isValidRepoId(repoId) ? { kind: 'project', repoId } : null;
}

/** The repo id of a `project:<id>` conversation, null for anything else. */
export const projectOfConversation = (conversationId) => {
  const c = parseConversation(conversationId);
  return c?.kind === 'project' ? c.repoId : null;
};
