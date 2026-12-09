import React from 'react';
import { PushPreviewItem } from '../../shared/types';

function formatWhen(dateIso: string): string {
  const d = new Date(dateIso);
  if (Number.isNaN(d.getTime())) return dateIso;
  return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** The commits one push would send, newest first. */
export const PushCommitList: React.FC<{ item: PushPreviewItem }> = ({ item }) => {
  if (item.error) {
    return (
      <div className="push-commit-note" style={{ color: 'var(--status-d)' }}>
        {item.error}
      </div>
    );
  }
  if (item.commits.length === 0) {
    return (
      <div className="push-commit-note">
        No commits to push (already up to date with {item.upstream}).
      </div>
    );
  }
  return (
    <div className="push-commit-list">
      {item.commits.map((c) => (
        <div
          key={c.sha}
          className="push-commit-row"
          title={`${c.sha}\n${c.author}\n${formatWhen(c.dateIso)}\n\n${c.subject}`}
        >
          <span className="push-commit-sha">{c.shortSha}</span>
          <span className="push-commit-subject">{c.subject}</span>
          <span className="push-commit-meta">
            {c.author} · {formatWhen(c.dateIso)}
          </span>
        </div>
      ))}
      {item.truncated && (
        <div className="push-commit-note">
          Showing the newest {item.commits.length} of {item.total} commits.
        </div>
      )}
    </div>
  );
};
