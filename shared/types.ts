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

export interface WorkspaceChangedPayload {
  rootPath: string;
  repoPaths: string[];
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

/** Which `git diff` range to copy as patch text. */
export type DiffTextMode = 'head' | 'staged' | 'working';

export interface DiffContentResult {
  leftContent: string;
  rightContent: string;
  leftLabel: string;
  rightLabel: string;
  language: string;
  isBinary: boolean;
  error?: string;
  /** Set when the right side is an editable working-tree file. */
  rightEditable?: WorkingFileMeta;
  /** Why a working-tree right side cannot be edited. */
  rightReadOnlyReason?: ReadOnlyReason;
}

export interface FileContentResult {
  content: string;
  language: string;
  isBinary: boolean;
  error?: string;
  editable?: WorkingFileMeta;
  readOnlyReason?: ReadOnlyReason;
}

export type TextEncodingKind = 'utf8' | 'utf8bom' | 'utf16le' | 'utf16be' | 'windows1252';
export type LineEnding = 'LF' | 'CRLF';

/** What the editor needs to save a working-tree file back byte-exactly. */
export interface WorkingFileMeta {
  repoPath: string;
  filePath: string;
  /** Real path on disk (symlinks resolved). */
  absPath: string;
  encoding: TextEncodingKind;
  eol: LineEnding;
  /** sha1 of the bytes the content was decoded from. */
  hash: string;
  mtimeMs: number;
  size: number;
}

export type ReadOnlyReason =
  | 'binary'
  | 'too-large'
  | 'missing'
  | 'mixed-eol'
  | 'symlink-outside'
  | 'not-working-tree';

export interface SaveFileRequest {
  repoPath: string;
  filePath: string;
  content: string;
  encoding: TextEncodingKind;
  eol: LineEnding;
  expectedHash: string;
  force?: boolean;
  allowEncodingChange?: boolean;
}

export type SaveFileResult =
  | { status: 'saved'; meta: WorkingFileMeta }
  | { status: 'conflict'; disk: { exists: boolean; hash?: string } }
  | { status: 'unencodable' }
  | { status: 'error'; message: string; code?: string };

export interface FileStatResult {
  exists: boolean;
  mtimeMs?: number;
  size?: number;
}

export interface FileChangedBroadcast {
  absPath: string;
  hash: string;
  mtimeMs: number;
  size: number;
}

export interface MessageBoxRequest {
  type?: 'warning' | 'question' | 'info';
  message: string;
  detail?: string;
  buttons: string[];
  defaultId?: number;
  cancelId?: number;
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

export interface PushPreviewCommit {
  sha: string;
  shortSha: string;
  author: string;
  dateIso: string;
  subject: string;
}

export interface PushPreviewItem {
  repoId: string;
  repoName: string;
  repoPath: string;
  branch: string;
  /** Where the push goes, e.g. "origin/main". */
  upstream: string;
  /** Total commits that would be pushed (may exceed commits.length). */
  total: number;
  truncated: boolean;
  /** Newest first. */
  commits: PushPreviewCommit[];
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
  /** Committer date of the branch tip, in Unix seconds (0 when unknown). */
  timestamp: number;
  upstream?: string;
  syncStatus: BranchSyncStatus;
  trackLabel?: string;
}

export interface BranchListResult {
  current: string;
  local: BranchEntry[];
  remote: BranchEntry[];
  /** False when remote-tracking branches were skipped (`includeRemote: false`). */
  remoteLoaded: boolean;
}

export interface CommitSearchQuery {
  text: string;
}

export interface PruneRemoteBranchesResult {
  pruned: string[];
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

export interface RepoConfigEntry {
  key: string;
  value: string;
  /** Where the effective value comes from. */
  scope: 'repository' | 'global' | 'system' | 'command' | 'included';
  /** The config file (or "command line") that set it. */
  origin: string;
}

export interface RepoRemoteInfo {
  name: string;
  fetchUrl: string;
  pushUrl: string;
}

export interface RepoDetails {
  path: string;
  topLevel: string;
  gitDir: string;
  commonDir: string;
  isBare: boolean;
  branch: string;
  upstream?: string;
  defaultBranch?: string;
  head?: { sha: string; subject: string; author: string; email: string; date: string };
  remotes: RepoRemoteInfo[];
  /** user.name / user.email as configured, with where each comes from. */
  user: { name?: RepoConfigEntry; email?: RepoConfigEntry };
  /** What a commit made here would be authored as (git var), or the error. */
  authorIdent?: string;
  committerIdent?: string;
  identError?: string;
  counts: { localBranches: number; remoteBranches: number; tags: number; stashes: number; worktrees: number };
  lastFetchMs?: number;
  sizeBytes?: number;
  /** Notable settings first; secrets and URL credentials are redacted. */
  highlights: RepoConfigEntry[];
  allConfig: RepoConfigEntry[];
}

/** Result of a git operation that reports failure as data (never throws for git errors). */
export interface GitOpResult {
  ok: boolean;
  summary: string;
  error?: string;
  /** The operation stopped on merge conflicts (the working tree was changed). */
  conflicts?: boolean;
  /** Nothing was done because there was nothing to do. */
  noop?: boolean;
}

// ---- Stash ---------------------------------------------------------------

export interface StashEntry {
  /** Position in the stash list (stash@{index}); shifts when others are dropped. */
  index: number;
  ref: string;
  sha: string;
  /** Message without the "WIP on <branch>:" prefix. */
  message: string;
  branch: string;
  timestamp: number;
}

export interface StashPushOptions {
  message?: string;
  includeUntracked?: boolean;
}

/** Identifies a stash even if the list changed (e.g. in another window). */
export interface StashRef {
  index: number;
  sha: string;
}

// ---- Tags ----------------------------------------------------------------

export interface TagEntry {
  name: string;
  annotated: boolean;
  /** SHA of the tag object (annotated) or of the commit (lightweight). */
  objectSha: string;
  /** SHA of the commit the tag points at. */
  commitSha: string;
  timestamp: number;
  tagger?: string;
  /** Tag message (annotated) or the commit subject (lightweight). */
  subject: string;
}

export interface TagListResult {
  tags: TagEntry[];
  remotes: string[];
  defaultRemote?: string;
}

export interface CreateTagRequest {
  name: string;
  /** Commit SHA or ref to tag; defaults to HEAD. */
  target?: string;
  /** Non-empty makes the tag annotated. */
  message?: string;
}

// ---- Reset / revert --------------------------------------------------------

export type ResetMode = 'soft' | 'mixed' | 'hard';

export interface ResetPreview {
  sha: string;
  shortSha: string;
  subject: string;
  branch: string;
  detached: boolean;
  upstream?: string;
  headSha: string;
  /** Commits that would no longer be on the branch. */
  commitsDropped: number;
  /** Of those, how many are already on the upstream (null: no upstream to compare). */
  commitsDroppedPushed: number | null;
  /** Commits that would be added to the branch (moving forward). */
  commitsAdded: number;
  /** Tracked files with staged or unstaged changes (a hard reset discards them). */
  dirtyTrackedFiles: number;
  dirtyTrackedSample: string[];
}

export interface RevertPreview {
  sha: string;
  shortSha: string;
  subject: string;
  branch: string;
  detached: boolean;
  isMerge: boolean;
  fileCount: number;
  /** First few files the commit touched. */
  files: string[];
  dirtyTrackedFiles: number;
}

// ---- Amend -----------------------------------------------------------------

export interface AmendInfo {
  sha: string;
  shortSha: string;
  subject: string;
  /** Full commit message. */
  message: string;
  isMerge: boolean;
  /** Remote-tracking branches that already contain HEAD. */
  pushedTo: string[];
  stagedFiles: string[];
}

export interface AmendRequest {
  message?: string;
  includeStaged: boolean;
}

// ---- File history / blame --------------------------------------------------

export interface FileHistoryEntry {
  sha: string;
  shortSha: string;
  author: string;
  email: string;
  dateIso: string;
  timestamp: number;
  subject: string;
  refs: string[];
  /** Path of the file in this commit (differs from the current one across renames). */
  path: string;
  oldPath?: string;
  status: FileStatusCode;
  /** Parent commit, for a diff against the previous version. */
  parentSha?: string;
}

export interface BlameCommit {
  author: string;
  timestamp: number;
  summary: string;
  uncommitted: boolean;
}

export interface FileBlameResult {
  commits: Record<string, BlameCommit>;
  lines: { sha: string; content: string }[];
  totalLines: number;
  truncated: boolean;
}
