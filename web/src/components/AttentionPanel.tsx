import { Alert, App, Button, Input, Space, Tag, Tooltip } from 'antd';
import { useState } from 'react';
import { Link } from 'react-router';
import { ApiError } from '../api/client';
import { useAbandonRequest, useAnswerRequest, useFreshRun } from '../api/queries';
import type { AnswerBody, InputRequest } from '../api/types';
import { shortId } from '../lib/format';
import { CLIPPED_WARNING, closedSummary, FRESH_RUN_WARNING, INTERRUPTED_LABEL, isUsageLimit, outgoing, pendingClipped, REASON_LABEL, replyLabel, resumeOption, USAGE_LIMIT_PROMPT, usageLimitText } from '../lib/attention';
import { ApiErrorAlert } from './QueryError';
import { Panel, TimeAgo } from './ui';

const jobPath = (id: string) => `/jobs/${encodeURIComponent(id)}`;

/** The input request a job opened. Question, options and answers are untrusted: rendered as text only. */
export function AttentionPanel({ request: r, resumedBy }: { request: InputRequest; resumedBy: string | null }) {
  const { modal } = App.useApp();
  const answer = useAnswerRequest(r.job_id, r.id);
  const fresh = useFreshRun(r.job_id, r.id);
  const abandon = useAbandonRequest(r.job_id, r.id);
  const [text, setText] = useState('');
  const busy = answer.isPending || fresh.isPending || abandon.isPending;
  const error = answer.error ?? fresh.error ?? abandon.error;
  const offerFresh = answer.error instanceof ApiError && answer.error.fallback === 'fresh-run';
  const open = r.state === 'open';
  const empty = text.trim() === '';
  const resume = resumeOption(r);
  const usageLimit = isUsageLimit(r);

  const reset = () => { answer.reset(); fresh.reset(); abandon.reset(); };
  // Failures are shown from the mutation's `error`; resolving here lets the dialog close.
  const settle = (p: Promise<unknown>) => p.then(() => undefined, () => undefined);

  const confirmSend = (mode: 'resume' | 'fresh', sent: string, body: AnswerBody) => {
    const out = outgoing(r, mode, sent);
    modal.confirm({
      title: mode === 'fresh' ? 'Start a fresh run with context?' : 'Send this answer to the agent?',
      width: 640,
      content: (
        <div data-testid="send-confirm">
          <p>Project: <strong className="mono">{out.project}</strong></p>
          <p style={{ marginBottom: 4 }}>Text sent to the agent:</p>
          <pre className="textview" style={{ maxHeight: 260 }} data-testid="send-confirm-text">{out.text}</pre>
          {mode === 'fresh' && <Alert type="warning" showIcon title={`Fresh run: ${FRESH_RUN_WARNING}.`} />}
        </div>
      ),
      okText: mode === 'fresh' ? 'Start fresh run' : 'Send',
      onOk: () => {
        reset();
        return settle((mode === 'fresh' ? fresh : answer).mutateAsync(body));
      },
    });
  };

  const pickOption = (option: string, n: number) => {
    setText(option); // kept in the box so "Fresh run with context" can send it if the resume is refused
    confirmSend('resume', option, { option: n });
  };

  const confirmAbandon = () =>
    modal.confirm({
      title: `Abandon request ${r.code}?`,
      content: 'The agent gets no answer, and new runs on this project are allowed again.',
      okText: 'Abandon',
      okButtonProps: { danger: true },
      onOk: () => {
        reset();
        return settle(abandon.mutateAsync(undefined));
      },
    });

  return (
    <Panel
      title={
        <Space wrap>
          <span>{open ? 'Needs input' : 'Input request'}</span>
          <span className="mono" data-testid="request-code">{r.code}</span>
          <Tag color={open ? 'warning' : 'default'} data-testid="attention-reason">{REASON_LABEL[r.reason]}</Tag>
          {resume && <Tag color="orange" data-testid="attention-detail">{INTERRUPTED_LABEL}</Tag>}
          {usageLimit && <Tag color="orange" data-testid="attention-detail">Usage limit</Tag>}
        </Space>
      }
      style={{ marginBottom: 16 }}
      testId="attention-panel"
    >
      {r.question && <pre className="textview" style={{ marginBottom: 12 }} data-testid="attention-question">{r.question}</pre>}
      <ApiErrorAlert error={error} />

      {!open ? (
        <div data-testid="attention-closed">
          <strong>{closedSummary(r)}</strong> <TimeAgo at={r.updated_at} />
          {r.answer_job_id && (
            <div style={{ marginTop: 8 }}>
              <Link to={jobPath(r.answer_job_id)} data-testid="answer-job-link">
                Open the {resumedBy ? 'resume job' : 'fresh run'} #{shortId(r.answer_job_id)}
              </Link>
            </div>
          )}
        </div>
      ) : (
        <>
          {usageLimit && (
            <Alert type="info" showIcon style={{ marginBottom: 12 }} data-testid="usage-limit-banner" title={usageLimitText(r)}
              action={(
                // Answers at once; the timer is cancelled when the request closes.
                <Button type="primary" disabled={busy} loading={answer.isPending} data-testid="resume-now"
                  onClick={() => { reset(); void settle(answer.mutateAsync({ text: USAGE_LIMIT_PROMPT })); }}>
                  Resume now
                </Button>
              )} />
          )}
          {r.options.length > 0 && (
            <Space wrap style={{ marginBottom: 12 }} role="group" aria-label="Answer options">
              {r.options.map((o, i) => (
                resume && i === 0 ? (
                  // One click, no typing: sends the pending text (or "Continue where you stopped.") as `{ option: 1 }`.
                  <Tooltip key={i} title={<span style={{ whiteSpace: 'pre-wrap' }}>{o}</span>}>
                    <Button type="primary" disabled={busy} loading={answer.isPending} data-testid="resume-button"
                      onClick={() => { reset(); void settle(answer.mutateAsync({ option: 1 })); }}>
                      Resume
                    </Button>
                  </Tooltip>
                ) : (
                  <Button key={i} disabled={busy} onClick={() => pickOption(o, i + 1)} style={{ height: 'auto', whiteSpace: 'normal' }}>{o}</Button>
                )
              ))}
            </Space>
          )}
          {pendingClipped(r) && <Alert type="warning" showIcon style={{ marginBottom: 12 }} title={CLIPPED_WARNING} data-testid="clipped-warning" />}
          <label htmlFor="attention-reply" style={{ display: 'block', marginBottom: 6 }}>Your reply</label>
          <Input.TextArea id="attention-reply" value={text} autoSize={{ minRows: 3, maxRows: 12 }} onChange={(e) => setText(e.target.value)} />
          <Space wrap style={{ marginTop: 12 }}>
            <Button type={offerFresh ? 'default' : 'primary'} disabled={empty || busy} loading={answer.isPending}
              onClick={() => confirmSend('resume', text, { text })}>
              {replyLabel(r.reason)}
            </Button>
            <Button type={offerFresh ? 'primary' : 'default'} disabled={empty || busy} loading={fresh.isPending}
              data-testid="fresh-run" data-highlight={offerFresh || undefined}
              onClick={() => confirmSend('fresh', text, { text })}>
              Fresh run with context
            </Button>
            <Button danger disabled={busy} loading={abandon.isPending} onClick={confirmAbandon}>Abandon</Button>
          </Space>
          <div className="muted" style={{ marginTop: 8, fontSize: 12 }} data-testid="fresh-run-warning">
            Fresh run with context: {FRESH_RUN_WARNING}. Type a reply to enable sending.
          </div>
        </>
      )}
    </Panel>
  );
}
