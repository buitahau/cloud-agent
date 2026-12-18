import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Input, Popconfirm } from 'antd';
import { Link, useNavigate } from 'react-router';
import { useRepo, useSendToJob, useSummary } from '../api/queries';
import type { ChainEntry, JobStatus } from '../api/types';
import {
  canSend, composerMode, composerVisible, FINISHED_TEXT, counterText, DEPLOY_CONFIRM, isSendShortcut, NOT_STARTED_TEXT, overLimit, sentNotice,
  shouldAutoFollow, showHint, hintFor,
} from '../lib/sendToAgent';
import { ApiErrorAlert } from './QueryError';
import { Panel } from './ui';

const enc = encodeURIComponent;

/**
 * "Send to agent" composer (task 022). Mounted per job (keyed by id). `continuedId` is the resume run known from the chain;
 * the 202 body's `next_job_id` wins while the chain has not caught up.
 */
export function SendToAgent({ jobId, repoId, status, continuedId, chain }: {
  jobId: string; repoId: string; status: JobStatus; continuedId: string | null; chain: ChainEntry[];
}) {
  const [text, setText] = useState('');
  const [sent, setSent] = useState<{ nextId: string | null; scrollY: number; via?: string } | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const navigated = useRef(false);
  const navigate = useNavigate();
  const send = useSendToJob(jobId);
  const repo = useRepo(repoId);
  const liveMode = useSummary().data?.live_input_mode;
  const deploy = repo.data?.project_type === 'deploy';
  const mode = composerMode(status);

  const nextId = sent ? (sent.nextId ?? continuedId) : null;
  const next = nextId ? chain.find((e) => e.id === nextId) : undefined;
  useEffect(() => {
    if (shouldAutoFollow({ sent: sent !== null, nextId, navigated: navigated.current, scrollY: window.scrollY, sentScrollY: sent?.scrollY ?? 0 }) && next) {
      navigated.current = true;
      navigate(`/jobs/${enc(next.id)}`);
    }
  }, [sent, nextId, next, navigate]);

  const submit = () => {
    if (!canSend(status, text) || send.isPending) return;
    send.mutate({ text }, {
      onSuccess: (r) => { setText(''); setSent({ nextId: r.next_job_id ?? null, scrollY: window.scrollY, via: r.delivered_via }); },
    });
  };

  if (!composerVisible({ status, sent: sent !== null, error: send.isError, text })) return null;
  const followId = nextId;

  return (
    <Panel title="Send to agent" style={{ marginTop: 16 }} testId="send-to-agent">
      {sent && (
        <Alert type="success" showIcon style={{ marginBottom: 12 }} data-testid="send-sent"
          title={
            <>
              {sentNotice(sent.via, next?.run_index ?? null, followId)}
              {followId && <> <Link to={`/jobs/${enc(followId)}`} data-testid="send-follow">Follow</Link></>}
            </>
          } />
      )}
      {(
        <>
          {mode === 'hidden' && <div className="muted" style={{ marginBottom: 8 }} data-testid="send-finished">{FINISHED_TEXT}</div>}
          {mode === 'disabled' && <div className="muted" style={{ marginBottom: 8 }} data-testid="send-not-started">{NOT_STARTED_TEXT}</div>}
          <ApiErrorAlert error={send.error} />
          <Input.TextArea
            aria-label="Message to the agent"
            data-testid="send-text"
            value={text}
            disabled={mode !== 'enabled'}
            autoSize={{ minRows: 3, maxRows: 10 }}
            placeholder="Ctrl/Cmd+Enter to send"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (!isSendShortcut(e)) return; e.preventDefault(); if (!canSend(status, text)) return; if (deploy) setConfirmOpen(true); else submit(); }}
          />
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 8, gap: 12 }}>
            <span className="muted num" data-testid="send-counter" style={{ color: overLimit(text) ? 'var(--ant-color-error, #ff4d4f)' : undefined }}>{counterText(text)}</span>
            {deploy ? (
              <Popconfirm title={DEPLOY_CONFIRM} okText="Send" cancelText="Cancel" open={confirmOpen && canSend(status, text)} onOpenChange={setConfirmOpen} onConfirm={submit} disabled={!canSend(status, text)}>
                <Button type="primary" data-testid="send-button" disabled={!canSend(status, text)} loading={send.isPending}>Send</Button>
              </Popconfirm>
            ) : (
              <Button type="primary" data-testid="send-button" disabled={!canSend(status, text)} loading={send.isPending} onClick={submit}>Send</Button>
            )}
          </div>
          {showHint(status) && <div className="muted" style={{ marginTop: 8, fontSize: 12 }} data-testid="send-hint">{hintFor(liveMode)}</div>}
        </>
      )}
    </Panel>
  );
}
