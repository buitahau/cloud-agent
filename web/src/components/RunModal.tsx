import { Alert, Button, Checkbox, Form, Input, Modal } from 'antd';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useOpenRequests, useRunRepo } from '../api/queries';
import { canSubmit, MAX_PROMPT_BYTES, promptBytes, requestNotice, runBody } from '../lib/run';
import { ApiErrorAlert } from './QueryError';

/** Submit a prompt to a project. */
export function RunModal({ repoId, open, onClose }: { repoId: string; open: boolean; onClose: () => void }) {
  return (
    <Modal open={open} onCancel={onClose} title={`Run ${repoId}`} footer={null} destroyOnHidden width={640}>
      <RunForm repoId={repoId} onCancel={onClose} />
    </Modal>
  );
}

function RunForm({ repoId, onCancel }: { repoId: string; onCancel: () => void }) {
  const nav = useNavigate();
  const run = useRunRepo(repoId);
  const requests = useOpenRequests(repoId);
  const [form] = Form.useForm<{ prompt: string }>();
  const prompt = Form.useWatch('prompt', form) ?? '';
  const [long, setLong] = useState(false);
  const [forcedId, setForcedId] = useState<number | null>(null);
  // A project has at most one open request.
  const request = requests.data?.requests[0];
  const notice = requestNotice(request);
  const bytes = promptBytes(prompt);
  const tooLong = bytes > MAX_PROMPT_BYTES;

  const submit = () => {
    if (!canSubmit(prompt) || run.isPending) return;
    run.mutate(runBody(prompt, request, forcedId, long), {
      onSuccess: ({ job_id }) => { onCancel(); nav(`/jobs/${encodeURIComponent(job_id)}`); },
    });
  };

  return (
    <Form form={form} layout="vertical" onFinish={submit}>
      {notice && <Alert type={request?.blocking ? 'warning' : 'info'} showIcon style={{ marginBottom: 16 }} title={notice} data-testid="run-request-notice" />}
      <ApiErrorAlert error={run.error} />
      <Form.Item name="prompt" label="Prompt" required
        validateStatus={tooLong ? 'error' : undefined}
        help={tooLong ? `The prompt is longer than ${MAX_PROMPT_BYTES} bytes` : undefined}>
        <Input.TextArea autoFocus autoSize={{ minRows: 4, maxRows: 14 }}
          showCount={{ formatter: () => `${bytes} / ${MAX_PROMPT_BYTES} bytes` }} />
      </Form.Item>
      <Form.Item style={{ marginBottom: 8 }}>
        <Checkbox checked={long} onChange={(e) => setLong(e.target.checked)} data-testid="run-long">Long job</Checkbox>
      </Form.Item>
      {request?.blocking && (
        <Checkbox checked={forcedId === request.id} onChange={(e) => setForcedId(e.target.checked ? request.id : null)}>
          Force (abandon {request.code})
        </Checkbox>
      )}
      <div className="form-actions">
        <Button onClick={onCancel}>Cancel</Button>
        <Button type="primary" htmlType="submit" disabled={!canSubmit(prompt)} loading={run.isPending}>Run</Button>
      </div>
    </Form>
  );
}
