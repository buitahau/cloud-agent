import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchChatAfter } from '../api/queries';
import { errorMessage } from '../api/client';
import type { ActionState, ChatMessage } from '../api/types';
import { afterCursor, CHAT_PAGE_SIZE, createPollGate, mergeMessages, patchActionState, pollInterval } from '../lib/chat';

/**
 * The web conversation. Polls `?after=<cursor>` every 1.5 s while the last user message is pending, else every 5 s,
 * and merges by id so nothing is shown twice. `refresh()` polls now (after a send).
 */
export function useChatMessages() {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<ChatMessage[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const alive = useRef(true);
  const gate = useRef(createPollGate());

  const poll = useCallback(async () => {
    if (!gate.current.request()) return;
    clearTimeout(timer.current);
    try {
      let batch = await fetchChatAfter(afterCursor(ref.current));
      let next = mergeMessages(ref.current, batch);
      // Page through a long backlog.
      while (batch.length >= CHAT_PAGE_SIZE && alive.current) {
        batch = await fetchChatAfter(next[next.length - 1].id);
        next = mergeMessages(next, batch);
      }
      if (!alive.current) return;
      ref.current = next;
      setMessages(next);
      setError(null);
      setLoaded(true);
    } catch (e) {
      if (alive.current) setError(errorMessage(e));
    } finally {
      const next = gate.current.done();
      if (!alive.current) return;
      if (next === 'rerun') void poll();
      else timer.current = setTimeout(() => void poll(), pollInterval(ref.current));
    }
  }, []);

  /** Show a card's new state at once; the poll never refetches a message older than the cursor. */
  const setActionState = useCallback((id: number, state: ActionState) => {
    const next = patchActionState(ref.current, id, state);
    if (next === ref.current) return;
    ref.current = next;
    setMessages(next);
  }, []);

  useEffect(() => {
    alive.current = true;
    void poll();
    return () => {
      alive.current = false;
      clearTimeout(timer.current);
    };
  }, [poll]);

  return { messages, loaded, error, refresh: poll, setActionState };
}
