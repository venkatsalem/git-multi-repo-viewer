import React, { useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react';
import { VirtualList } from './VirtualList';
import { Copy, GitCommitHorizontal, History, X } from 'lucide-react';
import { FileBlameResult, FileHistoryEntry, RepoSummary } from '../../shared/types';

interface FileHistoryModalProps {
  repo: RepoSummary;
  filePath: string;
  initialTab?: 'history' | 'blame';
  /** Opens this commit's diff of the file in the viewer (the popup closes). */
  onOpenDiff: (entry: FileHistoryEntry) => void;
  onClose: () => void;
}

const HISTORY_LIMIT_STEPS = [100, 300, 1000, 2000];
const BLAME_ROW_HEIGHT = 22;

function formatDate(ts: number): string {
  return ts ? new Date(ts * 1000).toLocaleDateString() : '';
}

/** Stable pastel-ish colour per commit so runs of lines from one commit read as a block. */
function shade(sha: string): string {
  let h = 0;
  for (let i = 0; i < 8; i++) h = (h * 31 + sha.charCodeAt(i)) % 360;
  return `hsla(${h}, 55%, 55%, 0.13)`;
}

export const FileHistoryModal: React.FC<FileHistoryModalProps> = ({
  repo,
  filePath,
  initialTab = 'history',
  onOpenDiff,
  onClose
}) => {
  const [tab, setTab] = useState<'history' | 'blame'>(initialTab);
  const [history, setHistory] = useState<FileHistoryEntry[] | null>(null);
  const [historyLimitIdx, setHistoryLimitIdx] = useState(0);
  const [historyLoadingMore, setHistoryLoadingMore] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [selectedSha, setSelectedSha] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const deferredFilter = useDeferredValue(filter);
  const [copied, setCopied] = useState<string | null>(null);

  const [blameRev, setBlameRev] = useState<string | undefined>(undefined);
  /** The file's name at blameRev (it may have been renamed since). */
  const [blamePath, setBlamePath] = useState(filePath);
  const [blame, setBlame] = useState<FileBlameResult | null>(null);
  const [blameError, setBlameError] = useState<string | null>(null);
  const [blameLoading, setBlameLoading] = useState(false);
  const [blameSha, setBlameSha] = useState<string | null>(null);

  const historyLimit = HISTORY_LIMIT_STEPS[historyLimitIdx] ?? 100;

  useEffect(() => {
    setHistoryLimitIdx(0);
    setHistory(null);
  }, [repo.path, filePath]);

  useEffect(() => {
    let cancelled = false;
    setHistoryError(null);
    if (historyLimitIdx > 0) setHistoryLoadingMore(true);
    window.gitViewer
      .fileHistory(repo.path, filePath, historyLimit)
      .then((h) => {
        if (!cancelled) setHistory(h);
      })
      .catch((err: unknown) => {
        if (!cancelled) setHistoryError(err instanceof Error ? err.message : 'Failed to read the history');
      })
      .finally(() => {
        if (!cancelled) setHistoryLoadingMore(false);
      });
    return () => {
      cancelled = true;
    };
  }, [repo.path, filePath, historyLimit, historyLimitIdx]);

  useEffect(() => {
    if (tab !== 'blame') return;
    let cancelled = false;
    setBlameLoading(true);
    setBlame(null);
    setBlameError(null);
    setBlameSha(null);
    window.gitViewer
      .fileBlame(repo.path, blamePath, blameRev)
      .then((b) => {
        if (!cancelled) setBlame(b);
      })
      .catch((err: unknown) => {
        if (!cancelled) setBlameError(err instanceof Error ? err.message : 'Failed to blame the file');
      })
      .finally(() => {
        if (!cancelled) setBlameLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tab, repo.path, blamePath, blameRev]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const copy = useCallback((sha: string) => {
    void navigator.clipboard.writeText(sha);
    setCopied(sha);
    window.setTimeout(() => setCopied((c) => (c === sha ? null : c)), 1200);
  }, []);

  const shownHistory = useMemo(() => {
    const f = deferredFilter.trim().toLowerCase();
    if (!history || !f) return history ?? [];
    return history.filter(
      (e) =>
        e.subject.toLowerCase().includes(f) ||
        e.author.toLowerCase().includes(f) ||
        e.shortSha.toLowerCase().includes(f)
    );
  }, [history, deferredFilter]);

  const blameInfo = blame && blameSha ? blame.commits[blameSha] : null;
  const canLoadMoreHistory =
    Boolean(history) &&
    history!.length >= historyLimit &&
    historyLimitIdx < HISTORY_LIMIT_STEPS.length - 1;
  const getHistoryKey = useCallback((e: FileHistoryEntry) => e.sha, []);
  const renderHistoryRow = useCallback(
    (e: FileHistoryEntry) => (
      <div
        data-sha={e.sha}
        className={`adv-item${selectedSha === e.sha ? ' selected' : ''}`}
        onClick={() => setSelectedSha(e.sha)}
      >
        <div className="adv-item-main" style={{ cursor: 'pointer' }}>
          <span className="sha-pill">{e.shortSha}</span>
          <span className="adv-item-title" title={e.subject}>{e.subject}</span>
          {e.refs.map((r) => (
            <span key={r} className="tag-pill baseline">{r.replace(/^HEAD -> /, '')}</span>
          ))}
        </div>
        <div className="adv-item-meta">
          <span>{e.author}</span>
          <span>{formatDate(e.timestamp)}</span>
          <span className={`status-badge status-${e.status}`}>{e.status}</span>
          {e.oldPath && <span title={`${e.oldPath} → ${e.path}`}>renamed from {e.oldPath}</span>}
          <span className="adv-spacer" />
          <button className="mini-btn" title="Show what this commit changed in the file" onClick={(ev) => { ev.stopPropagation(); onOpenDiff(e); }}>
            Diff
          </button>
          <button
            className="mini-btn"
            title="Blame the file as of this commit"
            onClick={(ev) => {
              ev.stopPropagation();
              setBlamePath(e.path);
              setBlameRev(e.sha);
              setTab('blame');
            }}
          >
            Blame
          </button>
          <button className="mini-btn" title="Copy the commit SHA" onClick={(ev) => { ev.stopPropagation(); copy(e.sha); }}>
            <Copy size={10} /> {copied === e.sha ? 'Copied' : 'SHA'}
          </button>
        </div>
      </div>
    ),
    [selectedSha, copied, copy, onOpenDiff]
  );

  const getBlameKey = useCallback((_: FileBlameResult['lines'][number], idx: number) => idx, []);
  const renderBlameRow = useCallback(
    (l: FileBlameResult['lines'][number], idx: number) => {
      if (!blame) return null;
      const c = blame.commits[l.sha];
      const prev = idx > 0 ? blame.lines[idx - 1].sha : null;
      const first = prev !== l.sha;
      return (
        <div
          className={`blame-row${blameSha === l.sha ? ' selected' : ''}`}
          style={{ background: blameSha === l.sha ? undefined : shade(l.sha) }}
          onClick={() => setBlameSha(blameSha === l.sha ? null : l.sha)}
          title={c ? `${c.summary} — ${c.author}` : undefined}
        >
          <span className="blame-sha">{first ? (c?.uncommitted ? 'uncommitted' : l.sha.slice(0, 7)) : ''}</span>
          <span className="blame-author">{first ? c?.author : ''}</span>
          <span className="blame-date">{first && c ? formatDate(c.timestamp) : ''}</span>
          <span className="blame-no">{idx + 1}</span>
          <span className="blame-code">{l.content}</span>
        </div>
      );
    },
    [blame, blameSha]
  );

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card adv-modal adv-wide" style={{ height: '82vh' }} onClick={(e) => e.stopPropagation()}>
        <div className="settings-modal-header">
          <div className="modal-title" style={{ minWidth: 0 }}>
            <History size={17} style={{ color: 'var(--accent)', flexShrink: 0 }} />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={filePath}>
              {filePath} <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>— {repo.name}</span>
            </span>
          </div>
          <button className="icon-btn" onClick={onClose} title="Close (Esc)">
            <X size={16} />
          </button>
        </div>

        <div style={{ padding: '8px 16px 0' }}>
          <div className="segmented" style={{ width: 'fit-content' }}>
            <button className={tab === 'history' ? 'active' : ''} id="fh-tab-history" onClick={() => setTab('history')}>
              <GitCommitHorizontal size={12} /> History{history ? ` (${history.length})` : ''}
            </button>
            <button
              className={tab === 'blame' ? 'active' : ''}
              id="fh-tab-blame"
              onClick={() => {
                setBlameRev(undefined);
                setBlamePath(filePath);
                setTab('blame');
              }}
            >
              Blame
            </button>
          </div>
        </div>

        {tab === 'history' && (
          <div className="adv-body" style={{ flex: 1, minHeight: 0 }}>
            <input
              className="adv-input"
              style={{ marginBottom: 0 }}
              placeholder="Filter by message, author or SHA…"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
            {!history && !historyError && <div className="adv-hint">Reading history…</div>}
            {historyError && <div className="adv-error">{historyError}</div>}
            {history && history.length === 0 && (
              <div className="adv-hint">No commits touch this file (it may be new and uncommitted).</div>
            )}
            <VirtualList
              items={shownHistory}
              estimatedRowHeight={54}
              overscan={15}
              className="adv-list"
              id="fh-history-list"
              style={{ maxHeight: 'none', flex: 1 }}
              getKey={getHistoryKey}
              renderItem={renderHistoryRow}
            />
            {canLoadMoreHistory && (
              <button
                className="btn"
                style={{ margin: '8px auto', display: 'block', flexShrink: 0 }}
                disabled={historyLoadingMore}
                onClick={() => setHistoryLimitIdx((i) => Math.min(HISTORY_LIMIT_STEPS.length - 1, i + 1))}
              >
                {historyLoadingMore
                  ? 'Loading...'
                  : `Load more history (up to ${HISTORY_LIMIT_STEPS[historyLimitIdx + 1]})`}
              </button>
            )}
          </div>
        )}

        {tab === 'blame' && (
          <div className="adv-body" style={{ flex: 1, minHeight: 0 }}>
            <div className="adv-hint">
              {blameRev ? (
                <>
                  As of commit <span className="sha-pill">{blameRev.slice(0, 7)}</span>{' '}
                  <button
                    className="mini-btn"
                    onClick={() => {
                      setBlameRev(undefined);
                      setBlamePath(filePath);
                    }}
                  >
                    show current
                  </button>
                </>
              ) : (
                'Current file (including uncommitted edits).'
              )}
              {blame?.truncated && ` Showing the first ${blame.lines.length} lines (file is larger).`}
            </div>
            {blameLoading && <div className="adv-hint">Running git blame…</div>}
            {blameError && <div className="adv-error">{blameError}</div>}
            {blame && (
              <VirtualList
                items={blame.lines}
                rowHeight={BLAME_ROW_HEIGHT}
                overscan={30}
                className="blame-table"
                id="fh-blame-table"
                getKey={getBlameKey}
                renderItem={renderBlameRow}
              />
            )}
            {blame && (
              <div className="adv-hint" id="fh-blame-info" style={{ minHeight: 18 }}>
                {blameInfo && blameSha
                  ? `${blameInfo.uncommitted ? 'Not committed yet' : `${blameSha.slice(0, 7)} — ${blameInfo.summary}`} — ${blameInfo.author}, ${formatDate(blameInfo.timestamp)}`
                  : 'Click a line to highlight everything from the same commit.'}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
