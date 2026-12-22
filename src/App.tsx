import React, {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react';
import {
  Check,
  ChevronDown,
  CloudDownload,
  Download,
  ExternalLink,
  Flag,
  FolderOpen,
  FolderTree,
  GitBranch,
  GitCommitHorizontal,
  GitCompare,
  GitPullRequest,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Settings,
  Timer,
  Upload,
  X
} from 'lucide-react';
import {
  ChangedFile,
  CommitFileChange,
  CommitInfo,
  DiffTextMode,
  IgnoreTarget,
  PushResultItem,
  PushTarget,
  RepoBatchResultItem,
  RepoSummary,
  SyncStrategy
} from '../shared/types';
import { ChangesSidebar, makeChangeKey } from './components/ChangesSidebar';
import { CommitExplorerSidebar } from './components/CommitExplorerSidebar';
import { BranchCompareSidebar } from './components/BranchCompareSidebar';
import type {
  ActiveViewerState,
  CompareSlot,
  DirtyInfo,
  EditorController
} from './components/DiffPane';

const DiffPane = lazy(() =>
  import('./components/DiffPane').then((m) => ({ default: m.DiffPane }))
);
import { FileExplorerSidebar } from './components/FileExplorerSidebar';
import { MessageBoxHost } from './components/MessageBoxHost';
import type { ThemePreference } from './components/SettingsModal';
import type { ViewMode } from './components/TreeOrListRenderer';
import type { ErrorDetailItem } from './components/ErrorDetailsDialog';
import type { TagTarget } from './components/TagsModal';
import type { RepoActionContext } from './components/repoActionContext';
import { resetBranchToCommit, revertCommitFlow } from './utils/commitActions';
import type { CompareSetupSeed } from './components/CompareSetupModal';

const SettingsModal = lazy(() =>
  import('./components/SettingsModal').then((m) => ({ default: m.SettingsModal }))
);
const SyncRepositoriesModal = lazy(() =>
  import('./components/SyncRepositoriesModal').then((m) => ({ default: m.SyncRepositoriesModal }))
);
const PushRepositoriesModal = lazy(() =>
  import('./components/PushRepositoriesModal').then((m) => ({ default: m.PushRepositoriesModal }))
);
const ErrorDetailsDialog = lazy(() =>
  import('./components/ErrorDetailsDialog').then((m) => ({ default: m.ErrorDetailsDialog }))
);
const RepoBranchModal = lazy(() =>
  import('./components/RepoBranchModal').then((m) => ({ default: m.RepoBranchModal }))
);
const RepoInfoModal = lazy(() =>
  import('./components/RepoInfoModal').then((m) => ({ default: m.RepoInfoModal }))
);
const StashModal = lazy(() =>
  import('./components/StashModal').then((m) => ({ default: m.StashModal }))
);
const TagsModal = lazy(() =>
  import('./components/TagsModal').then((m) => ({ default: m.TagsModal }))
);
const AmendModal = lazy(() =>
  import('./components/AmendModal').then((m) => ({ default: m.AmendModal }))
);
const ResetRepoModal = lazy(() =>
  import('./components/ResetRepoModal').then((m) => ({ default: m.ResetRepoModal }))
);
const FileHistoryModal = lazy(() =>
  import('./components/FileHistoryModal').then((m) => ({ default: m.FileHistoryModal }))
);
const BatchBranchModal = lazy(() =>
  import('./components/BatchBranchModal').then((m) => ({ default: m.BatchBranchModal }))
);
const CompareSetupModal = lazy(() =>
  import('./components/CompareSetupModal').then((m) => ({ default: m.CompareSetupModal }))
);
import {
  FONT_PREFERENCES_STORAGE_KEY,
  FontPreferences,
  applyFontPreferences,
  loadFontPreferences,
  saveAndApplyFontPreferences
} from './utils/fontPreferences';
import { isMac, pathsEqual, shortcutLabel } from './utils/platform';

type SidebarTab = 'changes' | 'files' | 'commits' | 'branch-compare';

const FALLBACK_POLL_INTERVAL_MS = 60_000;

function sortRepoSummaries(repos: RepoSummary[]): RepoSummary[] {
  return [...repos].sort((a, b) => {
    const aActive = a.changes.length > 0 || a.ahead > 0 ? 1 : 0;
    const bActive = b.changes.length > 0 || b.ahead > 0 ? 1 : 0;
    if (bActive !== aActive) return bActive - aActive;
    return a.name.localeCompare(b.name);
  });
}

interface ToastState {
  kind: 'success' | 'error';
  message: string;
}

function slotsEqual(a: CompareSlot, b: CompareSlot): boolean {
  return (
    a.repoPath === b.repoPath &&
    a.filePath === b.filePath &&
    a.refMode === b.refMode &&
    (a.refMode !== 'custom' || a.customRef === b.customRef)
  );
}

/** True when two viewer states would show the same content. */
function isSameView(a: ActiveViewerState | null, b: ActiveViewerState | null): boolean {
  if (!a || !b || a.mode !== b.mode) return a === b;
  switch (a.mode) {
    case 'working-diff': {
      const o = b as typeof a;
      return (
        a.repo.path === o.repo.path &&
        a.filePath === o.filePath &&
        a.oldPath === o.oldPath &&
        a.preset === o.preset
      );
    }
    case 'file-view': {
      const o = b as typeof a;
      return a.repo.path === o.repo.path && a.filePath === o.filePath;
    }
    case 'commit-diff': {
      const o = b as typeof a;
      return (
        a.repoPath === o.repoPath &&
        a.sha === o.sha &&
        a.parentSha === o.parentSha &&
        a.filePath === o.filePath &&
        a.oldPath === o.oldPath
      );
    }
    case 'custom-compare': {
      const o = b as typeof a;
      return slotsEqual(a.left, o.left) && slotsEqual(a.right, o.right);
    }
  }
}

function changedFilesEqual(a: ChangedFile[], b: ChangedFile[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (
      x.repoId !== y.repoId ||
      x.path !== y.path ||
      x.oldPath !== y.oldPath ||
      x.status !== y.status ||
      x.indexStatus !== y.indexStatus ||
      x.worktreeStatus !== y.worktreeStatus ||
      x.staged !== y.staged ||
      x.unstaged !== y.unstaged ||
      x.untracked !== y.untracked
    ) {
      return false;
    }
  }
  return true;
}

function repoSummaryEqual(a: RepoSummary, b: RepoSummary): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.path === b.path &&
    a.relativePath === b.relativePath &&
    a.branch === b.branch &&
    a.headSha === b.headSha &&
    a.upstream === b.upstream &&
    a.ahead === b.ahead &&
    a.behind === b.behind &&
    a.error === b.error &&
    changedFilesEqual(a.changes, b.changes)
  );
}

/** Keep the previous object for unchanged repos so memoized sidebars can skip work. */
function mergeRepoSummaries(prev: RepoSummary[], next: RepoSummary[]): RepoSummary[] {
  const byId = new Map(prev.map((r) => [r.id, r]));
  let changed = prev.length !== next.length;
  const merged = next.map((repo, index) => {
    const old = byId.get(repo.id);
    if (old && repoSummaryEqual(old, repo)) {
      if (prev[index] !== old) changed = true;
      return old;
    }
    changed = true;
    return repo;
  });
  if (!changed) {
    for (let i = 0; i < merged.length; i += 1) {
      if (merged[i] !== prev[i]) return merged;
    }
    return prev;
  }
  return merged;
}

function mergeRepoUpdates(prev: RepoSummary[], updated: RepoSummary[]): RepoSummary[] {
  if (updated.length === 0) return prev;
  const byId = new Map(updated.map((r) => [r.id, r]));
  let changed = false;
  const next = prev.map((repo) => {
    const fresh = byId.get(repo.id);
    if (!fresh) return repo;
    byId.delete(repo.id);
    if (repoSummaryEqual(repo, fresh)) return repo;
    changed = true;
    return fresh;
  });
  if (byId.size > 0) {
    changed = true;
    next.push(...byId.values());
  }
  return changed ? next : prev;
}

function pruneCheckedKeys(
  prev: Set<string>,
  repoList: RepoSummary[]
): Set<string> {
  const valid = new Set<string>();
  for (const repo of repoList) {
    for (const change of repo.changes) {
      valid.add(makeChangeKey(repo.id, change.path));
    }
  }
  let changed = false;
  const next = new Set<string>();
  for (const key of prev) {
    if (valid.has(key)) next.add(key);
    else changed = true;
  }
  return changed ? next : prev;
}

