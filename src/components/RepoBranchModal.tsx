import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  GitBranch,
  GitCompare,
  Plus,
  Search,
  Trash2,
  X
} from 'lucide-react';
import { BranchEntry, RepoSummary } from '../../shared/types';
import { OLDER_BRANCH_PAGE, RECENT_BRANCH_DAYS, useRecentBranches } from './RecentBranches';
import { useBranchSource } from './branchSource';
import { useRepoBranches } from './useRepoBranches';

interface RepoBranchModalProps {
  repo: RepoSummary;
  onCheckout: (
    repo: RepoSummary,
    targetBranch: string,
    options?: { createNew?: boolean; isRemote?: boolean }
  ) => Promise<boolean>;
  onDeleteBranch: (
    repo: RepoSummary,
    branchName: string,
    force: boolean
  ) => Promise<{ ok: boolean; error?: string }>;
  onCompareBranch: (repo: RepoSummary, targetBranch: string) => void;
  onClose: () => void;
  /** App toast hook; falls back to an inline notice inside the dialog. */
  onNotify?: (kind: 'success' | 'error', message: string) => void;
  /** Refresh the repository summary in the parent after remote refs change. */
  onRefresh?: (repo: RepoSummary) => void | Promise<void>;
}

export const RepoBranchModal: React.FC<RepoBranchModalProps> = ({
  repo,
  onCheckout,
  onDeleteBranch,
  onCompareBranch,
  onClose,
  onNotify,
  onRefresh
}) => {
  // Fresh cache key per modal open so the branch list is never stale.
  const [sessionKey] = useState(() => `${Date.now()}`);
  const [source, setSource] = useBranchSource();
  const {
    current: currentBranch,
    local: localBranches,
    remote: remoteBranches,
    remoteLoaded,
    loading,
    error,
    reload: reloadBranches
  } = useRepoBranches(repo.path, sessionKey);

  const [busyBranch, setBusyBranch] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [forceDeletePrompt, setForceDeletePrompt] = useState<{
    branch: string;
    reason: string;
  } | null>(null);
  const [pruneConfirm, setPruneConfirm] = useState(false);
  const [pruning, setPruning] = useState(false);
  const [pruneNotice, setPruneNotice] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busyBranch && !pruning) {
        if (forceDeletePrompt) setForceDeletePrompt(null);
        else if (pruneConfirm) setPruneConfirm(false);
        else onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busyBranch, forceDeletePrompt, onClose, pruneConfirm, pruning]);

  // Pruning is a Remote-view action; drop any pending confirmation when the
  // user switches back to Local.
  useEffect(() => {
    if (source !== 'remote') setPruneConfirm(false);
  }, [source]);

  const q = query.trim();
  const qLower = q.toLowerCase();

  const localView = useRecentBranches(localBranches, {
    query: q,
    keep: currentBranch ? [currentBranch] : undefined
  });
  const remoteView = useRecentBranches(remoteBranches, { query: q });
  const filteredLocal = localView.shown;
  const filteredRemote = remoteView.shown;

  const exactLocalExists = localBranches.some(
    (b) => b.name.toLowerCase() === qLower
  );

  const isRemote = source === 'remote';
  const activeBranches = isRemote ? remoteBranches : localBranches;
  const activeView = isRemote ? remoteView : localView;
  const shownBranches = activeView.shown;
  const hiddenCount = activeView.hiddenCount;
  const loadingLocal = !isRemote && loading && localBranches.length === 0;
  const loadingRemote = isRemote && !remoteLoaded && !error;
  const showError =
    Boolean(error) && activeBranches.length === 0 && !loadingLocal;

  const runSwitch = async (
    target: string,
    options?: { createNew?: boolean; isRemote?: boolean }
  ) => {
    if (busyBranch || pruning) return;
    setBusyBranch(target);
    try {
      const ok = await onCheckout(repo, target, options);
      if (ok) onClose();
    } finally {
      setBusyBranch(null);
    }
  };

  const runDelete = async (branchName: string, force = false) => {
    if (busyBranch || pruning) return;
    setBusyBranch(branchName);
    try {
      const res = await onDeleteBranch(repo, branchName, force);
      if (res.ok) {
        setForceDeletePrompt(null);
        reloadBranches();
      } else if (!force) {
        setForceDeletePrompt({
          branch: branchName,
          reason:
            res.error ||
            `Branch "${branchName}" may contain unmerged commits.`
        });
      }
    } finally {
      setBusyBranch(null);
    }
  };

  const runPrune = async () => {
    if (pruning || busyBranch) return;
    setPruneConfirm(false);
    setPruneNotice(null);
    setPruning(true);
    try {
      const res = await window.gitViewer.pruneRemoteBranches(repo.path);
      const pruned = res.pruned;
      const message =
        pruned.length === 0
          ? 'No stale remote branches.'
          : pruned.length <= 5
            ? `Removed ${pruned.length} stale remote branches: ${pruned.join(', ')}`
            : `Removed ${pruned.length} stale remote branches`;
      setPruneNotice({ kind: 'success', message });
      onNotify?.('success', message);
      reloadBranches();
      void onRefresh?.(repo);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setPruneNotice({ kind: 'error', message });
      onNotify?.('error', message);
    } finally {
      setPruning(false);
    }
  };

  const renderSyncPill = (b: BranchEntry) => {
    if (b.syncStatus === 'local-only') {
      return (
        <span
          className="branch-sync-pill local-only"
          title="No upstream remote tracking branch — local only"
        >
          local-only
        </span>
      );
    }
    if (b.syncStatus === 'gone') {
      return (
        <span
          className="branch-sync-pill gone"
          title={`Remote tracking branch (${b.upstream}) was deleted`}
        >
          remote gone
        </span>
      );
    }
    if (b.syncStatus === 'ahead-behind') {
      return (
        <span
          className="branch-sync-pill ahead-behind"
          title={`Tracking ${b.upstream}: ${b.trackLabel}`}
        >
          {b.trackLabel}
        </span>
      );
    }
    return (
      <span
        className="branch-sync-pill synced"
        title={`In sync with ${b.upstream}`}
      >
        synced
      </span>
    );
  };

  const renderShowMore = (view: typeof localView) =>
    view.hiddenCount > 0 && (
      <div className="branch-load-more" style={{ gap: 6 }}>
        <button type="button" className="mini-btn" onClick={view.showMore}>
          Show {Math.min(OLDER_BRANCH_PAGE, view.hiddenCount)} more older
          branches ({view.hiddenCount} hidden)
        </button>
        {view.hiddenCount > OLDER_BRANCH_PAGE && (
          <button type="button" className="mini-btn" onClick={view.showAll}>
            Show all
          </button>
        )}
      </div>
    );

  return (
    <div
      className="modal-backdrop"
      onClick={() => {
        if (!busyBranch && !pruning) onClose();
      }}
    >
      <div
        className="modal-card branch-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="settings-modal-header">
          <div className="modal-title">
            <GitBranch size={17} style={{ color: 'var(--accent)' }} />
            <span>Switch / Manage Branches — {repo.name}</span>
          </div>
          <button
            className="icon-btn"
            disabled={Boolean(busyBranch) || pruning}
            onClick={onClose}
            title="Close (Esc)"
          >
            <X size={16} />
          </button>
        </div>

        <div className="branch-modal-body">
          <div className="search-box" style={{ margin: 0 }}>
            <Search size={13} style={{ color: 'var(--text-muted)' }} />
            <input
              autoFocus
              value={query}
              disabled={Boolean(busyBranch)}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter branches (sorted most-recent first) or type new name..."
              onKeyDown={(e) => {
                if (e.key === 'Enter' && q && !exactLocalExists) {
                  if (filteredLocal.length === 1) {
                    void runSwitch(filteredLocal[0].name);
                  } else {
                    void runSwitch(q, { createNew: true });
                  }
                }
              }}
            />
          </div>

          {q && !exactLocalExists && (
            <button
              type="button"
              className="btn btn-primary"
              style={{ justifyContent: 'flex-start' }}
              disabled={Boolean(busyBranch)}
              onClick={() => void runSwitch(q, { createNew: true })}
            >
              <Plus size={13} />
              {busyBranch === q
                ? `Creating ${q}...`
                : `Create & Checkout "${q}"`}
            </button>
          )}

          {forceDeletePrompt && (
            <div className="branch-force-banner">
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <AlertTriangle size={14} style={{ color: 'var(--status-d)' }} />
                <strong>
                  Cannot safely delete &ldquo;{forceDeletePrompt.branch}&rdquo;
                </strong>
              </div>
              <div
                style={{
                  fontSize: '0.846rem',
                  color: 'var(--text-secondary)',
                  wordBreak: 'break-word'
                }}
              >
                {forceDeletePrompt.reason}
              </div>
              <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  className="btn"
                  disabled={Boolean(busyBranch)}
                  onClick={() => setForceDeletePrompt(null)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={Boolean(busyBranch)}
                  onClick={() =>
                    void runDelete(forceDeletePrompt.branch, true)
                  }
                >
                  Force Delete (-D)
                </button>
              </div>
            </div>
          )}

          {pruneConfirm && (
            <div className="branch-force-banner">
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <AlertTriangle size={14} style={{ color: 'var(--status-d)' }} />
                <strong>Prune stale remote branches?</strong>
              </div>
              <div
                style={{
                  fontSize: '0.846rem',
                  color: 'var(--text-secondary)',
                  wordBreak: 'break-word'
                }}
              >
                GitSangam will contact the remote and remove local references to
                remote branches that no longer exist on the server. Nothing on
                the server is deleted.
              </div>
              <div
                style={{
                  display: 'flex',
                  gap: 6,
                  justifyContent: 'flex-end'
                }}
              >
                <button
                  type="button"
                  className="btn"
                  disabled={pruning}
                  onClick={() => setPruneConfirm(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={pruning}
                  onClick={() => void runPrune()}
                >
                  Prune remote branches
                </button>
              </div>
            </div>
          )}

          {pruneNotice && (
            <div
              className={`branch-force-banner${pruneNotice.kind === 'success' ? ' success' : ''}`}
              role="status"
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                {pruneNotice.kind === 'success' ? (
                  <Check size={14} style={{ color: 'var(--status-a)' }} />
                ) : (
                  <AlertTriangle
                    size={14}
                    style={{ color: 'var(--status-d)' }}
                  />
                )}
                <span
                  style={{
                    fontSize: '0.846rem',
                    color: 'var(--text-secondary)',
                    wordBreak: 'break-word',
                    flex: 1
                  }}
                >
                  {pruneNotice.message}
                </span>
                <button
                  type="button"
                  className="icon-btn"
                  style={{ width: 22, height: 22 }}
                  title="Dismiss"
                  onClick={() => setPruneNotice(null)}
                >
                  <X size={12} />
                </button>
              </div>
            </div>
          )}

          <div
            className="segmented"
            style={{ width: '100%' }}
            role="group"
            aria-label="Branch source"
          >
            <button
              type="button"
              style={{ flex: 1, justifyContent: 'center' }}
              className={source === 'local' ? 'active' : ''}
              aria-pressed={source === 'local'}
              onClick={() => setSource('local')}
            >
              Local
            </button>
            <button
              type="button"
              style={{ flex: 1, justifyContent: 'center' }}
              className={source === 'remote' ? 'active' : ''}
              aria-pressed={source === 'remote'}
              onClick={() => setSource('remote')}
            >
              Remote
            </button>
          </div>

          <div className="branch-list-scroll">
            {showError ? (
              <div className="empty-state" style={{ padding: 20 }}>
                <span>Could not load branches.</span>
                <button
                  type="button"
                  className="mini-btn"
                  onClick={reloadBranches}
                >
                  Retry
                </button>
              </div>
            ) : loadingLocal || loadingRemote ? (
              <div className="empty-state" style={{ padding: 20 }}>
                {loadingRemote ? 'Loading remote branches...' : 'Loading branches...'}
              </div>
            ) : shownBranches.length === 0 && hiddenCount === 0 ? (
              <div className="empty-state" style={{ padding: 20 }}>
                No matching branches found.
              </div>
            ) : isRemote ? (
              <>
                <div className="branch-list-heading">
                  <div className="workspace-dropdown-label">
                    {hiddenCount > 0
                      ? `Remote Branches (${filteredRemote.length} of ${remoteBranches.length} · last ${RECENT_BRANCH_DAYS} days first · type to search all)`
                      : `Remote Branches (${filteredRemote.length} · newest first)`}
                  </div>
                  <button
                    type="button"
                    className="mini-btn"
                    disabled={pruning || Boolean(busyBranch)}
                    title="Contact the remote and remove local references to remote branches that no longer exist on the server"
                    onClick={() => {
                      setPruneNotice(null);
                      setPruneConfirm(true);
                    }}
                  >
                    {pruning ? 'Pruning…' : 'Prune stale remote branches'}
                  </button>
                </div>
                {filteredRemote.map((b) => (
                  <div
                    key={`remote:${b.name}`}
                    className="branch-item-row"
                    onClick={() => {
                      if (!busyBranch) {
                        void runSwitch(b.name, { isRemote: true });
                      }
                    }}
                    title={`Remote branch ${b.name} (${b.relativeDate}) — click to checkout & track`}
                  >
                    <span className="workspace-recent-check" />
                    <GitBranch
                      size={13}
                      style={{ color: 'var(--text-muted)', flexShrink: 0 }}
                    />
                    <span className="workspace-recent-path">{b.name}</span>
                    {b.relativeDate && (
                      <span className="branch-date-label">
                        {b.relativeDate}
                      </span>
                    )}
                    <div
                      className="branch-row-actions"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        className="icon-btn"
                        style={{ width: 22, height: 22 }}
                        disabled={Boolean(busyBranch)}
                        title={`Compare "${b.name}" with current branch`}
                        onClick={() => {
                          onClose();
                          onCompareBranch(repo, b.name);
                        }}
                      >
                        <GitCompare size={12} />
                      </button>
                    </div>
                  </div>
                ))}
                {renderShowMore(remoteView)}
              </>
            ) : (
              <>
                <div className="workspace-dropdown-label">
                  {hiddenCount > 0
                    ? `Local Branches (${filteredLocal.length} of ${localBranches.length} · last ${RECENT_BRANCH_DAYS} days first · type to search all)`
                    : `Local Branches (${filteredLocal.length} · newest first)`}
                </div>
                {filteredLocal.map((b) => {
                  const isCurrent = b.name === currentBranch;
                  return (
                    <div
                      key={`local:${b.name}`}
                      className={`branch-item-row ${isCurrent ? 'active' : ''}`}
                      onClick={() => {
                        if (!isCurrent && !busyBranch) void runSwitch(b.name);
                      }}
                      title={
                        b.upstream
                          ? `Tracks ${b.upstream} (${b.relativeDate})`
                          : `Local-only branch (${b.relativeDate})`
                      }
                    >
                      <span className="workspace-recent-check">
                        {isCurrent && <Check size={12} />}
                      </span>
                      <GitBranch
                        size={13}
                        style={{
                          color: isCurrent
                            ? 'var(--accent)'
                            : 'var(--text-secondary)',
                          flexShrink: 0
                        }}
                      />
                      <span className="workspace-recent-path">{b.name}</span>
                      {renderSyncPill(b)}
                      {b.relativeDate && (
                        <span className="branch-date-label">
                          {b.relativeDate}
                        </span>
                      )}
                      {isCurrent ? (
                        <span className="count-pill">current</span>
                      ) : (
                        <div
                          className="branch-row-actions"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            className="icon-btn"
                            style={{ width: 22, height: 22 }}
                            disabled={Boolean(busyBranch)}
                            title={`Compare "${b.name}" with current branch`}
                            onClick={() => {
                              onClose();
                              onCompareBranch(repo, b.name);
                            }}
                          >
                            <GitCompare size={12} />
                          </button>
                          <button
                            type="button"
                            className="icon-btn"
                            style={{
                              width: 22,
                              height: 22,
                              color: 'var(--status-d)'
                            }}
                            disabled={Boolean(busyBranch)}
                            title={`Delete local branch "${b.name}" (git branch -d)`}
                            onClick={() => void runDelete(b.name, false)}
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
                {renderShowMore(localView)}
              </>
            )}
          </div>
        </div>

        <div className="settings-footer">
          <span
            style={{
              fontSize: '0.885rem',
              color: 'var(--text-secondary)'
            }}
          >
            Current: <strong>{currentBranch || repo.branch}</strong>
          </span>
          <button
            className="btn"
            disabled={Boolean(busyBranch) || pruning}
            onClick={onClose}
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
