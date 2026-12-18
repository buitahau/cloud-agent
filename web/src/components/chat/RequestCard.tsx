import { useState } from 'react';
import { Button, Input, Space, Tag, theme, Tooltip, Typography } from 'antd';
import { Link } from 'react-router';
import { enc, errorMessage } from '../../api/client';
import type { OpenRequest } from '../../api/types';
import { abandonCommand, answerCommand, optionCommand } from '../../lib/chat';
import { CLIPPED_WARNING, INTERRUPTED_LABEL, isUsageLimit, pendingClipped, resumeOption, USAGE_LIMIT_PROMPT, usageLimitText } from '../../lib/attention';

/**
 * An input request in the chat. `request` is the current state from the requests query (undefined while loading or
 * when the request is gone). Every button posts the equivalent chat command through `onSend`, so history stays readable
 * and there is one code path.
 */
export function RequestCard({ id, request, loading = false, fallbackOptions = [], onSend }: {
  id: number;
  loading?: boolean;
  request: OpenRequest | undefined;
  fallbackOptions?: string[];
  onSend: (text: string) => Promise<void>;
}) {
  const { token } = theme.useToken();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const state = request?.state ?? null;
  const open = state === 'open';
  const options = request?.options ?? fallbackOptions;
  const resume = request ? resumeOption(request) : null;

  const send = async (cmd: string, clear = false) => {
    setBusy(true);
    setError(null);
    try {
      await onSend(cmd);
      if (clear) setText('');
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-testid={`request-card-${id}`} style={{ marginTop: 8, padding: 8, border: `1px solid ${token.colorBorderSecondary}`, borderRadius: token.borderRadius, background: token.colorBgContainer }}>
      <Space size={8} wrap>
        {request && <strong>{request.repo_id}</strong>}
        <Typography.Text code>#{id}</Typography.Text>
        {request && <Tag>{request.reason}</Tag>}
        {resume && <Tag color="orange" data-testid={`request-detail-${id}`}>{INTERRUPTED_LABEL}</Tag>}
        {request && isUsageLimit(request) && <Tag color="orange" data-testid={`request-detail-${id}`}>Usage limit</Tag>}
        {state && state !== 'open' && <Tag color="default" data-testid={`request-state-${id}`}>{state}</Tag>}
      </Space>
      {!request && <Typography.Text type="secondary" data-testid={`request-status-${id}`} style={{ display: 'block' }}>{loading ? 'loading…' : 'request not found'}</Typography.Text>}
      {request?.question && <Typography.Paragraph style={{ whiteSpace: 'pre-wrap', margin: '4px 0' }}>{request.question}</Typography.Paragraph>}
      {open && (
        <>
          {request && isUsageLimit(request) && (
            <Space size={8} wrap style={{ marginBottom: 6 }}>
              <Typography.Text data-testid={`request-usage-${id}`}>{usageLimitText(request)}</Typography.Text>
              <Button size="small" type="primary" disabled={busy} data-testid={`request-resume-now-${id}`} onClick={() => void send(answerCommand(id, USAGE_LIMIT_PROMPT))}>Resume now</Button>
            </Space>
          )}
          {options.length > 0 && (
            <Space size={8} wrap style={{ marginBottom: 6 }}>
              {options.map((o, i) => (
                resume && i === 0 ? (
                  <Tooltip key={i} title={<span style={{ whiteSpace: 'pre-wrap' }}>{o}</span>}>
                    <Button size="small" type="primary" disabled={busy} data-testid={`request-option-${id}-1`} onClick={() => void send(optionCommand(id, 1))}>
                      Resume
                    </Button>
                  </Tooltip>
                ) : (
                  <Button key={i} size="small" disabled={busy} data-testid={`request-option-${id}-${i + 1}`} onClick={() => void send(optionCommand(id, i + 1))}>
                    {i + 1}. {o}
                  </Button>
                )
              ))}
            </Space>
          )}
          {request && pendingClipped(request) && <Typography.Text type="warning" role="status" style={{ display: 'block', marginBottom: 6 }} data-testid={`request-clipped-${id}`}>{CLIPPED_WARNING}</Typography.Text>}
          <Space.Compact style={{ width: '100%' }}>
            <Input aria-label={`Answer to #${id}`} data-testid={`request-answer-${id}`} value={text} placeholder="Your answer" onChange={(e) => setText(e.target.value)} onPressEnter={() => text.trim() && void send(answerCommand(id, text), true)} />
            <Button disabled={busy || !text.trim()} data-testid={`request-send-${id}`} onClick={() => void send(answerCommand(id, text), true)}>Answer</Button>
          </Space.Compact>
          <Space size={8} style={{ marginTop: 6 }}>
            <Button size="small" danger disabled={busy} data-testid={`request-abandon-${id}`} onClick={() => void send(abandonCommand(id))}>Abandon</Button>
            {request && <Link to={`/jobs/${enc(request.job_id)}`}>Open job</Link>}
          </Space>
        </>
      )}
      {!open && request && <Link to={`/jobs/${enc(request.job_id)}`}>Open job</Link>}
      {error && <Typography.Text type="danger" role="alert" style={{ display: 'block' }}>{error}</Typography.Text>}
    </div>
  );
}
