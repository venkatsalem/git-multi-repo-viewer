import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, RotateCcw, X } from 'lucide-react';
import { RepoSummary, ResetMode, ResetPreview } from '../../shared/types';
import { RepoActionContext } from './repoActionContext';

interface ResetRepoModalProps {
  repo: RepoSummary;
  ctx: RepoActionContext;
  onClose: () => void;
}

type ResetTargetKind = 'head' | 'previous' | 'upstream' | 'custom';

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

const MODES: Array<{
  value: ResetMode;
  label: string;
  description: string;
}> = [
  {
    value: 'soft',
    label: 'Soft',
    description:
      'Moves the branch only. The staging area and your files stay as they are; changes from dropped commits remain staged.'
  },
  {
    value: 'mixed',
    label: 'Mixed',
    description:
      'Moves the branch and resets the staging area. Working-tree files are untouched; dropped commit changes appear as unstaged changes.'
  },
  {
    value: 'hard',
    label: 'Hard',
    description:
      'Moves the branch, resets the staging area, and overwrites all tracked files with the target. Uncommitted tracked changes are permanently lost.'
  }
];

function errorMessage(err: unknown, fallback: string): string {
  if (typeof err === 'string' && err.trim()) return err;
  if (err instanceof Error && err.message.trim()) return err.message;
  return fallback;
}

