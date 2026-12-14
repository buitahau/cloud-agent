import { useState } from 'react';
import { Alert, Button, Input, theme } from 'antd';
import { SendOutlined } from '@ant-design/icons';
import { errorMessage } from '../../api/client';
import { byteLength, checkSend, MAX_CHAT_BYTES, remainingAfterSend, shouldSubmitOnKey } from '../../lib/chat';

/** Enter sends, Shift+Enter inserts a newline. Over 8 kB the send is blocked; the sent text clears only after a 202. */
export function Composer({ onSend, disabledNote }: { onSend: (text: string) => Promise<void>; disabledNote?: string }) {
  const { token } = theme.useToken();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bytes = byteLength(text);
  const tooLong = bytes > MAX_CHAT_BYTES;
  const locked = disabledNote !== undefined;
  const canSend = checkSend(text).ok && !busy && !locked;

  const send = async () => {
    if (!canSend) return;
    setBusy(true);
    setError(null);
    try {
      await onSend(text);
      setText((current) => remainingAfterSend(current, text));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ borderTop: `1px solid ${token.colorBorderSecondary}`, padding: 12 }}>
      {error && <Alert type="error" showIcon message={error} data-testid="chat-error" style={{ marginBottom: 8 }} />}
      <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end' }}>
        <Input.TextArea
          aria-label="Message"
          data-testid="chat-input"
          autoSize={{ minRows: 1, maxRows: 8 }}
          value={text}
          disabled={locked}
          status={tooLong ? 'error' : undefined}
          placeholder="Message… (Enter to send, Shift+Enter for a new line)"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (shouldSubmitOnKey({ key: e.key, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing })) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <Button type="primary" icon={<SendOutlined />} data-testid="chat-send" disabled={!canSend} loading={busy} onClick={() => void send()}>
          Send
        </Button>
      </div>
      {locked && <div data-testid="chat-disabled-note" style={{ marginTop: 4, fontSize: 12, color: token.colorTextSecondary }}>{disabledNote}</div>}
      <div data-testid="chat-counter" role={tooLong ? 'alert' : undefined} style={{ marginTop: 4, fontSize: 12, color: tooLong ? token.colorError : token.colorTextTertiary }}>
        {bytes.toLocaleString()} / {MAX_CHAT_BYTES.toLocaleString()} bytes{tooLong ? ' — too long to send, shorten the message' : ''}
      </div>
    </div>
  );
}
