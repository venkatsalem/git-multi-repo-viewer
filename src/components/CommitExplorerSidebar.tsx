import { ContextMenu } from './ContextMenu';
import { StarredOnlyButton } from './StarControls';
import { PushPreviewDialog } from './PushPreviewDialog';
import { VirtualList } from './VirtualList';
import { BranchPicker, BranchPickerEntry } from './BranchPicker';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckSquare,
  Copy,
  Download,
  Eye,
  FolderTree,
  GitBranch,
  GitCommitHorizontal,
  List,
  Search,
  PenLine,
  RotateCcw,
  Square,
  SquareMinus,
  SquarePlus,
  Tag,
  Undo2,
  Upload
} from 'lucide-react';
import {
  CommitFileChange,
  CommitInfo,
  PushResultItem,
  PushTarget,
  RepoSummary,
  ResetMode
} from '../../shared/types';
import {
  getTreeDirKeys,
  TreeOrListRenderer,
  ViewMode
} from './TreeOrListRenderer';

interface CommitExplorerSidebarProps {
  repos: RepoSummary[];
  commits: CommitInfo[];
  loadingCommits: boolean;
  viewMode: ViewMode;
  onChangeViewMode: (m: ViewMode) => void;
  baselineTimestamp: number | null;
  selectedCommit: CommitInfo | null;
  onSelectCommit: (commit: CommitInfo) => void;
  selectedCommitFile: string | null;
  onSelectCommitFile: (commit: CommitInfo, file: CommitFileChange) => void;
  onCherryPickCommits: (
    repoPath: string,
    shas: string[],
    noCommit: boolean
  ) => Promise<void>;
  onPushCommits: (targets: PushTarget[]) => Promise<PushResultItem[]>;
  onGetFileFromRef: (
    repoPath: string,
    ref: string,
    filePath: string
  ) => Promise<void>;
  onCompareWithA: (repoPath: string, filePath: string, ref: string) => void;
  onCompareWithB: (repoPath: string, filePath: string, ref: string) => void;
  onCreateTagAt: (commit: CommitInfo) => void;
  onAmendCommit: (commit: CommitInfo) => void;
  onRevertCommit: (commit: CommitInfo) => void;
  onResetToCommit: (commit: CommitInfo, mode: ResetMode) => void;
  starredIds: Set<string>;
  starredOnly: boolean;
  onToggleStarredOnly: () => void;
}

type CommitFilterMode = 'all' | 'unpushed' | 'baseline';

interface PlannedRepoPush {
  repoId: string;
  repoName: string;
  repoPath: string;
  targetCommit: CommitInfo;
  includedCount: number;
  extraAncestors: CommitInfo[];
  isFullBranchPush: boolean;
}

function getUnpushedAncestors(
  startSha: string,
  bySha: Map<string, CommitInfo>
): Set<string> {
  const visited = new Set<string>();
  const stack = [startSha];
  while (stack.length > 0) {
    const sha = stack.pop()!;
    if (visited.has(sha)) continue;
    const commit = bySha.get(sha);
    if (!commit) continue;
    visited.add(sha);
    for (const parentSha of commit.parentShas) {
      if (bySha.has(parentSha) && !visited.has(parentSha)) {
        stack.push(parentSha);
      }
    }
  }
  return visited;
}

function buildPushPlan(
  selectedUnpushed: CommitInfo[],
  allSourceCommits: CommitInfo[],
  repos: RepoSummary[]
): PlannedRepoPush[] {
  if (selectedUnpushed.length === 0) return [];

  const unpushedByRepo = new Map<string, Map<string, CommitInfo>>();
  const orderIndexByKey = new Map<string, number>();
  allSourceCommits.forEach((c, idx) => {
    orderIndexByKey.set(`${c.repoId}::${c.sha}`, idx);
    if (!c.unpushed) return;
    let map = unpushedByRepo.get(c.repoId);
    if (!map) {
      map = new Map<string, CommitInfo>();
      unpushedByRepo.set(c.repoId, map);
    }
    map.set(c.sha, c);
  });

  const selectedByRepo = new Map<string, CommitInfo[]>();
  for (const c of selectedUnpushed) {
    const list = selectedByRepo.get(c.repoId) ?? [];
    list.push(c);
    selectedByRepo.set(c.repoId, list);
  }

  const repoById = new Map(repos.map((r) => [r.id, r]));
  const plans: PlannedRepoPush[] = [];

  for (const [repoId, chosenList] of selectedByRepo.entries()) {
    const bySha = unpushedByRepo.get(repoId) ?? new Map<string, CommitInfo>();
    const chosenShas = new Set(chosenList.map((c) => c.sha));

    let targetCommit = chosenList[0];
    let bestAncestors = getUnpushedAncestors(targetCommit.sha, bySha);

    for (let i = 1; i < chosenList.length; i++) {
      const candidate = chosenList[i];
      const ancestors = getUnpushedAncestors(candidate.sha, bySha);
      if (ancestors.size > bestAncestors.size) {
        targetCommit = candidate;
        bestAncestors = ancestors;
      } else if (ancestors.size === bestAncestors.size) {
        const candidateIdx =
          orderIndexByKey.get(`${candidate.repoId}::${candidate.sha}`) ??
          Number.MAX_SAFE_INTEGER;
        const targetIdx =
          orderIndexByKey.get(`${targetCommit.repoId}::${targetCommit.sha}`) ??
          Number.MAX_SAFE_INTEGER;
        if (
          candidateIdx < targetIdx ||
          (candidateIdx === targetIdx &&
            candidate.timestamp > targetCommit.timestamp)
        ) {
          targetCommit = candidate;
          bestAncestors = ancestors;
        }
      }
    }

    const extraAncestors: CommitInfo[] = [];
    for (const sha of bestAncestors) {
      if (!chosenShas.has(sha)) {
        const commit = bySha.get(sha);
        if (commit) extraAncestors.push(commit);
      }
    }
    extraAncestors.sort((a, b) => a.timestamp - b.timestamp);

    const repo = repoById.get(repoId);
    const includedCount = Math.max(1, bestAncestors.size);
    const isFullBranchPush =
      repo?.headSha === targetCommit.sha ||
      (bestAncestors.size >= bySha.size && bySha.size > 0);

    plans.push({
      repoId,
      repoName: targetCommit.repoName,
      repoPath: targetCommit.repoPath,
      targetCommit,
      includedCount,
      extraAncestors,
      isFullBranchPush
    });
  }

  return plans;
}

