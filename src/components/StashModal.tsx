import React, { useCallback, useEffect, useState } from 'react';
import { Archive, ArrowDownToLine, ArrowUpFromLine, Trash2, X } from 'lucide-react';
import { GitOpResult, RepoSummary, StashEntry } from '../../shared/types';
import { RepoActionContext } from './repoActionContext';

interface StashModalProps {
  repos: RepoSummary[];
  initialRepoPath: string;
  ctx: RepoActionContext;
  onClose: () => void;
}

function formatWhen(ts: number): string {
  return ts ? new Date(ts * 1000).toLocaleString() : '';
}

export const StashModal: React.FC<StashModalProps> = ({ repos, initialRepoPath, ctx, onClose }) => {
  const [repoPath, setRepoPath] = useState(initialRepoPath);
  const repo = repos.find((r) => r.path === repoPath) ?? null;
  const [stashes, setStashes] = useState<StashEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [includeUntracked, setIncludeUntracked] = useState(true);
  const [details, setDetails] = useState<{ sha: string; text: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      setStashes(await window.gitViewer.stashList(repoPath));
    } catch (err) {
      setStashes([]);
      setLoadError(err instanceof Error ? err.message : 'Failed to read the stash list');
    } finally {
      setLoading(false);
    }
  }, [repoPath]);

  useEffect(() => {
    setDetails(null);
    void load();
  }, [load]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, busy]);

  const repoName = repo?.name ?? repoPath;

  /** Runs one operation: guard, call, report, refresh both the list and the workspace. */
  const run = async (
    needsGuard: boolean,
    op: () => Promise<GitOpResult>
  ): Promise<boolean> => {
    if (busy) return false;
    if (needsGuard && !(await ctx.guard([repoPath]))) return false;
    setBusy(true);
    let ok = false;
    try {
      const res = await op();
      ok = res.ok;
      if (res.ok) ctx.notify('success', `${repoName}: ${res.summary}`);
      else ctx.notify('error', `${repoName}: ${res.summary}${res.error ? ` — ${res.error}` : ''}`);
      await Promise.all([load(), ctx.refresh(false)]);
    } catch (err) {
      ctx.notify('error', err instanceof Error ? err.message : 'Stash operation failed');
    } finally {
      setBusy(false);
    }
    return ok;
  };

  const doPush = async () => {
    const ok = await run(true, () =>
      window.gitViewer.stashPush(repoPath, { message, includeUntracked })
    );
    if (ok) setMessage('');
  };

  const doDrop = async (s: StashEntry) => {
    const answer = await window.gitViewer.showMessage({
      type: 'warning',
      message: `Drop ${s.ref}?`,
      detail:
        `"${s.message}" in ${repoName} will be deleted from the stash list and its changes will be lost.\n\n` +
        'Git keeps an unreachable copy for a while (git fsck --unreachable), but there is no undo here.',
      buttons: ['Drop Stash', 'Cancel'],
      defaultId: 1,
      cancelId: 1
    });
    if (answer !== 0) return;
    await run(false, () => window.gitViewer.stashDrop(repoPath, { index: s.index, sha: s.sha }));
  };

  const toggleDetails = async (s: StashEntry) => {
    if (details?.sha === s.sha) {
      setDetails(null);
      return;
    }
    try {
      const text = await window.gitViewer.stashShow(repoPath, { index: s.index, sha: s.sha });
      setDetails({ sha: s.sha, text: text || '(no file changes)' });
    } catch (err) {
      setDetails({ sha: s.sha, text: err instanceof Error ? err.message : 'Failed to read the stash' });
    }
  };

  const dirtyCount = repo?.changes.length ?? 0;
  const untrackedCount = repo?.changes.filter((c) => c.untracked).length ?? 0;

  return (
    <div className="modal-backdrop" onClick={() => !busy && onClose()}>
      <div className="modal-card adv-modal" onClick={(e) => e.stopPropagation()}>
        <div className="settings-modal-header">
          <div className="modal-title">
            <Archive size={17} style={{ color: 'var(--accent)' }} />
            <span>Stash</span>
          </div>
          <button className="icon-btn" onClick={onClose} disabled={busy} title="Close (Esc)">
            <X size={16} />
          </button>
        </div>

        <div className="adv-body">
          <div className="adv-field-row">
            <label className="adv-label" htmlFor="stash-repo">Repository</label>
            <select
              id="stash-repo"
              className="compare-select"
              style={{ flex: 1, maxWidth: '100%' }}
              value={repoPath}
              disabled={busy}
              onChange={(e) => setRepoPath(e.target.value)}
            >
              {repos.map((r) => (
                <option key={r.id} value={r.path}>
                  {r.name} ({r.branch}){r.changes.length > 0 ? ` — ${r.changes.length} change(s)` : ''}
                </option>
              ))}
            </select>
          </div>

          <div className="adv-section">
            <h4>Stash current changes</h4>
            <input
              className="adv-input"
              placeholder="Message (optional)"
              value={message}
              disabled={busy}
              onChange={(e) => setMessage(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && dirtyCount > 0) void doPush();
              }}
            />
            <label className="adv-check">
              <input
                type="checkbox"
                checked={includeUntracked}
                disabled={busy}
                onChange={(e) => setIncludeUntracked(e.target.checked)}
              />
              Include untracked files{untrackedCount > 0 ? ` (${untrackedCount})` : ''}
            </label>
            <div className="adv-actions">
              <span className="adv-hint">
                {dirtyCount === 0
                  ? 'Working tree is clean — nothing to stash.'
                  : `${dirtyCount} changed file(s) will be saved and the working tree reset to HEAD.`}
              </span>
              <button
                className="btn btn-primary"
                disabled={busy || dirtyCount === 0}
                onClick={() => void doPush()}
              >
                <Archive size={13} /> Stash Changes
              </button>
            </div>
          </div>

          <div className="adv-section">
            <h4>Stashes ({stashes.length})</h4>
            {loading && <div className="adv-hint">Reading stashes…</div>}
            {loadError && <div className="adv-error">{loadError}</div>}
            {!loading && !loadError && stashes.length === 0 && (
              <div className="adv-hint">No stashes in this repository.</div>
            )}
            <div className="adv-list">
              {stashes.map((s) => (
                <div key={s.sha} className="adv-item">
                  <div className="adv-item-main" onClick={() => void toggleDetails(s)} title="Click to show the files in this stash">
                    <span className="sha-pill">{s.ref}</span>
                    <span className="adv-item-title">{s.message || '(no message)'}</span>
                  </div>
                  <div className="adv-item-meta">
                    {s.branch && <span className="tag-pill repo">{s.branch}</span>}
                    <span>{formatWhen(s.timestamp)}</span>
                    <span className="adv-spacer" />
                    <button className="mini-btn" disabled={busy} title="Apply and keep the stash"
                      onClick={() => void run(true, () => window.gitViewer.stashApply(repoPath, { index: s.index, sha: s.sha }))}>
                      <ArrowDownToLine size={10} /> Apply
                    </button>
                    <button className="mini-btn" disabled={busy} title="Apply and remove the stash"
                      onClick={() => void run(true, () => window.gitViewer.stashPop(repoPath, { index: s.index, sha: s.sha }))}>
                      <ArrowUpFromLine size={10} /> Pop
                    </button>
                    <button className="mini-btn danger" disabled={busy} title="Delete this stash"
                      onClick={() => void doDrop(s)}>
                      <Trash2 size={10} /> Drop
                    </button>
                  </div>
                  {details?.sha === s.sha && <pre className="adv-pre">{details.text}</pre>}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