export const App: React.FC = () => {
  const [themePreference, setThemePreference] = useState<ThemePreference>(() => {
    const saved = localStorage.getItem('gmrv.themePreference');
    if (saved === 'light' || saved === 'dark' || saved === 'system') return saved;
    return 'system';
  });
  const [systemIsDark, setSystemIsDark] = useState<boolean>(() =>
    window.matchMedia('(prefers-color-scheme: dark)').matches
  );

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => setSystemIsDark(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const resolvedTheme: 'light' | 'dark' =
    themePreference === 'system'
      ? systemIsDark
        ? 'dark'
        : 'light'
      : themePreference;

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', resolvedTheme);
    document.documentElement.style.backgroundColor = '';
    localStorage.setItem('gmrv.themePreference', themePreference);
    void window.gitViewer.setThemeSource(themePreference);
  }, [resolvedTheme, themePreference]);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [fontPreferences, setFontPreferences] = useState<FontPreferences>(() =>
    loadFontPreferences()
  );

  useLayoutEffect(() => {
    applyFontPreferences(fontPreferences);
  }, [fontPreferences]);

  const handleChangeFonts = useCallback((next: FontPreferences) => {
    saveAndApplyFontPreferences(next);
    setFontPreferences(next);
  }, []);

  const [repoOrderByRoot, setRepoOrderByRoot] = useState<
    Record<string, string[]>
  >(() => {
    try {
      const raw = localStorage.getItem('gmrv.repoOrderByRoot');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          return parsed as Record<string, string[]>;
        }
      }
    } catch {
      // ignore malformed storage
    }
    return {};
  });

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === FONT_PREFERENCES_STORAGE_KEY) {
        setFontPreferences(loadFontPreferences());
      } else if (
        e.key === 'gmrv.themePreference' &&
        (e.newValue === 'system' ||
          e.newValue === 'light' ||
          e.newValue === 'dark')
      ) {
        setThemePreference(e.newValue);
      } else if (e.key === 'gmrv.repoOrderByRoot' && e.newValue) {
        try {
          const parsed = JSON.parse(e.newValue);
          if (parsed && typeof parsed === 'object') {
            setRepoOrderByRoot(parsed as Record<string, string[]>);
          }
        } catch {
          // ignore
        }
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);
  const [rootPath, setRootPath] = useState<string>('');
  const [suggestedRoot, setSuggestedRoot] = useState<string>('');
  const [manualPath, setManualPath] = useState<string>('');
  const [recentRoots, setRecentRoots] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem('gmrv.recentRoots');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          return parsed.filter((x): x is string => typeof x === 'string');
        }
      }
    } catch {
      // ignore malformed storage
    }
    const legacy = localStorage.getItem('gmrv.rootPath');
    return legacy ? [legacy] : [];
  });
  const [repos, setRepos] = useState<RepoSummary[]>([]);
  const reposRef = useRef<RepoSummary[]>([]);
  reposRef.current = repos;
  const [isScanning, setIsScanning] = useState(false);
  const [isFetchingAll, setIsFetchingAll] = useState(false);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [pushModalOpen, setPushModalOpen] = useState(false);
  const [pushError, setPushError] = useState<{
    title: string;
    summary?: string;
    items: ErrorDetailItem[];
  } | null>(null);
  const [batchBranchModalOpen, setBatchBranchModalOpen] = useState(false);
  const [infoTargetRepo, setInfoTargetRepo] = useState<RepoSummary | null>(null);
  const [stashTargetPath, setStashTargetPath] = useState<string | null>(null);
  const [amendTargetPath, setAmendTargetPath] = useState<string | null>(null);
  const [resetTargetPath, setResetTargetPath] = useState<string | null>(null);
  const [fileHistoryTarget, setFileHistoryTarget] = useState<{
    repoPath: string;
    filePath: string;
    tab: 'history' | 'blame';
  } | null>(null);
  const [tagsTarget, setTagsTarget] = useState<{ repoPath: string; target: TagTarget | null } | null>(null);
  const [branchTargetRepo, setBranchTargetRepo] = useState<RepoSummary | null>(
    null
  );
  const [branchCompareSeed, setBranchCompareSeed] = useState<{
    repoId: string;
    baseBranch?: string | null;
    targetBranch: string | null;
  } | null>(null);
  const [compareSetupOpen, setCompareSetupOpen] = useState(false);
  const [compareSetupSeed, setCompareSetupSeed] =
    useState<CompareSetupSeed | null>(null);
  const [selectedBranchCompareFile, setSelectedBranchCompareFile] = useState<
    string | null
  >(null);
  const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false);
  const workspaceMenuRef = useRef<HTMLDivElement | null>(null);
  const [autoScanEnabled, setAutoScanEnabled] = useState(true);
  const isScanningRef = useRef(false);
  const streamProgressRef = useRef(false);
  const lastScanFinishedAtRef = useRef(0);
  const lastScanDurationRef = useRef(0);
  const commitsByRepoRef = useRef<Map<string, CommitInfo[]>>(new Map());
  const commitSignaturesRef = useRef<Map<string, string>>(new Map());
  const rootPathRef = useRef('');
  rootPathRef.current = rootPath;

  const [activeTab, setActiveTab] = useState<SidebarTab>('files');
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [viewMode, setViewMode] = useState<ViewMode>('tree');
  const autoScanEnabledRef = useRef(true);
  autoScanEnabledRef.current = autoScanEnabled;
  const watchedRootRef = useRef<string>('');
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    const raw = Number(localStorage.getItem('gmrv.sidebarWidth'));
    if (Number.isFinite(raw) && raw >= 260 && raw <= 680) return raw;
    return 390;
  });
  const [windowWidth, setWindowWidth] = useState<number>(() => window.innerWidth);
  const isResizingRef = useRef(false);

  useEffect(() => {
    let raf = 0;
    const onResize = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        setWindowWidth(window.innerWidth);
      });
    };
    window.addEventListener('resize', onResize);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener('resize', onResize);
    };
  }, []);

  const effectiveSidebarWidth = Math.min(
    sidebarWidth,
    Math.max(240, windowWidth - 46 - 340)
  );

  const handleRailTabClick = (tab: SidebarTab) => {
    if (activeTab === tab) {
      setSidebarOpen((v) => !v);
    } else {
      setActiveTab(tab);
      setSidebarOpen(true);
    }
  };

  const [checkedKeys, setCheckedKeys] = useState<Set<string>>(new Set());
  const checkedKeysRef = useRef(checkedKeys);
  checkedKeysRef.current = checkedKeys;
  const [heldKeys, setHeldKeys] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem('gmrv.heldKeys');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          return new Set(parsed.filter((x): x is string => typeof x === 'string'));
        }
      }
    } catch {
      // ignore malformed storage
    }
    return new Set();
  });
  const heldKeysRef = useRef(heldKeys);
  heldKeysRef.current = heldKeys;
  const [isCommitting, setIsCommitting] = useState(false);

  useEffect(() => {
    localStorage.setItem('gmrv.heldKeys', JSON.stringify([...heldKeys]));
  }, [heldKeys]);

  const [commits, setCommits] = useState<CommitInfo[]>([]);
  const [loadingCommits, setLoadingCommits] = useState(false);
  const [selectedCommit, setSelectedCommit] = useState<CommitInfo | null>(null);
  const [selectedCommitFile, setSelectedCommitFile] = useState<string | null>(
    null
  );

  const [viewerState, setViewerState] = useState<ActiveViewerState | null>(null);
  const viewerStateRef = useRef<ActiveViewerState | null>(null);
  viewerStateRef.current = viewerState;
  /** The DiffPane's editable buffer (one per window). */
  const editorCtl = useRef<EditorController | null>(null);
  const [dirtyInfo, setDirtyInfo] = useState<DirtyInfo | null>(null);
  const promptOpenRef = useRef(false);
  const rescanQueuedRef = useRef<{
    root: string;
    alsoLoadCommits: boolean;
    rediscover: boolean;
  } | null>(null);
  const [compareLeft, setCompareLeft] = useState<CompareSlot | null>(null);
  const compareLeftRef = useRef(compareLeft);
  compareLeftRef.current = compareLeft;
  const [compareRight, setCompareRight] = useState<CompareSlot | null>(null);
  const compareRightRef = useRef(compareRight);
  compareRightRef.current = compareRight;
  const branchCompareSeedRef = useRef(branchCompareSeed);
  branchCompareSeedRef.current = branchCompareSeed;

  const [baselineMap, setBaselineMap] = useState<Record<string, string>>({});
  const [baselineTimestamp, setBaselineTimestamp] = useState<number | null>(
    null
  );
  const [toast, setToast] = useState<ToastState | null>(null);
  const [gitError, setGitError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void window.gitViewer.checkGit().then((res) => {
      if (!cancelled && !res.ok) {
        setGitError(res.error ?? 'Git executable not found.');
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const showToast = useCallback((kind: 'success' | 'error', message: string) => {
    setToast({ kind, message });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(t);
  }, [toast]);

  const loadCommitsForRepos = useCallback(
    async (
      repoList: RepoSummary[],
      options?: { prune?: boolean; force?: boolean }
    ) => {
      const prune = options?.prune ?? true;
      const force = options?.force ?? false;
      const byRepo = commitsByRepoRef.current;
      const signatures = commitSignaturesRef.current;

      let mapChanged = false;
      if (repoList.length === 0) {
        byRepo.clear();
        signatures.clear();
        setCommits([]);
        return;
      }
      if (prune) {
        const presentIds = new Set(repoList.map((r) => r.id));
        for (const id of [...byRepo.keys()]) {
          if (!presentIds.has(id)) {
            byRepo.delete(id);
            signatures.delete(id);
            mapChanged = true;
          }
        }
      }

      const toFetch: RepoSummary[] = [];
      for (const repo of repoList) {
        const signature = `${repo.branch}|${repo.upstream ?? ''}|${repo.headSha}|${repo.ahead}|${repo.behind}`;
        if (
          force ||
          signatures.get(repo.id) !== signature ||
          !byRepo.has(repo.id)
        ) {
          toFetch.push(repo);
        }
      }

      if (toFetch.length === 0) {
        if (mapChanged) {
          const merged = Array.from(byRepo.values())
            .flat()
            .sort((a, b) => b.timestamp - a.timestamp);
          setCommits(merged);
        }
        return;
      }

      setLoadingCommits(true);
      try {
        const fetched = await Promise.all(
          toFetch.map(async (repo) => {
            const list = await window.gitViewer.getRepoCommits(
              {
                id: repo.id,
                name: repo.name,
                path: repo.path,
                ahead: repo.ahead
              },
              40
            );
            return {
              id: repo.id,
              signature: `${repo.branch}|${repo.upstream ?? ''}|${repo.headSha}|${repo.ahead}|${repo.behind}`,
              list
            };
          })
        );
        for (const item of fetched) {
          byRepo.set(item.id, item.list);
          signatures.set(item.id, item.signature);
        }
        const merged = Array.from(byRepo.values())
          .flat()
          .sort((a, b) => b.timestamp - a.timestamp);
        setCommits(merged);
      } finally {
        setLoadingCommits(false);
      }
    },
    []
  );

  const refreshWorkspaceRef = useRef<
    (
      targetRoot?: string,
      alsoLoadCommits?: boolean,
      rediscover?: boolean
    ) => Promise<void>
  >(async () => undefined);

  const refreshWorkspace = useCallback(
    async (
      targetRoot?: string,
      alsoLoadCommits = true,
      rediscover = false
    ) => {
      const pathToScan = targetRoot ?? rootPath;
      if (!pathToScan) return;
      if (isScanningRef.current) {
        // Not dropped: run once more when the current scan finishes, so the
        // result of a save or git operation always shows up.
        const prev = rescanQueuedRef.current;
        rescanQueuedRef.current = {
          root: pathToScan,
          alsoLoadCommits:
            alsoLoadCommits ||
            Boolean(
              prev && pathsEqual(prev.root, pathToScan) && prev.alsoLoadCommits
            ),
          rediscover:
            rediscover ||
            Boolean(
              prev && pathsEqual(prev.root, pathToScan) && prev.rediscover
            )
        };
        return;
      }
      isScanningRef.current = true;
      setIsScanning(true);
      const startedAt = Date.now();
      try {
        const res = await window.gitViewer.scanWorkspace(pathToScan, {
          rediscover,
          streamProgress: streamProgressRef.current
        });
        setRepos((prev) => mergeRepoSummaries(prev, res.repos));
        setCheckedKeys((prev) => pruneCheckedKeys(prev, res.repos));

        if (
          autoScanEnabledRef.current &&
          (rediscover || !pathsEqual(watchedRootRef.current, pathToScan))
        ) {
          watchedRootRef.current = pathToScan;
          void window.gitViewer.watchWorkspace(pathToScan).catch(() => {});
        }

        if (alsoLoadCommits) {
          await loadCommitsForRepos(res.repos, { prune: true });
        }
      } catch (err) {
        showToast(
          'error',
          err instanceof Error ? err.message : 'Failed to scan workspace'
        );
      } finally {
        isScanningRef.current = false;
        streamProgressRef.current = false;
        lastScanFinishedAtRef.current = Date.now();
        lastScanDurationRef.current = Date.now() - startedAt;
        setIsScanning(false);
        const queued = rescanQueuedRef.current;
        rescanQueuedRef.current = null;
        if (queued && pathsEqual(queued.root, rootPathRef.current)) {
          setTimeout(() => {
            void refreshWorkspaceRef.current(
              queued.root,
              queued.alsoLoadCommits,
              queued.rediscover
            );
          }, 0);
        }
        editorCtl.current?.checkDisk();
      }
    },
    [rootPath, loadCommitsForRepos, showToast]
  );
  refreshWorkspaceRef.current = refreshWorkspace;

  /** Refresh only the repos touched by a single-repo action. */
  const refreshReposRef = useRef<(repoPaths: string[]) => Promise<void>>(
    async () => undefined
  );
  const refreshRepos = useCallback(
    async (repoPaths: string[]) => {
      const targetRoot = rootPathRef.current;
      const unique = [...new Set(repoPaths)].filter(Boolean);
      if (!targetRoot || unique.length === 0) return;
      try {
        const updated = await window.gitViewer.scanRepos(targetRoot, unique);
        if (!pathsEqual(targetRoot, rootPathRef.current)) return;
        const next = mergeRepoUpdates(reposRef.current, updated);
        if (next !== reposRef.current) {
          reposRef.current = next;
          setRepos(next);
          setCheckedKeys((prev) => pruneCheckedKeys(prev, next));
        }
        if (activeTab === 'commits' || baselineTimestamp !== null) {
          void loadCommitsForRepos(updated, { prune: false });
        }
        lastScanFinishedAtRef.current = Date.now();
      } catch (err) {
        showToast(
          'error',
          err instanceof Error ? err.message : 'Failed to refresh repositories'
        );
      }
    },
    [activeTab, baselineTimestamp, loadCommitsForRepos, showToast]
  );
  refreshReposRef.current = refreshRepos;

  /**
   * Save / Don't Save / Cancel when the open file has unsaved edits. Resolves
   * true when the caller may go on (saved, discarded, or nothing to lose).
   * With repoPaths, only edits to a file in one of those repos count.
   */
  const confirmDiscardIfDirty = useCallback(
    async (opts?: { repoPaths?: string[]; action?: string }): Promise<boolean> => {
      const ctl = editorCtl.current;
      if (!ctl || !ctl.isDirty()) return true;
      const target = ctl.describe();
      if (
        opts?.repoPaths &&
        target &&
        !opts.repoPaths.some((p) => pathsEqual(p, target.repoPath))
      ) {
        return true;
      }
      if (promptOpenRef.current) return false;
      promptOpenRef.current = true;
      try {
        const answer = await window.gitViewer.showMessage({
          type: 'warning',
          message: `Save changes to ${target?.filePath ?? 'the open file'}?`,
          detail: opts?.action
            ? `${opts.action} Your unsaved edits will be lost if you don't save them.`
            : "Your unsaved edits will be lost if you don't save them.",
          buttons: ['Save', "Don't Save", 'Cancel'],
          defaultId: 0,
          cancelId: 2
        });
        if (answer === 0) return await ctl.save();
        if (answer === 1) {
          ctl.revert();
          return true;
        }
        return false;
      } finally {
        promptOpenRef.current = false;
      }
    },
    []
  );

  /** Every navigation of the viewer goes through here (guards unsaved edits). */
  const navigateViewer = useCallback(
    async (next: ActiveViewerState | null, before?: () => void): Promise<boolean> => {
      const sameView = isSameView(viewerStateRef.current, next);
      if (sameView) {
        if (editorCtl.current?.isDirty()) return false;
        before?.();
        return true;
      }
      if (!(await confirmDiscardIfDirty())) return false;
      before?.();
      setViewerState(next);
      return true;
    },
    [confirmDiscardIfDirty]
  );

  const guardRepoMutation = useCallback(
    (repoPaths: string[]) =>
      confirmDiscardIfDirty({
        repoPaths,
        action: 'This operation changes files in the working tree.'
      }),
    [confirmDiscardIfDirty]
  );

  /** What the stash / tag / amend / history popups need to act safely. */
  const repoActionCtx = useMemo<RepoActionContext>(
    () => ({
      guard: (repoPaths) => guardRepoMutation(repoPaths),
      notify: showToast,
      refresh: (commits = true) =>
        refreshWorkspaceRef.current(rootPathRef.current, commits)
    }),
    [guardRepoMutation, showToast]
  );

  const recordRecentRoot = useCallback((pathToSave: string) => {
    setRecentRoots((prev) => {
      const next = [
        pathToSave,
        ...prev.filter((p) => !pathsEqual(p, pathToSave))
      ].slice(0, 10);
      localStorage.setItem('gmrv.recentRoots', JSON.stringify(next));
      return next;
    });
  }, []);

  const removeRecentRoot = useCallback((pathToRemove: string) => {
    if (
      pathsEqual(localStorage.getItem('gmrv.rootPath') ?? '', pathToRemove)
    ) {
      localStorage.removeItem('gmrv.rootPath');
    }
    setRecentRoots((prev) => {
      const next = prev.filter((p) => p !== pathToRemove);
      localStorage.setItem('gmrv.recentRoots', JSON.stringify(next));
      return next;
    });
  }, []);

  const openRootInCurrentWindow = useCallback(
    async (targetRoot: string) => {
      const clean = targetRoot.trim();
      if (!clean) return;
      if (
        !(await confirmDiscardIfDirty({
          action: 'Switching the workspace closes the open file.'
        }))
      ) {
        return;
      }
      localStorage.setItem('gmrv.rootPath', clean);
      if (rootPathRef.current && rootPathRef.current !== clean) {
        setRepos([]);
      }
      setRootPath(clean);
      recordRecentRoot(clean);
      setSelectedCommit(null);
      setSelectedCommitFile(null);
      setViewerState(null);
      setBaselineMap({});
      setBaselineTimestamp(null);
      streamProgressRef.current = true;
      setIsScanning(true);
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      await refreshWorkspace(
        clean,
        activeTab === 'commits' || baselineTimestamp !== null,
        true
      );
    },
    [recordRecentRoot, refreshWorkspace, activeTab, baselineTimestamp, confirmDiscardIfDirty]
  );

  // Window title (with an unsaved-edits marker) and the main-process dirty flag
  // that drives the close / quit prompts.
  useEffect(() => {
    document.title = rootPath
      ? `${dirtyInfo ? '● ' : ''}GitSangam — ${rootPath}`
      : `${dirtyInfo ? '● ' : ''}GitSangam`;
  }, [rootPath, dirtyInfo]);

  useEffect(() => {
    window.gitViewer.setEditorDirty({
      dirty: Boolean(dirtyInfo),
      label: dirtyInfo?.filePath
    });
  }, [dirtyInfo]);

  // Reload / unload while dirty: veto here, main asks (will-prevent-unload).
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (editorCtl.current?.isDirty()) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  // Ctrl+S / Cmd+S anywhere in the window saves the open file.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (!mod || e.altKey || e.shiftKey || e.key.toLowerCase() !== 's') return;
      const ctl = editorCtl.current;
      if (!ctl) return;
      e.preventDefault();
      e.stopPropagation();
      void ctl.save();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);

  // Close / quit prompt chose "Save".
  useEffect(
    () =>
      window.gitViewer.onSaveRequest(async () => {
        const ctl = editorCtl.current;
        if (!ctl || !ctl.isDirty()) return true;
        return ctl.save();
      }),
    []
  );

  // Another window saved a file: refresh only the repo(s) containing that file.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const pendingRepoPaths = new Set<string>();
    const unsubscribe = window.gitViewer.onFileChanged((payload) => {
      const abs = payload.absPath.replace(/\\/g, '/');
      const matched = reposRef.current.filter((r) => {
        const base = r.path.replace(/\\/g, '/').replace(/\/+$/, '');
        return pathsEqual(abs.slice(0, base.length + 1), `${base}/`);
      });
      if (matched.length === 0) return;
      for (const r of matched) pendingRepoPaths.add(r.path);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        const paths = [...pendingRepoPaths];
        pendingRepoPaths.clear();
        if (paths.length > 0) {
          void refreshReposRef.current(paths);
        }
      }, 500);
    });
    return () => {
      if (timer) clearTimeout(timer);
      unsubscribe();
    };
  }, []);

  // Subscribe to delta progressive repo scan updates & targeted watcher events
  useEffect(() => {
    const unsubProgress = window.gitViewer.onScanProgress((payload) => {
      if (
        !streamProgressRef.current ||
        !pathsEqual(payload.rootPath, rootPathRef.current)
      ) {
        return;
      }
      setRepos((prev) => {
        const next = mergeRepoUpdates(prev, payload.repos);
        return next === prev ? prev : sortRepoSummaries(next);
      });
    });
    const unsubWatch = window.gitViewer.onWorkspaceChanged((payload) => {
      if (
        !autoScanEnabledRef.current ||
        document.hidden ||
        !pathsEqual(payload.rootPath, rootPathRef.current)
      ) {
        return;
      }
      if (payload.repoPaths.length > 0) {
        void refreshReposRef.current(payload.repoPaths);
        editorCtl.current?.checkDisk();
      } else {
        void refreshWorkspaceRef.current(rootPathRef.current, false);
      }
    });
    return () => {
      unsubProgress();
      unsubWatch();
    };
  }, []);

  // Initial startup: open explicit CLI / new-window root or restore the last opened folder
  useEffect(() => {
    const init = async () => {
      const info = await window.gitViewer.getInitialRoot();
      setSuggestedRoot(info.rootPath);
      setManualPath(info.rootPath);
      if (info.isExplicit) {
        await openRootInCurrentWindow(info.rootPath);
        return;
      }
      const savedRoot = localStorage.getItem('gmrv.rootPath') || recentRoots[0];
      if (savedRoot) {
        await openRootInCurrentWindow(savedRoot);
      }
    };
    void init();
  }, []);

  // Start/stop native file watcher alongside auto-refresh toggle.
  useEffect(() => {
    if (!rootPath || !autoScanEnabled) {
      watchedRootRef.current = '';
      void window.gitViewer.watchWorkspace('').catch(() => {});
      return;
    }
    if (!pathsEqual(watchedRootRef.current, rootPath)) {
      watchedRootRef.current = rootPath;
      void window.gitViewer.watchWorkspace(rootPath).catch(() => {});
    }
  }, [rootPath, autoScanEnabled]);

  // Fallback periodic scan every 60s (primary updates come from the file
  // watcher) + refresh on window focus. Skipped while hidden and slows down
  // automatically when a scan takes long.
  useEffect(() => {
    if (!rootPath) return;
    const shouldRefreshCommits =
      activeTab === 'commits' || baselineTimestamp !== null;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const schedule = () => {
      if (cancelled || !autoScanEnabled) return;
      const delay = Math.max(
        FALLBACK_POLL_INTERVAL_MS,
        lastScanDurationRef.current * 6
      );
      timer = setTimeout(() => {
        void (async () => {
          if (cancelled) return;
          if (!document.hidden) {
            await refreshWorkspace(rootPath, shouldRefreshCommits);
          }
          schedule();
        })();
      }, delay);
    };
    if (autoScanEnabled) schedule();

    const refreshIfStale = () => {
      if (document.hidden) return;
      if (Date.now() - lastScanFinishedAtRef.current < 2500) return;
      void refreshWorkspace(rootPath, shouldRefreshCommits);
    };

    window.addEventListener('focus', refreshIfStale);
    document.addEventListener('visibilitychange', refreshIfStale);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      window.removeEventListener('focus', refreshIfStale);
      document.removeEventListener('visibilitychange', refreshIfStale);
    };
  }, [
    rootPath,
    activeTab,
    baselineTimestamp,
    autoScanEnabled,
    refreshWorkspace
  ]);

  // Reload commits when switching to Commits tab
  useEffect(() => {
    if (activeTab === 'commits' && repos.length > 0) {
      void loadCommitsForRepos(repos);
    }
  }, [activeTab]);

  // Sidebar resize drag handler (throttled to one React update per frame;
  // persisted to localStorage once at drag end).
  useEffect(() => {
    let raf = 0;
    let lastX: number | null = null;
    const clampWidth = (clientX: number) =>
      Math.min(680, Math.max(260, clientX - 46));
    const applyWidth = (clientX: number) => {
      setSidebarWidth(clampWidth(clientX));
    };
    const onMouseMove = (e: MouseEvent) => {
      if (!isResizingRef.current) return;
      lastX = e.clientX;
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        if (lastX !== null) applyWidth(lastX);
      });
    };
    const onMouseUp = (e: MouseEvent) => {
      if (!isResizingRef.current) return;
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
      if (lastX !== null) {
        const finalWidth = clampWidth(e.clientX);
        setSidebarWidth(finalWidth);
        try {
          localStorage.setItem('gmrv.sidebarWidth', String(finalWidth));
        } catch {
          // ignore storage errors
        }
      }
      lastX = null;
      isResizingRef.current = false;
      document.body.style.cursor = '';
    };
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };
  }, []);

  const handleOpenFolderInCurrent = async () => {
    setWorkspaceMenuOpen(false);
    const picked = await window.gitViewer.pickFolder();
    if (!picked) return;
    await openRootInCurrentWindow(picked);
  };

  const handleOpenFolderInNewWindow = async () => {
    setWorkspaceMenuOpen(false);
    const picked = await window.gitViewer.pickFolder();
    if (!picked) return;
    recordRecentRoot(picked);
    if (!rootPath) {
      await openRootInCurrentWindow(picked);
    } else {
      await window.gitViewer.openRootInNewWindow(picked);
    }
  };

  useEffect(() => {
    if (!workspaceMenuOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (
        workspaceMenuRef.current &&
        e.target instanceof Node &&
        !workspaceMenuRef.current.contains(e.target)
      ) {
        setWorkspaceMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setWorkspaceMenuOpen(false);
    };
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [workspaceMenuOpen]);

  const handleOpenFolder = async () => {
    const picked = await window.gitViewer.pickFolder();
    if (!picked) return;
    if (rootPath) {
      recordRecentRoot(picked);
      await window.gitViewer.openRootInNewWindow(picked);
      return;
    }
    await openRootInCurrentWindow(picked);
  };

  const handleOpenRepoInNewWindow = useCallback(
    (repoPath: string) => {
      recordRecentRoot(repoPath);
      void window.gitViewer.openRootInNewWindow(repoPath);
    },
    [recordRecentRoot]
  );

  const orderedRepos = useMemo(() => {
    if (!rootPath) return repos;
    const order = repoOrderByRoot[rootPath];
    if (!order || order.length === 0) return repos;
    const indexMap = new Map(order.map((id, idx) => [id, idx]));
    return [...repos].sort((a, b) => {
      const ia = indexMap.get(a.id);
      const ib = indexMap.get(b.id);
      if (ia !== undefined && ib !== undefined) return ia - ib;
      if (ia !== undefined) return -1;
      if (ib !== undefined) return 1;
      return 0;
    });
  }, [repos, rootPath, repoOrderByRoot]);
  const orderedReposRef = useRef(orderedRepos);
  orderedReposRef.current = orderedRepos;

  // ---- Starred repos (per workspace folder) -------------------------------
  const readJsonMap = <T,>(key: string): Record<string, T> => {
    try {
      const raw = localStorage.getItem(key);
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, T>;
      }
    } catch {
      // ignore malformed storage
    }
    return {};
  };
  const [starredByRoot, setStarredByRoot] = useState<Record<string, string[]>>(
    () => readJsonMap<string[]>('gmrv.starredReposByRoot')
  );
  const [starredOnlyByRoot, setStarredOnlyByRoot] = useState<Record<string, boolean>>(
    () => readJsonMap<boolean>('gmrv.starredOnlyByRoot')
  );

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === 'gmrv.starredReposByRoot') {
        setStarredByRoot(readJsonMap<string[]>('gmrv.starredReposByRoot'));
      } else if (e.key === 'gmrv.starredOnlyByRoot') {
        setStarredOnlyByRoot(readJsonMap<boolean>('gmrv.starredOnlyByRoot'));
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const starredIds = useMemo(
    () => new Set(starredByRoot[rootPath] ?? []),
    [starredByRoot, rootPath]
  );
  const starredOnly = !!starredOnlyByRoot[rootPath] && starredIds.size > 0;

  /** Starred repos first (stable), otherwise the user's own order. */
  const sortedRepos = useMemo(() => {
    if (starredIds.size === 0) return orderedRepos;
    return [
      ...orderedRepos.filter((r) => starredIds.has(r.id)),
      ...orderedRepos.filter((r) => !starredIds.has(r.id))
    ];
  }, [orderedRepos, starredIds]);

  /** What every tab shows: all repos, or only the starred ones. */
  const scopedRepos = useMemo(
    () => (starredOnly ? sortedRepos.filter((r) => starredIds.has(r.id)) : sortedRepos),
    [starredOnly, sortedRepos, starredIds]
  );
  const scopedCommits = useMemo(() => {
    if (!starredOnly) return commits;
    const ids = new Set(scopedRepos.map((r) => r.id));
    return commits.filter((c) => ids.has(c.repoId));
  }, [starredOnly, commits, scopedRepos]);

  const handleToggleStar = useCallback(
    (repo: RepoSummary) => {
      if (!rootPath) return;
      setStarredByRoot((prev) => {
        const cur = new Set(prev[rootPath] ?? []);
        if (cur.has(repo.id)) cur.delete(repo.id);
        else cur.add(repo.id);
        const next = { ...prev, [rootPath]: [...cur] };
        localStorage.setItem('gmrv.starredReposByRoot', JSON.stringify(next));
        return next;
      });
    },
    [rootPath]
  );

  const handleToggleStarredOnly = useCallback(() => {
    if (!rootPath) return;
    if (!starredOnly && starredIds.size === 0) {
      showToast('error', 'Star a repo first (the ☆ on a repo row), then filter to starred repos.');
      return;
    }
    setStarredOnlyByRoot((prev) => {
      const next = { ...prev, [rootPath]: !starredOnly };
      localStorage.setItem('gmrv.starredOnlyByRoot', JSON.stringify(next));
      return next;
    });
  }, [rootPath, starredOnly, starredIds, showToast]);

  const handleReorderRepo = useCallback(
    (
      sourceRepoId: string,
      targetRepoId: string,
      position: 'before' | 'after'
    ) => {
      if (!rootPath || sourceRepoId === targetRepoId) return;
      const currentIds = sortedRepos.map((r) => r.id);
      const filtered = currentIds.filter((id) => id !== sourceRepoId);
      const targetIdx = filtered.indexOf(targetRepoId);
      if (targetIdx === -1) return;
      const insertIdx = position === 'before' ? targetIdx : targetIdx + 1;
      filtered.splice(insertIdx, 0, sourceRepoId);
      setRepoOrderByRoot((prev) => {
        const next = { ...prev, [rootPath]: filtered };
        localStorage.setItem('gmrv.repoOrderByRoot', JSON.stringify(next));
        return next;
      });
    },
    [rootPath, sortedRepos]
  );

  const handleSetBaseline = () => {
    const map: Record<string, string> = {};
    for (const r of repos) {
      if (r.headSha) map[r.id] = r.headSha;
    }
    setBaselineMap(map);
    setBaselineTimestamp(Date.now());
    showToast(
      'success',
      `HEAD baseline captured across ${Object.keys(map).length} repo(s).`
    );
  };

  const handleClearBaseline = async () => {
    const vs = viewerStateRef.current;
    if (
      vs?.mode === 'working-diff' &&
      vs.preset === 'baseline-working' &&
      !(await confirmDiscardIfDirty())
    ) {
      return;
    }
    setBaselineMap({});
    setBaselineTimestamp(null);
  };

  const totals = useMemo(() => {
    let dirtyFiles = 0;
    let dirtyRepos = 0;
    let unpushedCommits = 0;
    let behindCommits = 0;
    for (const r of repos) {
      if (r.changes.length > 0) {
        dirtyRepos += 1;
        dirtyFiles += r.changes.length;
      }
      unpushedCommits += r.ahead;
      behindCommits += r.behind;
    }
    return { dirtyFiles, dirtyRepos, unpushedCommits, behindCommits };
  }, [repos]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        (e.ctrlKey || e.metaKey) &&
        e.key.toLowerCase() === 't' &&
        rootPath &&
        repos.length > 0
      ) {
        e.preventDefault();
        void confirmDiscardIfDirty().then((ok) => {
          if (ok) setUpdateModalOpen(true);
        });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [rootPath, repos.length, confirmDiscardIfDirty]);

  const handleCheckoutSingleBranch = async (
    repo: RepoSummary,
    targetBranch: string,
    options?: { createNew?: boolean; isRemote?: boolean }
  ): Promise<boolean> => {
    if (!(await guardRepoMutation([repo.path]))) return false;
    try {
      const res = await window.gitViewer.checkoutBranch(
        repo.path,
        targetBranch,
        options
      );
      showToast('success', `${repo.name}: ${res.summary}`);
      await refreshRepos([repo.path]);
      return true;
    } catch (err) {
      showToast(
        'error',
        err instanceof Error ? err.message : 'Failed to switch branch'
      );
      return false;
    }
  };


  const cancelledResults = (targetRepos: RepoSummary[]): RepoBatchResultItem[] =>
    targetRepos.map((r) => ({
      repoId: r.id,
      repoName: r.name,
      repoPath: r.path,
      status: 'skipped',
      summary: 'Cancelled: unsaved edits in the open file'
    }));

  const handleBatchCheckoutBranches = async (
    targetRepos: RepoSummary[],
    targetBranch: string,
    createIfMissing: boolean
  ): Promise<RepoBatchResultItem[]> => {
    if (!(await guardRepoMutation(targetRepos.map((r) => r.path)))) {
      return cancelledResults(targetRepos);
    }
    const results = await window.gitViewer.checkoutBranchAcrossRepos(
      targetRepos.map((r) => ({ id: r.id, name: r.name, path: r.path })),
      targetBranch,
      createIfMissing
    );
    void refreshRepos(targetRepos.map((r) => r.path));
    return results;
  };

  const handleDeleteLocalBranch = async (
    repo: RepoSummary,
    branchName: string,
    force: boolean
  ): Promise<{ ok: boolean; error?: string }> => {
    try {
      await window.gitViewer.deleteLocalBranch(repo.path, branchName, force);
      showToast(
        'success',
        `${repo.name}: deleted local branch "${branchName}"`
      );
      await refreshRepos([repo.path]);
      return { ok: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (force) {
        showToast('error', `${repo.name}: ${message}`);
      }
      return { ok: false, error: message };
    }
  };

  const handleCherryPickCommits = useCallback(async (
    repoPath: string,
    shas: string[],
    noCommit: boolean
  ) => {
    if (!(await guardRepoMutation([repoPath]))) return;
    const res = await window.gitViewer.cherryPickCommits(
      repoPath,
      shas,
      noCommit
    );
    if (res.ok) {
      showToast('success', res.summary);
    } else {
      showToast(
        'error',
        `Cherry-pick failed: ${res.error || 'resolve conflicts in Changes tab'}`
      );
    }
    await refreshReposRef.current([repoPath]);
  }, [guardRepoMutation, showToast]);

  const handleGetFileFromRef = useCallback(async (
    repoPath: string,
    ref: string,
    filePath: string
  ) => {
    if (!(await guardRepoMutation([repoPath]))) return;
    try {
      await window.gitViewer.checkoutFileFromRef(repoPath, ref, filePath);
      showToast('success', `Applied ${filePath} from ${ref} to working tree`);
      await refreshReposRef.current([repoPath]);
    } catch (err) {
      showToast(
        'error',
        err instanceof Error ? err.message : 'Failed to apply file from ref'
      );
    }
  }, [guardRepoMutation, showToast]);

  const handleGetFilesFromRef = useCallback(async (
    repoPath: string,
    ref: string,
    filePaths: string[]
  ) => {
    if (filePaths.length === 0) return;
    if (!(await guardRepoMutation([repoPath]))) return;
    try {
      await window.gitViewer.checkoutFilesFromRef(repoPath, ref, filePaths);
      showToast(
        'success',
        `Applied ${filePaths.length} file(s) from ${ref} to working tree`
      );
      await refreshReposRef.current([repoPath]);
    } catch (err) {
      showToast(
        'error',
        err instanceof Error ? err.message : 'Failed to apply files from ref'
      );
    }
  }, [guardRepoMutation, showToast]);

  const handleOpenBranchCompare = (
    repo: RepoSummary,
    targetBranch?: string,
    baseBranch?: string
  ) => {
    setBranchCompareSeed({
      repoId: repo.id,
      baseBranch: baseBranch ?? null,
      targetBranch: targetBranch ?? null
    });
    setActiveTab('branch-compare');
    setSidebarOpen(true);
  };

  const pushableRepoCount = useMemo(
    () => scopedRepos.filter((r) => r.ahead > 0).length,
    [scopedRepos]
  );

  const handleFetchAll = async () => {
    if (isFetchingAll || scopedRepos.length === 0) return;
    setIsFetchingAll(true);
    try {
      const results = await window.gitViewer.fetchAllRepos(
        scopedRepos.map((r) => ({ id: r.id, name: r.name, path: r.path }))
      );
      void refreshRepos(scopedRepos.map((r) => r.path));
      const updated = results.filter((r) => r.status === 'updated').length;
      const errors = results.filter((r) => r.status === 'error');
      if (errors.length > 0) {
        showToast(
          'error',
          `Fetched ${results.length} repo(s); ${errors.length} failed (${errors[0].repoName}: ${errors[0].error})`
        );
      } else {
        showToast(
          'success',
          `Fetched ${results.length} repo(s)${updated > 0 ? ` — ${updated} had updates` : ' (all up to date)'}.`
        );
      }
    } finally {
      setIsFetchingAll(false);
    }
  };

  const handleRunSyncRepositories = async (
    targetRepos: RepoSummary[],
    options: { strategy: SyncStrategy; autoStash: boolean }
  ): Promise<RepoBatchResultItem[]> => {
    if (!(await guardRepoMutation(targetRepos.map((r) => r.path)))) {
      return cancelledResults(targetRepos);
    }
    const results = await window.gitViewer.syncRepositories(
      targetRepos.map((r) => ({ id: r.id, name: r.name, path: r.path })),
      options
    );
    // Let the modal show its results and close right away; refresh only the
    // repos that were synced, behind the dialog.
    void refreshRepos(targetRepos.map((r) => r.path));
    return results;
  };

  const toggleCheck = useCallback((key: string) => {
    if (heldKeysRef.current.has(key)) return;
    setCheckedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const toggleHold = useCallback((key: string) => {
    setHeldKeys((prev) => {
      const next = new Set(prev);
      const willHold = !next.has(key);
      if (willHold) {
        next.add(key);
      } else {
        next.delete(key);
      }
      if (willHold) {
        setCheckedKeys((cPrev) => {
          if (!cPrev.has(key)) return cPrev;
          const cNext = new Set(cPrev);
          cNext.delete(key);
          return cNext;
        });
      }
      return next;
    });
  }, []);

  const toggleHoldMany = useCallback((keys: string[], hold: boolean) => {
    if (keys.length === 0) return;
    setHeldKeys((prev) => {
      const next = new Set(prev);
      for (const k of keys) {
        if (hold) next.add(k);
        else next.delete(k);
      }
      return next;
    });
    if (hold) {
      setCheckedKeys((prev) => {
        const next = new Set(prev);
        for (const k of keys) next.delete(k);
        return next;
      });
    }
  }, []);

  const toggleRepoCheck = useCallback((repo: RepoSummary) => {
    const held = heldKeysRef.current;
    const keys = repo.changes
      .map((c) => makeChangeKey(repo.id, c.path))
      .filter((k) => !held.has(k));
    if (keys.length === 0) return;
    setCheckedKeys((prev) => {
      const allChecked = keys.every((k) => prev.has(k));
      const next = new Set(prev);
      for (const k of keys) {
        if (allChecked) next.delete(k);
        else next.add(k);
      }
      return next;
    });
  }, []);

  const getCheckedByRepo = useCallback(() => {
    const checked = checkedKeysRef.current;
    const held = heldKeysRef.current;
    const grouped: {
      repo: RepoSummary;
      paths: string[];
      untrackedPaths: string[];
      trackedPaths: string[];
    }[] = [];

    for (const repo of reposRef.current) {
      const paths: string[] = [];
      const untrackedPaths: string[] = [];
      const trackedPaths: string[] = [];
      for (const c of repo.changes) {
        const key = makeChangeKey(repo.id, c.path);
        if (checked.has(key) && !held.has(key)) {
          paths.push(c.path);
          if (c.untracked) untrackedPaths.push(c.path);
          else trackedPaths.push(c.path);
        }
      }
      if (paths.length > 0) {
        grouped.push({ repo, paths, untrackedPaths, trackedPaths });
      }
    }
    return grouped;
  }, []);

  const reportCommitResults = useCallback(async (
    results: {
      repoPath?: string;
      repoName: string;
      ok: boolean;
      sha?: string;
      branch?: string;
      error?: string;
    }[],
    label: string
  ): Promise<boolean> => {
    const okCount = results.filter((r) => r.ok).length;
    const failed = results.filter((r) => !r.ok);
    const touched = results
      .map((r) => r.repoPath)
      .filter((p): p is string => Boolean(p));

    const refreshTouched = async () => {
      if (touched.length > 0) {
        await refreshReposRef.current(touched);
      } else {
        await refreshWorkspaceRef.current(rootPathRef.current, true);
      }
    };

    if (failed.length > 0) {
      showToast(
        'error',
        `${okCount > 0 ? `Committed ${okCount} repo(s). ` : ''}Failed in ${failed[0].repoName}: ${failed[0].error}`
      );
      if (okCount > 0) {
        await refreshTouched();
      }
      return false;
    }
    showToast(
      'success',
      `${label} across ${okCount} repo(s): ${results
        .map((r) => `${r.repoName}${r.branch ? ` (${r.branch})` : ''}@${r.sha}`)
        .join(', ')}`
    );
    await refreshTouched();
    return true;
  }, [showToast]);

  const handleCommitChecked = useCallback(async (
    message: string,
    newBranchName?: string
  ): Promise<boolean> => {
    const grouped = getCheckedByRepo();
    if (grouped.length === 0) return false;
    if (!(await guardRepoMutation(grouped.map((g) => g.repo.path)))) return false;
    setIsCommitting(true);
    try {
      const results = await window.gitViewer.commitAcrossRepos(
        grouped.map((g) => ({
          repoPath: g.repo.path,
          repoName: g.repo.name,
          paths: g.paths
        })),
        message,
        newBranchName
      );
      return await reportCommitResults(
        results,
        newBranchName ? `Created branch & committed` : 'Committed'
      );
    } catch (err) {
      showToast(
        'error',
        err instanceof Error ? err.message : 'Failed to commit changes'
      );
      return false;
    } finally {
      setIsCommitting(false);
    }
  }, [getCheckedByRepo, guardRepoMutation, reportCommitResults, showToast]);

  const handleStageChecked = useCallback(async () => {
    const grouped = getCheckedByRepo();
    if (!(await guardRepoMutation(grouped.map((g) => g.repo.path)))) return;
    await Promise.all(
      grouped.map((g) => window.gitViewer.stageFiles(g.repo.path, g.paths))
    );
    await refreshReposRef.current(grouped.map((g) => g.repo.path));
  }, [getCheckedByRepo, guardRepoMutation]);

  const switchOpenStagedViewerToWorking = useCallback((
    repoPath: string,
    unstagedPaths?: string[]
  ) => {
    setViewerState((prev) => {
      if (
        !prev ||
        prev.mode !== 'working-diff' ||
        prev.repo.path !== repoPath ||
        (prev.preset !== 'head-staged' && prev.preset !== 'staged-working')
      ) {
        return prev;
      }
      if (unstagedPaths && !unstagedPaths.includes(prev.filePath)) {
        return prev;
      }
      return { ...prev, preset: 'head-working' };
    });
  }, []);

  const handleUnstageChecked = useCallback(async () => {
    const grouped = getCheckedByRepo();
    if (!(await guardRepoMutation(grouped.map((g) => g.repo.path)))) return;
    await Promise.all(
      grouped.map(async (g) => {
        await window.gitViewer.unstageFiles(g.repo.path, g.paths);
        switchOpenStagedViewerToWorking(g.repo.path, g.paths);
      })
    );
    await refreshReposRef.current(grouped.map((g) => g.repo.path));
  }, [getCheckedByRepo, guardRepoMutation, switchOpenStagedViewerToWorking]);

  const handleDiscardChecked = useCallback(async () => {
    const grouped = getCheckedByRepo();
    if (!(await guardRepoMutation(grouped.map((g) => g.repo.path)))) return;
    try {
      await Promise.all(
        grouped.map((g) =>
          window.gitViewer.discardFiles(
            g.repo.path,
            g.trackedPaths,
            g.untrackedPaths
          )
        )
      );
      showToast('success', 'Discarded selected changes.');
      await refreshReposRef.current(grouped.map((g) => g.repo.path));
    } catch (err) {
      showToast(
        'error',
        err instanceof Error ? err.message : 'Failed to discard changes'
      );
    }
  }, [getCheckedByRepo, guardRepoMutation, showToast]);

  const handleCommitStaged = useCallback(async (
    message: string,
    newBranchName?: string
  ): Promise<boolean> => {
    const held = heldKeysRef.current;
    const targets = orderedReposRef.current
      .filter((r) =>
        r.changes.some(
          (c) => c.staged && !held.has(makeChangeKey(r.id, c.path))
        )
      )
      .map((r) => ({ repoPath: r.path, repoName: r.name }));
    if (targets.length === 0) return false;
    if (!(await guardRepoMutation(targets.map((t) => t.repoPath)))) return false;
    setIsCommitting(true);
    try {
      const results = await window.gitViewer.commitStagedAcrossRepos(
        targets,
        message,
        newBranchName
      );
      return await reportCommitResults(
        results,
        newBranchName ? 'Created branch & committed staged' : 'Committed staged changes'
      );
    } catch (err) {
      showToast(
        'error',
        err instanceof Error ? err.message : 'Failed to commit staged changes'
      );
      return false;
    } finally {
      setIsCommitting(false);
    }
  }, [guardRepoMutation, reportCommitResults, showToast]);

  const handleStageAllRepo = useCallback(async (repo: RepoSummary) => {
    if (!(await guardRepoMutation([repo.path]))) return;
    try {
      await window.gitViewer.stageAll(repo.path);
      showToast('success', `Staged all changes in ${repo.name}`);
      await refreshReposRef.current([repo.path]);
    } catch (err) {
      showToast(
        'error',
        err instanceof Error ? err.message : 'Failed to stage all changes'
      );
    }
  }, [guardRepoMutation, showToast]);

  const handleUnstageAllRepo = useCallback(async (repo: RepoSummary) => {
    if (!(await guardRepoMutation([repo.path]))) return;
    try {
      await window.gitViewer.unstageAll(repo.path);
      switchOpenStagedViewerToWorking(repo.path);
      showToast('success', `Unstaged all changes in ${repo.name}`);
      await refreshReposRef.current([repo.path]);
    } catch (err) {
      showToast(
        'error',
        err instanceof Error ? err.message : 'Failed to unstage all changes'
      );
    }
  }, [guardRepoMutation, showToast, switchOpenStagedViewerToWorking]);

  const handleStageManyFiles = useCallback(async (repo: RepoSummary, paths: string[]) => {
    if (paths.length === 0) return;
    if (!(await guardRepoMutation([repo.path]))) return;
    await window.gitViewer.stageFiles(repo.path, paths);
    await refreshReposRef.current([repo.path]);
  }, [guardRepoMutation]);

  const handleUnstageManyFiles = useCallback(async (repo: RepoSummary, paths: string[]) => {
    if (paths.length === 0) return;
    if (!(await guardRepoMutation([repo.path]))) return;
    await window.gitViewer.unstageFiles(repo.path, paths);
    switchOpenStagedViewerToWorking(repo.path, paths);
    await refreshReposRef.current([repo.path]);
  }, [guardRepoMutation, switchOpenStagedViewerToWorking]);

  const handleIgnorePattern = useCallback(async (
    repo: RepoSummary,
    pattern: string,
    target: IgnoreTarget,
    untrackPaths?: string[],
    heldKeyToClear?: string
  ) => {
    if (!(await guardRepoMutation([repo.path]))) return;
    try {
      const res = await window.gitViewer.ignorePattern(
        repo.path,
        pattern,
        target,
        untrackPaths
      );
      if (heldKeyToClear) {
        setHeldKeys((prev) => {
          if (!prev.has(heldKeyToClear)) return prev;
          const next = new Set(prev);
          next.delete(heldKeyToClear);
          return next;
        });
      }
      showToast(
        'success',
        res.alreadyPresent
          ? `${res.pattern} is already in ${res.targetFile}`
          : `Added ${res.pattern} to ${res.targetFile}`
      );
      await refreshReposRef.current([repo.path]);
    } catch (err) {
      showToast(
        'error',
        err instanceof Error ? err.message : 'Failed to update ignore rules'
      );
    }
  }, [guardRepoMutation, showToast]);

  const handleSkipWorktree = useCallback(async (
    repo: RepoSummary,
    paths: string[],
    skip: boolean,
    heldKeyToClear?: string
  ) => {
    if (!(await guardRepoMutation([repo.path]))) return;
    try {
      await window.gitViewer.setSkipWorktree(repo.path, paths, skip);
      if (heldKeyToClear) {
        setHeldKeys((prev) => {
          if (!prev.has(heldKeyToClear)) return prev;
          const next = new Set(prev);
          next.delete(heldKeyToClear);
          return next;
        });
      }
      showToast(
        'success',
        skip
          ? `Marked ${paths.join(', ')} as --skip-worktree (local changes ignored)`
          : `Cleared --skip-worktree for ${paths.length} file(s)`
      );
      await refreshReposRef.current([repo.path]);
    } catch (err) {
      showToast(
        'error',
        err instanceof Error ? err.message : 'Failed to update skip-worktree flag'
      );
    }
  }, [guardRepoMutation, showToast]);

  const handleRestoreSkipWorktreeRepo = useCallback(async (repo: RepoSummary) => {
    if (!(await guardRepoMutation([repo.path]))) return;
    try {
      const files = await window.gitViewer.getSkipWorktreeFiles(repo.path);
      if (files.length === 0) {
        showToast('success', `No --skip-worktree files found in ${repo.name}`);
        return;
      }
      await window.gitViewer.setSkipWorktree(repo.path, files, false);
      showToast(
        'success',
        `Restored ${files.length} --skip-worktree file(s) in ${repo.name}`
      );
      await refreshReposRef.current([repo.path]);
    } catch (err) {
      showToast(
        'error',
        err instanceof Error ? err.message : 'Failed to restore skip-worktree files'
      );
    }
  }, [guardRepoMutation, showToast]);

  const handleRemoteAction = useCallback(async (
    repo: RepoSummary,
    action: 'fetch' | 'pull' | 'push'
  ) => {
    if (action === 'pull' && !(await guardRepoMutation([repo.path]))) return;
    try {
      const res = await window.gitViewer.remoteAction(repo.path, action);
      if (res.ok) {
        showToast('success', `${repo.name}: git ${action} succeeded`);
        await refreshReposRef.current([repo.path]);
      } else {
        showToast('error', `${repo.name} git ${action} failed: ${res.error}`);
      }
    } catch (err) {
      showToast(
        'error',
        err instanceof Error ? err.message : `git ${action} failed`
      );
    }
  }, [guardRepoMutation, showToast]);

  const handlePushCommits = useCallback(async (
    targets: PushTarget[]
  ): Promise<PushResultItem[]> => {
    if (targets.length === 0) return [];
    try {
      const results = await window.gitViewer.pushCommits(targets);
      const succeeded = results.filter((r) => r.ok);
      const failed = results.filter((r) => !r.ok);

      if (failed.length === 0) {
        showToast(
          'success',
          results.length === 1
            ? `${results[0].repoName}: ${results[0].summary}`
            : `Pushed ${succeeded.length}/${results.length} repositories.`
        );
      } else {
        // Errors must be seen and copyable: blocking dialog, not a toast.
        setPushError({
          title:
            failed.length === 1 && results.length === 1
              ? `Push failed: ${failed[0].repoName}`
              : `Push failed for ${failed.length} of ${results.length} repositories`,
          summary:
            succeeded.length > 0
              ? `${succeeded.length} repo(s) pushed successfully; ${failed.length} failed.`
              : undefined,
          items: failed.map((r) => ({
            title: `${r.repoName} (${r.repoPath})`,
            detail: r.error?.trim() || 'Unknown error'
          }))
        });
      }

      // Results (and any blocking error dialog) must not wait for the
      // rescan; refresh only the pushed repos behind the dialog.
      void refreshReposRef.current(targets.map((t) => t.repoPath));
      return results;
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : typeof err === 'string'
            ? err
            : 'Push failed';
      setPushError({
        title: 'Push failed',
        items: [{ title: 'Unexpected error', detail: message }]
      });
      return targets.map((t) => ({
        repoId: t.repoId,
        repoName: t.repoName,
        repoPath: t.repoPath,
        ok: false,
        summary: '',
        error: message
      }));
    }
  }, [showToast]);

  const handleCopyCommitPlan = useCallback((repoScope?: RepoSummary) => {
    const held = heldKeysRef.current;
    const checked = checkedKeysRef.current;
    const scope = repoScope
      ? [repoScope]
      : orderedReposRef.current.filter((r) => r.changes.length > 0);
    if (scope.length === 0) {
      showToast('error', 'No changed files to include in commit plan.');
      return;
    }

    const blocks: string[] = [];
    for (const repo of scope) {
      const includeList: string[] = [];
      const excludeList: string[] = [];
      for (const c of repo.changes) {
        const key = makeChangeKey(repo.id, c.path);
        const isHeld = held.has(key);
        const isChecked = checked.has(key);
        if (isHeld) {
          excludeList.push(`${c.path} (held / do not commit)`);
        } else if (c.staged || isChecked) {
          includeList.push(`${c.path}${c.staged ? ' [staged]' : ''}`);
        } else {
          excludeList.push(`${c.path} (unstaged / leave untouched)`);
        }
      }
      if (includeList.length === 0 && excludeList.length === 0) continue;
      const lines: string[] = [`Repo: ${repo.name} (${repo.path})`];
      lines.push(
        includeList.length > 0
          ? `  COMMIT ONLY:\n${includeList.map((f) => `    - ${f}`).join('\n')}`
          : '  COMMIT ONLY: (none)'
      );
      if (excludeList.length > 0) {
        lines.push(
          `  DO NOT COMMIT / LEAVE UNTOUCHED:\n${excludeList.map((f) => `    - ${f}`).join('\n')}`
        );
      }
      blocks.push(lines.join('\n'));
    }

    if (blocks.length === 0) {
      showToast(
        'error',
        repoScope
          ? `No changed files in ${repoScope.name} to include in commit plan.`
          : 'No changed files to include in commit plan.'
      );
      return;
    }

    const promptText = `Git commit instructions — commit ONLY the approved files listed below and leave all excluded files untouched:\n\n${blocks.join('\n\n')}`;
    void navigator.clipboard.writeText(promptText);
    showToast('success', 'Copied commit / hold prompt to clipboard.');
  }, [showToast]);

  const copyDiffsToClipboard = useCallback(async (
    groups: Array<{
      repo: RepoSummary;
      paths: string[];
      untrackedPaths: string[];
    }>,
    mode: DiffTextMode
  ) => {
    try {
      const sections: Array<{ repo: RepoSummary; text: string }> = [];
      let fileCount = 0;
      for (const group of groups) {
        const text = await window.gitViewer.getDiffText(
          group.repo.path,
          group.paths,
          group.untrackedPaths,
          mode
        );
        const trimmed = text.replace(/\s+$/, '');
        if (trimmed) {
          sections.push({ repo: group.repo, text: trimmed });
          fileCount += group.paths.length + group.untrackedPaths.length;
        }
      }
      if (sections.length === 0) {
        showToast('error', 'No diff to copy for the selected file(s).');
        return;
      }
      const output =
        groups.length > 1
          ? sections
              .map(
                (section) =>
                  `# Repo: ${section.repo.name} (${section.repo.path})\n${section.text}`
              )
              .join('\n\n')
          : sections[0].text;
      await navigator.clipboard.writeText(`${output}\n`);
      showToast(
        'success',
        `Copied diff for ${fileCount} file${fileCount === 1 ? '' : 's'}.`
      );
    } catch (err) {
      showToast(
        'error',
        err instanceof Error ? err.message : 'Failed to copy diff'
      );
    }
  }, [showToast]);

  const handleCopyFileDiff = useCallback(async (
    repo: RepoSummary,
    file: ChangedFile,
    mode: DiffTextMode
  ) => {
    await copyDiffsToClipboard(
      [
        {
          repo,
          paths: file.untracked ? [] : [file.path],
          untrackedPaths: file.untracked ? [file.path] : []
        }
      ],
      mode
    );
  }, [copyDiffsToClipboard]);

  const handleCopyCheckedDiffs = useCallback(async () => {
    const checked = checkedKeysRef.current;
    const held = heldKeysRef.current;
    const groups = new Map<
      string,
      { repo: RepoSummary; paths: string[]; untrackedPaths: string[] }
    >();
    for (const repo of reposRef.current) {
      for (const file of repo.changes) {
        const key = makeChangeKey(repo.id, file.path);
        if (!checked.has(key) || held.has(key)) continue;
        let group = groups.get(repo.id);
        if (!group) {
          group = { repo, paths: [], untrackedPaths: [] };
          groups.set(repo.id, group);
        }
        if (file.untracked) group.untrackedPaths.push(file.path);
        else group.paths.push(file.path);
      }
    }
    if (groups.size === 0) {
      showToast('error', 'No checked files to copy a diff for.');
      return;
    }
    await copyDiffsToClipboard([...groups.values()], 'head');
  }, [copyDiffsToClipboard, showToast]);

  const handleStageFile = useCallback(async (repo: RepoSummary, file: ChangedFile) => {
    if (!(await guardRepoMutation([repo.path]))) return;
    await window.gitViewer.stageFiles(repo.path, [file.path]);
    await refreshReposRef.current([repo.path]);
  }, [guardRepoMutation]);

  const handleUnstageFile = useCallback(async (repo: RepoSummary, file: ChangedFile) => {
    if (!(await guardRepoMutation([repo.path]))) return;
    await window.gitViewer.unstageFiles(repo.path, [file.path]);
    switchOpenStagedViewerToWorking(repo.path, [file.path]);
    await refreshReposRef.current([repo.path]);
  }, [guardRepoMutation, switchOpenStagedViewerToWorking]);

  const handleDiscardFile = useCallback(async (repo: RepoSummary, file: ChangedFile) => {
    if (!(await guardRepoMutation([repo.path]))) return;
    try {
      await window.gitViewer.discardFiles(
        repo.path,
        file.untracked ? [] : [file.path],
        file.untracked ? [file.path] : []
      );
      const vs = viewerStateRef.current;
      if (
        (vs?.mode === 'working-diff' || vs?.mode === 'file-view') &&
        vs.repo.id === repo.id &&
        vs.filePath === file.path
      ) {
        setViewerState(null);
      }
      showToast(
        'success',
        file.untracked
          ? `Deleted untracked file: ${file.path}`
          : `Discarded changes: ${file.path}`
      );
      await refreshReposRef.current([repo.path]);
    } catch (err) {
      showToast(
        'error',
        err instanceof Error ? err.message : 'Failed to discard file changes'
      );
    }
  }, [guardRepoMutation, showToast]);

  const openCustomCompare = useCallback((
    side: 'A' | 'B',
    slot: CompareSlot
  ) => {
    const fallbackSlot: CompareSlot =
      side === 'A'
        ? compareRightRef.current ?? { ...slot, refMode: 'HEAD' }
        : compareLeftRef.current ?? { ...slot, refMode: 'HEAD' };

    const nextLeft = side === 'A' ? slot : fallbackSlot;
    const nextRight = side === 'B' ? slot : fallbackSlot;
    void navigateViewer(
      { mode: 'custom-compare', left: nextLeft, right: nextRight },
      () => {
        setCompareLeft(nextLeft);
        setCompareRight(nextRight);
      }
    );
  }, [navigateViewer]);

  const openCompareSetup = useCallback((seed?: CompareSetupSeed) => {
    const ordered = orderedReposRef.current;
    if (ordered.length === 0) return;
    const vs = viewerStateRef.current;
    const activeRepoId =
      seed?.repoId ??
      (vs?.mode === 'working-diff' || vs?.mode === 'file-view'
        ? vs.repo.id
        : vs?.mode === 'commit-diff'
          ? ordered.find((r) => r.path === vs.repoPath)?.id
          : vs?.mode === 'custom-compare'
            ? ordered.find((r) => r.path === vs.left.repoPath)?.id
            : branchCompareSeedRef.current?.repoId) ??
      ordered[0]?.id;
    setCompareSetupSeed({
      mode: seed?.mode ?? 'branches',
      repoId: activeRepoId,
      filePath: seed?.filePath,
      baseBranch: seed?.baseBranch,
      targetBranch: seed?.targetBranch
    });
    setCompareSetupOpen(true);
  }, []);

  const handleSelectChange = useCallback(
    (
      repo: RepoSummary,
      file: ChangedFile,
      preferredPreset?: 'head-staged' | 'staged-working' | 'head-working'
    ) => {
      void navigateViewer({
        mode: 'working-diff',
        repo,
        filePath: file.path,
        oldPath: file.oldPath,
        preset:
          preferredPreset ??
          (file.staged && !file.unstaged ? 'head-staged' : 'head-working')
      });
    },
    [navigateViewer]
  );

  const handleCompareWorkingA = useCallback(
    (repo: RepoSummary, filePath: string) =>
      openCustomCompare('A', {
        repoPath: repo.path,
        repoName: repo.name,
        filePath,
        refMode: 'working',
        customRef: ''
      }),
    [openCustomCompare]
  );

  const handleCompareWorkingB = useCallback(
    (repo: RepoSummary, filePath: string) =>
      openCustomCompare('B', {
        repoPath: repo.path,
        repoName: repo.name,
        filePath,
        refMode: 'working',
        customRef: ''
      }),
    [openCustomCompare]
  );

  const handleOpenStash = useCallback((repo?: RepoSummary) => {
    const ordered = orderedReposRef.current;
    setStashTargetPath(
      (repo ?? ordered.find((r) => r.changes.length > 0) ?? ordered[0])?.path ??
        null
    );
  }, []);

  const handleOpenTags = useCallback(
    (repo: RepoSummary) => setTagsTarget({ repoPath: repo.path, target: null }),
    []
  );

  const handleAmendLastCommit = useCallback(
    (repo: RepoSummary) => setAmendTargetPath(repo.path),
    []
  );

  const handleOpenResetRepo = useCallback(
    (repo: RepoSummary) => setResetTargetPath(repo.path),
    []
  );

  const handleOpenFileHistory = useCallback(
    (repo: RepoSummary, filePath: string, tab: 'history' | 'blame' = 'history') =>
      setFileHistoryTarget({ repoPath: repo.path, filePath, tab }),
    []
  );

  const handleOpenBranchCompareFromRepo = useCallback(
    (repo: RepoSummary) =>
      openCompareSetup({ mode: 'branches', repoId: repo.id }),
    [openCompareSetup]
  );

  const handleCompareWithBranch = useCallback(
    (repo: RepoSummary, filePath: string) =>
      openCompareSetup({ mode: 'file', repoId: repo.id, filePath }),
    [openCompareSetup]
  );

  const handleSelectFile = useCallback(
    (repo: RepoSummary, filePath: string) =>
      void navigateViewer({ mode: 'file-view', repo, filePath }),
    [navigateViewer]
  );

  const handleCompareVsHead = useCallback(
    (repo: RepoSummary, filePath: string) =>
      void navigateViewer({
        mode: 'working-diff',
        repo,
        filePath,
        preset: 'head-working'
      }),
    [navigateViewer]
  );

  const handleSelectCommit = useCallback((c: CommitInfo) => {
    setSelectedCommit(c);
    setSelectedCommitFile(null);
  }, []);

  const handleSelectCommitFile = useCallback(
    (c: CommitInfo, file: CommitFileChange) => {
      void navigateViewer(
        {
          mode: 'commit-diff',
          repoName: c.repoName,
          repoPath: c.repoPath,
          sha: c.sha,
          parentSha: c.parentShas[0],
          subject: c.subject,
          filePath: file.path,
          oldPath: file.oldPath
        },
        () => setSelectedCommitFile(file.path)
      );
    },
    [navigateViewer]
  );

  const handleAmendCommit = useCallback(
    (c: CommitInfo) => setAmendTargetPath(c.repoPath),
    []
  );

  const handleRevertCommit = useCallback(
    (c: CommitInfo) => void revertCommitFlow(repoActionCtx, c),
    [repoActionCtx]
  );

  const handleResetToCommit = useCallback(
    (c: CommitInfo, mode: 'soft' | 'mixed' | 'hard') =>
      void resetBranchToCommit(repoActionCtx, c, mode),
    [repoActionCtx]
  );

  const handleCreateTagAt = useCallback(
    (c: CommitInfo) =>
      setTagsTarget({
        repoPath: c.repoPath,
        target: {
          sha: c.sha,
          label: `${c.shortSha} ${c.subject.length > 48 ? `${c.subject.slice(0, 47)}…` : c.subject}`
        }
      }),
    []
  );

  const handleCompareRefA = useCallback(
    (repoPath: string, filePath: string, ref: string) => {
      const repo = reposRef.current.find((r) => r.path === repoPath);
      openCustomCompare('A', {
        repoPath,
        repoName: repo?.name ?? repoPath,
        filePath,
        refMode: 'custom',
        customRef: ref
      });
    },
    [openCustomCompare]
  );

  const handleCompareRefB = useCallback(
    (repoPath: string, filePath: string, ref: string) => {
      const repo = reposRef.current.find((r) => r.path === repoPath);
      openCustomCompare('B', {
        repoPath,
        repoName: repo?.name ?? repoPath,
        filePath,
        refMode: 'custom',
        customRef: ref
      });
    },
    [openCustomCompare]
  );

  const handleSelectCompareFile = useCallback(
    (
      repo: RepoSummary,
      targetBranch: string,
      file: CommitFileChange,
      baseBranch?: string
    ) => {
      const left: CompareSlot = {
        repoPath: repo.path,
        repoName: repo.name,
        filePath: file.oldPath ?? file.path,
        refMode: baseBranch ? 'custom' : 'HEAD',
        customRef: baseBranch ?? ''
      };
      const right: CompareSlot = {
        repoPath: repo.path,
        repoName: repo.name,
        filePath: file.path,
        refMode: 'custom',
        customRef: targetBranch
      };
      void navigateViewer({ mode: 'custom-compare', left, right }, () => {
        setSelectedBranchCompareFile(file.path);
        setCompareLeft(left);
        setCompareRight(right);
      });
    },
    [navigateViewer]
  );

  const handleDiffPaneChangeViewerState = useCallback(
    (next: ActiveViewerState) => void navigateViewer(next),
    [navigateViewer]
  );

  const handleDiffPaneUpdateCompareSlots = useCallback(
    (left: CompareSlot, right: CompareSlot) => {
      void navigateViewer({ mode: 'custom-compare', left, right }, () => {
        setCompareLeft(left);
        setCompareRight(right);
      });
    },
    [navigateViewer]
  );

  const handleDiffPaneSaved = useCallback(
    (repoPath: string, filePath: string) => {
      showToast('success', `Saved ${filePath}`);
      void refreshReposRef.current([repoPath]);
    },
    [showToast]
  );

  const handleDiffPaneOpenCompareSetup = useCallback(() => {
    const vs = viewerStateRef.current;
    openCompareSetup(
      vs?.mode === 'custom-compare'
        ? {
            mode: 'file',
            repoId: orderedReposRef.current.find(
              (r) => r.path === vs.left.repoPath
            )?.id,
            filePath: vs.left.filePath
          }
        : { mode: 'branches' }
    );
  }, [openCompareSetup]);

  const selectedChangeKey =
    viewerState?.mode === 'working-diff'
      ? makeChangeKey(viewerState.repo.id, viewerState.filePath)
      : null;

  const selectedFileKey =
    viewerState?.mode === 'file-view'
      ? `${viewerState.repo.id}::${viewerState.filePath}`
      : null;

  return (
    <div className="app-shell">
      {gitError && (
        <div className="git-missing-banner" role="alert">
          <strong>Git is not available.</strong> {gitError} Restart GitSangam
          after installing Git.
        </div>
      )}
      <div className="top-bar">
        <div className="top-bar-left">
          <div className="toolbar-group">
            <span
              title="GitSangam"
              style={{ display: 'inline-flex', alignItems: 'center' }}
            >
              <GitCompare
                size={16}
                style={{ color: 'var(--accent)', flexShrink: 0 }}
              />
            </span>
            <div className="workspace-picker" ref={workspaceMenuRef}>
              <button
                type="button"
                className={`btn workspace-pill-btn ${workspaceMenuOpen ? 'active' : ''}`}
                onClick={() => setWorkspaceMenuOpen((v) => !v)}
                title={
                  rootPath
                    ? `Workspace: ${rootPath} (click to switch or open another folder)`
                    : 'Select or switch workspace folder'
                }
              >
                <FolderOpen
                  size={13}
                  style={{ color: 'var(--accent)', flexShrink: 0 }}
                />
                <span className="workspace-pill-path">
                  {rootPath || 'Open Workspace...'}
                </span>
                <ChevronDown size={13} style={{ flexShrink: 0, opacity: 0.75 }} />
              </button>

              {workspaceMenuOpen && (
                <div className="workspace-dropdown">
                  <button
                    type="button"
                    className="context-menu-item"
                    onClick={() => void handleOpenFolderInCurrent()}
                  >
                    <FolderOpen size={14} /> Open Folder...
                  </button>
                  <button
                    type="button"
                    className="context-menu-item"
                    onClick={() => void handleOpenFolderInNewWindow()}
                  >
                    <ExternalLink size={14} /> Open Folder in New Window...
                  </button>

                  {recentRoots.length > 0 && (
                    <>
                      <div className="context-menu-divider" />
                      <div className="workspace-dropdown-label">
                        Recent Workspaces
                      </div>
                      <div className="workspace-dropdown-recent">
                        {recentRoots.map((recent) => {
                          const isCurrent = pathsEqual(recent, rootPath);
                          return (
                            <div
                              key={recent}
                              className={`workspace-recent-row ${isCurrent ? 'active' : ''}`}
                              onClick={() => {
                                setWorkspaceMenuOpen(false);
                                if (!isCurrent) {
                                  void openRootInCurrentWindow(recent);
                                }
                              }}
                              title={recent}
                            >
                              <span className="workspace-recent-check">
                                {isCurrent && <Check size={12} />}
                              </span>
                              <span className="workspace-recent-path">
                                {recent}
                              </span>
                              <button
                                type="button"
                                className="icon-btn"
                                style={{ width: 22, height: 22 }}
                                title="Open in New Window"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setWorkspaceMenuOpen(false);
                                  handleOpenRepoInNewWindow(recent);
                                }}
                              >
                                <ExternalLink size={12} />
                              </button>
                              <button
                                type="button"
                                className="icon-btn"
                                style={{ width: 22, height: 22 }}
                                title="Remove from recent list"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  removeRecentRoot(recent);
                                }}
                              >
                                <X size={12} />
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="toolbar-divider" />

          <div className="toolbar-group">
            <button
              className="btn"
              onClick={() => void handleFetchAll()}
              disabled={isFetchingAll || isScanning || repos.length === 0}
              title={
                starredOnly
                  ? `Fetch All: run git fetch --all --prune on the ${scopedRepos.length} starred repo(s)`
                  : 'Fetch All: run git fetch --all --prune across all discovered repos'
              }
            >
              <CloudDownload
                size={13}
                className={isFetchingAll ? 'spin' : ''}
              />
              {isFetchingAll ? 'Fetching...' : 'Fetch All'}
            </button>

            <button
              className="btn"
              onClick={() =>
                void confirmDiscardIfDirty().then((ok) => {
                  if (ok) setUpdateModalOpen(true);
                })
              }
              disabled={repos.length === 0}
              title={`Pull Repos: run git fetch --prune and git pull across repositories (${shortcutLabel('T')})`}
            >
              <Download size={13} />
              Pull Repos
            </button>

            <button
              className="btn"
              onClick={() => setPushModalOpen(true)}
              disabled={repos.length === 0}
              title={
                pushableRepoCount > 0
                  ? `Push Repos: ${pushableRepoCount} repo(s) have unpushed commits`
                  : 'Push Repos: no repository has unpushed commits'
              }
            >
              <Upload size={13} />
              Push Repos
              {pushableRepoCount > 0 && (
                <span className="count-pill ahead">↑{pushableRepoCount}</span>
              )}
            </button>

            <button
              className="btn"
              onClick={() =>
                void confirmDiscardIfDirty().then((ok) => {
                  if (ok) setBatchBranchModalOpen(true);
                })
              }
              disabled={repos.length === 0}
              title="Switch branches across multiple repositories"
            >
              <GitBranch size={13} />
              Branches
            </button>

            {baselineTimestamp ? (
              <span className="stat-pill highlight">
                <Flag size={11} />
                Baseline active
                <span
                  title="Clear baseline"
                  onClick={() => void handleClearBaseline()}
                  style={{
                    cursor: 'pointer',
                    marginLeft: 2,
                    display: 'inline-flex',
                    alignItems: 'center'
                  }}
                >
                  <X size={12} />
                </span>
              </span>
            ) : (
              <button
                className="btn"
                onClick={handleSetBaseline}
                disabled={repos.length === 0}
                title="Snapshot current HEAD across all repos to track subsequent commits and changes"
              >
                <Flag size={13} /> Set Baseline
              </button>
            )}
          </div>
        </div>

        <div className="top-bar-right">
          <span className="stat-pill">{repos.length} repos</span>
          <span className="stat-pill">
            {totals.dirtyFiles} changed ({totals.dirtyRepos})
          </span>
          {totals.unpushedCommits > 0 && (
            <span className="stat-pill" style={{ color: 'var(--badge-unpushed)' }}>
              ↑{totals.unpushedCommits} ahead
            </span>
          )}
          {totals.behindCommits > 0 && (
            <span className="stat-pill" style={{ color: 'var(--accent)' }}>
              ↓{totals.behindCommits} behind
            </span>
          )}

          <div className="toolbar-divider" />

          <button
            className={`btn ${autoScanEnabled ? 'btn-primary' : ''}`}
            onClick={() => setAutoScanEnabled((v) => !v)}
            title={
              autoScanEnabled
                ? 'Auto-refresh active (file watcher + 60s fallback scan; click to pause)'
                : 'Auto-refresh paused (click to resume)'
            }
          >
            <Timer size={13} />
            {autoScanEnabled ? 'Auto' : 'Paused'}
          </button>

          <button
            className="btn"
            onClick={() => void refreshWorkspace(rootPath, true, true)}
            disabled={isScanning || !rootPath}
            title="Rescan nested repositories and git status"
          >
            <RefreshCw size={13} className={isScanning ? 'spin' : ''} />
            {isScanning ? 'Scanning...' : 'Refresh'}
          </button>
        </div>
      </div>

      {!rootPath ? (
        <div className="welcome-screen">
          <div className="welcome-card">
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <GitCompare size={24} style={{ color: 'var(--accent)' }} />
                <div>
                  <div style={{ fontSize: '1.308rem', fontWeight: 600 }}>
                    GitSangam
                  </div>
                  <div
                    style={{
                      fontSize: '0.962rem',
                      color: 'var(--text-secondary)'
                    }}
                  >
                    Select a workspace folder to discover and manage all nested Git repositories
                  </div>
                </div>
              </div>
              <button
                className="icon-btn"
                onClick={() => setSettingsOpen(true)}
                title="Settings (Theme & Fonts)"
              >
                <Settings size={16} />
              </button>
            </div>

            <div style={{ display: 'flex', gap: 8 }}>
              <button
                className="btn btn-primary"
                style={{ padding: '8px 14px', fontSize: 13 }}
                onClick={() => void handleOpenFolder()}
              >
                <FolderOpen size={15} /> Browse Folder...
              </button>
            </div>

            <form
              className="welcome-path-form"
              onSubmit={(e) => {
                e.preventDefault();
                void openRootInCurrentWindow(manualPath);
              }}
            >
              <input
                className="welcome-path-input"
                value={manualPath}
                onChange={(e) => setManualPath(e.target.value)}
                placeholder="Or enter / paste folder path (e.g. d:\Venkat\Apps)"
              />
              <button
                type="submit"
                className="btn"
                disabled={!manualPath.trim()}
              >
                Open
              </button>
            </form>

            {(recentRoots.length > 0 || suggestedRoot) && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div
                  style={{
                    fontSize: 11.5,
                    fontWeight: 600,
                    textTransform: 'uppercase',
                    letterSpacing: '0.04em',
                    color: 'var(--text-secondary)'
                  }}
                >
                  {recentRoots.length > 0 ? 'Recent Roots' : 'Suggested Root'}
                </div>
                <div className="recent-list">
                  {(recentRoots.length > 0 ? recentRoots : [suggestedRoot]).map(
                    (p) => (
                      <div
                        key={p}
                        className="recent-item"
                        onClick={() => void openRootInCurrentWindow(p)}
                        title={`Open ${p}`}
                      >
                        <FolderOpen
                          size={15}
                          style={{ color: 'var(--folder-color)', flexShrink: 0 }}
                        />
                        <span
                          style={{
                            flex: 1,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            fontSize: 12.5
                          }}
                        >
                          {p}
                        </span>
                        {recentRoots.length > 0 && (
                          <button
                            className="icon-btn"
                            title="Remove from recent"
                            onClick={(e) => {
                              e.stopPropagation();
                              removeRecentRoot(p);
                            }}
                          >
                            <X size={13} />
                          </button>
                        )}
                      </div>
                    )
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="main-workspace">
        <div className="activity-rail">
          <button
            className={`rail-btn ${sidebarOpen && activeTab === 'files' ? 'active' : ''}`}
            onClick={() => handleRailTabClick('files')}
            title="File Explorer (Browse & Pick Files to Compare)"
          >
            <FolderTree size={18} />
          </button>

          <button
            className={`rail-btn ${sidebarOpen && activeTab === 'changes' ? 'active' : ''}`}
            onClick={() => handleRailTabClick('changes')}
            title="Changes / Commit Window (All Nested Repos)"
          >
            <GitPullRequest size={18} />
            {totals.dirtyFiles > 0 && (
              <span className="rail-badge">
                {totals.dirtyFiles > 99 ? '99+' : totals.dirtyFiles}
              </span>
            )}
          </button>

          <button
            className={`rail-btn ${sidebarOpen && activeTab === 'commits' ? 'active' : ''}`}
            onClick={() => handleRailTabClick('commits')}
            title="Commit Explorer (Browse Current/Other Branches & Cherry-Pick)"
          >
            <GitCommitHorizontal size={18} />
            {totals.unpushedCommits > 0 && (
              <span
                className="rail-badge"
                style={{ background: 'var(--badge-unpushed)', color: '#fff' }}
              >
                {totals.unpushedCommits}
              </span>
            )}
          </button>

          <button
            className={`rail-btn ${sidebarOpen && activeTab === 'branch-compare' ? 'active' : ''}`}
            onClick={() => handleRailTabClick('branch-compare')}
            title="Compare Branches (Current vs Another Branch + Cherry-Pick)"
          >
            <GitBranch size={18} />
          </button>

          <button
            className={`rail-btn ${
              compareSetupOpen || viewerState?.mode === 'custom-compare'
                ? 'active'
                : ''
            }`}
            onClick={() => openCompareSetup()}
            title="Compare Repository, Branches, or Files..."
          >
            <GitCompare size={18} />
          </button>

          <div style={{ flex: 1 }} />

          <button
            className="rail-btn"
            onClick={() => setSidebarOpen((v) => !v)}
            title={sidebarOpen ? 'Collapse Sidebar (Maximize Diff)' : 'Expand Sidebar'}
          >
            {sidebarOpen ? (
              <PanelLeftClose size={18} />
            ) : (
              <PanelLeftOpen size={18} />
            )}
          </button>

          <button
            className="rail-btn"
            onClick={() => setSettingsOpen(true)}
            title="Settings (Theme & Fonts)"
          >
            <Settings size={18} />
          </button>
        </div>

        {sidebarOpen && (
          <>
            <div className="sidebar" style={{ width: effectiveSidebarWidth }}>
          {activeTab === 'changes' && (
            <ChangesSidebar
              repos={sortedRepos}
              starredIds={starredIds}
              starredOnly={starredOnly}
              onToggleStar={handleToggleStar}
              onToggleStarredOnly={handleToggleStarredOnly}
              viewMode={viewMode}
              onChangeViewMode={setViewMode}
              selectedChangeKey={selectedChangeKey}
              selectedChangePreset={
                viewerState?.mode === 'working-diff'
                  ? viewerState.preset
                  : undefined
              }
              checkedKeys={checkedKeys}
              heldKeys={heldKeys}
              onToggleCheck={toggleCheck}
              onToggleRepoCheck={toggleRepoCheck}
              onToggleHold={toggleHold}
              onToggleHoldMany={toggleHoldMany}
              onSelectChange={handleSelectChange}
              onCompareWithA={handleCompareWorkingA}
              onCompareWithB={handleCompareWorkingB}
              onCommitChecked={handleCommitChecked}
              onCommitStaged={handleCommitStaged}
              onDiscardChecked={handleDiscardChecked}
              onStageChecked={handleStageChecked}
              onUnstageChecked={handleUnstageChecked}
              onStageFile={handleStageFile}
              onUnstageFile={handleUnstageFile}
              onStageAllRepo={handleStageAllRepo}
              onUnstageAllRepo={handleUnstageAllRepo}
              onStageManyFiles={handleStageManyFiles}
              onUnstageManyFiles={handleUnstageManyFiles}
              onDiscardFile={handleDiscardFile}
              onIgnorePattern={handleIgnorePattern}
              onSkipWorktree={handleSkipWorktree}
              onRestoreSkipWorktreeRepo={handleRestoreSkipWorktreeRepo}
              onRemoteAction={handleRemoteAction}
              onOpenBranchModal={setBranchTargetRepo}
              onOpenRepoInfo={setInfoTargetRepo}
              onOpenStash={handleOpenStash}
              onOpenTags={handleOpenTags}
              onAmendLastCommit={handleAmendLastCommit}
              onOpenResetRepo={handleOpenResetRepo}
              onOpenFileHistory={handleOpenFileHistory}
              onOpenBranchCompare={handleOpenBranchCompareFromRepo}
              onCopyCommitPlan={handleCopyCommitPlan}
              onCopyDiff={handleCopyFileDiff}
              onCopyCheckedDiffs={handleCopyCheckedDiffs}
              onOpenRepoInNewWindow={handleOpenRepoInNewWindow}
              onReorderRepo={handleReorderRepo}
              isCommitting={isCommitting}
              isScanning={repos.length === 0 && isScanning}
              baselineMap={baselineMap}
            />
          )}

          {activeTab === 'files' && (
            <FileExplorerSidebar
              repos={scopedRepos}
              starredIds={starredIds}
              starredOnly={starredOnly}
              onToggleStar={handleToggleStar}
              onToggleStarredOnly={handleToggleStarredOnly}
              viewMode={viewMode}
              onChangeViewMode={setViewMode}
              selectedFileKey={selectedFileKey}
              onSelectFile={handleSelectFile}
              onCompareVsHead={handleCompareVsHead}
              onCompareWithA={handleCompareWorkingA}
              onCompareWithB={handleCompareWorkingB}
              onOpenRepoInNewWindow={handleOpenRepoInNewWindow}
              onReorderRepo={handleReorderRepo}
              onIgnorePattern={handleIgnorePattern}
              onSkipWorktree={handleSkipWorktree}
              onRemoteAction={handleRemoteAction}
              onRestoreSkipWorktreeRepo={handleRestoreSkipWorktreeRepo}
              onOpenBranchModal={setBranchTargetRepo}
              onOpenRepoInfo={setInfoTargetRepo}
              onOpenStash={handleOpenStash}
              onOpenTags={handleOpenTags}
              onAmendLastCommit={handleAmendLastCommit}
              onOpenResetRepo={handleOpenResetRepo}
              onOpenFileHistory={handleOpenFileHistory}
              onOpenBranchCompare={handleOpenBranchCompareFromRepo}
              onCompareWithBranch={handleCompareWithBranch}
            />
          )}

          {activeTab === 'commits' && (
            <CommitExplorerSidebar
              repos={scopedRepos}
              starredIds={starredIds}
              starredOnly={starredOnly}
              onToggleStarredOnly={handleToggleStarredOnly}
              commits={scopedCommits}
              loadingCommits={loadingCommits}
              viewMode={viewMode}
              onChangeViewMode={setViewMode}
              baselineTimestamp={baselineTimestamp}
              selectedCommit={selectedCommit}
              onSelectCommit={handleSelectCommit}
              selectedCommitFile={selectedCommitFile}
              onSelectCommitFile={handleSelectCommitFile}
              onCherryPickCommits={handleCherryPickCommits}
              onPushCommits={handlePushCommits}
              onGetFileFromRef={handleGetFileFromRef}
              onAmendCommit={handleAmendCommit}
              onRevertCommit={handleRevertCommit}
              onResetToCommit={handleResetToCommit}
              onCreateTagAt={handleCreateTagAt}
              onCompareWithA={handleCompareRefA}
              onCompareWithB={handleCompareRefB}
            />
          )}

          {activeTab === 'branch-compare' && (
            <BranchCompareSidebar
              repos={scopedRepos}
              initialRepoId={branchCompareSeed?.repoId}
              initialBaseBranch={branchCompareSeed?.baseBranch}
              initialTargetBranch={branchCompareSeed?.targetBranch}
              viewMode={viewMode}
              onChangeViewMode={setViewMode}
              selectedCompareFile={selectedBranchCompareFile}
              onSelectCompareFile={handleSelectCompareFile}
              onCherryPickCommits={handleCherryPickCommits}
              onGetFileFromRef={handleGetFileFromRef}
              onGetFilesFromRef={handleGetFilesFromRef}
              onCompareWithA={handleCompareRefA}
              onCompareWithB={handleCompareRefB}
            />
          )}
            </div>

            <div
              className="resizer-x"
              onMouseDown={() => {
                isResizingRef.current = true;
                document.body.style.cursor = 'col-resize';
              }}
            />
          </>
        )}

        {!viewerState ? (
          <div className="editor-area">
            <div className="empty-state">
              <GitCompare size={36} style={{ color: 'var(--accent)', opacity: 0.7 }} />
              <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-primary)' }}>
                Select a file or commit to inspect
              </div>
              <div style={{ maxWidth: 460, lineHeight: 1.5 }}>
                Use <strong>Changes</strong> to review uncommitted edits across all
                nested repositories, <strong>File Explorer</strong> to browse or
                pick files for A/B compare, or <strong>Commit Explorer</strong> to
                audit recent and unpushed commits.
              </div>
              {orderedRepos.length > 0 && (
                <button
                  className="btn"
                  onClick={handleDiffPaneOpenCompareSetup}
                  style={{ marginTop: 4 }}
                >
                  <GitCompare size={13} /> Choose Repo &amp; Branches to Compare...
                </button>
              )}
            </div>
          </div>
        ) : (
          <Suspense
            fallback={
              <div className="editor-area">
                <div className="empty-state">Loading diff viewer...</div>
              </div>
            }
          >
            <DiffPane
              viewerState={viewerState}
              repos={orderedRepos}
              baselineMap={baselineMap}
              resolvedTheme={resolvedTheme}
              editorFont={fontPreferences.editorFont}
              editorFontSize={fontPreferences.editorFontSize}
              onChangeViewerState={handleDiffPaneChangeViewerState}
              onUpdateCompareSlots={handleDiffPaneUpdateCompareSlots}
              controllerRef={editorCtl}
              onDirtyChange={setDirtyInfo}
              onSaved={handleDiffPaneSaved}
              onNotify={showToast}
              onOpenCompareSetup={handleDiffPaneOpenCompareSetup}
            />
          </Suspense>
        )}
        </div>
      )}

      {toast && <div className={`toast ${toast.kind}`}>{toast.message}</div>}

      <Suspense fallback={null}>
        {settingsOpen && (
          <SettingsModal
            themePreference={themePreference}
            onChangeTheme={setThemePreference}
            fontPreferences={fontPreferences}
            onChangeFonts={handleChangeFonts}
            onClose={() => setSettingsOpen(false)}
          />
        )}

        {updateModalOpen && (
          <SyncRepositoriesModal
            repos={scopedRepos}
            onRunSync={handleRunSyncRepositories}
            onClose={() => setUpdateModalOpen(false)}
          />
        )}

        {pushModalOpen && (
          <PushRepositoriesModal
            repos={scopedRepos}
            onRunPush={handlePushCommits}
            onClose={() => setPushModalOpen(false)}
          />
        )}

        {infoTargetRepo && (
          <RepoInfoModal repo={infoTargetRepo} onClose={() => setInfoTargetRepo(null)} />
        )}

        {stashTargetPath && orderedRepos.some((r) => r.path === stashTargetPath) && (
          <StashModal
            repos={orderedRepos}
            initialRepoPath={stashTargetPath}
            ctx={repoActionCtx}
            onClose={() => setStashTargetPath(null)}
          />
        )}

        {fileHistoryTarget && orderedRepos.some((r) => r.path === fileHistoryTarget.repoPath) && (
          <FileHistoryModal
            key={`${fileHistoryTarget.repoPath}:${fileHistoryTarget.filePath}:${fileHistoryTarget.tab}`}
            repo={orderedRepos.find((r) => r.path === fileHistoryTarget.repoPath)!}
            filePath={fileHistoryTarget.filePath}
            initialTab={fileHistoryTarget.tab}
            onOpenDiff={(entry) => {
              const repo = orderedRepos.find((r) => r.path === fileHistoryTarget.repoPath)!;
              void navigateViewer(
                {
                  mode: 'commit-diff',
                  repoName: repo.name,
                  repoPath: repo.path,
                  sha: entry.sha,
                  parentSha: entry.parentSha,
                  subject: entry.subject,
                  filePath: entry.path,
                  oldPath: entry.oldPath
                },
                () => setFileHistoryTarget(null)
              );
            }}
            onClose={() => setFileHistoryTarget(null)}
          />
        )}

        {amendTargetPath && orderedRepos.some((r) => r.path === amendTargetPath) && (
          <AmendModal
            key={amendTargetPath}
            repo={orderedRepos.find((r) => r.path === amendTargetPath)!}
            ctx={repoActionCtx}
            onClose={() => setAmendTargetPath(null)}
          />
        )}

        {resetTargetPath && orderedRepos.some((r) => r.path === resetTargetPath) && (
          <ResetRepoModal
            key={resetTargetPath}
            repo={orderedRepos.find((r) => r.path === resetTargetPath)!}
            ctx={repoActionCtx}
            onClose={() => setResetTargetPath(null)}
          />
        )}

        {tagsTarget && orderedRepos.some((r) => r.path === tagsTarget.repoPath) && (
          <TagsModal
            key={`${tagsTarget.repoPath}:${tagsTarget.target?.sha ?? ''}`}
            repos={orderedRepos}
            initialRepoPath={tagsTarget.repoPath}
            initialTarget={tagsTarget.target}
            ctx={repoActionCtx}
            onClose={() => setTagsTarget(null)}
          />
        )}

        {branchTargetRepo && (
          <RepoBranchModal
            repo={branchTargetRepo}
            onCheckout={handleCheckoutSingleBranch}
            onDeleteBranch={handleDeleteLocalBranch}
            onCompareBranch={(repo, targetBranch) =>
              handleOpenBranchCompare(repo, targetBranch)
            }
            onClose={() => setBranchTargetRepo(null)}
            onNotify={showToast}
            onRefresh={(r) => {
              void refreshRepos([r.path]);
            }}
          />
        )}

        {batchBranchModalOpen && (
          <BatchBranchModal
            repos={orderedRepos}
            onRunSwitchAll={handleBatchCheckoutBranches}
            onClose={() => setBatchBranchModalOpen(false)}
          />
        )}

        {compareSetupOpen && (
          <CompareSetupModal
            open={compareSetupOpen}
            repos={orderedRepos}
            initialSeed={compareSetupSeed}
            hasLastCustomCompare={Boolean(compareLeft && compareRight)}
            onClose={() => setCompareSetupOpen(false)}
            onStartBranchCompare={(repo, baseBranch, targetBranch) =>
              handleOpenBranchCompare(repo, targetBranch, baseBranch)
            }
            onStartFileCompare={(left, right) => {
              void navigateViewer({ mode: 'custom-compare', left, right }, () => {
                setCompareLeft(left);
                setCompareRight(right);
              });
            }}
            onReopenLastCustomCompare={() => {
              if (compareLeft && compareRight) {
                void navigateViewer({
                  mode: 'custom-compare',
                  left: compareLeft,
                  right: compareRight
                });
              }
            }}
          />
        )}

        {pushError && (
          <ErrorDetailsDialog
            title={pushError.title}
            summary={pushError.summary}
            items={pushError.items}
            onClose={() => setPushError(null)}
          />
        )}
      </Suspense>

      <MessageBoxHost />
    </div>
  );
};
