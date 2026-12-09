import React, { useEffect, useState } from 'react';
import { GitBranch, Upload, X } from 'lucide-react';
import { PushPreviewItem, PushTarget } from '../../shared/types';
import { PushCommitList } from './PushCommitList';

interface PushPreviewDialogProps {
  targets: PushTarget[];
  isPushing: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Shows every commit that is about to be pushed (per repo) and only pushes
 * when the user confirms.
 */
export const PushPreviewDialog: React.FC<PushPreviewDialogProps> = ({
  targets,
  isPushing,
  onConfirm,
  onCancel
}) => {
  const [items, setItems] = useState<PushPreviewItem[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setItems(null);
    setLoadError(null);
    window.gitViewer
      .getPushPreview(targets)
      .then((res) => {
        if (!cancelled) setItems(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [targets]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isPushing) onCancel();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isPushing, onCancel]);

  const totalCommits = items ? items.reduce((s, i) => s + i.total, 0) : 0;
  const hasProblems = !!items && items.some((i) => i.error);

  return (
    <div
      className="modal-backdrop"
      onClick={() => {
        if (!isPushing) onCancel();
      }}
    >
      <div
        className="modal-card update-project-modal"
        style={{ maxWidth: 720 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="settings-modal-header">
          <div className="modal-title">
            <Upload size={17} style={{ color: 'var(--accent)' }} />
            <span>Review commits to push</span>
          </div>
          <button
            className="icon-btn"
            disabled={isPushing}
            onClick={onCancel}
            title="Close (Esc)"
          >
            <X size={16} />
          </button>
        </div>

        <div className="update-modal-body">
          {loadError ? (
            <div className="push-commit-note" style={{ color: 'var(--status-d)' }}>
              Could not load the commit list: {loadError}
            </div>
          ) : !items ? (
            <div className="push-commit-note">Loading commits...</div>
          ) : (
            items.map((item) => (
              <div key={item.repoId} className="push-preview-repo">
                <div className="push-preview-repo-header">
                  <strong className="update-repo-name">{item.repoName}</strong>
                  {item.branch && (
                    <span className="branch-tag">
                      <GitBranch size={10} />
                      {item.branch}
                    </span>
                  )}
                  {item.upstream && (
                    <span className="push-commit-meta">→ {item.upstream}</span>
                  )}
                  <span style={{ flex: 1 }} />
                  {!item.error && (
                    <span className="count-pill ahead">↑{item.total}</span>
                  )}
                </div>
                <PushCommitList item={item} />
              </div>
            ))
          )}
          {items && (
            <div className="push-commit-note" style={{ padding: 0 }}>
              Based on the last fetch; the remote may already have newer commits.
              {hasProblems && ' Repos with an error above will fail to push.'}
            </div>
          )}
        </div>

        <div className="settings-footer">
          <span style={{ fontSize: '0.885rem', color: 'var(--text-secondary)' }}>
            {isPushing
              ? `Pushing ${targets.length} repo(s)...`
              : items
                ? `${totalCommits} commit(s) in ${items.length} repo(s)`
                : ''}
          </span>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn" disabled={isPushing} onClick={onCancel}>
              Cancel
            </button>
            <button
              className="btn btn-primary"
              autoFocus
              disabled={isPushing || !items || totalCommits === 0}
              onClick={onConfirm}
            >
              <Upload size={13} className={isPushing ? 'spin' : ''} />
              {isPushing ? 'Pushing...' : `Push ${totalCommits} commit(s)`}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
