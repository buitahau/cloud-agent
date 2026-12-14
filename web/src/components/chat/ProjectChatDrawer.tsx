import { Alert, Drawer } from 'antd';
import { useQueryClient } from '@tanstack/react-query';
import { sendChatMessage } from '../../api/queries';
import { useChatMessages } from '../../hooks/useChatMessages';
import { DISABLED_PROJECT_NOTE, projectConversation, projectEmptyHint } from '../../lib/chat';
import { Composer } from './Composer';
import { MessageList } from './MessageList';

/** The project's conversation (`project:<id>`) in a right-side drawer. Polling runs only while `open`; `destroyOnHidden` unmounts it after close. */
export function ProjectChatDrawer({ repoId, projectEnabled, open, onClose }: { repoId: string; projectEnabled: boolean; open: boolean; onClose: () => void }) {
  return (
    <Drawer title={`Chat — ${repoId}`} placement="right" size={560} open={open} onClose={onClose} destroyOnHidden styles={{ body: { padding: 0, display: 'flex', flexDirection: 'column' } }}>
      <DrawerBody repoId={repoId} projectEnabled={projectEnabled} open={open} />
    </Drawer>
  );
}

function DrawerBody({ repoId, projectEnabled, open }: { repoId: string; projectEnabled: boolean; open: boolean }) {
  const conversation = projectConversation(repoId);
  const { messages, loaded, error, refresh, setActionState } = useChatMessages(conversation, open);
  const queryClient = useQueryClient();
  const send = async (text: string) => {
    await sendChatMessage(text, conversation);
    void refresh();
    void queryClient.invalidateQueries({ queryKey: ['requests'] });
  };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }} data-testid="project-chat">
      {error && <Alert type={loaded ? 'warning' : 'error'} showIcon message={`Could not load messages: ${error}`} style={{ margin: 8 }} />}
      <MessageList messages={messages} loaded={loaded} onSend={send} onRefresh={() => void refresh()} onActionState={setActionState} emptyHint={projectEmptyHint(repoId)} />
      <Composer onSend={send} disabledNote={projectEnabled ? undefined : DISABLED_PROJECT_NOTE} />
    </div>
  );
}
