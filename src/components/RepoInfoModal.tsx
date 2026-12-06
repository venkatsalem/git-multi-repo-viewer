import React, { useEffect, useMemo, useState } from 'react';
import { Copy, Info, X } from 'lucide-react';
import { RepoConfigEntry, RepoDetails, RepoSummary } from '../../shared/types';

interface RepoInfoModalProps {
  repo: RepoSummary;
  onClose: () => void;
}

const SCOPE_LABEL: Record<RepoConfigEntry['scope'], string> = {
  repository: 'this repo',
  global: 'global',
  system: 'system',
  command: 'command line',
  included: 'included file'
};

function formatBytes(n?: number): string {
  if (n === undefined) return '—';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}

function formatWhen(ms?: number): string {
  return ms ? new Date(ms).toLocaleString() : 'never';
}

export const RepoInfoModal: React.FC<RepoInfoModalProps> = ({ repo, onClose }) => {
  const [details, setDetails] = useState<RepoDetails | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    window.gitViewer
      .getRepoDetails(repo.path)
      .then((d) => {
        if (!cancelled) setDetails(d);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to read repository details');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [repo.path]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const copy = (text: string) => {
    void navigator.clipboard.writeText(text);
    setCopied(text);
    window.setTimeout(() => setCopied((c) => (c === text ? null : c)), 1200);
  };

  const Row = ({ label, value, note }: { label: string; value?: string; note?: string }) => (
    <div className="repo-info-row">
      <span className="repo-info-label">{label}</span>
      <span className="repo-info-value" title={value}>
        {value || <em className="repo-info-empty">not set</em>}
        {note && <span className="repo-info-note">{note}</span>}
      </span>
      {value ? (
        <button
          type="button"
          className="icon-btn repo-info-copy"
          title={copied === value ? 'Copied' : 'Copy'}
          onClick={() => copy(value)}
        >
          <Copy size={12} />
        </button>
      ) : (
        <span />
      )}
    </div>
  );

  const cfgRow = (label: string, e?: RepoConfigEntry) => (
    <Row label={label} value={e?.value} note={e ? ` (${SCOPE_LABEL[e.scope]})` : undefined} />
  );

  const asText = useMemo(() => {
    if (!details) return '';
    const lines: string[] = [
      `Repository: ${repo.name}`,
      `Path: ${details.topLevel}`,
      `Git dir: ${details.gitDir}`,
      `Branch: ${details.branch}${details.upstream ? ` -> ${details.upstream}` : ''}`,
      ...details.remotes.map((r) => `Remote ${r.name}: fetch ${r.fetchUrl} | push ${r.pushUrl}`),
      `user.name: ${details.user.name?.value ?? '(not set)'}`,
      `user.email: ${details.user.email?.value ?? '(not set)'}`,
      '',
      ...details.allConfig.map((c) => `${c.key}=${c.value}  [${SCOPE_LABEL[c.scope]}]`)
    ];
    return lines.join('\n');
  }, [details, repo.name]);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card repo-info-modal" onClick={(e) => e.stopPropagation()}>
        <div className="settings-modal-header">
          <div className="modal-title">
            <Info size={17} style={{ color: 'var(--accent)' }} />
            <span>Repository details — {repo.name}</span>
          </div>
          <button className="icon-btn" onClick={onClose} title="Close (Esc)">
            <X size={16} />
          </button>
        </div>

        <div className="repo-info-body">
          {!details && !error && <div className="empty-state">Reading repository…</div>}
          {error && <div className="empty-state">{error}</div>}

          {details && (
            <>
              <section>
                <h4>Identity</h4>
                {cfgRow('user.name', details.user.name)}
                {cfgRow('user.email', details.user.email)}
                {details.authorIdent && <Row label="Commits as (author)" value={details.authorIdent} />}
                {details.committerIdent && details.committerIdent !== details.authorIdent && (
                  <Row label="Commits as (committer)" value={details.committerIdent} />
                )}
                {details.identError && <div className="repo-info-warn">{details.identError}</div>}
              </section>

              <section>
                <h4>Remotes</h4>
                {details.remotes.length === 0 && (
                  <div className="repo-info-empty-line">No remotes configured (local-only repository).</div>
                )}
                {details.remotes.map((r) => (
                  <React.Fragment key={r.name}>
                    <Row label={`${r.name} (fetch)`} value={r.fetchUrl} />
                    {r.pushUrl && r.pushUrl !== r.fetchUrl && (
                      <Row label={`${r.name} (push)`} value={r.pushUrl} />
                    )}
                  </React.Fragment>
                ))}
              </section>

              <section>
                <h4>Branch &amp; HEAD</h4>
                <Row label="Current branch" value={details.branch} />
                <Row label="Upstream" value={details.upstream} />
                <Row label="Remote default branch" value={details.defaultBranch} />
                <Row label="Ahead / behind" value={`↑${repo.ahead}  ↓${repo.behind}`} />
                {details.head ? (
                  <>
                    <Row label="HEAD commit" value={details.head.sha} />
                    <Row label="Message" value={details.head.subject} />
                    <Row label="Author" value={`${details.head.author} <${details.head.email}>`} />
                    <Row label="Date" value={new Date(details.head.date).toLocaleString()} />
                  </>
                ) : (
                  <div className="repo-info-empty-line">No commits yet.</div>
                )}
              </section>

              <section>
                <h4>Location</h4>
                <Row label="Working folder" value={details.topLevel} />
                <Row label=".git directory" value={details.gitDir} />
                {details.commonDir !== details.gitDir && (
                  <Row label="Shared git dir (worktree)" value={details.commonDir} />
                )}
                <Row label="Bare repository" value={details.isBare ? 'yes' : 'no'} />
              </section>

              <section>
                <h4>Statistics</h4>
                <Row
                  label="Branches"
                  value={`${details.counts.localBranches} local, ${details.counts.remoteBranches} remote`}
                />
                <Row label="Tags" value={String(details.counts.tags)} />
                <Row label="Stashes" value={String(details.counts.stashes)} />
                <Row label="Worktrees" value={String(details.counts.worktrees)} />
                <Row label="Repository size" value={formatBytes(details.sizeBytes)} />
                <Row label="Last fetch" value={formatWhen(details.lastFetchMs)} />
              </section>

              {details.highlights.length > 0 && (
                <section>
                  <h4>Notable settings</h4>
                  {details.highlights.map((c, i) => (
                    <Row
                      key={`${c.key}-${i}`}
                      label={c.key}
                      value={c.value}
                      note={` (${SCOPE_LABEL[c.scope]})`}
                    />
                  ))}
                </section>
              )}

              <details className="repo-info-all">
                <summary>All effective git config ({details.allConfig.length})</summary>
                <div className="repo-info-config">
                  {details.allConfig.map((c, i) => (
                    <div className="repo-info-config-row" key={`${c.key}-${i}`} title={c.origin}>
                      <span className="repo-info-config-key">{c.key}</span>
                      <span className="repo-info-config-val">{c.value}</span>
                      <span className="repo-info-config-scope">{SCOPE_LABEL[c.scope]}</span>
                    </div>
                  ))}
                </div>
              </details>
              <div className="repo-info-foot">
                Passwords and tokens in URLs and settings are hidden.
              </div>
            </>
          )}
        </div>

        <div className="repo-info-actions">
          <button className="btn" disabled={!details} onClick={() => copy(asText)}>
            <Copy size={13} /> {copied === asText ? 'Copied' : 'Copy all as text'}
          </button>
          <button className="btn btn-primary" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
