import {
  BranchesOutlined, CheckCircleOutlined, CloudSyncOutlined, DeleteOutlined, EditOutlined, FolderOutlined, KeyOutlined,
  MessageOutlined, PlayCircleOutlined, SendOutlined, WarningOutlined,
} from '@ant-design/icons';
import { Alert, Badge, Button, Col, Row, Skeleton, Tabs, Tag, theme, Tooltip } from 'antd';
import { useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { useOpenRequests, useRepo } from '../api/queries';
import { AuditLog } from '../components/AuditLog';
import { CustomPathInfo } from '../components/CustomPathInfo';
import { JobsTable } from '../components/JobsTable';
import { ProjectChatDrawer } from '../components/chat/ProjectChatDrawer';
import { QueryError } from '../components/QueryError';
import { DeleteRepoModal, EnabledSwitch } from '../components/RepoActions';
import { InPlaceInfo } from '../components/InPlaceInfo';
import { AuthInfo } from '../components/RepoAuth';
import { RepoFormModal } from '../components/RepoForm';
import { DisabledTag, HealthTag } from '../components/StatusTag';
import { RunModal } from '../components/RunModal';
import { TokenModal } from '../components/TokenModal';
import { CopyButton, PageHeader, Panel, StatTile, StatusDistribution, TimeAgo } from '../components/ui';
import { dur, shortId } from '../lib/format';
import { runLimitsText, workspaceLabel } from '../lib/repoRules';

export function RepoPage() {
  const { id = '' } = useParams();
  const { token } = theme.useToken();
  const repo = useRepo(id);
  const [dialog, setDialog] = useState<null | 'run' | 'edit' | 'token' | 'delete'>(null);
  const [tab, setTab] = useState('jobs');
  const [params, setParams] = useSearchParams();
  const openRequests = useOpenRequests(id);
  const chatOpen = params.get('chat') === '1';
  const setChatOpen = (open: boolean) =>
    setParams((p) => { const n = new URLSearchParams(p); if (open) n.set('chat', '1'); else n.delete('chat'); return n; }, { replace: !open });

  if (repo.error) return <QueryError error={repo.error} what={`Repository "${id}"`} />;
  if (!repo.data) return <Skeleton active paragraph={{ rows: 6 }} />;
  const r = repo.data;
  const c = r.counts;
  const total = Object.values(c).reduce((a, b) => a + b, 0);
  const finished = c.succeeded + c.failed + c.timeout;
  const rate = finished ? Math.round((c.succeeded / finished) * 100) : null;
  const ls = r.last_sync;
  const folder = workspaceLabel(r);
  const limits = runLimitsText(r);

  return (
    <>
      <PageHeader
        crumbs={[{ to: '/', label: 'Overview' }, { label: 'Repositories' }, { label: r.id }]}
        title={<>{r.id} {!r.enabled && <DisabledTag large />} <HealthTag health={r.health} large />{r.project_type === 'deploy' && <> <Tag color="purple">deploy</Tag></>}</>}
        sub={
          <>
            {r.in_place ? <InPlaceInfo repo={r} /> : (
              <>
                <span className="mono">{r.url_display}<CopyButton text={r.url_display} label="Copy repo URL" /></span>
                <span><BranchesOutlined /> default {r.default_branch}</span>
                <AuthInfo auth={r.auth} />
              </>
            )}
          </>
        }
        extra={
          <>
            <EnabledSwitch repo={r} />
            <Tooltip title={r.enabled ? undefined : 'Project is disabled'}>
              <Button type="primary" icon={<SendOutlined />} disabled={!r.enabled} onClick={() => setDialog('run')}>Run</Button>
            </Tooltip>
            <Badge dot={(openRequests.data?.requests.length ?? 0) > 0} data-testid="chat-open-dot">
              <Button icon={<MessageOutlined />} data-testid="repo-chat-button" onClick={() => setChatOpen(true)}>Chat</Button>
            </Badge>
            {!r.in_place && r.auth.kind === 'https' && (
              <Button icon={<KeyOutlined />} onClick={() => setDialog('token')}>{r.auth.token ? 'Replace token' : 'Set token'}</Button>
            )}
            <Button icon={<EditOutlined />} onClick={() => setDialog('edit')}>Edit</Button>
            <Button danger icon={<DeleteOutlined />} onClick={() => setDialog('delete')}>Delete</Button>
          </>
        }
      />

      {r.description && <p className="muted" style={{ margin: '0 0 16px', whiteSpace: 'pre-line', overflowWrap: 'anywhere' }}>{r.description}</p>}
      {limits && <p className="muted" style={{ margin: '0 0 16px' }} data-testid="run-limits">Run limits: {limits}</p>}

      {!r.enabled && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 16 }}
          title="This repository is disabled"
          description="New jobs are refused (409) and queued jobs fail. A running job finishes normally."
        />
      )}
      {!r.in_place && r.auth.kind === 'https' && !r.auth.token && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 16 }}
          title="No token stored"
          description="Syncs of this https repo fail until a token is set."
          action={<Button size="small" onClick={() => setDialog('token')}>Set token</Button>}
        />
      )}

      {ls && !ls.ok && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
          title={<>Last sync failed <TimeAgo at={ls.at} /></>}
          description={<pre className="codebox err" style={{ marginTop: 6 }}>{ls.error ?? 'unknown error'}</pre>}
          action={<Link to={`/jobs/${encodeURIComponent(ls.job_id)}`}>Open job</Link>}
        />
      )}

      <Row gutter={[16, 16]}>
        <Col xs={12} lg={6}>
          <StatTile
            label="Now"
            icon={<PlayCircleOutlined />}
            color={r.running_job_id ? token.colorPrimary : token.colorTextTertiary}
            value={r.running_job_id ? 'Running' : 'Idle'}
            foot={
              r.running_job_id ? (
                <Link to={`/jobs/${encodeURIComponent(r.running_job_id)}`} className="mono">{shortId(r.running_job_id)}{r.queued ? ` · ${r.queued} queued` : ''}</Link>
              ) : r.queued ? `${r.queued} queued` : 'nothing queued'
            }
          />
        </Col>
        <Col xs={12} lg={6}>
          <StatTile
            label="Success rate"
            icon={<CheckCircleOutlined />}
            color={token.colorSuccess}
            value={rate ?? '—'}
            unit={rate === null ? undefined : '%'}
            foot={finished ? `${c.succeeded} of ${finished} finished` : 'no finished jobs'}
          />
        </Col>
        <Col xs={12} lg={6}>
          <StatTile
            label="Problems"
            icon={<WarningOutlined />}
            color={c.failed + c.timeout ? token.colorError : token.colorTextTertiary}
            value={c.failed + c.timeout}
            foot={`${c.failed} failed · ${c.timeout} timed out`}
          />
        </Col>
        <Col xs={12} lg={6}>
          <StatTile
            label="Last sync"
            icon={<CloudSyncOutlined />}
            color={ls ? (ls.ok ? token.colorSuccess : token.colorError) : token.colorTextTertiary}
            value={<span style={{ fontSize: 20 }}>{ls ? <TimeAgo at={ls.at} /> : 'never'}</span>}
            foot={ls ? <>{ls.branch}{ls.commit && <> @ <span className="mono">{ls.commit.slice(0, 8)}</span></>} · {dur(ls.duration_ms)}</> : r.in_place ? 'in-place folder' : r.cloned ? 'workspace cloned' : 'workspace not cloned yet'}
          />
        </Col>
      </Row>

      <Panel style={{ marginTop: 16 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'space-between', marginBottom: 8, fontSize: 13 }}>
          <strong>{total} job{total === 1 ? '' : 's'} in memory</strong>
          {folder.kind === 'custom' ? (
            <span className="muted" style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <FolderOutlined /> <CustomPathInfo repo={r} />
              <CopyButton text={r.workspace_dir} label="Copy workspace path" />
            </span>
          ) : (
            <Tooltip title={folder.tooltip}>
              <span className="muted mono" style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <FolderOutlined /> {r.workspace_dir}
                <CopyButton text={r.workspace_dir} label="Copy workspace path" />
              </span>
            </Tooltip>
          )}
        </div>
        <StatusDistribution counts={c} />
      </Panel>

      <Tabs
        style={{ marginTop: 16 }}
        activeKey={tab}
        onChange={setTab}
        items={[
          { key: 'jobs', label: 'Jobs', children: <JobsTable fixedRepo={r.id} /> },
          { key: 'audit', label: 'Audit', children: <AuditLog repo={r.id} /> },
        ]}
      />

      <ProjectChatDrawer repoId={r.id} projectEnabled={r.enabled} open={chatOpen} onClose={() => setChatOpen(false)} />
      <RunModal repoId={r.id} open={dialog === 'run'} onClose={() => setDialog(null)} />
      <RepoFormModal mode="edit" repo={r} open={dialog === 'edit'} onClose={() => setDialog(null)} />
      {r.auth.kind === 'https' && <TokenModal repo={r} open={dialog === 'token'} onClose={() => setDialog(null)} />}
      <DeleteRepoModal repo={r} open={dialog === 'delete'} onClose={() => setDialog(null)} />
    </>
  );
}
