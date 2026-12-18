import { Alert, Drawer, Tag } from 'antd';
import { Link } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { sendChatMessage, useRepo } from '../../api/queries';
import { useProjectEvents } from '../../hooks/useProjectEvents';
import { useChatMessages } from '../../hooks/useChatMessages';
import { DISABLED_PROJECT_NOTE, projectConversation, projectEmptyHint, runningJobBanner } from '../../lib/chat';
import { Composer } from './Composer';
import { MessageList } from './MessageList';

/** The project's conversation (`project:<id>`) in a right-side drawer. Polling runs only while `open`; `destroyOnHidden` unmounts it after close. */
export function ProjectChatDrawer({ repoId, projectEnabled, open, onClose }: { repoId: string; projectEnabled: boolean; open: boolean; onClose: () => void }) {
  return (
    <Drawer title={`Chat — ${repoId}`} extra={open && <LiveTag repoId={repoId} />} placement="right" size={560} open={open} onClose={onClose} destroyOnHidden styles={{ body: { padding: 0, display: 'flex', flexDirection: 'column' } }}>
      <DrawerBody repoId={repoId} projectEnabled={projectEnabled} open={open} />
    </Drawer>
  );
}

function DrawerBody({ repoId, projectEnabled, open }: { repoId: string; projectEnabled: boolean; open: boolean }) {
  const conversation = projectConversation(repoId);
  const { messages, loaded, error, refresh, setActionState } = useChatMessages(conversation, open, repoId);
  const queryClient = useQueryClient();
  // Follows the project channel (30 s polling while it is down), so the banner goes away when the job ends.
  const repo = useRepo(repoId).data;
  const runningJobId = repo?.running_job_id;
  const banner = runningJobBanner(runningJobId, repo?.running_job_status);
  const send = async (text: string) => {
    await sendChatMessage(text, conversation);
    void refresh();
    void queryClient.invalidateQueries({ queryKey: ['requests'] });
  };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }} data-testid="project-chat">
      {banner && runningJobId && (
        <Alert type="info" showIcon data-testid="running-job-banner" style={{ margin: 8 }}
          message={<>{banner} <Link to={`/jobs/${encodeURIComponent(runningJobId)}`} className="mono">Open job</Link></>} />
      )}
      {error && <Alert type={loaded ? 'warning' : 'error'} showIcon message={`Could not load messages: ${error}`} style={{ margin: 8 }} />}
      <MessageList messages={messages} loaded={loaded} onSend={send} onRefresh={() => void refresh()} onActionState={setActionState} emptyHint={projectEmptyHint(repoId)} />
      <Composer onSend={send} disabledNote={projectEnabled ? undefined : DISABLED_PROJECT_NOTE} />
    </div>
  );
}

/** Small connection indicator in the drawer header: "live" while the project channel is connected, else "reconnecting…". */
function LiveTag({ repoId }: { repoId: string }) {
  const { connected } = useProjectEvents(repoId);
  return <Tag color={connected ? 'success' : 'warning'} data-testid="chat-live-indicator" style={{ marginInlineEnd: 0 }}>{connected ? 'live' : 'reconnecting…'}</Tag>;
}