export const ResetRepoModal: React.FC<ResetRepoModalProps> = ({
  repo,
  ctx,
  onClose
}) => {
  const [target, setTarget] = useState<ResetTargetKind>('head');
  const [customRef, setCustomRef] = useState('');
  const [mode, setMode] = useState<ResetMode>('mixed');
  const [preview, setPreview] = useState<ResetPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [understood, setUnderstood] = useState(false);
  const [busy, setBusy] = useState(false);

  const targetOptions = useMemo(() => {
    const options: Array<{
      kind: ResetTargetKind;
      label: string;
      description: string;
    }> = [
      {
        kind: 'head',
        label: 'Current commit (HEAD)',
        description:
          'Keep the branch where it is. Useful for unstaging or discarding local changes.'
      },
      {
        kind: 'previous',
        label: 'Previous commit (HEAD~1)',
        description:
          'Undo the latest commit. The selected mode decides whether its changes stay staged, unstaged, or are discarded.'
      }
    ];
    if (repo.upstream) {
      options.push({
        kind: 'upstream',
        label: `Upstream (${repo.upstream})`,
        description:
          'Move the branch to match its tracked remote branch, dropping local-only commits.'
      });
    }
    options.push({
      kind: 'custom',
      label: 'Another commit or ref',
      description:
        'Enter a commit SHA, branch, tag, or ref such as HEAD~2 or origin/main.'
    });
    return options;
  }, [repo.upstream]);

  const effectiveRef = useMemo(() => {
    if (target === 'head') return 'HEAD';
    if (target === 'previous') return 'HEAD~1';
    if (target === 'upstream') return '@{u}';
    return customRef.trim();
  }, [target, customRef]);

  useEffect(() => {
    setPreview(null);
    setPreviewError(null);
    setPreviewLoading(false);
    if (!effectiveRef) return;

    let cancelled = false;
    setPreviewLoading(true);
    const load = () => {
      window.gitViewer
        .resetPreview(repo.path, effectiveRef)
        .then((res) => {
          if (!cancelled) setPreview(res);
        })
        .catch((err: unknown) => {
          if (!cancelled) {
            setPreviewError(
              errorMessage(err, 'Could not inspect that commit or ref.')
            );
          }
        })
        .finally(() => {
          if (!cancelled) setPreviewLoading(false);
        });
    };
    // Give custom refs a moment so typing a SHA does not fire a request per key.
    const timer = window.setTimeout(load, target === 'custom' ? 350 : 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [repo.path, target, effectiveRef]);

  useEffect(() => {
    setUnderstood(false);
  }, [mode, target, effectiveRef]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose]);

  const dirtyCount = preview?.dirtyTrackedFiles ?? 0;
  const pushedDropped = preview?.commitsDroppedPushed ?? 0;
  const hardDataLoss = mode === 'hard' && dirtyCount > 0;
  const rewritesShared = pushedDropped > 0;
  const needsAck = Boolean(preview) && (hardDataLoss || rewritesShared);
  const canSubmit =
    Boolean(preview) &&
    !previewLoading &&
    !previewError &&
    !busy &&
    (!needsAck || understood);

  const modeInfo = MODES.find((m) => m.value === mode)!;

  const submit = async () => {
    if (!preview || !canSubmit) return;
    if (mode === 'hard' && !(await ctx.guard([repo.path]))) return;
    setBusy(true);
    try {
      const res = await window.gitViewer.resetBranch(
        repo.path,
        preview.sha,
        mode
      );
      if (res.ok) {
        ctx.notify('success', `${repo.name}: ${res.summary}`);
        onClose();
        void ctx.refresh(true);
      } else {
        ctx.notify(
          'error',
          `${repo.name}: ${res.summary}${res.error ? ` — ${res.error}` : ''}`
        );
      }
    } catch (err) {
      ctx.notify('error', errorMessage(err, 'Reset failed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={() => !busy && onClose()}>
      <div
        className="modal-card adv-modal"
        style={{ maxWidth: 720 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="settings-modal-header">
          <div className="modal-title">
            <RotateCcw size={17} style={{ color: 'var(--accent)' }} />
            <span>Reset branch — {repo.name}</span>
          </div>
          <button
            className="icon-btn"
            onClick={onClose}
            disabled={busy}
            title="Close (Esc)"
          >
            <X size={16} />
          </button>
        </div>

        <div className="adv-body">
          <div className="adv-hint">
            Branch <b>{repo.branch}</b>
            {repo.headSha && (
              <>
                {' '}
                at <span className="sha-pill">{repo.headSha.slice(0, 7)}</span>
              </>
            )}
            {repo.upstream ? ` — upstream ${repo.upstream}` : ' — no upstream configured'}
            .
            {(repo.ahead > 0 || repo.behind > 0) && (
              <>
                {' '}
                Currently {repo.ahead > 0 ? `${repo.ahead} ahead` : ''}
                {repo.ahead > 0 && repo.behind > 0 ? ' and ' : ''}
                {repo.behind > 0 ? `${repo.behind} behind` : ''}.
              </>
            )}
          </div>

          <div className="adv-section">
            <h4>Reset target</h4>
            <div className="adv-list">
              {targetOptions.map((opt) => (
                <label
                  key={opt.kind}
                  className={`adv-item ${target === opt.kind ? 'selected' : ''}`}
                >
                  <span className="adv-item-main" style={{ alignItems: 'flex-start' }}>
                    <input
                      type="radio"
                      name="reset-target"
                      checked={target === opt.kind}
                      disabled={busy}
                      onChange={() => setTarget(opt.kind)}
                      style={{ marginTop: 3 }}
                    />
                    <span style={{ minWidth: 0 }}>
                      <span className="adv-item-title" style={{ display: 'block' }}>
                        {opt.label}
                      </span>
                      <span className="adv-hint">{opt.description}</span>
                    </span>
                  </span>
                </label>
              ))}
            </div>
            {target === 'custom' && (
              <input
                className="adv-input"
                style={{ marginTop: 8, marginBottom: 0 }}
                value={customRef}
                disabled={busy}
                onChange={(e) => setCustomRef(e.target.value)}
                placeholder="Commit SHA, branch, tag, or ref (e.g. HEAD~2)"
                aria-label="Custom reset target"
              />
            )}
          </div>

          <div className="adv-section">
            <h4>Mode</h4>
            <div className="adv-list">
              {MODES.map((m) => (
                <label
                  key={m.value}
                  className={`adv-item ${mode === m.value ? 'selected' : ''}`}
                >
                  <span className="adv-item-main" style={{ alignItems: 'flex-start' }}>
                    <input
                      type="radio"
                      name="reset-mode"
                      checked={mode === m.value}
                      disabled={busy}
                      onChange={() => setMode(m.value)}
                      style={{ marginTop: 3 }}
                    />
                    <span style={{ minWidth: 0 }}>
                      <span
                        className="adv-item-title"
                        style={{
                          display: 'block',
                          color: m.value === 'hard' ? 'var(--status-d)' : undefined
                        }}
                      >
                        {m.label}
                      </span>
                      <span className="adv-hint">{m.description}</span>
                    </span>
                  </span>
                </label>
              ))}
            </div>
          </div>

          <div className="adv-section">
            <h4>What will happen</h4>
            {!effectiveRef && (
              <div className="adv-hint">
                Enter a commit or ref above to see what this reset would do.
              </div>
            )}
            {previewLoading && (
              <div className="adv-hint">Checking target…</div>
            )}
            {previewError && <div className="adv-error">{previewError}</div>}
            {preview && !previewLoading && (
              <>
                <div className="adv-hint">
                  Target <span className="sha-pill">{preview.shortSha}</span>{' '}
                  {preview.subject}
                </div>
                {preview.detached && (
                  <div className="adv-hint">
                    HEAD is detached, so this moves the detached HEAD rather
                    than a branch.
                  </div>
                )}
                {preview.commitsDropped === 0 && preview.commitsAdded === 0 ? (
                  <div className="adv-hint">
                    {preview.branch} already points at this commit; the branch
                    itself will not move.
                    {target === 'head' && mode === 'soft'
                      ? ' A soft reset here is a no-op.'
                      : ''}
                  </div>
                ) : (
                  <>
                    {preview.commitsDropped > 0 && (
                      <div className="adv-hint">
                        {plural(preview.commitsDropped, 'commit')} will be
                        removed from {preview.branch}
                        {mode === 'hard'
                          ? ' (recoverable only through git reflog unless overwritten later).'
                          : mode === 'soft'
                            ? '; their changes will remain staged.'
                            : '; their changes will remain in your working tree as unstaged changes.'}
                      </div>
                    )}
                    {preview.commitsAdded > 0 && (
                      <div className="adv-hint">
                        {plural(preview.commitsAdded, 'commit')} from the
                        target history will be added to {preview.branch}.
                      </div>
                    )}
                  </>
                )}
                {rewritesShared && (
                  <div className="adv-warn">
                    <div>
                      <AlertTriangle
                        size={14}
                        style={{ verticalAlign: '-2px', color: 'var(--status-d)' }}
                      />{' '}
                      <b>
                        {plural(pushedDropped, 'commit')} already on{' '}
                        {preview.upstream} will be removed.
                      </b>
                    </div>
                    <div>
                      Publishing this reset needs a force-push and rewrites
                      shared history. Anyone who already pulled those commits
                      will have to reconcile.
                    </div>
                  </div>
                )}
                {hardDataLoss && (
                  <div className="adv-warn">
                    <div>
                      <AlertTriangle
                        size={14}
                        style={{ verticalAlign: '-2px', color: 'var(--status-d)' }}
                      />{' '}
                      <b>
                        DATA LOSS: {plural(dirtyCount, 'tracked file')} with
                        uncommitted changes will be overwritten.
                      </b>
                    </div>
                    <div>
                      These changes cannot be recovered after a hard reset:
                    </div>
                    <pre className="adv-pre">
                      {preview.dirtyTrackedSample.join('\n')}
                      {dirtyCount > preview.dirtyTrackedSample.length
                        ? `\n… and ${dirtyCount - preview.dirtyTrackedSample.length} more`
                        : ''}
                    </pre>
                  </div>
                )}
                {mode !== 'hard' && dirtyCount > 0 && (
                  <div className="adv-hint">
                    {plural(dirtyCount, 'tracked file')} with uncommitted
                    changes will not be overwritten by a {modeInfo.label.toLowerCase()} reset
                    {mode === 'mixed'
                      ? '; staged changes will appear as unstaged changes'
                      : ''}
                    .
                  </div>
                )}
                {target === 'head' && mode === 'hard' && dirtyCount === 0 && (
                  <div className="adv-hint">
                    No tracked uncommitted changes were found. Hard reset will
                    still replace tracked files with the current commit and
                    leave untracked files alone.
                  </div>
                )}
              </>
            )}
          </div>

          {needsAck && (
            <label className="adv-check" style={{ marginBottom: 0 }}>
              <input
                type="checkbox"
                checked={understood}
                disabled={busy}
                onChange={(e) => setUnderstood(e.target.checked)}
              />
              {hardDataLoss && rewritesShared
                ? 'I understand uncommitted changes will be lost and this rewrites shared history'
                : hardDataLoss
                  ? 'I understand these uncommitted changes will be lost permanently'
                  : 'I understand this removes commits already on the upstream and rewrites shared history'}
            </label>
          )}

          <div className="adv-actions">
            <span className="adv-hint">
              Untracked files are never touched by a reset.
            </span>
            <span style={{ display: 'flex', gap: 8 }}>
              <button className="btn" onClick={onClose} disabled={busy}>
                Cancel
              </button>
              <button
                className={`btn ${mode === 'hard' ? 'btn-danger' : 'btn-primary'}`}
                disabled={!canSubmit}
                onClick={() => void submit()}
              >
                {busy
                  ? 'Resetting…'
                  : mode === 'hard'
                    ? 'Hard Reset'
                    : mode === 'mixed'
                      ? 'Mixed Reset'
                      : 'Soft Reset'}
              </button>
            </span>
          </div>
        </div>
      </div>
    </div>
  );
};
