import { Alert } from 'antd';
import { useQueryClient } from '@tanstack/react-query';
import { Composer } from '../components/chat/Composer';
import { MessageList } from '../components/chat/MessageList';
import { PageHeader } from '../components/ui';
import { sendChatMessage } from '../api/queries';
import { useChatMessages } from '../hooks/useChatMessages';

// 140px = AppLayout header + content padding + PageHeader; adjust if that chrome changes.
const CHAT_HEIGHT = 'calc(100vh - 140px)';

export function ChatPage() {
  const { messages, loaded, error, refresh, setActionState } = useChatMessages();
  const queryClient = useQueryClient();
  const send = async (text: string) => {
    await sendChatMessage(text);
    void refresh();
    void queryClient.invalidateQueries({ queryKey: ['requests'] }); // cards leave 'open' without waiting for the poll
  };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: CHAT_HEIGHT, minHeight: 360 }}>
      <PageHeader title="Chat" />
      {error && <Alert type={loaded ? 'warning' : 'error'} showIcon message={`Could not load messages: ${error}`} style={{ marginBottom: 8 }} />}
      <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', border: '1px solid var(--c-border)', borderRadius: 8, background: 'var(--c-bg)' }}>
        <MessageList messages={messages} loaded={loaded} onSend={send} onRefresh={() => void refresh()} onActionState={setActionState} />
        <Composer onSend={send} />
      </div>
    </div>
  );
}
