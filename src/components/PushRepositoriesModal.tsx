import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  GitBranch,
  Upload,
  X
} from 'lucide-react';
import {
  PushPreviewItem,
  PushResultItem,
  PushTarget,
  RepoSummary
} from '../../shared/types';
import { PushCommitList } from './PushCommitList';

interface PushRepositoriesModalProps {
  /** Every repo in scope; the modal itself filters down to the pushable ones. */
  repos: RepoSummary[];
  onRunPush: (targets: PushTarget[]) => Promise<PushResultItem[]>;
  onClose: () => void;
}

/**
 * Lists every repo that has unpushed commits (`ahead > 0`) and pushes the
 * selected ones with a plain `git push`. Repos that have also diverged
 * (`behind > 0`) start unchecked because a plain push would be rejected.
 */
export const PushRepositoriesModal: React.FC<PushRepositoriesModalProps> = ({
  repos,
  onRunPush,
  onClose
}) => {
  const [isRunning, setIsRunning] = useState(false);
  const [results, setResults] = useState<PushResultItem[] | null>(null);
  // Selection is deliberately not persisted: pushing should be an explicit,
  // per-open decision. Diverged repos start deselected.
  const [excludedRepoIds, setExcludedRepoIds] = useState<Set<string>>(
    () => new Set(repos.filter((r) => r.ahead > 0 && r.behind > 0).map((r) => r.id))
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isRunning) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isRunning, onClose]);

  const pushable = useMemo(() => repos.filter((r) => r.ahead > 0), [repos]);

  // Commits that would be pushed, per repo. Reloaded whenever a repo's HEAD or
  // ahead count changes (e.g. after a push refreshes the workspace).
  const [previews, setPreviews] = useState<Map<string, PushPreviewItem>>(
    () => new Map()
  );
  const [previewsLoading, setPreviewsLoading] = useState(false);
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());
  const pushableKey = pushable
    .map((r) => `${r.id}:${r.headSha}:${r.ahead}`)
    .join('|');

  useEffect(() => {
    if (pushable.length === 0) {
      setPreviews(new Map());
      return;
    }
    let cancelled = false;
    setPreviewsLoading(true);
    window.gitViewer
      .getPushPreview(
        pushable.map((r) => ({ repoId: r.id, repoName: r.name, repoPath: r.path }))
      )
      .then((res) => {
        if (!cancelled) setPreviews(new Map(res.map((p) => [p.repoId, p])));
      })
      .catch(() => {
        if (!cancelled) setPreviews(new Map());
      })
      .finally(() => {
        if (!cancelled) setPreviewsLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pushableKey]);

  const toggleCollapsed = (repoId: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(repoId)) next.delete(repoId);
      else next.add(repoId);
      return next;
    });
  };
  const selected = useMemo(
    () => pushable.filter((r) => !excludedRepoIds.has(r.id)),
    [pushable, excludedRepoIds]
  );
  const divergedCount = useMemo(
    () => pushable.filter((r) => r.behind > 0).length,
    [pushable]
  );
  const totalCommits = useMemo(
    () => selected.reduce((sum, r) => sum + r.ahead, 0),
    [selected]
  );

  const toggleRepo = (repoId: string) => {
    setExcludedRepoIds((prev) => {
      const next = new Set(prev);
      if (next.has(repoId)) next.delete(repoId);
      else next.add(repoId);
      return next;
    });
  };

  const selectAll = () => setExcludedRepoIds(new Set());
  const selectNone = () =>
    setExcludedRepoIds(new Set(pushable.map((r) => r.id)));
  const selectReadyOnly = () =>
    setExcludedRepoIds(
      new Set(pushable.filter((r) => r.behind > 0).map((r) => r.id))
    );

  const handleRun = async () => {
    if (selected.length === 0) return;
    setIsRunning(true);
    try {
      const res = await onRunPush(
        selected.map((r) => ({
          repoId: r.id,
          repoName: r.name,
          repoPath: r.path
        }))
      );
      setResults(res);
    } finally {
      setIsRunning(false);
    }
  };

  const okCount = results ? results.filter((r) => r.ok).length : 0;
  const failCount = results ? results.length - okCount : 0;

  return (
    <div
      className="modal-backdrop"
      onClick={() => {
        if (!isRunning) onClose();
      }}
    >
      <div
        className="modal-card update-project-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="settings-modal-header">
          <div className="modal-title">
            <Upload size={17} style={{ color: 'var(--accent)' }} />
            <span>Push Repositories</span>
          </div>
          <button
            className="icon-btn"
            disabled={isRunning}
            onClick={onClose}
            title="Close (Esc)"
          >
            <X size={16} />
          </button>
        </div>

        <div className="update-modal-body">
          <div className="settings-section">
            <div className="update-repo-header">
              <span className="settings-section-title">
                Repositories with unpushed commits ({selected.length} of{' '}
                {pushable.length} selected)
              </span>
              {pushable.length > 0 && (
                <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="mini-btn"
                    disabled={isRunning}
                    onClick={selectAll}
                  >
                    All
                  </button>
                  <button
                    type="button"
                    className="mini-btn"
                    disabled={isRunning}
                    onClick={selectNone}
                  >
                    None
                  </button>
                  <button
                    type="button"
                    className="mini-btn"
                    onClick={() => setCollapsedIds(new Set())}
                    title="Show the commits of every repo"
                  >
                    Expand
                  </button>
                  <button
                    type="button"
                    className="mini-btn"
                    onClick={() =>
                      setCollapsedIds(new Set(pushable.map((r) => r.id)))
                    }
                    title="Hide the commit lists"
                  >
                    Collapse
                  </button>
                  {divergedCount > 0 && (
                    <button
                      type="button"
                      className="mini-btn"
                      disabled={isRunning}
                      onClick={selectReadyOnly}
                      title="Select only repos that are not also behind their upstream"
                    >
                      Ready ({pushable.length - divergedCount})
                    </button>
                  )}
                </div>
              )}
            </div>

            {pushable.length === 0 ? (
              <div
                className="update-repo-list"
                style={{
                  padding: '18px 12px',
                  textAlign: 'center',
                  color: 'var(--text-muted)',
                  fontSize: '0.923rem'
                }}
              >
                Nothing to push. No repository has commits ahead of its
                upstream.
              </div>
            ) : (
              <div className="update-repo-list" style={{ maxHeight: '52vh' }}>
                {pushable.map((repo) => {
                  const checked = !excludedRepoIds.has(repo.id);
                  const diverged = repo.behind > 0;
                  const collapsed = collapsedIds.has(repo.id);
                  const preview = previews.get(repo.id);
                  return (
                    <div key={repo.id} className="push-repo-block">
                    <div className="push-repo-line">
                    <button
                      type="button"
                      className="icon-btn"
                      style={{ width: 22, height: 22, flexShrink: 0 }}
                      onClick={() => toggleCollapsed(repo.id)}
                      title={collapsed ? 'Show commits' : 'Hide commits'}
                    >
                      {collapsed ? (
                        <ChevronRight size={14} />
                      ) : (
                        <ChevronDown size={14} />
                      )}
                    </button>
                    <label
                      style={{ flex: 1, minWidth: 0 }}
                      className={`update-repo-row ${checked ? '' : 'excluded'}`}
                      title={
                        diverged
                          ? `${repo.path}\nBehind upstream by ${repo.behind} commit(s): a plain push will be rejected until you pull.`
                          : repo.path
                      }
                    >
                      <input
                        type="checkbox"
                        disabled={isRunning}
                        checked={checked}
                        onChange={() => toggleRepo(repo.id)}
                      />
                      <span className="update-repo-name">{repo.name}</span>
                      <span className="branch-tag">
                        <GitBranch size={10} />
                        {repo.branch}
                      </span>
                      {repo.upstream && (
                        <span
                          style={{
                            fontSize: '0.846rem',
                            color: 'var(--text-muted)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap'
                          }}
                        >
                          → {repo.upstream}
                        </span>
                      )}
                      <span style={{ flex: 1 }} />
                      {diverged && (
                        <span
                          className="count-pill behind"
                          title={`${repo.behind} incoming commit(s): diverged, pull first`}
                        >
                          ↓{repo.behind} diverged
                        </span>
                      )}
                      <span
                        className="count-pill ahead"
                        title={`${repo.ahead} unpushed commit(s)`}
                      >
                        ↑{repo.ahead}
                      </span>
                    </label>
                    </div>
                    {!collapsed &&
                      (preview ? (
                        <PushCommitList item={preview} />
                      ) : previewsLoading ? (
                        <div className="push-commit-note">Loading commits...</div>
                      ) : null)}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {divergedCount > 0 && !results && (
            <div
              style={{
                display: 'flex',
                gap: 8,
                alignItems: 'flex-start',
                fontSize: '0.885rem',
                color: 'var(--text-secondary)'
              }}
            >
              <AlertTriangle
                size={14}
                style={{ flexShrink: 0, marginTop: 2, color: 'var(--status-d)' }}
              />
              <span>
                {divergedCount} repo(s) are also behind their upstream and start
                unchecked. Use Pull Repos first, or tick them to try anyway.
              </span>
            </div>
          )}

          {results && (
            <div className="update-results-box">
              <div className="update-results-summary">
                <span className="stat-pill" style={{ color: 'var(--status-a)' }}>
                  Pushed: {okCount}
                </span>
                {failCount > 0 && (
                  <span
                    className="stat-pill"
                    style={{ color: 'var(--status-d)' }}
                  >
                    Errors: {failCount}
                  </span>
                )}
              </div>
              <div className="update-results-list">
                {results.map((item) => (
                  <div
                    key={item.repoId}
                    className={`update-result-row status-${item.ok ? 'updated' : 'error'}`}
                  >
                    {item.ok ? (
                      <CheckCircle2
                        size={14}
                        style={{ flexShrink: 0, color: 'var(--status-a)' }}
                      />
                    ) : (
                      <AlertTriangle
                        size={14}
                        style={{ flexShrink: 0, color: 'var(--status-d)' }}
                      />
                    )}
                    <strong className="update-result-repo">
                      {item.repoName}
                    </strong>
                    <span
                      className="update-result-summary"
                      title={item.error || item.summary}
                    >
                      {item.error || item.summary}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="settings-footer">
          <span
            style={{
              fontSize: '0.885rem',
              color: 'var(--text-secondary)'
            }}
          >
            {isRunning
              ? `Pushing ${selected.length} repo(s)...`
              : `${selected.length} repo(s), ${totalCommits} commit(s) selected`}
          </span>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn" disabled={isRunning} onClick={onClose}>
              Close
            </button>
            <button
              className="btn btn-primary"
              disabled={isRunning || selected.length === 0}
              onClick={() => void handleRun()}
            >
              <Upload size={13} className={isRunning ? 'spin' : ''} />
              {isRunning ? 'Pushing...' : `Push (${selected.length})`}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
