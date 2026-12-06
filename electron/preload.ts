import { contextBridge, ipcRenderer } from 'electron';
import {
  AmendInfo,
  AmendRequest,
  BranchCompareResult,
  BranchListResult,
  CommitActionTarget,
  CommitFileChange,
  CommitInfo,
  CommitResultItem,
  CompareSource,
  DiffContentResult,
  FileContentResult,
  FileChangedBroadcast,
  CreateTagRequest,
  FileBlameResult,
  FileEntry,
  FileHistoryEntry,
  FileStatResult,
  GitAvailability,
  GitOpResult,
  GitRemoteActionResult,
  IgnoreFileResult,
  IgnoreTarget,
  MessageBoxRequest,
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
  WorkspaceScanResult
} from '../shared/types';

export interface GitViewerApi {
  /** Node's process.platform: 'win32' | 'darwin' | 'linux' | ... */
  platform: NodeJS.Platform;
  checkGit: () => Promise<GitAvailability>;
  pickFolder: () => Promise<string | null>;
  openRootInNewWindow: (rootPath: string) => Promise<void>;
  getInitialRoot: () => Promise<{ rootPath: string; isExplicit: boolean }>;
  scanWorkspace: (rootPath: string) => Promise<WorkspaceScanResult>;
  watchWorkspace: (rootPath: string) => Promise<void>;
  getRepoCommits: (
    repo: Pick<RepoSummary, 'id' | 'name' | 'path'>,
    limit?: number,
    branchRef?: string
  ) => Promise<CommitInfo[]>;
  getCommitFiles: (repoPath: string, sha: string) => Promise<CommitFileChange[]>;
  listRepoFiles: (repoPath: string) => Promise<FileEntry[]>;
  getRepoRefs: (repoPath: string) => Promise<RepoRefs>;
  getDiff: (left: CompareSource, right: CompareSource) => Promise<DiffContentResult>;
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
    action: 'fetch' | 'pull' | 'push'
  ) => Promise<GitRemoteActionResult>;
  pushCommits: (targets: PushTarget[]) => Promise<PushResultItem[]>;
  fetchAllRepos: (repos: RepoBatchTarget[]) => Promise<RepoBatchResultItem[]>;
  syncRepositories: (
    repos: RepoBatchTarget[],
    options: SyncRepoOptions
  ) => Promise<RepoBatchResultItem[]>;
  getRepoBranches: (repoPath: string) => Promise<BranchListResult>;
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
    repo: Pick<RepoSummary, 'id' | 'name' | 'path' | 'branch'>,
    targetBranch: string,
    mode?: 'direct' | 'target-only',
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
  onWorkspaceChanged: (callback: () => void) => () => void;
  onScanProgress: (
    callback: (payload: {
      rootPath: string;
      repos: RepoSummary[];
      totalCount: number;
    }) => void
  ) => () => void;
  setThemeSource: (source: 'system' | 'light' | 'dark') => Promise<void>;
  showInExplorer: (targetPath: string, isFile?: boolean) => Promise<void>;
  openTerminal: (targetPath: string) => Promise<void>;
  saveFile: (req: SaveFileRequest) => Promise<SaveFileResult>;
  statFile: (repoPath: string, filePath: string) => Promise<FileStatResult>;
  openFileExternal: (
    repoPath: string,
    filePath: string
  ) => Promise<{ ok: boolean; error?: string; revealed?: boolean }>;
  /** Native message box, modal to this window. Resolves to the button index. */
  showMessage: (req: MessageBoxRequest) => Promise<number>;
  setEditorDirty: (state: { dirty: boolean; label?: string }) => void;
  onFileChanged: (callback: (payload: FileChangedBroadcast) => void) => () => void;
  /** Main asks the window to save (close/quit prompt). Handler resolves true on success. */
  onSaveRequest: (handler: () => Promise<boolean>) => () => void;
}

