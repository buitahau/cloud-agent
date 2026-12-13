// src/chat/conversations.js
// Conversation ids: `web` (the global chat) or `project:<repo id>` (one chat per project).

import { isValidRepoId } from '../lib/validate.js';

export const PROJECT_PREFIX = 'project:';
/** Shown for plain text in a project conversation until the answer-or-run routing exists (orchestrator-chat 012). */
export const PROJECT_PLAIN_TEXT_REPLY = 'plain text is not supported here yet; use /run <prompt> or #N <answer>';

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

/** Chat handler: plain text in a project conversation gets the interim hint and never reaches the orchestrator. */
export function createProjectPlainTextHandler() {
  return (ctx) => {
    if (!ctx.project) return false;
    ctx.reply({ role: 'system', author: 'system', text: PROJECT_PLAIN_TEXT_REPLY });
    return true;
  };
}
