import { Link } from 'react-router';
import { Alert } from 'antd';
import type { ChainEntry } from '../api/types';
import { chainTotals, newestRun, reasonLabel, runMs } from '../lib/chain';
import { clock, dur, shortId } from '../lib/format';
import { StatusTag } from './StatusTag';
import { Panel, useNow } from './ui';

const enc = encodeURIComponent;

/** "This run continued as run n: open it" banner (task 016, AC3). */
export function ContinuedBanner({ next }: { next: { id: string; runIndex: number; live: boolean } }) {
  return (
    <Alert
      type="info"
      showIcon
      style={{ marginBottom: 16 }}
      data-testid="continued-banner"
      title={
        <>
          This run continued as run {next.runIndex}: <Link to={`/jobs/${enc(next.id)}`} data-testid="continued-link">open it</Link>
          {next.live && <strong data-testid="continued-live"> (running now)</strong>}
        </>
      }
    />
  );
}

/** One row per run of the chain, with totals (task 016, AC1 and AC2). Rendered only for chains of more than one run. */
export function ChainPanel({ chain, currentId, truncated }: { chain: ChainEntry[]; currentId: string; truncated: boolean }) {
  const now = useNow();
  const totals = chainTotals(chain, now);
  const newest = newestRun(chain, currentId);
  return (
    <Panel title="Chain" testId="chain-panel" style={{ marginBottom: 16 }}
      extra={newest && <Link to={`/jobs/${enc(newest.id)}`} data-testid="chain-newest">Follow to newest run (run {newest.run_index})</Link>}>
      {truncated && <div className="muted" data-testid="chain-truncated" style={{ marginBottom: 8 }}>older runs no longer kept</div>}
      <table style={{ width: '100%', fontSize: 13 }}>
        <thead>
          <tr style={{ textAlign: 'left' }}>
            <th>Run</th><th>Reason</th><th>Status</th><th>Started</th><th>Duration</th><th>Turns</th>
          </tr>
        </thead>
        <tbody>
          {chain.map((e) => {
            const current = e.id === currentId;
            return (
              <tr key={e.id} data-testid="chain-row" aria-current={current ? 'true' : undefined}
                style={current ? { background: 'var(--ant-color-primary-bg, #e6f4ff)', fontWeight: 600 } : undefined}>
                <td><Link to={`/jobs/${enc(e.id)}`}>run {e.run_index} <span className="mono">{shortId(e.id)}</span></Link></td>
                <td>{reasonLabel(e.continue_reason)}</td>
                <td><StatusTag status={e.status} hint={false} /></td>
                <td className="num">{e.started_at ? clock(e.started_at) : '—'}</td>
                <td className="num">{dur(runMs(e, now))}</td>
                <td className="num">{e.num_turns ?? '—'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="muted" data-testid="chain-totals" style={{ marginTop: 8 }}>
        Wall time <span className="num">{dur(totals.wallMs)}</span> · run time <span className="num">{dur(totals.runMs)}</span> · turns <span className="num">{totals.turns}</span>
      </div>
    </Panel>
  );
}
