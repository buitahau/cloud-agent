import type { EventDataMap, EventType, Progress } from '../api/types';

/** Relative time: "12s ago", "5m ago", "3h ago", "4d ago", then a short date. */
export function ago(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '—';
  const s = Math.round((now - Date.parse(iso)) / 1000);
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 14) return `${Math.floor(s / 86400)}d ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

/** Absolute timestamp for tooltips: "Nov 25, 2026, 15:42:51". */
export function stamp(iso: string | null | undefined): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleString(undefined, {
    month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
}

/** Wall-clock time only: "15:42:51". */
export const clock = (iso: string | number) =>
  new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

export function dur(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return '—';
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${Math.floor(s % 60)}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export const money = (v: number | null | undefined) => {
  if (v === null || v === undefined) return '—';
  const n = Number(v);
  return n !== 0 && Math.abs(n) < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`;
};

export const upt = (s: number) =>
  s < 60 ? `${Math.round(s)}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400
    ? `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
    : `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;

/** Job ids look like "job_<32 hex>": show the first 8 hex chars (git-style). Full id stays in tooltips/copy. */
export const shortId = (id: string) => id.replace(/^job_/, '').slice(0, 8);

export const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

export const label = (s: string) => s.replaceAll('_', ' ');

export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Token count with units: 950, 12.3K, 1.2M. */
export function tokenCount(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0';
  if (n < 1000) return String(Math.round(n));
  if (n < 999_950) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}K`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
}

/** "12s" below a minute (no decimals, unlike dur), else "2h 14m". */
const wholeSeconds = (ms: number) => {
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${s}s` : dur(s * 1000);
};

/**
 * The job page's progress line: "Running 2h 14m · 312 turns · 1.2M tokens · last tool: Bash · silent 12s".
 * `sinceMs` is the time passed since the snapshot was taken (the page's 1 s clock), added to elapsed and silent.
 */
export function progressLine(p: Pick<Progress, 'elapsed_ms' | 'turns' | 'input_tokens' | 'output_tokens' | 'last_tool' | 'silent_ms'>, sinceMs = 0): string {
  const since = Math.max(0, sinceMs);
  const parts = [
    `Running ${wholeSeconds(p.elapsed_ms + since)}`,
    plural(p.turns, 'turn'),
    `${tokenCount(p.input_tokens + p.output_tokens)} tokens`,
  ];
  if (p.last_tool) parts.push(`last tool: ${p.last_tool}`);
  parts.push(`silent ${wholeSeconds(p.silent_ms + since)}`);
  return parts.join(' · ');
}

/**
 * The progress line text for the page clock `now`. `takenAt` is when the live snapshot arrived (ms, null when none);
 * without it the age is derived from the run start. With no snapshot at all, only the elapsed run time is shown.
 */
export function progressText(
  snap: Parameters<typeof progressLine>[0] | null,
  takenAt: number | null,
  runningAt: string | undefined,
  now: number,
): string {
  const started = runningAt ? Date.parse(runningAt) : NaN;
  if (!snap) return `Running ${dur(Number.isNaN(started) ? null : Math.max(0, now - started))}`;
  const age = takenAt !== null ? now - takenAt : Number.isNaN(started) ? 0 : Math.max(0, now - started - snap.elapsed_ms);
  return progressLine(snap, age);
}

/** One-line text for an SSE event. */
export function describe<K extends EventType>(type: K, data: EventDataMap[K]): string {
  const d = data as Record<string, any>;
  switch (type) {
    case 'status': return `${d.from ?? ''} → ${d.status}`;
    case 'init': return `model ${d.model ?? '?'} · ${Array.isArray(d.tools) ? d.tools.length : 0} tools`;
    case 'assistant_text': return d.text ?? '';
    case 'thinking': return d.redacted ? '(redacted)' : (d.text ?? '');
    case 'tool_use': return `${d.name ?? '?'} ${truncate(JSON.stringify(d.input ?? {}), 600)}`;
    case 'tool_result': return `${d.is_error ? '[error] ' : ''}${truncate(d.text ?? '', 1200)}`;
    case 'log': return d.line ?? '';
    case 'gap': return `${d.dropped} earlier events were dropped from the buffer`;
    case 'result': return `${d.status}${d.error ? `: ${d.error}` : ''}`;
    default: return truncate(JSON.stringify(d), 600);
  }
}

/** Short, human summary of a tool call's input: the most telling field (path, command, pattern, url…). */
export function toolSummary(input: unknown): string {
  if (input === null || input === undefined) return '';
  if (typeof input !== 'object') return truncate(String(input), 200);
  const o = input as Record<string, unknown>;
  for (const k of ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'description', 'prompt', 'notebook_path']) {
    if (typeof o[k] === 'string' && o[k]) return truncate((o[k] as string).split('\n')[0], 200);
  }
  const firstStr = Object.values(o).find((v) => typeof v === 'string' && v);
  if (typeof firstStr === 'string') return truncate(firstStr.split('\n')[0], 200);
  return truncate(JSON.stringify(o), 200);
}

/** Pretty JSON for display; compact on one line when short. */
export function prettyJson(v: unknown): string {
  let compact: string;
  try {
    compact = JSON.stringify(v ?? {});
  } catch {
    return String(v);
  }
  return compact.length <= 100 ? compact : JSON.stringify(v, null, 2);
}

const scalar = (v: unknown) => (v === null || v === undefined ? '—' : typeof v === 'string' ? v : JSON.stringify(v));
/** Audit details as text lines: "url: a → b", "token: set …a1b2", "workspace: wiped". */
export function auditLines(details: Record<string, unknown>): string[] {
  return Object.entries(details ?? {}).map(([k, v]) => {
    if (v && typeof v === 'object' && !Array.isArray(v) && 'from' in v && 'to' in v) {
      const o = v as { from: unknown; to: unknown };
      return `${k}: ${scalar(o.from)} → ${scalar(o.to)}`;
    }
    return `${k}: ${scalar(v)}`;
  });
}
