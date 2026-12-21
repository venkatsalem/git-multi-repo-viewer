import { ContextMenu } from './ContextMenu';
import { RepoStar, StarredOnlyButton } from './StarControls';
import React, { useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FileX2,
  FolderOpen,
  FolderTree,
  GitBranch,
  GitCompare,
  List,
  RefreshCw,
  RotateCcw,
  Search,
  SquareMinus,
  SquarePlus,
  Terminal,
  Upload,
  Info,
  Archive,
  History,
  PenLine,
  Tag
} from 'lucide-react';
import { FileEntry, IgnoreTarget, RepoSummary } from '../../shared/types';
import {
  getTreeDirKeys,
  TreeOrListRenderer,
  ViewMode
} from './TreeOrListRenderer';
import { revealInFileManagerLabel } from '../utils/platform';

interface FileExplorerSidebarProps {
  repos: RepoSummary[];
  viewMode: ViewMode;
  onChangeViewMode: (m: ViewMode) => void;
  selectedFileKey: string | null;
  onSelectFile: (repo: RepoSummary, filePath: string) => void;
  onCompareVsHead: (repo: RepoSummary, filePath: string) => void;
  onCompareWithA: (repo: RepoSummary, filePath: string) => void;
  onCompareWithB: (repo: RepoSummary, filePath: string) => void;
  onOpenRepoInNewWindow: (repoPath: string) => void;
  onReorderRepo: (
    sourceRepoId: string,
    targetRepoId: string,
    position: 'before' | 'after'
  ) => void;
  onIgnorePattern: (
    repo: RepoSummary,
    pattern: string,
    target: IgnoreTarget,
    untrackPaths?: string[]
  ) => Promise<void>;
  onSkipWorktree: (
    repo: RepoSummary,
    paths: string[],
    skip: boolean
  ) => Promise<void>;
  onRemoteAction: (
    repo: RepoSummary,
    action: 'fetch' | 'pull' | 'push'
  ) => Promise<void>;
  onRestoreSkipWorktreeRepo: (repo: RepoSummary) => Promise<void>;
  onOpenBranchModal: (repo: RepoSummary) => void;
  onOpenRepoInfo: (repo: RepoSummary) => void;
  onOpenStash: (repo: RepoSummary) => void;
  onOpenTags: (repo: RepoSummary) => void;
  onAmendLastCommit: (repo: RepoSummary) => void;
  onOpenResetRepo: (repo: RepoSummary) => void;
  starredIds: Set<string>;
  starredOnly: boolean;
  onToggleStar: (repo: RepoSummary) => void;
  onToggleStarredOnly: () => void;
  onOpenFileHistory: (repo: RepoSummary, filePath: string, tab?: 'history' | 'blame') => void;
  onOpenBranchCompare: (repo: RepoSummary) => void;
  onCompareWithBranch: (repo: RepoSummary, filePath: string) => void;
}

function joinRepoFilePath(repoPath: string, filePath: string): string {
  const base = repoPath.replace(/[\\/]+$/, '');
  return `${base}/${filePath}`;
}

interface FileExplorerRepoGroupProps {
  repo: RepoSummary;
  files: FileEntry[] | undefined;
  isLoading: boolean;
  isExpanded: boolean;
  filterQuery: string;
  viewMode: ViewMode;
  selectedFileKey: string | null;
  expandedDirs: Set<string>;
  canDrag: boolean;
  draggedRepoId: string | null;
  dropPosition: 'before' | 'after' | null;
  isStarred: boolean;
  onToggleRepo: (repoId: string) => void;
  onToggleDir: (dirKey: string) => void;
  onToggleStar: (repo: RepoSummary) => void;
  onOpenBranchModal: (repo: RepoSummary) => void;
  onOpenRepoInfo: (repo: RepoSummary) => void;
  onSelectFile: (repo: RepoSummary, filePath: string) => void;
  onCompareVsHead: (repo: RepoSummary, filePath: string) => void;
  onDragStartRepo: (repoId: string, e: React.DragEvent) => void;
  onDragOverRepo: (repoId: string, e: React.DragEvent) => void;
  onDragLeaveRepo: (repoId: string, e: React.DragEvent) => void;
  onDropRepo: (repoId: string, e: React.DragEvent) => void;
  onDragEndRepo: () => void;
  onRepoContextMenu: (e: React.MouseEvent, repo: RepoSummary) => void;
  onFileContextMenu: (e: React.MouseEvent, repo: RepoSummary, filePath: string) => void;
}