const api: GitViewerApi = {
  platform: process.platform,
  checkGit: () => ipcRenderer.invoke('git:checkAvailable'),
  pickFolder: () => ipcRenderer.invoke('workspace:pickFolder'),
  openRootInNewWindow: (rootPath) =>
    ipcRenderer.invoke('workspace:openRootInNewWindow', rootPath),
  getInitialRoot: () => ipcRenderer.invoke('workspace:getInitialRoot'),
  scanWorkspace: (rootPath) => ipcRenderer.invoke('workspace:scan', rootPath),
  watchWorkspace: (rootPath) => ipcRenderer.invoke('workspace:watch', rootPath),
  getRepoCommits: (repo, limit, branchRef) =>
    ipcRenderer.invoke('repo:getCommits', repo, limit, branchRef),
  getCommitFiles: (repoPath, sha) =>
    ipcRenderer.invoke('repo:getCommitFiles', repoPath, sha),
  listRepoFiles: (repoPath) => ipcRenderer.invoke('repo:listFiles', repoPath),
  getRepoRefs: (repoPath) => ipcRenderer.invoke('repo:getRefs', repoPath),
  getDiff: (left, right) => ipcRenderer.invoke('git:getDiff', left, right),
  readFile: (repoPath, filePath) =>
    ipcRenderer.invoke('git:readFile', repoPath, filePath),
  stageFiles: (repoPath, paths) =>
    ipcRenderer.invoke('git:stage', repoPath, paths),
  unstageFiles: (repoPath, paths) =>
    ipcRenderer.invoke('git:unstage', repoPath, paths),
  discardFiles: (repoPath, paths, untrackedPaths) =>
    ipcRenderer.invoke('git:discard', repoPath, paths, untrackedPaths),
  commitAcrossRepos: (targets, message, newBranchName) =>
    ipcRenderer.invoke('git:commitAcrossRepos', targets, message, newBranchName),
  commitStagedAcrossRepos: (targets, message, newBranchName) =>
    ipcRenderer.invoke(
      'git:commitStagedAcrossRepos',
      targets,
      message,
      newBranchName
    ),
  stageAll: (repoPath) => ipcRenderer.invoke('git:stageAll', repoPath),
  unstageAll: (repoPath) => ipcRenderer.invoke('git:unstageAll', repoPath),
  ignorePattern: (repoPath, pattern, target, untrackPaths) =>
    ipcRenderer.invoke('git:ignorePattern', repoPath, pattern, target, untrackPaths),
  setSkipWorktree: (repoPath, paths, skip) =>
    ipcRenderer.invoke('git:setSkipWorktree', repoPath, paths, skip),
  getSkipWorktreeFiles: (repoPath) =>
    ipcRenderer.invoke('git:getSkipWorktreeFiles', repoPath),
  remoteAction: (repoPath, action) =>
    ipcRenderer.invoke('git:remoteAction', repoPath, action),
  pushCommits: (targets) => ipcRenderer.invoke('git:pushCommits', targets),
  fetchAllRepos: (repos) => ipcRenderer.invoke('git:fetchAllRepos', repos),
  syncRepositories: (repos, options) =>
    ipcRenderer.invoke('git:syncRepositories', repos, options),
  getRepoBranches: (repoPath) =>
    ipcRenderer.invoke('git:getRepoBranches', repoPath),
  getRepoDetails: (repoPath) =>
    ipcRenderer.invoke('git:getRepoDetails', repoPath),
  checkoutBranch: (repoPath, targetBranch, options) =>
    ipcRenderer.invoke('git:checkoutBranch', repoPath, targetBranch, options),
  checkoutBranchAcrossRepos: (repos, targetBranch, createIfMissing) =>
    ipcRenderer.invoke(
      'git:checkoutBranchAcrossRepos',
      repos,
      targetBranch,
      createIfMissing
    ),
  deleteLocalBranch: (repoPath, branchName, force) =>
    ipcRenderer.invoke('git:deleteLocalBranch', repoPath, branchName, force),
  cherryPickCommits: (repoPath, shas, noCommit) =>
    ipcRenderer.invoke('git:cherryPickCommits', repoPath, shas, noCommit),
  checkoutFileFromRef: (repoPath, ref, filePath) =>
    ipcRenderer.invoke('git:checkoutFileFromRef', repoPath, ref, filePath),
  checkoutFilesFromRef: (repoPath, ref, filePaths) =>
    ipcRenderer.invoke('git:checkoutFilesFromRef', repoPath, ref, filePaths),
  compareBranches: (repo, targetBranch, mode, baseBranch) =>
    ipcRenderer.invoke(
      'git:compareBranches',
      repo,
      targetBranch,
      mode,
      baseBranch
    ),
  fileHistory: (repoPath, filePath, limit) =>
    ipcRenderer.invoke('git:fileHistory', repoPath, filePath, limit),
  fileBlame: (repoPath, filePath, rev) =>
    ipcRenderer.invoke('git:fileBlame', repoPath, filePath, rev),
  amendInfo: (repoPath) => ipcRenderer.invoke('git:amendInfo', repoPath),
  amendCommit: (repoPath, req) => ipcRenderer.invoke('git:amend', repoPath, req),
  resetPreview: (repoPath, sha) => ipcRenderer.invoke('git:resetPreview', repoPath, sha),
  resetBranch: (repoPath, sha, mode) => ipcRenderer.invoke('git:reset', repoPath, sha, mode),
  revertPreview: (repoPath, sha) => ipcRenderer.invoke('git:revertPreview', repoPath, sha),
  revertCommit: (repoPath, sha) => ipcRenderer.invoke('git:revert', repoPath, sha),
  tagList: (repoPath) => ipcRenderer.invoke('tag:list', repoPath),
  tagListRemote: (repoPath, remote) => ipcRenderer.invoke('tag:remote', repoPath, remote),
  tagCreate: (repoPath, req) => ipcRenderer.invoke('tag:create', repoPath, req),
  tagDelete: (repoPath, name) => ipcRenderer.invoke('tag:delete', repoPath, name),
  tagPush: (repoPath, remote, name) => ipcRenderer.invoke('tag:push', repoPath, remote, name),
  tagDeleteRemote: (repoPath, remote, name) =>
    ipcRenderer.invoke('tag:deleteRemote', repoPath, remote, name),
  stashList: (repoPath) => ipcRenderer.invoke('stash:list', repoPath),
  stashPush: (repoPath, options) => ipcRenderer.invoke('stash:push', repoPath, options),
  stashApply: (repoPath, stash) => ipcRenderer.invoke('stash:apply', repoPath, stash),
  stashPop: (repoPath, stash) => ipcRenderer.invoke('stash:pop', repoPath, stash),
  stashDrop: (repoPath, stash) => ipcRenderer.invoke('stash:drop', repoPath, stash),
  stashShow: (repoPath, stash) => ipcRenderer.invoke('stash:show', repoPath, stash),
  onWorkspaceChanged: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('workspace:changed', handler);
    return () => {
      ipcRenderer.removeListener('workspace:changed', handler);
    };
  },
  onScanProgress: (callback) => {
    const handler = (
      _e: Electron.IpcRendererEvent,
      payload: { rootPath: string; repos: RepoSummary[]; totalCount: number }
    ) => callback(payload);
    ipcRenderer.on('workspace:scan-progress', handler);
    return () => {
      ipcRenderer.removeListener('workspace:scan-progress', handler);
    };
  },
  setThemeSource: (source) => ipcRenderer.invoke('theme:setSource', source),
  showInExplorer: (targetPath, isFile) =>
    ipcRenderer.invoke('shell:showInExplorer', targetPath, isFile),
  openTerminal: (targetPath) =>
    ipcRenderer.invoke('shell:openTerminal', targetPath),
  saveFile: (req) => ipcRenderer.invoke('file:save', req),
  statFile: (repoPath, filePath) => ipcRenderer.invoke('file:stat', repoPath, filePath),
  openFileExternal: (repoPath, filePath) =>
    ipcRenderer.invoke('shell:openFileExternal', repoPath, filePath),
  showMessage: (req) => ipcRenderer.invoke('dialog:showMessage', req),
  setEditorDirty: (state) => ipcRenderer.send('editor:dirtyState', state),
  onFileChanged: (callback) => {
    const handler = (_e: Electron.IpcRendererEvent, payload: FileChangedBroadcast) =>
      callback(payload);
    ipcRenderer.on('file:changed', handler);
    return () => {
      ipcRenderer.removeListener('file:changed', handler);
    };
  },
  onSaveRequest: (saveHandler) => {
    const handler = (_e: Electron.IpcRendererEvent, id: number) => {
      ipcRenderer.send('editor:saveAck', id);
      void Promise.resolve()
        .then(saveHandler)
        .then(
          (ok) => ipcRenderer.send('editor:saveResult', { id, ok: ok === true }),
          () => ipcRenderer.send('editor:saveResult', { id, ok: false })
        );
    };
    ipcRenderer.on('editor:saveRequest', handler);
    return () => {
      ipcRenderer.removeListener('editor:saveRequest', handler);
    };
  }
};

contextBridge.exposeInMainWorld('gitViewer', api);
