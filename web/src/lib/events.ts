import type { EventDataMap, JobEvent, Progress } from '../api/types';

type Ev<K extends keyof EventDataMap> = Extract<JobEvent, { type: K }>;

/** Display items built from the raw SSE events. */
export type StreamItem =
  | { kind: 'text'; key: string; seq: number | null; ev: Ev<'assistant_text'> }
  | { kind: 'thinking'; key: string; seq: number | null; ev: Ev<'thinking'> }
  | { kind: 'tool'; key: string; seq: number | null; use: Ev<'tool_use'> | null; result: Ev<'tool_result'> | null }
  | { kind: 'logs'; key: string; seq: number | null; lines: Ev<'log'>[] }
  | { kind: 'status'; key: string; seq: number | null; ev: Ev<'status'> }
  | { kind: 'init'; key: string; seq: number | null; ev: Ev<'init'> }
  | { kind: 'gap'; key: string; seq: number | null; ev: Ev<'gap'> }
  | { kind: 'result'; key: string; seq: number | null; ev: Ev<'result'> }
  | { kind: 'user'; key: string; seq: number | null; ev: Ev<'user_message'> }
  | { kind: 'warning'; key: string; seq: number | null; ev: Ev<'warning'> }
  | { kind: 'compact'; key: string; seq: number | null; ev: Ev<'compact'> };

export type Category = 'messages' | 'thinking' | 'tools' | 'logs' | 'system';
export const CATEGORIES: { key: Category; label: string }[] = [
  { key: 'messages', label: 'Messages' },
  { key: 'tools', label: 'Tools' },
  { key: 'thinking', label: 'Thinking' },
  { key: 'logs', label: 'Logs' },
  { key: 'system', label: 'System' },
];

export function categoryOf(it: StreamItem): Category {
  switch (it.kind) {
    case 'text': case 'user': return 'messages';
    case 'thinking': return 'thinking';
    case 'tool': return 'tools';
    case 'logs': return 'logs';
    default: return 'system';
  }
}

/**
 * Group events for display: each tool_use is merged with its tool_result (matched by tool_use_id, so results
 * that arrive out of order still land on the right call), and consecutive log lines collapse into one item.
 * A tool_result whose tool_use was dropped from the buffer becomes a tool item without `use`.
 */
export function groupEvents(events: JobEvent[]): StreamItem[] {
  const out: StreamItem[] = [];
  const toolIdx = new Map<string, number>();
  for (const e of events) {
    switch (e.type) {
      case 'tool_use': {
        out.push({ kind: 'tool', key: e.key, seq: e.seq, use: e, result: null });
        if (e.data.id) toolIdx.set(e.data.id, out.length - 1);
        break;
      }
      case 'tool_result': {
        const i = e.data.tool_use_id ? toolIdx.get(e.data.tool_use_id) : undefined;
        const item = i === undefined ? undefined : out[i];
        if (item && item.kind === 'tool' && !item.result) {
          out[i!] = { ...item, result: e };
        } else {
          out.push({ kind: 'tool', key: e.key, seq: e.seq, use: null, result: e });
        }
        break;
      }
      case 'log': {
        const last = out[out.length - 1];
        if (last && last.kind === 'logs') out[out.length - 1] = { ...last, lines: [...last.lines, e] };
        else out.push({ kind: 'logs', key: e.key, seq: e.seq, lines: [e] });
        break;
      }
      case 'assistant_text': out.push({ kind: 'text', key: e.key, seq: e.seq, ev: e }); break;
      case 'thinking': out.push({ kind: 'thinking', key: e.key, seq: e.seq, ev: e }); break;
      case 'status': out.push({ kind: 'status', key: e.key, seq: e.seq, ev: e }); break;
      case 'init': out.push({ kind: 'init', key: e.key, seq: e.seq, ev: e }); break;
      case 'gap': out.push({ kind: 'gap', key: e.key, seq: e.seq, ev: e }); break;
      case 'result': out.push({ kind: 'result', key: e.key, seq: e.seq, ev: e }); break;
      case 'user_message': out.push({ kind: 'user', key: e.key, seq: e.seq, ev: e }); break;
      case 'warning': out.push({ kind: 'warning', key: e.key, seq: e.seq, ev: e }); break;
      case 'compact': out.push({ kind: 'compact', key: e.key, seq: e.seq, ev: e }); break;
      // 'progress' is not listed: it feeds the progress line (task 013)
    }
  }
  return out;
}

