import React, { useEffect, useState } from 'react';
import { AlertTriangle, GitCommitHorizontal, X } from 'lucide-react';
import { AmendInfo, RepoSummary } from '../../shared/types';
import { RepoActionContext } from './repoActionContext';

interface AmendModalProps {
  repo: RepoSummary;
  ctx: RepoActionContext;
  onClose: () => void;
}

export const AmendModal: React.FC<AmendModalProps> = ({ repo, ctx, onClose }) => {
  const [info, setInfo] = useState<AmendInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [includeStaged, setIncludeStaged] = useState(false);
  const [understood, setUnderstood] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    window.gitViewer
      .amendInfo(repo.path)
      .then((i) => {
        if (cancelled) return;
        setInfo(i);
        setMessage(i.message);
        setIncludeStaged(i.stagedFiles.length > 0);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Could not read the last commit');
      });
    return () => {
      cancelled = true;
    };
  }, [repo.path]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, busy]);

  const pushed = (info?.pushedTo.length ?? 0) > 0;
  const messageChanged = info ? message.trim() !== info.message.trim() : false;
  const stagedCount = info?.stagedFiles.length ?? 0;
  const hasWork = messageChanged || (includeStaged && stagedCount > 0);
  const canSubmit = Boolean(info) && !busy && message.trim().length > 0 && hasWork && (!pushed || understood);

  const submit = async () => {
    if (!info || !canSubmit) return;
    // Staged changes are folded into the commit: an unsaved editor buffer would be silently left out.
    if (!(await ctx.guard([repo.path]))) return;
    setBusy(true);
    try {
      const res = await window.gitViewer.amendCommit(repo.path, {
        message: messageChanged ? message : undefined,
        includeStaged
      });
      if (res.ok) {
        ctx.notify('success', `${repo.name}: ${res.summary}`);
        await ctx.refresh(true);
        onClose();
      } else {
        ctx.notify('error', `${repo.name}: ${res.summary}${res.error ? ` — ${res.error}` : ''}`);
        await ctx.refresh(false);
      }
    } catch (err) {
      ctx.notify('error', err instanceof Error ? err.message : 'Amend failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={() => !busy && onClose()}>
      <div className="modal-card adv-modal" onClick={(e) => e.stopPropagation()}>
        <div className="settings-modal-header">
          <div className="modal-title">
            <GitCommitHorizontal size={17} style={{ color: 'var(--accent)' }} />
            <span>Amend last commit — {repo.name}</span>
          </div>
          <button className="icon-btn" onClick={onClose} disabled={busy} title="Close (Esc)">
            <X size={16} />
          </button>
        </div>

        <div className="adv-body">
          {!info && !error && <div className="adv-hint">Reading the last commit…</div>}
          {error && <div className="adv-error">{error}</div>}

          {info && (
            <>
              <div className="adv-hint">
                Branch <b>{repo.branch}</b>, commit <span className="sha-pill">{info.shortSha}</span>
                {info.isMerge ? ' (merge commit: only the message can sensibly change)' : ''}
              </div>

              {pushed && (
                <div className="adv-warn" id="amend-pushed-warning">
                  <div>
                    <AlertTriangle size={14} style={{ verticalAlign: '-2px', color: 'var(--status-d)' }} />{' '}
                    <b>This commit is already pushed</b> (on {info.pushedTo.slice(0, 3).join(', ')}
                    {info.pushedTo.length > 3 ? ', …' : ''}).
                  </div>
                  <div>
                    Amending creates a different commit, so {info.pushedTo[0]} and your branch will diverge: publishing it
                    needs <code>git push --force-with-lease</code>, and anyone who already pulled the old commit will have to
                    reconcile.
                  </div>
                  <label className="adv-check" style={{ marginBottom: 0 }}>
                    <input
                      type="checkbox"
                      id="amend-understood"
                      checked={understood}
                      disabled={busy}
                      onChange={(e) => setUnderstood(e.target.checked)}
                    />
                    I understand, amend it anyway
                  </label>
                </div>
              )}

              <div className="adv-section">
                <h4>Message</h4>
                <textarea
                  id="amend-message"
                  className="adv-input"
                  rows={6}
                  value={message}
                  disabled={busy}
                  onChange={(e) => setMessage(e.target.value)}
                />
              </div>

              <div className="adv-section">
                <h4>Changes</h4>
                <label className="adv-check">
                  <input
                    type="checkbox"
                    id="amend-include-staged"
                    checked={includeStaged}
                    disabled={busy || stagedCount === 0}
                    onChange={(e) => setIncludeStaged(e.target.checked)}
                  />
                  Add the {stagedCount} staged file(s) to this commit
                </label>
                {stagedCount === 0 ? (
                  <div className="adv-hint">Nothing is staged. Stage files in the Changes tab first to add them to the commit.</div>
                ) : (
                  <div className="adv-pre" style={{ maxHeight: 120, overflowY: 'auto' }}>
                    {info.stagedFiles.join('\n')}
                  </div>
                )}
              </div>

              <div className="adv-actions">
                <span className="adv-hint">
                  {hasWork ? '' : 'Change the message or stage something to enable Amend.'}
                </span>
                <span style={{ display: 'flex', gap: 8 }}>
                  <button className="btn" onClick={onClose} disabled={busy}>
                    Cancel
                  </button>
                  <button className="btn btn-primary" id="amend-submit" disabled={!canSubmit} onClick={() => void submit()}>
                    {busy ? 'Amending…' : 'Amend Commit'}
                  </button>
                </span>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
