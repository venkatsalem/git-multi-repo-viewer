export type FileStatusCode = 'M' | 'A' | 'D' | 'R' | 'C' | 'U' | '?';

export interface ChangedFile {
  repoId: string;
  path: string;
  oldPath?: string;
  status: FileStatusCode;
  indexStatus: string;
  worktreeStatus: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
}

export interface RepoSummary {
  id: string;
  name: string;
  path: string;
  relativePath: string;
  branch: string;
  headSha: string;
  upstream?: string;
  ahead: number;
  behind: number;
  changes: ChangedFile[];
  error?: string;
}

export interface WorkspaceScanResult {
  rootPath: string;
  repos: RepoSummary[];
  scannedAt: number;
}

export interface CommitInfo {
  repoId: string;
  repoName: string;
  repoPath: string;
  sha: string;
  shortSha: string;
  parentShas: string[];
  author: string;
  email: string;
  dateIso: string;
  timestamp: number;
  subject: string;
  body: string;
  refs: string[];
  unpushed: boolean;
}

export interface CommitFileChange {
  path: string;
  oldPath?: string;
  status: FileStatusCode;
  additions: number | null;
  deletions: number | null;
  /** True when the file matches the current/base branch content despite having edits on target. */
  matchesBase?: boolean;
}

export interface FileEntry {
  path: string;
  name: string;
}

export type CompareSource =
  | { kind: 'working'; repoPath: string; filePath: string }
  | { kind: 'staged'; repoPath: string; filePath: string }
  | { kind: 'rev'; repoPath: string; filePath: string; ref: string }
  | { kind: 'empty'; label?: string };

export interface DiffContentResult {
  leftContent: string;
  rightContent: string;
  leftLabel: string;
  rightLabel: string;
  language: string;
  isBinary: boolean;
  error?: string;
}

export interface FileContentResult {
  content: string;
  language: string;
  isBinary: boolean;
  error?: string;
}

export interface CommitActionTarget {
  repoPath: string;
  repoName: string;
  paths: string[];
}

export interface CommitResultItem {
  repoPath: string;
  repoName: string;
  ok: boolean;
  sha?: string;
  branch?: string;
  error?: string;
}

export type IgnoreTarget = 'gitignore' | 'exclude';

export interface IgnoreFileResult {
  alreadyPresent: boolean;
  pattern: string;
  targetFile: string;
}

export interface GitRemoteActionResult {
  ok: boolean;
  output: string;
  error?: string;
}

export interface PushTarget {
  repoId: string;
  repoName: string;
  repoPath: string;
  /** Optional commit SHA to push up to. Omit (or pass HEAD) for a standard branch push. */
  commitSha?: string;
}

export interface PushResultItem {
  repoId: string;
  repoName: string;
  repoPath: string;
  ok: boolean;
  summary: string;
  error?: string;
}

export type SyncStrategy = 'merge' | 'rebase' | 'ff-only';

export interface SyncRepoOptions {
  strategy: SyncStrategy;
  autoStash: boolean;
}

export interface RepoBatchTarget {
  id: string;
  name: string;
  path: string;
}

export interface RepoBatchResultItem {
  repoId: string;
  repoName: string;
  repoPath: string;
  status: 'updated' | 'up-to-date' | 'skipped' | 'error';
  summary: string;
  error?: string;
}

export type BranchSyncStatus =
  | 'local-only'
  | 'synced'
  | 'ahead-behind'
  | 'gone';

export interface BranchEntry {
  name: string;
  relativeDate: string;
  upstream?: string;
  syncStatus: BranchSyncStatus;
  trackLabel?: string;
}

export interface BranchListResult {
  current: string;
  local: BranchEntry[];
  remote: BranchEntry[];
}

export interface BranchCompareResult {
  currentBranch: string;
  targetBranch: string;
  commitsOnTarget: CommitInfo[];
  changedFiles: CommitFileChange[];
}

export interface GitAvailability {
  ok: boolean;
  version?: string;
  error?: string;
}

export interface RepoRefs {
  branches: string[];
  tags: string[];
}
