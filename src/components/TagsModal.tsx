import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { CloudUpload, Tag, Trash2, X } from 'lucide-react';
import { GitOpResult, RepoSummary, TagEntry, TagListResult } from '../../shared/types';
import { RepoActionContext } from './repoActionContext';

export interface TagTarget {
  sha: string;
  label: string;
}

interface TagsModalProps {
  repos: RepoSummary[];
  initialRepoPath: string;
  /** Pre-selects a commit (from the Commit Explorer) as the tag target. */
  initialTarget?: TagTarget | null;
  ctx: RepoActionContext;
  onClose: () => void;
}

type RemoteState = 'same' | 'differs' | 'missing';

function formatWhen(ts: number): string {
  return ts ? new Date(ts * 1000).toLocaleDateString() : '';
}

export const TagsModal: React.FC<TagsModalProps> = ({
  repos,
  initialRepoPath,
  initialTarget,
  ctx,
  onClose
}) => {
  const [repoPath, setRepoPath] = useState(initialRepoPath);
  const repo = repos.find((r) => r.path === repoPath) ?? null;
  const repoName = repo?.name ?? repoPath;
  const [data, setData] = useState<TagListResult>({ tags: [], remotes: [] });
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState('');
  // create form
  const [name, setName] = useState('');
  const [message, setMessage] = useState('');
  const [target, setTarget] = useState<TagTarget | null>(initialTarget ?? null);
  // remote
  const [remote, setRemote] = useState('');
  const [remoteTags, setRemoteTags] = useState<Record<string, string> | null>(null);
  const [remoteStatus, setRemoteStatus] = useState<string>('');

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await window.gitViewer.tagList(repoPath);
      setData(res);
      setRemote((prev) => (prev && res.remotes.includes(prev) ? prev : res.defaultRemote ?? ''));
    } catch (err) {
      setData({ tags: [], remotes: [] });
      setLoadError(err instanceof Error ? err.message : 'Failed to read tags');
    } finally {
      setLoading(false);
    }
  }, [repoPath]);

  useEffect(() => {
    setRemoteTags(null);
    setRemoteStatus('');
    void load();
  }, [load]);

  useEffect(() => {
    setRemoteTags(null);
    setRemoteStatus('');
  }, [remote]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, busy]);

  const report = (res: GitOpResult) => {
    if (res.ok) ctx.notify('success', `${repoName}: ${res.summary}`);
    else ctx.notify('error', `${repoName}: ${res.summary}${res.error ? ` — ${res.error}` : ''}`);
  };

  const checkRemote = useCallback(async () => {
    if (!remote) return;
    setRemoteStatus('Checking…');
    try {
      setRemoteTags(await window.gitViewer.tagListRemote(repoPath, remote));
      setRemoteStatus('');
    } catch (err) {
      setRemoteTags(null);
      setRemoteStatus(err instanceof Error ? `Could not reach ${remote}: ${err.message}` : 'Could not reach the remote');
    }
  }, [repoPath, remote]);

  const run = async (op: () => Promise<GitOpResult>, afterOk?: () => void): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await op();
      report(res);
      if (res.ok) afterOk?.();
      await load();
      if (remoteTags) await checkRemote();
      void ctx.refresh(true);
    } catch (err) {
      ctx.notify('error', err instanceof Error ? err.message : 'Tag operation failed');
    } finally {
      setBusy(false);
    }
  };

  const confirm = async (message: string, detail: string, button: string): Promise<boolean> =>
    (await window.gitViewer.showMessage({
      type: 'warning',
      message,
      detail,
      buttons: [button, 'Cancel'],
      defaultId: 1,
      cancelId: 1
    })) === 0;

  const create = () =>
    run(
      () =>
        window.gitViewer.tagCreate(repoPath, {
          name,
          target: target?.sha,
          message: message.trim() || undefined
        }),
      () => {
        setName('');
        setMessage('');
        setTarget(null);
      }
    );

  const deleteLocal = async (t: TagEntry) => {
    const onRemote = remoteTags ? t.name in remoteTags : undefined;
    const ok = await confirm(
      `Delete local tag "${t.name}"?`,
      `The tag in ${repoName} will be removed${
        onRemote === false
          ? ', and it is NOT on the remote, so it will be gone for good'
          : onRemote === true
            ? ' (the copy on the remote stays)'
            : ' (this does not touch any remote copy)'
      }.\n\nIt pointed at ${t.commitSha.slice(0, 7)}.`,
      'Delete Tag'
    );
    if (ok) await run(() => window.gitViewer.tagDelete(repoPath, t.name));
  };

  const deleteOnRemote = async (t: TagEntry) => {
    const ok = await confirm(
      `Delete tag "${t.name}" on ${remote}?`,
      `The tag will be removed from the remote repository for everyone. People who already fetched it keep their local copy until they delete it.\n\nYour local tag is not changed.`,
      'Delete on Remote'
    );
    if (ok) await run(() => window.gitViewer.tagDeleteRemote(repoPath, remote, t.name));
  };

  const pushTag = async (t: TagEntry) => {
    if (remoteTags && t.name in remoteTags && remoteTags[t.name] !== t.objectSha) {
      const ok = await confirm(
        `Tag "${t.name}" differs on ${remote}`,
        'The remote has a tag with this name that points somewhere else. Pushing will be rejected by the remote unless it allows moving tags. Try anyway?',
        'Push'
      );
      if (!ok) return;
    }
    await run(() => window.gitViewer.tagPush(repoPath, remote, t.name));
  };

  const stateOf = (t: TagEntry): RemoteState | null => {
    if (!remoteTags) return null;
    const sha = remoteTags[t.name];
    if (!sha) return 'missing';
    return sha === t.objectSha ? 'same' : 'differs';
  };

  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return f
      ? data.tags.filter((t) => t.name.toLowerCase().includes(f) || t.subject.toLowerCase().includes(f))
      : data.tags;
  }, [data.tags, filter]);

  return (
    <div className="modal-backdrop" onClick={() => !busy && onClose()}>
      <div className="modal-card adv-modal" onClick={(e) => e.stopPropagation()}>
        <div className="settings-modal-header">
          <div className="modal-title">
            <Tag size={17} style={{ color: 'var(--accent)' }} />
            <span>Tags</span>
          </div>
          <button className="icon-btn" onClick={onClose} disabled={busy} title="Close (Esc)">
            <X size={16} />
          </button>
        </div>

        <div className="adv-body">
          <div className="adv-field-row">
            <label className="adv-label" htmlFor="tags-repo">Repository</label>
            <select
              id="tags-repo"
              className="compare-select"
              style={{ flex: 1, maxWidth: '100%' }}
              value={repoPath}
              disabled={busy}
              onChange={(e) => {
                setRepoPath(e.target.value);
                setTarget(null);
              }}
            >
              {repos.map((r) => (
                <option key={r.id} value={r.path}>
                  {r.name} ({r.branch})
                </option>
              ))}
            </select>
          </div>

          <div className="adv-section">
            <h4>Create tag</h4>
            <input
              className="adv-input"
              id="tag-name"
              placeholder="Tag name, e.g. v1.2.0"
              value={name}
              disabled={busy}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && name.trim()) void create();
              }}
            />
            <textarea
              className="adv-input"
              id="tag-message"
              rows={3}
              placeholder="Message (optional). Leave empty for a lightweight tag; fill it in for an annotated tag."
              value={message}
              disabled={busy}
              onChange={(e) => setMessage(e.target.value)}
            />
            <div className="adv-actions">
              <span className="adv-hint" id="tag-target-label">
                At:{' '}
                {target ? (
                  <>
                    <span className="sha-pill">{target.label}</span>{' '}
                    <button className="mini-btn" disabled={busy} onClick={() => setTarget(null)} title="Tag the current HEAD instead">
                      use HEAD
                    </button>
                  </>
                ) : (
                  <>current HEAD ({repo?.headSha?.slice(0, 7) ?? '?'}) — right-click a commit in Commit Explorer to tag it instead</>
                )}
              </span>
              <button className="btn btn-primary" disabled={busy || !name.trim()} onClick={() => void create()}>
                <Tag size={13} /> {message.trim() ? 'Create Annotated Tag' : 'Create Tag'}
              </button>
            </div>
          </div>

          <div className="adv-section">
            <h4>Tags ({data.tags.length})</h4>
            <div className="adv-field-row" style={{ marginBottom: 6 }}>
              <input
                className="adv-input"
                style={{ marginBottom: 0 }}
                placeholder="Filter…"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
              {data.remotes.length > 0 ? (
                <>
                  <select
                    className="compare-select"
                    value={remote}
                    disabled={busy}
                    onChange={(e) => setRemote(e.target.value)}
                    title="Remote used by Push / Delete on remote"
                  >
                    {data.remotes.map((r) => (
                      <option key={r} value={r}>{r}</option>
                    ))}
                  </select>
                  <button className="btn" disabled={busy || !remote} onClick={() => void checkRemote()} title="Ask the remote which tags it has">
                    Check remote
                  </button>
                </>
              ) : (
                <span className="adv-hint">No remote configured</span>
              )}
            </div>
            {remoteStatus && <div className="adv-hint" style={{ marginBottom: 4 }}>{remoteStatus}</div>}
            {loading && <div className="adv-hint">Reading tags…</div>}
            {loadError && <div className="adv-error">{loadError}</div>}
            {!loading && !loadError && shown.length === 0 && (
              <div className="adv-hint">{data.tags.length === 0 ? 'No tags in this repository.' : 'No tag matches the filter.'}</div>
            )}
            <div className="adv-list">
              {shown.map((t) => {
                const st = stateOf(t);
                return (
                  <div key={t.name} className="adv-item" data-tag={t.name}>
                    <div className="adv-item-main" style={{ cursor: 'default' }}>
                      <span className="adv-item-title" style={{ fontWeight: 600 }}>{t.name}</span>
                      <span className="tag-pill repo">{t.annotated ? 'annotated' : 'lightweight'}</span>
                      {st === 'same' && <span className="tag-pill baseline">on {remote}</span>}
                      {st === 'differs' && <span className="tag-pill unpushed">differs on {remote}</span>}
                      {st === 'missing' && <span className="tag-pill unpushed">local only</span>}
                    </div>
                    <div className="adv-item-meta">
                      <span className="sha-pill">{t.commitSha.slice(0, 7)}</span>
                      <span>{formatWhen(t.timestamp)}</span>
                      {t.tagger && <span>{t.tagger}</span>}
                      <span className="adv-item-title" title={t.subject}>{t.subject}</span>
                      <span className="adv-spacer" />
                      <button className="mini-btn" disabled={busy || !remote} onClick={() => void pushTag(t)} title={remote ? `Push to ${remote}` : 'No remote'}>
                        <CloudUpload size={10} /> Push
                      </button>
                      {st === 'same' || st === 'differs' ? (
                        <button className="mini-btn danger" disabled={busy} onClick={() => void deleteOnRemote(t)} title={`Delete this tag on ${remote}`}>
                          <Trash2 size={10} /> On remote
                        </button>
                      ) : null}
                      <button className="mini-btn danger" disabled={busy} onClick={() => void deleteLocal(t)} title="Delete the local tag">
                        <Trash2 size={10} /> Delete
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
