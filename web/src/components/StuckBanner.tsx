import { Alert } from 'antd';
import { Link } from 'react-router';
import type { Digest } from '../api/types';
import { stuckProjects, stuckTitle } from '../lib/digest';

/** Projects waiting for an answer. Questions are untrusted: rendered as text only. */
export function StuckBanner({ digest }: { digest: Digest }) {
  const stuck = stuckProjects(digest);
  if (stuck.length === 0) return null;
  return (
    <Alert
      type="warning"
      showIcon
      style={{ marginBottom: 16 }}
      data-testid="stuck-banner"
      title={stuckTitle(stuck.length)}
      description={
        <ul style={{ margin: 0, paddingLeft: 18, overflowWrap: 'anywhere' }}>
          {stuck.map((s) => (
            <li key={s.project}>
              <Link to={`/jobs/${encodeURIComponent(s.jobId)}`}>
                {[s.project, s.code, s.question].filter(Boolean).join(' — ')}
              </Link>
            </li>
          ))}
        </ul>
      }
    />
  );
}