const FileExplorerRepoGroup: React.FC<FileExplorerRepoGroupProps> = React.memo(({
  repo,
  files,
  isLoading,
  isExpanded,
  filterQuery,
  viewMode,
  selectedFileKey,
  expandedDirs,
  canDrag,
  draggedRepoId,
  dropPosition,
  isStarred,
  onToggleRepo,
  onToggleDir,
  onToggleStar,
  onOpenBranchModal,
  onOpenRepoInfo,
  onSelectFile,
  onCompareVsHead,
  onDragStartRepo,
  onDragOverRepo,
  onDragLeaveRepo,
  onDropRepo,
  onDragEndRepo,
  onRepoContextMenu,
  onFileContextMenu
}) => {
  const allFiles = files ?? [];
  const filtered = useMemo(() => {
    if (!isExpanded) return [];
    if (filterQuery) {
      return allFiles
        .filter((f) => f.path.toLowerCase().includes(filterQuery))
        .slice(0, 400);
    }
    return allFiles.slice(0, 1500);
  }, [isExpanded, filterQuery, allFiles]);

  const statusLookup = useMemo(
    () => (isExpanded ? new Map(repo.changes.map((c) => [c.path, c.status])) : null),
    [isExpanded, repo.changes]
  );

  const isDirtyOrAhead = repo.changes.length > 0 || repo.ahead > 0;
  const dropClass = dropPosition ? `drop-${dropPosition}` : '';

  const getKey = useCallback((f: FileEntry) => `${repo.id}::${f.path}`, [repo.id]);
  const getPath = useCallback((f: FileEntry) => f.path, []);
  const handleSelect = useCallback(
    (f: FileEntry) => onSelectFile(repo, f.path),
    [onSelectFile, repo]
  );
  const handleItemContextMenu = useCallback(
    (e: React.MouseEvent, f: FileEntry) => onFileContextMenu(e, repo, f.path),
    [onFileContextMenu, repo]
  );
  const renderSuffix = useCallback(
    (f: FileEntry) => {
      const st = statusLookup?.get(f.path);
      return st ? <span className={`status-badge status-${st}`}>{st}</span> : null;
    },
    [statusLookup]
  );
  const renderActions = useCallback(
    (f: FileEntry) => (
      <button
        type="button"
        className="mini-btn"
        title="Diff against HEAD"
        onClick={() => onCompareVsHead(repo, f.path)}
      >
        Diff
      </button>
    ),
    [onCompareVsHead, repo]
  );

  return (
    <div className={`repo-group ${dropClass}`.trim()}>
      <div
        className={`repo-header ${isDirtyOrAhead ? 'repo-dirty' : 'repo-clean'}`}
        draggable={canDrag}
        onDragStart={(e) => onDragStartRepo(repo.id, e)}
        onDragOver={(e) => {
          if (!draggedRepoId || draggedRepoId === repo.id) return;
          onDragOverRepo(repo.id, e);
        }}
        onDragLeave={(e) => onDragLeaveRepo(repo.id, e)}
        onDrop={(e) => onDropRepo(repo.id, e)}
        onDragEnd={onDragEndRepo}
        onContextMenu={(e) => onRepoContextMenu(e, repo)}
        onClick={() => onToggleRepo(repo.id)}
      >
        {isExpanded ? (
          <ChevronDown size={14} style={{ flexShrink: 0 }} />
        ) : (
          <ChevronRight size={14} style={{ flexShrink: 0 }} />
        )}
        <span className="repo-name" title={repo.path}>
          {repo.name}
        </span>
        <button
          type="button"
          className="branch-tag clickable"
          title={`${repo.branch} — Click to switch or create branch`}
          onClick={(e) => {
            e.stopPropagation();
            onOpenBranchModal(repo);
          }}
        >
          <GitBranch size={10} />
          {repo.branch}
        </button>
        <RepoStar starred={isStarred} onToggle={() => onToggleStar(repo)} />
        <button
          type="button"
          className="icon-btn"
          title="Repository details (remote URL, user, email...)"
          style={{ padding: 2 }}
          onClick={(e) => {
            e.stopPropagation();
            onOpenRepoInfo(repo);
          }}
        >
          <Info size={12} />
        </button>
        <span style={{ flex: 1 }} />
        {repo.behind > 0 && (
          <span
            className="count-pill behind"
            title={`${repo.behind} incoming commit(s) behind upstream`}
          >
            ↓{repo.behind}
          </span>
        )}
        {isLoading ? (
          <span className="count-pill">...</span>
        ) : files ? (
          <span className="count-pill">{allFiles.length}</span>
        ) : null}
      </div>

      {isExpanded && (
        <TreeOrListRenderer
          items={filtered}
          viewMode={filterQuery ? 'list' : viewMode}
          getKey={getKey}
          getPath={getPath}
          selectedKey={selectedFileKey}
          expandedDirs={expandedDirs}
          onToggleDir={onToggleDir}
          dirKeyPrefix={`files:${repo.id}`}
          onSelect={handleSelect}
          onItemContextMenu={handleItemContextMenu}
          renderSuffix={renderSuffix}
          renderActions={renderActions}
        />
      )}
    </div>
  );
});

