import { BranchesOutlined } from '@ant-design/icons';
import type { RepoStatus } from '../api/types';
import { dirtyText } from '../lib/repoRules';

/** In-place project details: path, branch, HEAD and uncommitted-change count (or "not a git folder"). */
export function InPlaceInfo({ repo: r }: { repo: RepoStatus }) {
  const g = r.git;
  return (
    <span data-testid="in-place-info" style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '2px 12px', alignItems: 'center' }}>
      <span>In-place: <span className="mono" data-testid="in-place-path">{r.source_path ?? r.workspace_dir}</span></span>
      {g && <span><BranchesOutlined /> <span className="mono" data-testid="in-place-branch">{g.branch}</span></span>}
      {g && <span>HEAD <span className="mono" data-testid="in-place-head">{g.head.slice(0, 8)}</span></span>}
      <span data-testid="in-place-dirty" className={g && g.dirty === 0 ? 'muted' : undefined}>{r.git_pending ? 'checking git…' : dirtyText(g)}</span>
    </span>
  );
}
