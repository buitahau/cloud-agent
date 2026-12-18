// Pure core of the project channel (task 015). No imports: test/webProjectChannel.test.js loads this file in Node.

/** While the stream is down (or refused) views poll this slowly; a closed stream is retried at the same pace. */
export const FALLBACK_POLL_MS = 30_000;

/** Events the stream carries that the dashboard reacts to. `hello` is sent on every (re)connect. */
export const CHANNEL_EVENT_TYPES = ['hello', 'job.status', 'job.finished', 'request.opened', 'request.closed', 'message.delivered', 'chat.message'] as const;

/** Query keys (prefixes) to refetch for one event of a project. Mirrors `keys` in api/queries.ts. */
export function invalidationKeys(type: string, repoId: string): (readonly unknown[])[] {
  switch (type) {
    case 'hello': // (re)connect: refetch first, anything may have changed while we were away
    case 'job.status':
    case 'job.finished':
    case 'request.opened':
    case 'request.closed':
      return [['repo', repoId], ['jobs'], ['requests']];
    default:
      return []; // chat.message goes to the chat poller instead
  }
}

/** `refetchInterval` of a query that follows a channel: off while connected, 30 s while not. `live` undefined = no channel (normal polling). */
export function liveInterval(live: boolean | undefined, normalMs: number): number | false {
  if (live === undefined) return normalMs;
  return live ? false : FALLBACK_POLL_MS;
}

export type SourceLike = {
  readyState: number;
  onopen: ((e: unknown) => void) | null;
  onerror: ((e: unknown) => void) | null;
  addEventListener: (type: string, fn: (e: { data?: string }) => void) => void;
  close: () => void;
};

export const SOURCE_CLOSED = 2;

export type ChannelsOptions = {
  open: (repoId: string) => SourceLike;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
  /** Called once per channel event of a project, before the per-subscriber listeners (not once per subscriber). */
  onAnyEvent?: (repoId: string, type: string) => void;
};

type Entry = {
  refs: number;
  connected: boolean;
  source: SourceLike | null;
  retry: unknown;
  events: Set<(type: string) => void>;
  states: Set<() => void>;
};

/**
 * One EventSource per project id, shared by every component that acquired it and closed when the last one releases.
 * `connected` turns true on `hello` and false on any error. EventSource retries by itself while CONNECTING; when the
 * browser gave up (readyState CLOSED, e.g. a 429 or 404 answer) a new source is opened every FALLBACK_POLL_MS.
 */
export function createChannels(o: ChannelsOptions) {
  const schedule = o.schedule ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const cancel = o.cancel ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const entries = new Map<string, Entry>();

  const setConnected = (e: Entry, v: boolean) => {
    if (e.connected === v) return;
    e.connected = v;
    for (const fn of [...e.states]) fn();
  };

  function connect(repoId: string, e: Entry) {
    const source = o.open(repoId);
    e.source = source;
    for (const type of CHANNEL_EVENT_TYPES) {
      source.addEventListener(type, () => {
        if (e.source !== source) return;
        if (type === 'hello') setConnected(e, true);
        o.onAnyEvent?.(repoId, type);
        for (const fn of [...e.events]) fn(type);
      });
    }
    source.onerror = () => {
      if (e.source !== source) return;
      setConnected(e, false);
      if (source.readyState === SOURCE_CLOSED) {
        source.close();
        e.source = null;
        e.retry = schedule(() => { e.retry = null; if (entries.get(repoId) === e) connect(repoId, e); }, FALLBACK_POLL_MS);
      }
    };
  }

  return {
    /** Count one user of the project's channel (opens it on the first). Returns the release function. */
    acquire(repoId: string): () => void {
      let e = entries.get(repoId);
      if (!e) {
        e = { refs: 0, connected: false, source: null, retry: null, events: new Set(), states: new Set() };
        entries.set(repoId, e);
        connect(repoId, e);
      }
      e.refs++;
      const entry = e;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (--entry.refs > 0) return;
        entry.source?.close();
        entry.source = null;
        if (entry.retry) cancel(entry.retry);
        entries.delete(repoId);
      };
    },
    isConnected: (repoId: string) => entries.get(repoId)?.connected ?? false,
    /** Every channel event of the project, by type (`hello` included). */
    onEvent(repoId: string, fn: (type: string) => void): () => void {
      const e = entries.get(repoId);
      e?.events.add(fn);
      return () => { e?.events.delete(fn); };
    },
    /** `connected` changed. */
    onState(repoId: string, fn: () => void): () => void {
      const e = entries.get(repoId);
      e?.states.add(fn);
      return () => { e?.states.delete(fn); };
    },
    openCount: () => entries.size,
  };
}