export const FileExplorerSidebar: React.FC<FileExplorerSidebarProps> = React.memo(({
  repos,
  viewMode,
  onChangeViewMode,
  selectedFileKey,
  onSelectFile,
  onCompareVsHead,
  onCompareWithA,
  onCompareWithB,
  onOpenRepoInNewWindow,
  onReorderRepo,
  onIgnorePattern,
  onSkipWorktree,
  onRemoteAction,
  onRestoreSkipWorktreeRepo,
  onOpenBranchModal,
  onOpenRepoInfo,
  onOpenStash,
  onOpenTags,
  onAmendLastCommit,
  onOpenResetRepo,
  starredIds,
  starredOnly,
  onToggleStar,
  onToggleStarredOnly,
  onOpenFileHistory,
  onOpenBranchCompare,
  onCompareWithBranch
}) => {
  const [selectedRepoId, setSelectedRepoId] = useState<string>('ALL');
  const [filterText, setFilterText] = useState('');
  const deferredFilterText = useDeferredValue(filterText);
  const [filesByRepo, setFilesByRepo] = useState<Record<string, FileEntry[]>>({});
  const [loadingRepos, setLoadingRepos] = useState<Set<string>>(new Set());
  const [expandedRepos, setExpandedRepos] = useState<Set<string>>(new Set());
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(new Set());
  const [fileContextMenu, setFileContextMenu] = useState<{
    x: number;
    y: number;
    repo: RepoSummary;
    filePath: string;
  } | null>(null);
  const [repoContextMenu, setRepoContextMenu] = useState<{
    x: number;
    y: number;
    repo: RepoSummary;
  } | null>(null);
  const [draggedRepoId, setDraggedRepoId] = useState<string | null>(null);
  const [dropIndicator, setDropIndicator] = useState<{
    repoId: string;
    position: 'before' | 'after';
  } | null>(null);

  useEffect(() => {
    if (!fileContextMenu && !repoContextMenu) return;
    const close = () => {
      setFileContextMenu(null);
      setRepoContextMenu(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [fileContextMenu, repoContextMenu]);

  const loadRepoFiles = async (repo: RepoSummary): Promise<FileEntry[]> => {
    if (filesByRepo[repo.id]) return filesByRepo[repo.id];
    if (loadingRepos.has(repo.id)) return [];
    setLoadingRepos((prev) => new Set(prev).add(repo.id));
    try {
      const files = await window.gitViewer.listRepoFiles(repo.path);
      setFilesByRepo((prev) => ({ ...prev, [repo.id]: files }));
      return files;
    } finally {
      setLoadingRepos((prev) => {
        const next = new Set(prev);
        next.delete(repo.id);
        return next;
      });
    }
  };

  // Load files only when a repo is expanded or explicitly selected in dropdown
  useEffect(() => {
    for (const repo of repos) {
      if (selectedRepoId === repo.id || expandedRepos.has(repo.id)) {
        void loadRepoFiles(repo);
      }
    }
  }, [repos, selectedRepoId, expandedRepos]);

  const visibleRepos = useMemo(() => {
    if (selectedRepoId === 'ALL') return repos;
    return repos.filter((r) => r.id === selectedRepoId);
  }, [repos, selectedRepoId]);

  const toggleRepo = useCallback((repoId: string) => {
    setExpandedRepos((prev) => {
      const next = new Set(prev);
      if (next.has(repoId)) next.delete(repoId);
      else next.add(repoId);
      return next;
    });
  }, []);

  const toggleDir = useCallback((dirKey: string) => {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirKey)) next.delete(dirKey);
      else next.add(dirKey);
      return next;
    });
  }, []);

  const handleDragStartRepo = useCallback((repoId: string, e: React.DragEvent) => {
    setDraggedRepoId(repoId);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', repoId);
  }, []);

  const handleDragOverRepo = useCallback((repoId: string, e: React.DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const rect = e.currentTarget.getBoundingClientRect();
    const position = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
    setDropIndicator((prev) =>
      prev?.repoId === repoId && prev.position === position
        ? prev
        : { repoId, position }
    );
  }, []);

  const handleDragLeaveRepo = useCallback((repoId: string, e: React.DragEvent) => {
    if (
      e.relatedTarget instanceof Node &&
      e.currentTarget.contains(e.relatedTarget)
    ) {
      return;
    }
    setDropIndicator((prev) => (prev?.repoId === repoId ? null : prev));
  }, []);

  const handleDropRepo = useCallback(
    (repoId: string, e: React.DragEvent) => {
      e.preventDefault();
      const sourceId = draggedRepoId || e.dataTransfer.getData('text/plain');
      const rect = e.currentTarget.getBoundingClientRect();
      const position = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
      setDraggedRepoId(null);
      setDropIndicator(null);
      if (sourceId && sourceId !== repoId) {
        onReorderRepo(sourceId, repoId, position);
      }
    },
    [draggedRepoId, onReorderRepo]
  );

  const handleDragEndRepo = useCallback(() => {
    setDraggedRepoId(null);
    setDropIndicator(null);
  }, []);

  const handleRepoContextMenu = useCallback(
    (e: React.MouseEvent, repo: RepoSummary) => {
      e.preventDefault();
      e.stopPropagation();
      setFileContextMenu(null);
      const x = Math.min(e.clientX, window.innerWidth - 220);
      const y = Math.min(e.clientY, window.innerHeight - 190);
      setRepoContextMenu({ x, y, repo });
    },
    []
  );

  const handleFileContextMenu = useCallback(
    (e: React.MouseEvent, repo: RepoSummary, filePath: string) => {
      e.preventDefault();
      e.stopPropagation();
      setRepoContextMenu(null);
      const rect = e.currentTarget.getBoundingClientRect();
      const x = e.clientX || rect.right;
      const y = e.clientY || rect.bottom;
      setFileContextMenu({ x, y, repo, filePath });
    },
    []
  );

  const handleExpandAll = async () => {
    const repoIds = new Set(visibleRepos.map((r) => r.id));
    setExpandedRepos(repoIds);

    const results = await Promise.all(
      visibleRepos.map(async (r) => ({
        repo: r,
        files: await loadRepoFiles(r)
      }))
    );

    const allDirKeys = new Set<string>();
    for (const { repo, files } of results) {
      for (const k of getTreeDirKeys(
        files.slice(0, 1500),
        (f) => f.path,
        `files:${repo.id}`
      )) {
        allDirKeys.add(k);
      }
    }
    setExpandedDirs(allDirKeys);
  };

  const handleCollapseAll = () => {
    setExpandedRepos(new Set());
    setExpandedDirs(new Set());
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div className="sidebar-header">
        <span className="sidebar-title">File Explorer</span>
        <div className="sidebar-toolbar">
          <div className="segmented" title="Switch Tree / List view">
            <button
              className={viewMode === 'tree' ? 'active' : ''}
              onClick={() => onChangeViewMode('tree')}
            >
              <FolderTree size={12} /> Tree
            </button>
            <button
              className={viewMode === 'list' ? 'active' : ''}
              onClick={() => onChangeViewMode('list')}
            >
              <List size={12} /> List
            </button>
          </div>
          <StarredOnlyButton
            starredOnly={starredOnly}
            starredCount={starredIds.size}
            onToggle={onToggleStarredOnly}
          />
          <button
            className="icon-btn"
            title="Expand All Repos & Folders"
            onClick={() => void handleExpandAll()}
          >
            <SquarePlus size={14} />
          </button>
          <button
            className="icon-btn"
            title="Collapse All Repos & Folders"
            onClick={handleCollapseAll}
          >
            <SquareMinus size={14} />
          </button>
        </div>
      </div>

      <div style={{ padding: '6px 8px 0 8px' }}>
        <select
          className="compare-select"
          style={{ width: '100%', maxWidth: '100%' }}
          value={selectedRepoId}
          onChange={(e) => {
            const val = e.target.value;
            setSelectedRepoId(val);
            if (val !== 'ALL') {
              setExpandedRepos((prev) => new Set(prev).add(val));
            }
          }}
        >
          <option value="ALL">All Repositories ({repos.length})</option>
          {repos.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name} ({r.branch})
            </option>
          ))}
        </select>
      </div>

      <div className="search-box">
        <Search size={13} style={{ color: 'var(--text-muted)' }} />
        <input
          value={filterText}
          onChange={(e) => setFilterText(e.target.value)}
          placeholder="Search files in expanded repos..."
        />
      </div>

      <div className="sidebar-scroll">
        {visibleRepos.map((repo) => {
          const isExpanded =
            selectedRepoId === repo.id || expandedRepos.has(repo.id);
          const scopedSelectedKey = selectedFileKey?.startsWith(`${repo.id}::`)
            ? selectedFileKey
            : null;
          return (
            <FileExplorerRepoGroup
              key={repo.id}
              repo={repo}
              files={filesByRepo[repo.id]}
              isLoading={loadingRepos.has(repo.id)}
              isExpanded={isExpanded}
              filterQuery={deferredFilterText.trim().toLowerCase()}
              viewMode={viewMode}
              selectedFileKey={scopedSelectedKey}
              expandedDirs={expandedDirs}
              canDrag={visibleRepos.length > 1}
              draggedRepoId={draggedRepoId}
              dropPosition={
                dropIndicator?.repoId === repo.id ? dropIndicator.position : null
              }
              isStarred={starredIds.has(repo.id)}
              onToggleRepo={toggleRepo}
              onToggleDir={toggleDir}
              onToggleStar={onToggleStar}
              onOpenBranchModal={onOpenBranchModal}
              onOpenRepoInfo={onOpenRepoInfo}
              onSelectFile={onSelectFile}
              onCompareVsHead={onCompareVsHead}
              onDragStartRepo={handleDragStartRepo}
              onDragOverRepo={handleDragOverRepo}
              onDragLeaveRepo={handleDragLeaveRepo}
              onDropRepo={handleDropRepo}
              onDragEndRepo={handleDragEndRepo}
              onRepoContextMenu={handleRepoContextMenu}
              onFileContextMenu={handleFileContextMenu}
            />
          );
        })}
      </div>

      {fileContextMenu && (
        <ContextMenu x={fileContextMenu.x} y={fileContextMenu.y}>
          <button
            className="context-menu-item"
            onClick={() => {
              onSelectFile(fileContextMenu.repo, fileContextMenu.filePath);
              setFileContextMenu(null);
            }}
          >
            <Eye size={14} /> Open File
          </button>

          <button
            className="context-menu-item"
            onClick={() => {
              onCompareVsHead(fileContextMenu.repo, fileContextMenu.filePath);
              setFileContextMenu(null);
            }}
          >
            Diff against HEAD
          </button>

          <button
            className="context-menu-item"
            onClick={() => {
              onCompareWithBranch(fileContextMenu.repo, fileContextMenu.filePath);
              setFileContextMenu(null);
            }}
          >
            <GitCompare size={14} /> Compare with Branch...
          </button>

          <button
            className="context-menu-item"
            onClick={() => {
              onCompareWithA(fileContextMenu.repo, fileContextMenu.filePath);
              setFileContextMenu(null);
            }}
          >
            Set as Compare Left (A)
          </button>

          <button
            className="context-menu-item"
            onClick={() => {
              onCompareWithB(fileContextMenu.repo, fileContextMenu.filePath);
              setFileContextMenu(null);
            }}
          >
            Set as Compare Right (B)
          </button>

          <button
            className="context-menu-item"
            onClick={() => {
              const { repo, filePath } = fileContextMenu;
              setFileContextMenu(null);
              onOpenFileHistory(repo, filePath, 'history');
            }}
          >
            <History size={14} /> File History...
          </button>

          <button
            className="context-menu-item"
            onClick={() => {
              const { repo, filePath } = fileContextMenu;
              setFileContextMenu(null);
              onOpenFileHistory(repo, filePath, 'blame');
            }}
          >
            <History size={14} /> Blame...
          </button>

          <button
            className="context-menu-item"
            onClick={() => {
              void navigator.clipboard.writeText(fileContextMenu.filePath);
              setFileContextMenu(null);
            }}
          >
            <Copy size={14} /> Copy Relative Path
          </button>

          <div className="context-menu-divider" />

          <button
            className="context-menu-item"
            onClick={() => {
              const { repo, filePath } = fileContextMenu;
              setFileContextMenu(null);
              void onIgnorePattern(repo, filePath, 'exclude', [filePath]);
            }}
          >
            <EyeOff size={14} /> Ignore Locally & Untrack (.git/info/exclude)
          </button>

          <button
            className="context-menu-item"
            onClick={() => {
              const { repo, filePath } = fileContextMenu;
              setFileContextMenu(null);
              void onIgnorePattern(repo, filePath, 'gitignore', [filePath]);
            }}
          >
            <FileX2 size={14} /> Add to .gitignore & Untrack
          </button>

          <button
            className="context-menu-item"
            onClick={() => {
              const { repo, filePath } = fileContextMenu;
              setFileContextMenu(null);
              void onSkipWorktree(repo, [filePath], true);
            }}
          >
            <EyeOff size={14} /> Ignore Local Edits (--skip-worktree)
          </button>

          <div className="context-menu-divider" />

          <button
            className="context-menu-item"
            onClick={() => {
              const target = joinRepoFilePath(
                fileContextMenu.repo.path,
                fileContextMenu.filePath
              );
              setFileContextMenu(null);
              void window.gitViewer.showInExplorer(target, true);
            }}
          >
            <FolderOpen size={14} /> {revealInFileManagerLabel}
          </button>

          <button
            className="context-menu-item"
            onClick={() => {
              const target = joinRepoFilePath(
                fileContextMenu.repo.path,
                fileContextMenu.filePath
              );
              setFileContextMenu(null);
              void window.gitViewer.openTerminal(target);
            }}
          >
            <Terminal size={14} /> Open Terminal Here
          </button>
        </ContextMenu>
      )}

      {repoContextMenu && (
        <ContextMenu x={repoContextMenu.x} y={repoContextMenu.y}>
          <button
            className="context-menu-item"
            onClick={() => {
              const repo = repoContextMenu.repo;
              setRepoContextMenu(null);
              onOpenBranchModal(repo);
            }}
          >
            <GitBranch size={14} /> Switch / Manage Branches...
          </button>

          <button
            className="context-menu-item"
            onClick={() => {
              const repo = repoContextMenu.repo;
              setRepoContextMenu(null);
              onOpenRepoInfo(repo);
            }}
          >
            <Info size={14} /> Repository Details...
          </button>

          <button
            className="context-menu-item"
            onClick={() => {
              const repo = repoContextMenu.repo;
              setRepoContextMenu(null);
              onOpenStash(repo);
            }}
          >
            <Archive size={14} /> Stash / Manage Stashes...
          </button>

          <button
            className="context-menu-item"
            onClick={() => {
              const repo = repoContextMenu.repo;
              setRepoContextMenu(null);
              onOpenTags(repo);
            }}
          >
            <Tag size={14} /> Tags...
          </button>

          <button
            className="context-menu-item"
            onClick={() => {
              const repo = repoContextMenu.repo;
              setRepoContextMenu(null);
              onAmendLastCommit(repo);
            }}
          >
            <PenLine size={14} /> Amend Last Commit...
          </button>

          <button
            className="context-menu-item"
            onClick={() => {
              const repo = repoContextMenu.repo;
              setRepoContextMenu(null);
              onOpenResetRepo(repo);
            }}
          >
            <RotateCcw size={14} /> Reset Branch...
          </button>

          <button
            className="context-menu-item"
            onClick={() => {
              const repo = repoContextMenu.repo;
              setRepoContextMenu(null);
              onOpenBranchCompare(repo);
            }}
          >
            <GitCompare size={14} /> Compare with Another Branch...
          </button>

          <div className="context-menu-divider" />

          <button
            className="context-menu-item"
            onClick={() => {
              const repo = repoContextMenu.repo;
              setRepoContextMenu(null);
              void onRemoteAction(repo, 'fetch');
            }}
          >
            <RefreshCw size={14} /> Git Fetch (--prune)
          </button>

          <button
            className="context-menu-item"
            onClick={() => {
              const repo = repoContextMenu.repo;
              setRepoContextMenu(null);
              void onRemoteAction(repo, 'pull').then(() => {
                setFilesByRepo((prev) => {
                  if (!(repo.id in prev)) return prev;
                  const next = { ...prev };
                  delete next[repo.id];
                  return next;
                });
              });
            }}
          >
            <Download size={14} /> Git Pull
          </button>

          <button
            className="context-menu-item"
            onClick={() => {
              const repo = repoContextMenu.repo;
              setRepoContextMenu(null);
              void onRemoteAction(repo, 'push');
            }}
          >
            <Upload size={14} /> Git Push
          </button>

          <button
            className="context-menu-item"
            onClick={() => {
              const repo = repoContextMenu.repo;
              setRepoContextMenu(null);
              void onRestoreSkipWorktreeRepo(repo);
            }}
          >
            <Eye size={14} /> Restore Skip-Worktree Files
          </button>

          <div className="context-menu-divider" />

          <button
            className="context-menu-item"
            onClick={() => {
              const target = repoContextMenu.repo.path;
              setRepoContextMenu(null);
              void window.gitViewer.showInExplorer(target, false);
            }}
          >
            <FolderOpen size={14} /> {revealInFileManagerLabel}
          </button>

          <button
            className="context-menu-item"
            onClick={() => {
              const target = repoContextMenu.repo.path;
              setRepoContextMenu(null);
              void window.gitViewer.openTerminal(target);
            }}
          >
            <Terminal size={14} /> Open Terminal in Repo
          </button>

          <button
            className="context-menu-item"
            onClick={() => {
              const target = repoContextMenu.repo.path;
              setRepoContextMenu(null);
              onOpenRepoInNewWindow(target);
            }}
          >
            <ExternalLink size={14} /> Open Repo in New Window
          </button>

          <div className="context-menu-divider" />

          <button
            className="context-menu-item"
            onClick={() => {
              void navigator.clipboard.writeText(repoContextMenu.repo.path);
              setRepoContextMenu(null);
            }}
          >
            <Copy size={14} /> Copy Repo Path
          </button>
        </ContextMenu>
      )}
    </div>
  );
});
