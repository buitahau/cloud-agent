import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchChatAfter } from '../api/queries';
import { errorMessage } from '../api/client';
import type { ActionState, ChatMessage } from '../api/types';
import { createChatPoller, WEB_CONVERSATION } from '../lib/chat';

/**
 * One conversation (default `web`; a project drawer passes `project:<id>`). Polls only while `enabled`. Polls `?after=<cursor>` every 1.5 s while the last user message is pending, else every 5 s,
 * and merges by id so nothing is shown twice. `refresh()` polls now (after a send). The polling logic lives in
 * `createChatPoller`; each effect run owns one poller and stops it on cleanup.
 */
export function useChatMessages(conversation: string = WEB_CONVERSATION, enabled = true) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const poller = useRef<ReturnType<typeof createChatPoller> | null>(null);

  const refresh = useCallback(() => poller.current?.poll() ?? Promise.resolve(), []);
  const setActionState = useCallback((id: number, state: ActionState) => poller.current?.patchActionState(id, state), []);

  useEffect(() => {
    // A new conversation starts from scratch: no cursor, no messages, a fresh poller.
    setMessages([]);
    setLoaded(false);
    setError(null);
    if (!enabled) return;
    const p = createChatPoller({
      conversation,
      fetchAfter: fetchChatAfter,
      onUpdate: setMessages,
      onSuccess: () => { setError(null); setLoaded(true); },
      onError: (e) => setError(errorMessage(e)),
    });
    poller.current = p;
    void p.start();
    return () => {
      p.stop();
      if (poller.current === p) poller.current = null;
    };
  }, [conversation, enabled]);

  return { messages, loaded, error, refresh, setActionState };
}
