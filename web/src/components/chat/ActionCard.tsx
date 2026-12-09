import { Button, Space, Tag, theme, Typography } from 'antd';
import { ApiError, errorMessage } from '../../api/client';
import { useConfirmAction } from '../../api/queries';
import type { ActionState, ChatAction, ChatMessage } from '../../api/types';
import { shownActionState } from '../../lib/chat';

const STATE_COLOR: Record<ActionState, string> = { pending: 'processing', confirmed: 'success', cancelled: 'default', expired: 'warning', failed: 'error' };

/**
 * A proposed action (task 005): the exact text that will be sent, a "deploy" badge, Confirm / Cancel while pending and
 * the final state afterwards. `requestState` is the current state of the request an answer/abandon refers to.
 * `onChanged` refetches the chat after a confirm or cancel.
 */
export function ActionCard({ message, action, requestState, now = Date.now(), onChanged, onState }: {
  message: ChatMessage;
  action: ChatAction;
  requestState?: string;
  now?: number;
  onChanged: () => void;
  /** Patches the held message: the poll will not refetch it. */
  onState: (id: number, state: ActionState) => void;
}) {
  const { token } = theme.useToken();
  const mutation = useConfirmAction();
  const state = shownActionState(message.action_state ?? 'pending', action, message.at, now, requestState);
  const pending = state === 'pending';
  const act = (verb: 'confirm' | 'cancel') => mutation.mutate({ id: message.id, verb }, {
    onSuccess: (data) => onState(message.id, data.state as ActionState),
    onError: (e) => { if (e instanceof ApiError && e.state) onState(message.id, e.state as ActionState); },
    onSettled: onChanged,
  });

  return (
    <div data-testid={`action-card-${message.id}`} style={{ marginTop: 8, padding: 8, border: `1px solid ${token.colorBorderSecondary}`, borderRadius: token.borderRadius, background: token.colorBgContainer }}>
      <Space size={8} wrap>
        <strong>Proposed: {action.type} on {action.project}</strong>
        {action.deploy && <Tag color="volcano" data-testid={`action-deploy-${message.id}`}>deploy</Tag>}
        <Tag color={STATE_COLOR[state]} data-testid={`action-state-${message.id}`}>{state}</Tag>
      </Space>
      <pre data-testid={`action-text-${message.id}`} style={{ margin: '6px 0', padding: 8, background: token.colorFillQuaternary, borderRadius: token.borderRadius, fontFamily: token.fontFamilyCode, whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 240, overflow: 'auto' }}>{action.text}</pre>
      {pending && (
        <Space size={8}>
          <Button type="primary" size="small" loading={mutation.isPending && mutation.variables?.verb === 'confirm'} disabled={mutation.isPending} data-testid={`action-confirm-${message.id}`} onClick={() => act('confirm')}>Confirm</Button>
          <Button size="small" disabled={mutation.isPending} data-testid={`action-cancel-${message.id}`} onClick={() => act('cancel')}>Cancel</Button>
        </Space>
      )}
      {mutation.isError && <Typography.Text type="danger" role="alert" style={{ display: 'block' }}>{errorMessage(mutation.error)}</Typography.Text>}
    </div>
  );
}
