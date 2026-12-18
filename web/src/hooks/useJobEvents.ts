import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { API_BASE, enc, getJson } from '../api/client';
import { keys } from '../api/queries';
import { EVENT_TYPES, type EventsPage, type JobEvent } from '../api/types';
import { appendCapped, prependEvents } from '../lib/events';

const MAX_EVENTS = 2000; // newest events kept for the live tail
const FIRST_PAGE = 1000; // newest events fetched before the stream opens (server maximum)
const EARLIER_PAGE = 500;

const fromPage = (e: EventsPage['events'][number]) => ({ key: String(e.seq), seq: e.seq, type: e.type, data: e.data, at: e.at }) as JobEvent;

/**
 * Live job events over SSE. The server replays buffered events first, then streams until `result`.
 * - Dedupes by seq across the browser's automatic reconnects (it resends Last-Event-ID itself).
 * - Batches state updates once per animation frame so a burst of log lines is one render.
 * - Refetches the job on `status` events while live, so the page's status/timeline follow along.
 * - Closes on `result` (and refreshes the job + lists), and on error once the job is terminal — the server
 *   ends a finished job's stream after replay, which would otherwise make EventSource reconnect forever.
 *
 * Long jobs: the newest page is fetched first and the stream continues after it (`?since=`), so the whole history is not
 * replayed into the browser. The live tail is capped at MAX_EVENTS (events trimmed off it join the loaded earlier pages); `loadEarlier()` fetches the previous page (500) on demand.
 *
 * @param enabled  open the stream (pass true once the job has loaded)
 * @param terminal whether the job already finished when the page loaded
 */
export function useJobEvents(jobId: string, enabled: boolean, terminal: boolean) {
  const qc = useQueryClient();
  const [tail, setTail] = useState<JobEvent[]>([]);
  const [earlier, setEarlier] = useState<JobEvent[]>([]);
  const [before, setBefore] = useState<number | null>(null); // cursor of the next older page, null when nothing older exists
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [live, setLive] = useState(false);
  const oldestRef = useRef<number | null>(null);
  const tailRef = useRef<JobEvent[]>([]);
  const earlierRef = useRef<JobEvent[]>([]);
  const jobIdRef = useRef(jobId);
  jobIdRef.current = jobId;
  const terminalRef = useRef(terminal);
  terminalRef.current = terminal;

  useEffect(() => {
    if (!enabled) return;
    tailRef.current = [];
    earlierRef.current = [];
    setTail([]);
    setEarlier([]);
    setBefore(null);
    oldestRef.current = null;
    let cancelled = false;
    let es: EventSource | null = null;
    let lastSeq = 0;
    let gapN = 0;
    let pending: JobEvent[] = [];
    let frame = 0;
    const flush = () => {
      frame = 0;
      const batch = pending;
      pending = [];
      const next = appendCapped(tailRef.current, batch, MAX_EVENTS);
      tailRef.current = next.events;
      setTail(next.events);
      if (next.trimmed) {
        if (earlierRef.current.length) {
          // the user loaded earlier pages: the events that fell off the tail extend them, so the list stays contiguous
          earlierRef.current = earlierRef.current.concat(next.dropped);
          setEarlier(earlierRef.current);
        } else {
          // nothing loaded yet: page back from the first event still in the tail
          oldestRef.current = next.cursor;
          setBefore(next.cursor);
        }
      }
    };

    const close = () => {
      es?.close();
      setLive(false);
    };
    const start = (since: number) => {
      const source = new EventSource(`${API_BASE}/jobs/${enc(jobId)}/events${since > 0 ? `?since=${since}` : ''}`);
      es = source;
      setLive(!terminalRef.current);

      for (const type of EVENT_TYPES) {
        source.addEventListener(type, (e) => {
          const msg = e as MessageEvent<string>;
          const seq = msg.lastEventId ? Number(msg.lastEventId) : null;
          if (seq !== null && type !== 'gap') {
            if (seq <= lastSeq) return; // replayed after reconnect
            lastSeq = seq;
          }
          let data: unknown = {};
          try {
            data = JSON.parse(msg.data);
          } catch {
            /* keep {} */
          }
          const key = type === 'gap' || seq === null ? `${type}-${lastSeq}-${gapN++}` : String(seq);
          pending.push({ key, seq, type, data, at: new Date().toISOString() } as JobEvent);
          if (!frame) frame = requestAnimationFrame(flush);

          // Status changes on a live job: refetch the job so the header, timeline and facts don't go stale.
          if (type === 'status' && !terminalRef.current) {
            void qc.invalidateQueries({ queryKey: keys.job(jobId) });
          }
          if (type === 'result') {
            close();
            void qc.invalidateQueries({ queryKey: keys.job(jobId) });
            void qc.invalidateQueries({ queryKey: ['jobs'] });
            void qc.invalidateQueries({ queryKey: keys.summary });
            void qc.invalidateQueries({ queryKey: keys.repos });
          }
        });
      }
      source.onerror = () => {
        if (terminalRef.current) close();
      };
    };

    // Newest page first, then the stream from where it ended. A failing page request falls back to the full replay.
    getJson<EventsPage>(`/jobs/${enc(jobId)}/events/page?limit=${FIRST_PAGE}`)
      .then((page) => {
        if (cancelled) return;
        const first = page.events.map(fromPage);
        lastSeq = first.length ? (first[first.length - 1].seq ?? 0) : 0;
        oldestRef.current = page.next_before;
        setBefore(page.next_before);
        tailRef.current = first;
        setTail(first);
        start(lastSeq);
      })
      .catch(() => { if (!cancelled) start(0); });

    return () => {
      cancelled = true;
      es?.close();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [jobId, enabled, qc]);

  const loadEarlier = useCallback(async () => {
    const cursor = oldestRef.current;
    if (cursor === null || loadingEarlier) return;
    const requestedFor = jobId;
    setLoadingEarlier(true);
    try {
      const page = await getJson<EventsPage>(`/jobs/${enc(jobId)}/events/page?before=${cursor}&limit=${EARLIER_PAGE}`);
      // the job changed, or a trim moved the cursor, while the page was in flight: this page no longer fits
      if (jobIdRef.current !== requestedFor || oldestRef.current !== cursor) return;
      oldestRef.current = page.next_before;
      setBefore(page.next_before);
      earlierRef.current = prependEvents(earlierRef.current, page.events.map(fromPage));
      setEarlier(earlierRef.current);
    } catch {
      /* keep the button: the user can retry */
    } finally {
      setLoadingEarlier(false);
    }
  }, [jobId, loadingEarlier]);

  const events = useMemo(() => (earlier.length ? earlier.concat(tail) : tail), [earlier, tail]);
  return { events, live, hasEarlier: before !== null, loadingEarlier, loadEarlier };
}
