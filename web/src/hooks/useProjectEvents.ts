import type { QueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { API_BASE, enc } from '../api/client';
import { createChannels, invalidationKeys, type SourceLike } from '../lib/projectEvents';

// Invalidation runs once per channel event here (not once per hook instance, which would refetch every query N times:
// invalidateQueries cancels and restarts a fetch in flight). The app has one QueryClient.
let client: QueryClient | null = null;

const channels = createChannels({
  onAnyEvent: (repoId, type) => {
    for (const queryKey of invalidationKeys(type, repoId)) void client?.invalidateQueries({ queryKey });
  },
  open: (repoId) => new EventSource(`${API_BASE}/repos/${enc(repoId)}/stream`) as unknown as SourceLike,
});

/**
 * The project channel (`/admin/api/repos/:id/stream`): one EventSource per project, shared by every component that
 * calls this hook and closed when the last one unmounts. Events invalidate the project's queries (and `hello`, sent
 * on every (re)connect, refetches first). `onEvent` also receives each event type, e.g. for the chat poller.
 * Pass null to stay inert. `connected` is false until `hello` arrives and while the stream is down or refused.
 */
export function useProjectEvents(repoId: string | null, onEvent?: (type: string) => void) {
  const qc = useQueryClient();
  // Subscribing counts as using the channel (it is acquired first so the entry exists), so the state read and the
  // connection share one lifetime.
  const subscribe = useCallback((fn: () => void) => {
    if (!repoId) return () => {};
    const release = channels.acquire(repoId);
    const off = channels.onState(repoId, fn);
    return () => { off(); release(); };
  }, [repoId]);
  const connected = useSyncExternalStore(subscribe, () => (repoId ? channels.isConnected(repoId) : false));
  const handler = useRef(onEvent);
  handler.current = onEvent;

  useEffect(() => { client = qc; }, [qc]);

  useEffect(() => {
    if (!repoId || !onEvent) return;
    return channels.onEvent(repoId, (type) => handler.current?.(type));
  }, [repoId, !!onEvent]);

  return { connected };
}