const COMMIT_PAGE_SIZE = 100;

function formatRelativeTime(tsSeconds: number): string {
  const diffSec = Math.max(0, Math.floor(Date.now() / 1000 - tsSeconds));
  if (diffSec < 60) return `${diffSec}s ago`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

/** Searches every repository's history in parallel and merges newest first. */
async function searchCommitsAcrossRepos(
  repoList: RepoSummary[],
  text: string
): Promise<CommitInfo[]> {
  const lists = await Promise.all(
    repoList.map((repo) =>
      window.gitViewer
        .searchRepoCommits(
          {
            id: repo.id,
            name: repo.name,
            path: repo.path,
            ahead: repo.ahead
          },
          undefined,
          { text },
          COMMIT_PAGE_SIZE,
          0
        )
        .catch(() => [] as CommitInfo[])
    )
  );
  const seen = new Set<string>();
  const merged: CommitInfo[] = [];
  for (const list of lists) {
    for (const commit of list) {
      const key = `${commit.repoId}::${commit.sha}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(commit);
    }
  }
  merged.sort((a, b) => b.timestamp - a.timestamp);
  return merged;
}

interface CommitRowProps {
  commit: CommitInfo;
  rowKey: string;
  isSelected: boolean;
  isChecked: boolean;
  isNewSinceBaseline: boolean;
  actionsDisabled: boolean;
  onSelect: (c: CommitInfo) => void;
  onToggleCheck: (key: string) => void;
  onPushSingle: (c: CommitInfo) => void;
  onContextMenu: (e: React.MouseEvent, c: CommitInfo) => void;
}

const CommitRow: React.FC<CommitRowProps> = React.memo(({
  commit: c,
  rowKey,
  isSelected,
  isChecked,
  isNewSinceBaseline,
  actionsDisabled,
  onSelect,
  onToggleCheck,
  onPushSingle,
  onContextMenu
}) => (
  <div
    className={`commit-item ${isSelected ? 'selected' : ''}`}
    onClick={() => onSelect(c)}
    onContextMenu={(e) => onContextMenu(e, c)}
  >
    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
      <span
        className="checkbox-cell"
        onClick={(e) => {
          e.stopPropagation();
          onToggleCheck(rowKey);
        }}
        style={{
          color: isChecked ? 'var(--accent)' : 'var(--text-muted)'
        }}
        title="Select commit to push or cherry-pick"
      >
        {isChecked ? <CheckSquare size={14} /> : <Square size={14} />}
      </span>
      <div
        className="commit-subject"
        style={{ marginBottom: 0, flex: 1 }}
        title={c.subject}
      >
        {c.subject}
      </div>
    </div>
    <div className="commit-meta" style={{ paddingLeft: 20, marginTop: 3 }}>
      <span className="tag-pill repo">{c.repoName}</span>
      <span className="sha-pill">{c.shortSha}</span>
      <span>{c.author}</span>
      <span>• {formatRelativeTime(c.timestamp)}</span>
      {c.unpushed && (
        <>
          <span className="tag-pill unpushed">UNPUSHED</span>
          <button
            className="commit-push-btn"
            disabled={actionsDisabled}
            title={`Push up to ${c.shortSha} (${c.repoName})`}
            onClick={(e) => {
              e.stopPropagation();
              onPushSingle(c);
            }}
          >
            <Upload size={10} /> Push
          </button>
        </>
      )}
      {isNewSinceBaseline && <span className="tag-pill baseline">NEW</span>}
    </div>
  </div>
));

export const CommitExplorerSidebar: React.FC<CommitExplorerSidebarProps> = React.memo(({
  repos,
  commits,
  loadingCommits,
  viewMode,
  onChangeViewMode,
  baselineTimestamp,
  selectedCommit,
  onSelectCommit,
  selectedCommitFile,
  onSelectCommitFile,
  onCherryPickCommits,
  onPushCommits,
  onGetFileFromRef,
  onCompareWithA,
  onCompareWithB,
  onCreateTagAt,
  onAmendCommit,
  onRevertCommit,
  onResetToCommit,
  starredIds,
  starredOnly,
  onToggleStarredOnly
}) => {
  const [selectedRepoId, setSelectedRepoId] = useState<string>('ALL');
  const [selectedBranchRef, setSelectedBranchRef] = useState<string>('');
  const [branchCommits, setBranchCommits] = useState<CommitInfo[]>([]);
  const [loadingBranchCommits, setLoadingBranchCommits] = useState(false);
  const [checkedCommitKeys, setCheckedCommitKeys] = useState<Set<string>>(
    new Set()
  );
  const [isCherryPicking, setIsCherryPicking] = useState(false);
  const [isPushing, setIsPushing] = useState(false);
  const [branchRefreshTick, setBranchRefreshTick] = useState(0);
  const [pendingPush, setPendingPush] = useState<{
    targets: PushTarget[];
    clearCheckedOnSuccess: boolean;
  } | null>(null);
  const [filterMode, setFilterMode] = useState<CommitFilterMode>('all');
  const [searchText, setSearchText] = useState('');
  const [debouncedSearchText, setDebouncedSearchText] = useState('');
  const [searchResults, setSearchResults] = useState<CommitInfo[]>([]);
  const [searchResultScope, setSearchResultScope] = useState('');
  const [searchSkip, setSearchSkip] = useState(0);
  const [searchExhausted, setSearchExhausted] = useState(false);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [loadingMoreSearch, setLoadingMoreSearch] = useState(false);
  const searchRequestIdRef = useRef(0);
  const reposRef = useRef(repos);
  reposRef.current = repos;
  const [commitFiles, setCommitFiles] = useState<CommitFileChange[]>([]);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(new Set());
  const [commitMenu, setCommitMenu] = useState<{ x: number; y: number; commit: CommitInfo } | null>(null);
  const [commitFileMenu, setCommitFileMenu] = useState<{
    x: number;
    y: number;
    commit: CommitInfo;
    file: CommitFileChange;
  } | null>(null);

  useEffect(() => {
    if (!commitMenu && !commitFileMenu) return;
    const close = () => {
      setCommitMenu(null);
      setCommitFileMenu(null);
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
  }, [commitMenu, commitFileMenu]);

  const selectedRepo = useMemo(
    () => repos.find((r) => r.id === selectedRepoId) ?? null,
    [repos, selectedRepoId]
  );
  const selectedRepoPath = selectedRepo?.path ?? '';
  const selectedRepoKey = selectedRepo?.id ?? '';
  const selectedRepoName = selectedRepo?.name ?? '';

  useEffect(() => {
    setSelectedBranchRef('');
    setCheckedCommitKeys(new Set());
    setPendingPush(null);
  }, [selectedRepo?.path]);

  useEffect(() => {
    if (!selectedRepoPath || !selectedBranchRef) {
      setBranchCommits([]);
      return;
    }
    let cancelled = false;
    setLoadingBranchCommits(true);
    void window.gitViewer
      .getRepoCommits(
        {
          id: selectedRepoKey,
          name: selectedRepoName,
          path: selectedRepoPath
        },
        100,
        selectedBranchRef
      )
      .then((res) => {
        if (!cancelled) setBranchCommits(res);
      })
      .finally(() => {
        if (!cancelled) setLoadingBranchCommits(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    selectedRepoKey,
    selectedRepoName,
    selectedRepoPath,
    selectedBranchRef,
    branchRefreshTick
  ]);

  useEffect(() => {
    if (!selectedCommit) {
      setCommitFiles([]);
      return;
    }
    let cancelled = false;
    setLoadingFiles(true);
    void window.gitViewer
      .getCommitFiles(selectedCommit.repoPath, selectedCommit.sha)
      .then((files) => {
        if (!cancelled) {
          setCommitFiles(files);
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingFiles(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedCommit]);

  const branchFixedEntries = useMemo<BranchPickerEntry[]>(
    () =>
      selectedRepo
        ? [
            { value: '', label: `Current Branch (${selectedRepo.branch})` },
            { value: '--all', label: 'All Branches (--all)' }
          ]
        : [],
    [selectedRepo]
  );

  const handleBranchRefChange = useCallback((next: string) => {
    setSelectedBranchRef(next);
    setCheckedCommitKeys(new Set());
  }, []);

  const trimmedSearchText = searchText.trim();
  const isSearchMode = trimmedSearchText.length > 0;
  const searchScope = `${trimmedSearchText}\u0000${selectedRepoKey}\u0000${selectedBranchRef}\u0000${branchRefreshTick}`;
  const searchScopeRef = useRef(searchScope);
  searchScopeRef.current = searchScope;

  // Wait 300 ms after the last keystroke before searching the backend.
  useEffect(() => {
    const q = searchText.trim();
    if (!q) {
      setDebouncedSearchText('');
      return;
    }
    const handle = setTimeout(() => setDebouncedSearchText(q), 300);
    return () => clearTimeout(handle);
  }, [searchText]);

  // Whole-history search: reset and refetch whenever the debounced query, the
  // selected repository, the selected branch or the refresh tick changes. The
  // request token plus the scope key keep a slow response for an older query
  // from ever being applied to the current view.
  useEffect(() => {
    const token = searchRequestIdRef.current + 1;
    searchRequestIdRef.current = token;
    let cancelled = false;
    setSearchResults([]);
    setSearchSkip(0);
    setSearchExhausted(false);
    setSearchError(null);
    setLoadingMoreSearch(false);
    if (!debouncedSearchText) {
      setSearchResultScope('');
      setSearchLoading(false);
      return;
    }
    const scope = `${debouncedSearchText}\u0000${selectedRepoKey}\u0000${selectedBranchRef}\u0000${branchRefreshTick}`;
    const repoList = reposRef.current;
    const activeRepo = selectedRepoKey
      ? repoList.find((r) => r.id === selectedRepoKey) ?? null
      : null;
    if (selectedRepoKey && !activeRepo) {
      setSearchResultScope(scope);
      setSearchLoading(false);
      return;
    }
    setSearchLoading(true);
    void (async () => {
      try {
        const results = activeRepo
          ? await window.gitViewer.searchRepoCommits(
              {
                id: activeRepo.id,
                name: activeRepo.name,
                path: activeRepo.path,
                ahead: activeRepo.ahead
              },
              selectedBranchRef || undefined,
              { text: debouncedSearchText },
              COMMIT_PAGE_SIZE,
              0
            )
          : await searchCommitsAcrossRepos(repoList, debouncedSearchText);
        if (cancelled || searchRequestIdRef.current !== token) return;
        setSearchResults(results);
        setSearchSkip(COMMIT_PAGE_SIZE);
        setSearchExhausted(
          activeRepo ? results.length < COMMIT_PAGE_SIZE : false
        );
        setSearchResultScope(scope);
        setSearchLoading(false);
      } catch (err) {
        if (cancelled || searchRequestIdRef.current !== token) return;
        setSearchResults([]);
        setSearchExhausted(true);
        setSearchError(err instanceof Error ? err.message : String(err));
        setSearchResultScope(scope);
        setSearchLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [debouncedSearchText, selectedRepoKey, selectedBranchRef, branchRefreshTick]);

  const searchCompleted =
    isSearchMode &&
    debouncedSearchText === trimmedSearchText &&
    searchResultScope === searchScope &&
    !searchLoading;

  const [olderCommits, setOlderCommits] = useState<CommitInfo[]>([]);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [noOlderCommits, setNoOlderCommits] = useState(false);
  const baseCommits = selectedRepoPath && selectedBranchRef ? branchCommits : commits;
  const baseTailSha = useMemo(() => {
    for (let i = baseCommits.length - 1; i >= 0; i -= 1) {
      if (baseCommits[i].repoId === selectedRepoKey) return baseCommits[i].sha;
    }
    return '';
  }, [baseCommits, selectedRepoKey]);
  // Older pages are fetched by offset, so they're only valid for the exact
  // list they continue; drop them when the repo, branch or newest page changes.
  const pageScope = `${selectedRepoKey}|${selectedBranchRef}|${branchRefreshTick}|${baseTailSha}`;
  const pageScopeRef = useRef(pageScope);
  pageScopeRef.current = pageScope;
  useEffect(() => {
    setOlderCommits([]);
    setNoOlderCommits(false);
  }, [pageScope]);

  const sourceCommits = useMemo(() => {
    const base = baseCommits;
    if (olderCommits.length === 0) return base;
    const seen = new Set(base.map((c) => `${c.repoId}::${c.sha}`));
    return [...base, ...olderCommits.filter((c) => !seen.has(`${c.repoId}::${c.sha}`))];
  }, [baseCommits, olderCommits]);

  const loadOlderCommits = async () => {
    if (!selectedRepo || loadingOlder) return;
    const scope = pageScope;
    const skip = sourceCommits.filter((c) => c.repoId === selectedRepo.id).length;
    setLoadingOlder(true);
    try {
      const page = await window.gitViewer.getRepoCommits(
        {
          id: selectedRepo.id,
          name: selectedRepo.name,
          path: selectedRepo.path,
          ahead: selectedRepo.ahead
        },
        COMMIT_PAGE_SIZE,
        selectedBranchRef || undefined,
        skip
      );
      if (pageScopeRef.current !== scope) return;
      setOlderCommits((prev) => [...prev, ...page]);
      if (page.length < COMMIT_PAGE_SIZE) setNoOlderCommits(true);
    } finally {
      setLoadingOlder(false);
    }
  };

  const loadMoreSearchResults = async () => {
    if (
      !selectedRepo ||
      !searchCompleted ||
      searchExhausted ||
      loadingMoreSearch
    ) {
      return;
    }
    const scope = searchScope;
    const token = searchRequestIdRef.current + 1;
    searchRequestIdRef.current = token;
    const skip = searchSkip;
    setLoadingMoreSearch(true);
    try {
      const page = await window.gitViewer.searchRepoCommits(
        {
          id: selectedRepo.id,
          name: selectedRepo.name,
          path: selectedRepo.path,
          ahead: selectedRepo.ahead
        },
        selectedBranchRef || undefined,
        { text: debouncedSearchText },
        COMMIT_PAGE_SIZE,
        skip
      );
      if (
        searchRequestIdRef.current !== token ||
        searchScopeRef.current !== scope
      ) {
        return;
      }
      setSearchResults((prev) => {
        const seen = new Set(prev.map((c) => `${c.repoId}::${c.sha}`));
        return [
          ...prev,
          ...page.filter((c) => !seen.has(`${c.repoId}::${c.sha}`))
        ];
      });
      setSearchSkip(skip + COMMIT_PAGE_SIZE);
      if (page.length < COMMIT_PAGE_SIZE) setSearchExhausted(true);
    } catch (err) {
      if (
        searchRequestIdRef.current !== token ||
        searchScopeRef.current !== scope
      ) {
        return;
      }
      setSearchError(err instanceof Error ? err.message : String(err));
    } finally {
      if (searchRequestIdRef.current === token) {
        setLoadingMoreSearch(false);
      }
    }
  };

  const filteredCommits = useMemo(() => {
    return sourceCommits.filter((c) => {
      if (selectedRepoId !== 'ALL' && c.repoId !== selectedRepoId) return false;
      if (filterMode === 'unpushed' && !c.unpushed) return false;
      if (
        filterMode === 'baseline' &&
        baselineTimestamp !== null &&
        c.timestamp * 1000 < baselineTimestamp
      ) {
        return false;
      }
      return true;
    });
  }, [sourceCommits, selectedRepoId, filterMode, baselineTimestamp]);

  // Checked commits and push plans must also resolve commits that only came
  // back from a whole-history search.
  const knownCommits = useMemo(() => {
    if (searchResults.length === 0) return sourceCommits;
    const seen = new Set(sourceCommits.map((c) => `${c.repoId}::${c.sha}`));
    const extra = searchResults.filter(
      (c) => !seen.has(`${c.repoId}::${c.sha}`)
    );
    return extra.length === 0 ? sourceCommits : [...sourceCommits, ...extra];
  }, [sourceCommits, searchResults]);

  const checkedCommitsByRepo = useMemo(() => {
    const map = new Map<string, CommitInfo[]>();
    for (const c of knownCommits) {
      const k = `${c.repoId}::${c.sha}`;
      if (!checkedCommitKeys.has(k)) continue;
      const list = map.get(c.repoPath) ?? [];
      list.push(c);
      map.set(c.repoPath, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.timestamp - b.timestamp);
    }
    return map;
  }, [knownCommits, checkedCommitKeys]);

  const checkedCommitCount = checkedCommitKeys.size;

  const checkedUnpushedCommits = useMemo(() => {
    const list: CommitInfo[] = [];
    for (const c of knownCommits) {
      if (!c.unpushed) continue;
      if (checkedCommitKeys.has(`${c.repoId}::${c.sha}`)) {
        list.push(c);
      }
    }
    return list;
  }, [knownCommits, checkedCommitKeys]);

  const checkedPushPlan = useMemo(
    () => buildPushPlan(checkedUnpushedCommits, knownCommits, repos),
    [checkedUnpushedCommits, knownCommits, repos]
  );

  const checkedPushTotalCount = useMemo(
    () => checkedPushPlan.reduce((sum, p) => sum + p.includedCount, 0),
    [checkedPushPlan]
  );

  const checkedPushExtraCount = useMemo(
    () => checkedPushPlan.reduce((sum, p) => sum + p.extraAncestors.length, 0),
    [checkedPushPlan]
  );

  const aheadRepos = useMemo(
    () =>
      repos.filter(
        (r) =>
          r.ahead > 0 && (selectedRepoId === 'ALL' || r.id === selectedRepoId)
      ),
    [repos, selectedRepoId]
  );

  const totalAheadCount = useMemo(
    () => aheadRepos.reduce((sum, r) => sum + r.ahead, 0),
    [aheadRepos]
  );

  const toggleCommitCheck = useCallback((key: string) => {
    setCheckedCommitKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const handleRunCherryPick = async (noCommit: boolean) => {
    if (checkedCommitsByRepo.size === 0 || isCherryPicking) return;
    setIsCherryPicking(true);
    try {
      for (const [repoPath, list] of checkedCommitsByRepo.entries()) {
        await onCherryPickCommits(
          repoPath,
          list.map((c) => c.sha),
          noCommit
        );
      }
      setCheckedCommitKeys(new Set());
    } finally {
      setIsCherryPicking(false);
    }
  };

  const executePush = async (
    targets: PushTarget[],
    clearCheckedOnSuccess: boolean
  ) => {
    if (targets.length === 0 || isPushing) return;
    setIsPushing(true);
    try {
      const results = await onPushCommits(targets);
      setPendingPush(null);
      if (selectedRepo && selectedBranchRef) {
        setBranchRefreshTick((t) => t + 1);
      }
      if (clearCheckedOnSuccess) {
        const succeededRepoIds = new Set(
          results.filter((r) => r.ok).map((r) => r.repoId)
        );
        if (succeededRepoIds.size > 0) {
          setCheckedCommitKeys((prev) => {
            const next = new Set<string>();
            for (const key of prev) {
              const sepIdx = key.indexOf('::');
              const repoId = sepIdx >= 0 ? key.slice(0, sepIdx) : '';
              if (!succeededRepoIds.has(repoId)) {
                next.add(key);
              }
            }
            return next;
          });
        }
      }
    } finally {
      setIsPushing(false);
    }
  };

  /** Never pushes directly: opens the preview listing every commit first. */
  const requestPushPlan = (
    items: PlannedRepoPush[],
    clearCheckedOnSuccess: boolean
  ) => {
    if (items.length === 0 || isPushing) return;
    setPendingPush({
      targets: items.map((item) => ({
        repoId: item.repoId,
        repoName: item.repoName,
        repoPath: item.repoPath,
        commitSha: item.isFullBranchPush ? undefined : item.targetCommit.sha
      })),
      clearCheckedOnSuccess
    });
  };

  const handlePushAllAhead = () => {
    if (aheadRepos.length === 0 || isPushing) return;
    setPendingPush({
      targets: aheadRepos.map((r) => ({
        repoId: r.id,
        repoName: r.name,
        repoPath: r.path
      })),
      clearCheckedOnSuccess: false
    });
  };

  const toggleDir = useCallback((dirKey: string) => {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirKey)) next.delete(dirKey);
      else next.add(dirKey);
      return next;
    });
  }, []);

  const handleCommitContextMenu = useCallback(
    (e: React.MouseEvent, c: CommitInfo) => {
      e.preventDefault();
      e.stopPropagation();
      setCommitMenu({
        x: Math.min(e.clientX, window.innerWidth - 260),
        y: Math.min(e.clientY, window.innerHeight - 260),
        commit: c
      });
    },
    []
  );

  const handlePushSingleCommit = useCallback(
    (c: CommitInfo) => {
      const plan = buildPushPlan([c], knownCommits, repos);
      if (plan.length === 0 || isPushing) return;
      setPendingPush({
        targets: plan.map((item) => ({
          repoId: item.repoId,
          repoName: item.repoName,
          repoPath: item.repoPath,
          commitSha: item.isFullBranchPush ? undefined : item.targetCommit.sha
        })),
        clearCheckedOnSuccess: false
      });
    },
    [knownCommits, repos, isPushing]
  );

  const getCommitKey = useCallback((c: CommitInfo) => `${c.repoId}::${c.sha}`, []);

  const selectedCommitSha = selectedCommit?.sha ?? '';
  const getCommitFileKey = useCallback(
    (f: CommitFileChange) => `${selectedCommitSha}::${f.path}`,
    [selectedCommitSha]
  );
  const getCommitFilePath = useCallback((f: CommitFileChange) => f.path, []);
  const handleSelectCommitFile = useCallback(
    (f: CommitFileChange) => {
      if (selectedCommit) onSelectCommitFile(selectedCommit, f);
    },
    [selectedCommit, onSelectCommitFile]
  );
  const handleCommitFileContextMenu = useCallback(
    (e: React.MouseEvent, f: CommitFileChange) => {
      if (!selectedCommit) return;
      e.preventDefault();
      e.stopPropagation();
      setCommitMenu(null);
      const rect = e.currentTarget.getBoundingClientRect();
      setCommitFileMenu({
        x: e.clientX || rect.right,
        y: e.clientY || rect.bottom,
        commit: selectedCommit,
        file: f
      });
    },
    [selectedCommit]
  );
  const renderCommitFileSuffix = useCallback(
    (f: CommitFileChange) => (
      <>
        {f.additions !== null && f.additions > 0 && (
          <span style={{ color: 'var(--status-a)', fontSize: 11 }}>
            +{f.additions}
          </span>
        )}
        {f.deletions !== null && f.deletions > 0 && (
          <span style={{ color: 'var(--status-d)', fontSize: 11 }}>
            -{f.deletions}
          </span>
        )}
        <span className={`status-badge status-${f.status}`}>
          {f.status}
        </span>
      </>
    ),
    []
  );
  const renderCommitFileActions = useCallback(
    (f: CommitFileChange) => (
      <button
        type="button"
        className="mini-btn row-action-icon"
        title="Checkout this file's commit version into current working tree (git checkout <sha> -- file)"
        onClick={() => {
          if (selectedCommit) {
            void onGetFileFromRef(
              selectedCommit.repoPath,
              selectedCommit.sha,
              f.path
            );
          }
        }}
      >
        <Download size={11} />
      </button>
    ),
    [selectedCommit, onGetFileFromRef]
  );

  const renderCommitRow = useCallback(
    (c: CommitInfo) => {
      const rowKey = `${c.repoId}::${c.sha}`;
      const isSelected =
        selectedCommit?.sha === c.sha && selectedCommit?.repoId === c.repoId;
      const isChecked = checkedCommitKeys.has(rowKey);
      const isNewSinceBaseline =
        baselineTimestamp !== null && c.timestamp * 1000 >= baselineTimestamp;
      return (
        <CommitRow
          commit={c}
          rowKey={rowKey}
          isSelected={isSelected}
          isChecked={isChecked}
          isNewSinceBaseline={isNewSinceBaseline}
          actionsDisabled={isPushing || isCherryPicking}
          onSelect={onSelectCommit}
          onToggleCheck={toggleCommitCheck}
          onPushSingle={handlePushSingleCommit}
          onContextMenu={handleCommitContextMenu}
        />
      );
    },
    [
      selectedCommit,
      checkedCommitKeys,
      baselineTimestamp,
      isPushing,
      isCherryPicking,
      onSelectCommit,
      toggleCommitCheck,
      handlePushSingleCommit,
      handleCommitContextMenu
    ]
  );

  const handleExpandAll = () => {
    if (!selectedCommit) return;
    setExpandedDirs(
      new Set(
        getTreeDirKeys(commitFiles, (f) => f.path, `cmt:${selectedCommit.sha}`)
      )
    );
  };

  const handleCollapseAll = () => {
    setExpandedDirs(new Set());
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div className="sidebar-header">
        <span className="sidebar-title">Commit Explorer</span>
        <div className="sidebar-toolbar">
          <div className="segmented" title="Switch Tree / List view for commit files">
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
            title="Expand All Commit File Folders"
            disabled={!selectedCommit || commitFiles.length === 0}
            onClick={handleExpandAll}
          >
            <SquarePlus size={14} />
          </button>
          <button
            className="icon-btn"
            title="Collapse All Commit File Folders"
            disabled={!selectedCommit || commitFiles.length === 0}
            onClick={handleCollapseAll}
          >
            <SquareMinus size={14} />
          </button>
        </div>
      </div>

      <div
        style={{
          padding: '6px 8px 0 8px',
          display: 'flex',
          flexDirection: 'column',
          gap: 6
        }}
      >
        <select
          className="compare-select"
          style={{ width: '100%', maxWidth: '100%' }}
          value={selectedRepoId}
          onChange={(e) => setSelectedRepoId(e.target.value)}
        >
          <option value="ALL">All Repositories ({repos.length})</option>
          {repos.map((r) => (
            <option key={r.id} value={r.id}>
              {starredIds.has(r.id) ? '★ ' : ''}{r.name} ({r.branch})
            </option>
          ))}
        </select>

        {selectedRepo && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
            <GitBranch
              size={13}
              style={{ color: 'var(--text-secondary)', flexShrink: 0 }}
            />
            <BranchPicker
              repoPath={selectedRepo.path}
              value={selectedBranchRef}
              onChange={handleBranchRefChange}
              fixedEntries={branchFixedEntries}
              placeholder="Current Branch"
              title="Browse commits on another branch without checking it out"
              refreshKey={branchRefreshTick}
              style={{ flex: 1, maxWidth: '100%' }}
            />
          </div>
        )}

        <div className="segmented" style={{ width: '100%' }}>
          <button
            style={{ flex: 1, justifyContent: 'center' }}
            className={filterMode === 'all' ? 'active' : ''}
            onClick={() => setFilterMode('all')}
          >
            All
          </button>
          <button
            style={{ flex: 1, justifyContent: 'center' }}
            className={filterMode === 'unpushed' ? 'active' : ''}
            onClick={() => setFilterMode('unpushed')}
          >
            Unpushed
          </button>
          <button
            style={{ flex: 1, justifyContent: 'center' }}
            className={filterMode === 'baseline' ? 'active' : ''}
            disabled={baselineTimestamp === null}
            onClick={() => setFilterMode('baseline')}
            title={
              baselineTimestamp === null
                ? 'Click "Set Baseline" in top bar first'
                : 'Commits created after baseline snapshot'
            }
          >
            Since Baseline
          </button>
        </div>
      </div>

      <div className="search-box">
        <Search size={13} style={{ color: 'var(--text-muted)' }} />
        <input
          value={searchText}
          onChange={(e) => setSearchText(e.target.value)}
          placeholder="Search all commits (message or author)…"
        />
      </div>

      {totalAheadCount > 0 && (
        <div className="unpushed-quick-bar">
          <span className="unpushed-quick-label">
            ↑{totalAheadCount} unpushed across {aheadRepos.length}{' '}
            {aheadRepos.length === 1 ? 'repo' : 'repos'}
          </span>
          <button
            className="btn-push"
            disabled={isPushing || isCherryPicking}
            onClick={handlePushAllAhead}
            title={
              aheadRepos.length === 1
                ? `Push all ${totalAheadCount} unpushed commit(s) in ${aheadRepos[0].name}`
                : `Push all ${totalAheadCount} unpushed commits across ${aheadRepos.length} repositories`
            }
          >
            <Upload size={11} />
            {isPushing
              ? 'Pushing...'
              : aheadRepos.length === 1
                ? `Push (${totalAheadCount})`
                : `Push All (${totalAheadCount})`}
          </button>
        </div>
      )}

      {checkedCommitCount > 0 && (
        <div className="cherry-pick-bar">
          <span style={{ fontSize: '0.846rem', color: 'var(--text-secondary)' }}>
            {checkedCommitCount} selected
          </span>
          <div style={{ display: 'flex', gap: 4, marginLeft: 'auto', flexWrap: 'wrap' }}>
            <button
              className="mini-btn"
              disabled={isCherryPicking || isPushing}
              onClick={() => {
                setCheckedCommitKeys(new Set());
                setPendingPush(null);
              }}
            >
              Clear
            </button>
            {checkedPushPlan.length > 0 && (
              <button
                className="btn-push"
                disabled={isPushing || isCherryPicking}
                title={
                  checkedPushExtraCount > 0
                    ? `Push up to selected unpushed commit(s) (${checkedPushTotalCount} total, including ${checkedPushExtraCount} earlier unpushed ancestor commit(s))`
                    : `Push ${checkedPushTotalCount} selected unpushed commit(s)`
                }
                onClick={() => requestPushPlan(checkedPushPlan, true)}
              >
                <Upload size={11} />
                {isPushing ? 'Pushing...' : `Push (${checkedPushTotalCount})`}
              </button>
            )}
            <button
              className="mini-btn"
              disabled={isCherryPicking || isPushing}
              title="Apply selected commit changes to working tree WITHOUT committing (git cherry-pick -n)"
              onClick={() => void handleRunCherryPick(true)}
            >
              Apply (-n)
            </button>
            <button
              className="btn btn-primary"
              style={{ padding: '2px 8px', fontSize: '0.846rem' }}
              disabled={isCherryPicking || isPushing}
              title="Cherry-pick selected commits onto each repo's current branch"
              onClick={() => void handleRunCherryPick(false)}
            >
              {isCherryPicking
                ? 'Picking...'
                : `Cherry-Pick (${checkedCommitCount})`}
            </button>
          </div>
        </div>
      )}

      {pendingPush && (
        <PushPreviewDialog
          targets={pendingPush.targets}
          isPushing={isPushing}
          onConfirm={() =>
            void executePush(
              pendingPush.targets,
              pendingPush.clearCheckedOnSuccess
            )
          }
          onCancel={() => setPendingPush(null)}
        />
      )}

      <div className="split-vertical">
        {isSearchMode ? (
          !searchCompleted ? (
            <div className="split-top">
              <div className="empty-state">Searching…</div>
            </div>
          ) : searchError ? (
            <div className="split-top">
              <div className="empty-state">Search failed: {searchError}</div>
            </div>
          ) : searchResults.length === 0 ? (
            <div className="split-top">
              <div className="empty-state">No matching commits found.</div>
            </div>
          ) : (
            <VirtualList
              items={searchResults}
              estimatedRowHeight={58}
              overscan={15}
              className="split-top"
              getKey={getCommitKey}
              renderItem={renderCommitRow}
              footer={
                <div className="commit-load-more">
                  {!selectedRepo ? (
                    <span>Select a repository to load more results.</span>
                  ) : searchExhausted ? (
                    <span>No older matching commits.</span>
                  ) : (
                    <button
                      type="button"
                      className="mini-btn"
                      disabled={loadingMoreSearch}
                      onClick={() => void loadMoreSearchResults()}
                      title={`Load the next ${COMMIT_PAGE_SIZE} older matching commits for ${selectedRepo.name}`}
                    >
                      {loadingMoreSearch
                        ? 'Loading...'
                        : `Load next ${COMMIT_PAGE_SIZE} older commits`}
                    </button>
                  )}
                </div>
              }
            />
          )
        ) : (loadingCommits || loadingBranchCommits) &&
          filteredCommits.length === 0 ? (
          <div className="split-top">
            <div className="empty-state">Loading commits...</div>
          </div>
        ) : filteredCommits.length === 0 ? (
          <div className="split-top">
            <div className="empty-state">No matching commits found.</div>
          </div>
        ) : (
          <VirtualList
            items={filteredCommits}
            estimatedRowHeight={58}
            overscan={15}
            className="split-top"
            getKey={getCommitKey}
            renderItem={renderCommitRow}
            footer={
              <div className="commit-load-more">
                {!selectedRepo ? (
                  <span>Pick a repository above to load older commits.</span>
                ) : noOlderCommits ? (
                  <span>No older commits.</span>
                ) : (
                  <button
                    type="button"
                    className="mini-btn"
                    disabled={loadingOlder}
                    onClick={() => void loadOlderCommits()}
                    title={`Load the next ${COMMIT_PAGE_SIZE} older commits for ${selectedRepo.name}`}
                  >
                    {loadingOlder ? 'Loading...' : `Load next ${COMMIT_PAGE_SIZE} older commits`}
                  </button>
                )}
              </div>
            }
          />
        )}

        <div className="split-bottom">
          <div className="sidebar-header" style={{ padding: '6px 10px' }}>
            <span
              className="sidebar-title"
              style={{ display: 'flex', alignItems: 'center', gap: 5 }}
            >
              <GitCommitHorizontal size={13} />
              {selectedCommit
                ? `Files in ${selectedCommit.shortSha} (${commitFiles.length})`
                : 'Commit Files'}
            </span>
          </div>
          <div className="sidebar-scroll">
            {!selectedCommit ? (
              <div className="empty-state">
                Select a commit above to inspect its changed files.
              </div>
            ) : loadingFiles ? (
              <div className="empty-state">Loading commit files...</div>
            ) : commitFiles.length === 0 ? (
              <div className="empty-state">No file changes in this commit.</div>
            ) : (
              <TreeOrListRenderer
                items={commitFiles}
                viewMode={viewMode}
                getKey={getCommitFileKey}
                getPath={getCommitFilePath}
                selectedKey={
                  selectedCommitFile
                    ? `${selectedCommit.sha}::${selectedCommitFile}`
                    : null
                }
                expandedDirs={expandedDirs}
                onToggleDir={toggleDir}
                dirKeyPrefix={`cmt:${selectedCommit.sha}`}
                onSelect={handleSelectCommitFile}
                onItemContextMenu={handleCommitFileContextMenu}
                renderSuffix={renderCommitFileSuffix}
                renderActions={renderCommitFileActions}
              />
            )}
          </div>
        </div>
      </div>
      {commitMenu && (
        <ContextMenu x={commitMenu.x} y={commitMenu.y}>
          <button
            className="context-menu-item"
            onClick={() => {
              const c = commitMenu.commit;
              setCommitMenu(null);
              onCreateTagAt(c);
            }}
          >
            <Tag size={14} /> Create Tag Here...
          </button>

          <div className="context-menu-divider" />

          {repos.find((r) => r.id === commitMenu.commit.repoId)?.headSha === commitMenu.commit.sha && (
            <button
              className="context-menu-item"
              onClick={() => {
                const c = commitMenu.commit;
                setCommitMenu(null);
                onAmendCommit(c);
              }}
            >
              <PenLine size={14} /> Amend This Commit...
            </button>
          )}

          <button
            className="context-menu-item"
            onClick={() => {
              const c = commitMenu.commit;
              setCommitMenu(null);
              onRevertCommit(c);
            }}
          >
            <Undo2 size={14} /> Revert This Commit...
          </button>

          {(['soft', 'mixed', 'hard'] as ResetMode[]).map((mode) => (
            <button
              key={mode}
              className={`context-menu-item${mode === 'hard' ? ' danger' : ''}`}
              onClick={() => {
                const c = commitMenu.commit;
                setCommitMenu(null);
                onResetToCommit(c, mode);
              }}
            >
              <RotateCcw size={14} /> Reset{' '}
              {repos.find((r) => r.id === commitMenu.commit.repoId)?.branch ?? 'Branch'} to Here (
              {mode})...
            </button>
          ))}

          <div className="context-menu-divider" />

          <button
            className="context-menu-item"
            onClick={() => {
              void navigator.clipboard.writeText(commitMenu.commit.sha);
              setCommitMenu(null);
            }}
          >
            <Copy size={14} /> Copy Commit SHA
          </button>
        </ContextMenu>
      )}
      {commitFileMenu && (
        <ContextMenu x={commitFileMenu.x} y={commitFileMenu.y}>
          <button
            className="context-menu-item"
            onClick={() => {
              const { commit, file } = commitFileMenu;
              setCommitFileMenu(null);
              onSelectCommitFile(commit, file);
            }}
          >
            <Eye size={14} /> View Diff
          </button>

          <button
            className="context-menu-item"
            onClick={() => {
              const { commit, file } = commitFileMenu;
              setCommitFileMenu(null);
              void onGetFileFromRef(commit.repoPath, commit.sha, file.path);
            }}
          >
            <Download size={14} /> Checkout to Working Tree
          </button>

          <div className="context-menu-divider" />

          <button
            className="context-menu-item"
            onClick={() => {
              const { commit, file } = commitFileMenu;
              setCommitFileMenu(null);
              onCompareWithA(commit.repoPath, file.path, commit.sha);
            }}
          >
            Set as Compare Left (A)
          </button>

          <button
            className="context-menu-item"
            onClick={() => {
              const { commit, file } = commitFileMenu;
              setCommitFileMenu(null);
              onCompareWithB(commit.repoPath, file.path, commit.sha);
            }}
          >
            Set as Compare Right (B)
          </button>

          <div className="context-menu-divider" />

          <button
            className="context-menu-item"
            onClick={() => {
              void navigator.clipboard.writeText(commitFileMenu.file.path);
              setCommitFileMenu(null);
            }}
          >
            <Copy size={14} /> Copy Relative Path
          </button>
        </ContextMenu>
      )}
    </div>
  );
});
