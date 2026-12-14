import { useEffect, useLayoutEffect, useRef } from 'react';
import { Empty, Spin, theme, Tooltip, Typography } from 'antd';
import { Link } from 'react-router';
import { enc } from '../../api/client';
import { useAllRequests } from '../../api/queries';
import { ActionCard } from './ActionCard';
import { RequestCard } from './RequestCard';
import type { ActionState, ChatMessage } from '../../api/types';
import { clock, stamp } from '../../lib/format';
import { actionOf, EMPTY_HINT, hasPending, isNearBottom, requestIdsOf, showEmptyHint } from '../../lib/chat';

const ROLE_LABEL = { user: 'You', assistant: 'Assistant', system: 'System' } as const;

/**
 * Messages are rendered as plain text (React-escaped). `meta.request_id(s)` adds RequestCards and `meta.job_id` an
 * "Open job" link; other `meta` is not rendered.
 */
export function MessageList({ messages, loaded, onSend, onRefresh, onActionState, emptyHint = EMPTY_HINT }: { emptyHint?: string; messages: ChatMessage[]; loaded: boolean; onSend: (text: string) => Promise<void>; onRefresh: () => void; onActionState: (id: number, state: ActionState) => void }) {
  const { token } = theme.useToken();
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const count = messages.length;
  const wantsCards = messages.some((m) => requestIdsOf(m.meta).length > 0 || actionOf(m.meta)?.request_id !== undefined);
  const requestsQuery = useAllRequests(wantsCards);
  const requests = requestsQuery.data?.requests;

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const onScroll = () => { stick.current = isNearBottom(el); };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, []);

  useLayoutEffect(() => {
    const el = box.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [count]);

  return (
    <div ref={box} data-testid="chat-messages" role="log" aria-live="polite" aria-label="Chat messages" style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 16 }}>
      {!loaded && count === 0 ? (
        <div style={{ textAlign: 'center', padding: 24 }}><Spin data-testid="chat-loading" /></div>
      ) : showEmptyHint(loaded, count) ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={<span data-testid="chat-empty">{emptyHint}</span>} />
      ) : (
        messages.map((m) => {
          const mine = m.role === 'user';
          return (
            <div key={m.id} data-testid={`chat-message-${m.role}`} style={{ display: 'flex', justifyContent: mine ? 'flex-end' : 'flex-start', marginBottom: 12 }}>
              <div
                style={{
                  maxWidth: 'min(720px, 90%)',
                  padding: '8px 12px',
                  borderRadius: token.borderRadiusLG,
                  background: mine ? token.colorPrimaryBg : m.role === 'system' ? token.colorWarningBg : token.colorFillQuaternary,
                  border: `1px solid ${token.colorBorderSecondary}`,
                }}
              >
                <div style={{ fontSize: 12, color: token.colorTextSecondary, marginBottom: 2 }}>
                  <strong>{m.author ?? ROLE_LABEL[m.role]}</strong>
                  {' · '}
                  <Tooltip title={stamp(m.at)}><time dateTime={m.at}>{clock(m.at)}</time></Tooltip>
                </div>
                <Typography.Text style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', display: 'block' }}>{m.text}</Typography.Text>
                {typeof m.meta.job_id === 'string' && <Link to={`/jobs/${enc(m.meta.job_id)}`} data-testid="chat-job-link">Open job {m.meta.job_id}</Link>}
                {(() => {
                  const action = actionOf(m.meta);
                  return action && (
                    <ActionCard
                      message={m}
                      action={action}
                      requestState={action.request_id === undefined ? undefined : requests?.find((r) => r.id === action.request_id)?.state}
                      onChanged={onRefresh}
                      onState={onActionState}
                    />
                  );
                })()}
                {requestIdsOf(m.meta).map((rid) => (
                  <RequestCard
                    key={rid}
                    id={rid}
                    request={requests?.find((r) => r.id === rid)}
                    loading={wantsCards && requestsQuery.isLoading}
                    fallbackOptions={m.meta.request_id === rid && Array.isArray(m.meta.options) ? (m.meta.options as string[]) : []}
                    onSend={onSend}
                  />
                ))}
              </div>
            </div>
          );
        })
      )}
      {hasPending(messages) && (
        <Typography.Text type="secondary" data-testid="chat-thinking" style={{ display: 'block', marginBottom: 12 }}>Assistant is thinking…</Typography.Text>
      )}
    </div>
  );
}
