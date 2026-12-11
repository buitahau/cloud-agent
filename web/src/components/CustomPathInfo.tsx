import { Tooltip } from 'antd';
import type { RepoStatus } from '../api/types';
import { workspaceLabel } from '../lib/repoRules';

/** `text` with its first `part` (a path or a command) in the monospace font. */
export function MonoPart({ text, part }: { text: string; part: string }) {
  const i = text.indexOf(part);
  if (i < 0) return <>{text}</>;
  return <>{text.slice(0, i)}<span className="mono">{part}</span>{text.slice(i + part.length)}</>;
}

/** "Custom folder: <path>" of a custom-path repo. */
export function CustomPathInfo({ repo }: { repo: RepoStatus }) {
  const label = workspaceLabel(repo);
  return (
    <Tooltip title={label.tooltip}>
      <span data-testid="custom-path" style={{ overflowWrap: 'anywhere', minWidth: 0 }}>
        <MonoPart text={label.text} part={label.path} />
      </span>
    </Tooltip>
  );
}
