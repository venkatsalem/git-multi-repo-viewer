import type {
  AmendInfo,
  AmendRequest,
  BranchCompareResult,
  BranchListResult,
  CommitActionTarget,
  CommitFileChange,
  CommitInfo,
  CommitResultItem,
  CommitSearchQuery,
  CompareSource,
  CreateTagRequest,
  DiffContentResult,
  DiffTextMode,
  FileBlameResult,
  FileChangedBroadcast,
  FileContentResult,
  FileEntry,
  FileHistoryEntry,
  FileStatResult,
  GitAvailability,
  GitOpResult,
  GitRemoteActionResult,
  IgnoreFileResult,
  IgnoreTarget,
  MessageBoxRequest,
  PruneRemoteBranchesResult,
  PushPreviewItem,
  PushResultItem,
  PushTarget,
  RepoBatchResultItem,
  RepoBatchTarget,
  RepoDetails,
  RepoRefs,
  RepoSummary,
  ResetMode,
  ResetPreview,
  RevertPreview,
  SaveFileRequest,
  SaveFileResult,
  StashEntry,
  StashPushOptions,
  StashRef,
  SyncRepoOptions,
  TagListResult,
  WorkspaceChangedPayload,
  WorkspaceScanResult,
} from "./types";

export interface GitViewerApi {
  /** 'win32' | 'darwin' | 'linux' */
  platform: string;
  checkGit: () => Promise<GitAvailability>;
  pickFolder: () => Promise<string | null>;
  openRootInNewWindow: (rootPath: string) => Promise<void>;
  getInitialRoot: () => Promise<{ rootPath: string; isExplicit: boolean }>;
  scanWorkspace: (
    rootPath: string,
    options?: { rediscover?: boolean; streamProgress?: boolean }
  ) => Promise<WorkspaceScanResult>;
  scanRepos: (rootPath: string, repoPaths: string[]) => Promise<RepoSummary[]>;
  watchWorkspace: (rootPath: string) => Promise<void>;
  getRepoCommits: (
    repo: Pick<RepoSummary, "id" | "name" | "path"> & { ahead?: number },
    limit?: number,
    branchRef?: string,
    skip?: number
  ) => Promise<CommitInfo[]>;
  searchRepoCommits: (
    repo: Pick<RepoSummary, "id" | "name" | "path"> & { ahead?: number },
    branchRef: string | undefined,
    query: CommitSearchQuery,
    limit?: number,
    skip?: number
  ) => Promise<CommitInfo[]>;
  getCommitFiles: (repoPath: string, sha: string) => Promise<CommitFileChange[]>;
  listRepoFiles: (repoPath: string) => Promise<FileEntry[]>;
  getRepoRefs: (repoPath: string) => Promise<RepoRefs>;
  getDiff: (left: CompareSource, right: CompareSource) => Promise<DiffContentResult>;
  getDiffText: (
    repoPath: string,
    paths: string[],
    untrackedPaths: string[],
    mode?: DiffTextMode
  ) => Promise<string>;
  readFile: (repoPath: string, filePath: string) => Promise<FileContentResult>;
  stageFiles: (repoPath: string, paths: string[]) => Promise<void>;
  unstageFiles: (repoPath: string, paths: string[]) => Promise<void>;
  discardFiles: (
    repoPath: string,
    paths: string[],
    untrackedPaths: string[]
  ) => Promise<void>;
  commitAcrossRepos: (
    targets: CommitActionTarget[],
    message: string,
    newBranchName?: string
  ) => Promise<CommitResultItem[]>;
  commitStagedAcrossRepos: (
    targets: { repoPath: string; repoName: string }[],
    message: string,
    newBranchName?: string
  ) => Promise<CommitResultItem[]>;
  stageAll: (repoPath: string) => Promise<void>;
  unstageAll: (repoPath: string) => Promise<void>;
  ignorePattern: (
    repoPath: string,
    pattern: string,
    target: IgnoreTarget,
    untrackPaths?: string[]
  ) => Promise<IgnoreFileResult>;
  setSkipWorktree: (
    repoPath: string,
    paths: string[],
    skip: boolean
  ) => Promise<void>;
  getSkipWorktreeFiles: (repoPath: string) => Promise<string[]>;
  remoteAction: (
    repoPath: string,
    action: "fetch" | "pull" | "push"
  ) => Promise<GitRemoteActionResult>;
  pushCommits: (targets: PushTarget[]) => Promise<PushResultItem[]>;
  getPushPreview: (targets: PushTarget[]) => Promise<PushPreviewItem[]>;
  fetchAllRepos: (repos: RepoBatchTarget[]) => Promise<RepoBatchResultItem[]>;
  syncRepositories: (
    repos: RepoBatchTarget[],
    options: SyncRepoOptions
  ) => Promise<RepoBatchResultItem[]>;
  getRepoBranches: (repoPath: string, includeRemote?: boolean) => Promise<BranchListResult>;
  pruneRemoteBranches: (repoPath: string, remote?: string) => Promise<PruneRemoteBranchesResult>;
  getRepoDetails: (repoPath: string) => Promise<RepoDetails>;
  checkoutBranch: (
    repoPath: string,
    targetBranch: string,
    options?: { createNew?: boolean; isRemote?: boolean }
  ) => Promise<{ branch: string; summary: string }>;
  checkoutBranchAcrossRepos: (
    repos: RepoBatchTarget[],
    targetBranch: string,
    createIfMissing: boolean
  ) => Promise<RepoBatchResultItem[]>;
  deleteLocalBranch: (
    repoPath: string,
    branchName: string,
    force?: boolean
  ) => Promise<void>;
  cherryPickCommits: (
    repoPath: string,
    shas: string[],
    noCommit?: boolean
  ) => Promise<{ ok: boolean; summary: string; error?: string }>;
  checkoutFileFromRef: (
    repoPath: string,
    ref: string,
    filePath: string
  ) => Promise<void>;
  checkoutFilesFromRef: (
    repoPath: string,
    ref: string,
    filePaths: string[]
  ) => Promise<void>;
  compareBranches: (
    repo: Pick<RepoSummary, "id" | "name" | "path" | "branch">,
    targetBranch: string,
    mode?: "direct" | "target-only",
    baseBranch?: string
  ) => Promise<BranchCompareResult>;
  fileHistory: (repoPath: string, filePath: string, limit?: number) => Promise<FileHistoryEntry[]>;
  fileBlame: (repoPath: string, filePath: string, rev?: string) => Promise<FileBlameResult>;
  amendInfo: (repoPath: string) => Promise<AmendInfo>;
  amendCommit: (repoPath: string, req: AmendRequest) => Promise<GitOpResult>;
  resetPreview: (repoPath: string, sha: string) => Promise<ResetPreview>;
  resetBranch: (repoPath: string, sha: string, mode: ResetMode) => Promise<GitOpResult>;
  revertPreview: (repoPath: string, sha: string) => Promise<RevertPreview>;
  revertCommit: (repoPath: string, sha: string) => Promise<GitOpResult>;
  tagList: (repoPath: string) => Promise<TagListResult>;
  tagListRemote: (repoPath: string, remote: string) => Promise<Record<string, string>>;
  tagCreate: (repoPath: string, req: CreateTagRequest) => Promise<GitOpResult>;
  tagDelete: (repoPath: string, name: string) => Promise<GitOpResult>;
  tagPush: (repoPath: string, remote: string, name: string) => Promise<GitOpResult>;
  tagDeleteRemote: (repoPath: string, remote: string, name: string) => Promise<GitOpResult>;
  stashList: (repoPath: string) => Promise<StashEntry[]>;
  stashPush: (repoPath: string, options?: StashPushOptions) => Promise<GitOpResult>;
  stashApply: (repoPath: string, stash: StashRef) => Promise<GitOpResult>;
  stashPop: (repoPath: string, stash: StashRef) => Promise<GitOpResult>;
  stashDrop: (repoPath: string, stash: StashRef) => Promise<GitOpResult>;
  stashShow: (repoPath: string, stash: StashRef) => Promise<string>;
  onWorkspaceChanged: (callback: (payload: WorkspaceChangedPayload) => void) => () => void;
  onScanProgress: (
    callback: (payload: {
      rootPath: string;
      repos: RepoSummary[];
      totalCount: number;
    }) => void
  ) => () => void;
  setThemeSource: (source: "system" | "light" | "dark") => Promise<void>;
  showInExplorer: (targetPath: string, isFile?: boolean) => Promise<void>;
  openTerminal: (targetPath: string) => Promise<void>;
  saveFile: (req: SaveFileRequest) => Promise<SaveFileResult>;
  statFile: (repoPath: string, filePath: string) => Promise<FileStatResult>;
  openFileExternal: (
    repoPath: string,
    filePath: string
  ) => Promise<{ ok: boolean; error?: string; revealed?: boolean }>;
  showMessage: (req: MessageBoxRequest) => Promise<number>;
  setEditorDirty: (state: { dirty: boolean; label?: string }) => void;
  onFileChanged: (callback: (payload: FileChangedBroadcast) => void) => () => void;
  onSaveRequest: (handler: () => Promise<boolean>) => () => void;
}
