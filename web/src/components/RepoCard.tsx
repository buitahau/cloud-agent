import { BranchesOutlined, LoadingOutlined, WarningOutlined } from '@ant-design/icons';
import { Tag, theme, Tooltip, Typography } from 'antd';
import { Link } from 'react-router';
import type { DigestRun, RepoStatus } from '../api/types';
import { runTimes } from '../lib/digest';
import { dur, shortId } from '../lib/format';
import { CustomPathInfo } from './CustomPathInfo';
import { InPlaceInfo } from './InPlaceInfo';
import { AuthInfo } from './RepoAuth';
import { DisabledTag, HealthTag, healthTone, StatusTag } from './StatusTag';
import { CopyButton, StatusDistribution, TimeAgo } from './ui';

export function RepoCard({ repo: r, run }: { repo: RepoStatus; run?: DigestRun }) {
  const { token } = theme.useToken();
  const ls = r.last_sync;
  const enc = encodeURIComponent;
  const times = runTimes(run);
  return (
    <div
      className={`panel repo-card${r.enabled ? '' : ' is-disabled'}`}
      style={{ '--accent': r.enabled ? healthTone(token, r.health).solid : token.colorTextQuaternary } as React.CSSProperties}
    >
      <div className="repo-card-head">
        <Link className="repo-card-name" to={`/repos/${enc(r.id)}`}>{r.id}</Link>
        <HealthTag health={r.health} />
        {r.project_type === 'deploy' && <Tag color="purple">deploy</Tag>}
        {!r.enabled && <DisabledTag />}
        <span style={{ marginLeft: 'auto' }} className="muted nowrap">
          <BranchesOutlined /> {r.default_branch}
        </span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginTop: -6 }}>
        {r.in_place ? (
          <span className="muted" style={{ fontSize: 12 }}><InPlaceInfo repo={r} /></span>
        ) : (
          <>
            <span className="mono muted ellipsis" style={{ fontSize: 12 }} title={r.url_display}>{r.url_display}</span>
            <CopyButton text={r.url_display} label="Copy repo URL" />
          </>
        )}
      </div>
      {r.workspace_path && (
        <div className="muted" style={{ fontSize: 12, marginTop: -6 }}><CustomPathInfo repo={r} /></div>
      )}

      {r.description && (
        <Typography.Paragraph type="secondary" ellipsis={{ rows: 2, tooltip: r.description }} style={{ margin: 0, fontSize: 13 }}>
          {r.description}
        </Typography.Paragraph>
      )}

      {ls && !ls.ok && (
        <div className="codebox err" style={{ maxHeight: 80 }}>
          <strong>Last sync failed:</strong> {ls.error ?? 'unknown error'}
        </div>
      )}

      <dl className="kv">
        <dt>Now</dt>
        <dd>
          {r.running_job_id ? (
            <Link to={`/jobs/${enc(r.running_job_id)}`}>
              <LoadingOutlined style={{ marginRight: 6 }} />
              running <span className="mono">{shortId(r.running_job_id)}</span>
            </Link>
          ) : (
            <span className="muted">idle</span>
          )}
          {r.queued > 0 && <span className="muted"> · {r.queued} queued</span>}
          {times && (
            <div data-testid="run-times" data-stale={times.stale || undefined}>
              <Typography.Text type={times.stale ? 'warning' : 'secondary'} strong={times.stale}>
                {times.stale && <WarningOutlined style={{ marginRight: 6 }} />}
                {times.text}
              </Typography.Text>
            </div>
          )}
        </dd>
        {!r.in_place && <dt>Auth</dt>}
        {!r.in_place && <dd><AuthInfo auth={r.auth} /></dd>}
        <dt>Last job</dt>
        <dd>
          {r.last_job ? (
            <Link to={`/jobs/${enc(r.last_job.id)}`} style={{ display: 'inline-flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <StatusTag status={r.last_job.status} hint={false} />
              <span className="muted"><TimeAgo at={r.last_job.created_at} /></span>
            </Link>
          ) : (
            <span className="muted">none yet</span>
          )}
        </dd>
        <dt>Last sync</dt>
        <dd>
          {ls ? (
            <Tooltip title={`${ls.branch}${ls.commit ? ` @ ${ls.commit}` : ''} · took ${dur(ls.duration_ms)}`}>
              <span>
                <TimeAgo at={ls.at} /> <span className="muted">· {ls.branch}{ls.commit && <> @ <span className="mono">{ls.commit.slice(0, 8)}</span></>}</span>
              </span>
            </Tooltip>
          ) : (
            <span className="muted">never{r.cloned || r.in_place ? '' : ' · workspace not cloned yet'}</span>
          )}
        </dd>
      </dl>

      <div style={{ marginTop: 'auto' }}>
        <StatusDistribution counts={r.counts} />
      </div>
    </div>
  );
}