/** Lower-cased searchable text of an item (for the stream's search box). */
export function itemText(it: StreamItem): string {
  let s: string;
  switch (it.kind) {
    case 'text': s = it.ev.data.text ?? ''; break;
    case 'thinking': s = it.ev.data.text ?? ''; break;
    case 'tool': {
      let input = '';
      try { input = JSON.stringify(it.use?.data.input ?? ''); } catch { /* ignore */ }
      s = `${it.use?.data.name ?? ''} ${input} ${it.result?.data.text ?? ''}`;
      break;
    }
    case 'logs': s = it.lines.map((l) => l.data.line).join('\n'); break;
    case 'status': s = `${it.ev.data.from ?? ''} ${it.ev.data.status}`; break;
    case 'init': s = `${it.ev.data.model ?? ''} ${(it.ev.data.tools ?? []).join(' ')}`; break;
    case 'gap': s = 'gap dropped'; break;
    case 'user': s = `${it.ev.data.actor ?? ''} ${it.ev.data.text ?? ''}`; break;
    case 'warning': s = it.ev.data.message ?? ''; break;
    case 'compact': s = 'context compacted'; break;
    case 'result': s = `${it.ev.data.status} ${it.ev.data.error ?? ''} ${it.ev.data.result ?? ''}`; break;
  }
  return s.toLowerCase();
}

/** The newest `progress` snapshot in the events, with the time it was taken (ISO), or null. */
export function latestProgress(events: JobEvent[]): { data: Progress; at: string | null } | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.type === 'progress') return { data: e.data, at: e.at ?? null };
  }
  return null;
}

/**
 * Put an older page of events in front of the events already shown (task 012). Events whose seq is already present are
 * dropped, the rest keep their (ascending) order; events without a seq (gap) never collide.
 */
export function prependEvents(current: JobEvent[], page: JobEvent[]): JobEvent[] {
  if (page.length === 0) return current;
  const have = new Set<number>();
  for (const e of current) if (e.seq !== null) have.add(e.seq);
  const seen = new Set<number>();
  const older: JobEvent[] = [];
  for (const e of page) {
    if (e.seq !== null) {
      if (have.has(e.seq) || seen.has(e.seq)) continue;
      seen.add(e.seq);
    }
    older.push(e);
  }
  older.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  return older.length ? older.concat(current) : current;
}

/**
 * Append live events to the tail, keeping the newest `max`. `dropped` are the events that fell off the front (oldest first):
 * they are contiguous with the tail, so a caller that holds earlier pages appends them to those to keep the list gap-free.
 * `cursor` is the seq of the first event kept (null when that is the job's first event, i.e. nothing older exists),
 * the paging cursor for a caller that holds no earlier pages. `trimmed` is false when nothing was dropped.
 */
export function appendCapped(
  tail: JobEvent[],
  batch: JobEvent[],
  max: number,
): { events: JobEvent[]; dropped: JobEvent[]; trimmed: boolean; cursor: number | null } {
  const next = tail.concat(batch);
  if (next.length <= max) return { events: next, dropped: [], trimmed: false, cursor: null };
  const kept = next.slice(next.length - max);
  const first = kept.find((e) => e.seq !== null)?.seq ?? null;
  return { events: kept, dropped: next.slice(0, next.length - max), trimmed: true, cursor: first !== null && first > 1 ? first : null };
}
