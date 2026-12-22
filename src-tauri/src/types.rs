use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangedFile {
    pub repo_id: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    pub status: String,
    pub index_status: String,
    pub worktree_status: String,
    pub staged: bool,
    pub unstaged: bool,
    pub untracked: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoSummary {
    pub id: String,
    pub name: String,
    pub path: String,
    pub relative_path: String,
    pub branch: String,
    pub head_sha: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upstream: Option<String>,
    pub ahead: u64,
    pub behind: u64,
    pub changes: Vec<ChangedFile>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceScanResult {
    pub root_path: String,
    pub repos: Vec<RepoSummary>,
    pub scanned_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanProgressPayload {
    pub root_path: String,
    pub repos: Vec<RepoSummary>,
    pub total_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceChangedPayload {
    pub root_path: String,
    pub repo_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoRefArg {
    pub id: String,
    pub name: String,
    pub path: String,
    #[serde(default)]
    pub branch: String,
    /// Optional ahead count from the last scan; when it is 0 the unpushed
    /// rev-list call can be skipped.
    #[serde(default)]
    pub ahead: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitSearchQuery {
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitInfo {
    pub repo_id: String,
    pub repo_name: String,
    pub repo_path: String,
    pub sha: String,
    pub short_sha: String,
    pub parent_shas: Vec<String>,
    pub author: String,
    pub email: String,
    pub date_iso: String,
    pub timestamp: i64,
    pub subject: String,
    pub body: String,
    pub refs: Vec<String>,
    pub unpushed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitFileChange {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    pub status: String,
    pub additions: Option<i64>,
    pub deletions: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub matches_base: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub path: String,
    pub name: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum CompareSource {
    #[serde(rename_all = "camelCase")]
    Working {
        repo_path: String,
        file_path: String,
    },
    #[serde(rename_all = "camelCase")]
    Staged {
        repo_path: String,
        file_path: String,
    },
    #[serde(rename_all = "camelCase")]
    Rev {
        repo_path: String,
        file_path: String,
        #[serde(rename = "ref")]
        git_ref: String,
    },
    #[serde(rename_all = "camelCase")]
    Empty {
        label: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DiffTextMode {
    Head,
    Staged,
    Working,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkingFileMeta {
    pub repo_path: String,
    pub file_path: String,
    pub abs_path: String,
    pub encoding: String,
    pub eol: String,
    pub hash: String,
    pub mtime_ms: f64,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffContentResult {
    pub left_content: String,
    pub right_content: String,
    pub left_label: String,
    pub right_label: String,
    pub language: String,
    pub is_binary: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub right_editable: Option<WorkingFileMeta>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub right_read_only_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileContentResult {
    pub content: String,
    pub language: String,
    pub is_binary: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub editable: Option<WorkingFileMeta>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_only_reason: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveFileRequest {
    pub repo_path: String,
    pub file_path: String,
    pub content: String,
    pub encoding: String,
    pub eol: String,
    pub expected_hash: String,
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub allow_encoding_change: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictDisk {
    pub exists: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hash: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum SaveFileResult {
    #[serde(rename_all = "camelCase")]
    Saved { meta: WorkingFileMeta },
    #[serde(rename_all = "camelCase")]
    Conflict { disk: ConflictDisk },
    Unencodable,
    #[serde(rename_all = "camelCase")]
    Error {
        message: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        code: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileStatResult {
    pub exists: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mtime_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChangedBroadcast {
    pub abs_path: String,
    pub hash: String,
    pub mtime_ms: f64,
    pub size: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitActionTarget {
    pub repo_path: String,
    pub repo_name: String,
    pub paths: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StagedCommitTarget {
    pub repo_path: String,
    pub repo_name: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitResultItem {
    pub repo_path: String,
    pub repo_name: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IgnoreFileResult {
    pub already_present: bool,
    pub pattern: String,
    pub target_file: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitRemoteActionResult {
    pub ok: bool,
    pub output: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushTarget {
    pub repo_id: String,
    pub repo_name: String,
    pub repo_path: String,
    pub commit_sha: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushResultItem {
    pub repo_id: String,
    pub repo_name: String,
    pub repo_path: String,
    pub ok: bool,
    pub summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushPreviewCommit {
    pub sha: String,
    pub short_sha: String,
    pub author: String,
    pub date_iso: String,
    pub subject: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushPreviewItem {
    pub repo_id: String,
    pub repo_name: String,
    pub repo_path: String,
    pub branch: String,
    /// Where the push goes, e.g. "origin/main".
    pub upstream: String,
    /// Total commits that would be pushed (may exceed `commits.len()`).
    pub total: u64,
    pub truncated: bool,
    /// Newest first.
    pub commits: Vec<PushPreviewCommit>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncRepoOptions {
    pub strategy: String,
    pub auto_stash: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoBatchTarget {
    pub id: String,
    pub name: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoBatchResultItem {
    pub repo_id: String,
    pub repo_name: String,
    pub repo_path: String,
    pub status: String,
    pub summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchEntry {
    pub name: String,
    pub relative_date: String,
    /// Committer date of the branch tip, in Unix seconds (0 when unknown).
    pub timestamp: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upstream: Option<String>,
    pub sync_status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub track_label: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchListResult {
    pub current: String,
    pub local: Vec<BranchEntry>,
    pub remote: Vec<BranchEntry>,
    /// False when remote-tracking branches were skipped (`include_remote = Some(false)`).
    pub remote_loaded: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PruneRemoteBranchesResult {
    pub pruned: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchCompareResult {
    pub current_branch: String,
    pub target_branch: String,
    pub commits_on_target: Vec<CommitInfo>,
    pub changed_files: Vec<CommitFileChange>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitAvailability {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoRefs {
    pub branches: Vec<String>,
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoConfigEntry {
    pub key: String,
    pub value: String,
    pub scope: String,
    pub origin: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoRemoteInfo {
    pub name: String,
    pub fetch_url: String,
    pub push_url: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoUserConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<RepoConfigEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<RepoConfigEntry>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoHeadSummary {
    pub sha: String,
    pub subject: String,
    pub author: String,
    pub email: String,
    pub date: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoCounts {
    pub local_branches: usize,
    pub remote_branches: usize,
    pub tags: usize,
    pub stashes: usize,
    pub worktrees: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoDetails {
    pub path: String,
    pub top_level: String,
    pub git_dir: String,
    pub common_dir: String,
    pub is_bare: bool,
    pub branch: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upstream: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head: Option<RepoHeadSummary>,
    pub remotes: Vec<RepoRemoteInfo>,
    pub user: RepoUserConfig,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author_ident: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub committer_ident: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ident_error: Option<String>,
    pub counts: RepoCounts,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_fetch_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    pub highlights: Vec<RepoConfigEntry>,
    pub all_config: Vec<RepoConfigEntry>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitOpResult {
    pub ok: bool,
    pub summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conflicts: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub noop: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StashEntry {
    pub index: usize,
    #[serde(rename = "ref")]
    pub stash_ref: String,
    pub sha: String,
    pub message: String,
    pub branch: String,
    pub timestamp: i64,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct StashPushOptions {
    pub message: Option<String>,
    #[serde(default)]
    pub include_untracked: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StashRef {
    pub index: usize,
    pub sha: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagEntry {
    pub name: String,
    pub annotated: bool,
    pub object_sha: String,
    pub commit_sha: String,
    pub timestamp: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tagger: Option<String>,
    pub subject: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagListResult {
    pub tags: Vec<TagEntry>,
    pub remotes: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_remote: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateTagRequest {
    pub name: String,
    pub target: Option<String>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResetPreview {
    pub sha: String,
    pub short_sha: String,
    pub subject: String,
    pub branch: String,
    pub detached: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upstream: Option<String>,
    pub head_sha: String,
    pub commits_dropped: u64,
    pub commits_dropped_pushed: Option<u64>,
    pub commits_added: u64,
    pub dirty_tracked_files: usize,
    pub dirty_tracked_sample: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevertPreview {
    pub sha: String,
    pub short_sha: String,
    pub subject: String,
    pub branch: String,
    pub detached: bool,
    pub is_merge: bool,
    pub file_count: usize,
    pub files: Vec<String>,
    pub dirty_tracked_files: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AmendInfo {
    pub sha: String,
    pub short_sha: String,
    pub subject: String,
    pub message: String,
    pub is_merge: bool,
    pub pushed_to: Vec<String>,
    pub staged_files: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AmendRequest {
    pub message: Option<String>,
    #[serde(default)]
    pub include_staged: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileHistoryEntry {
    pub sha: String,
    pub short_sha: String,
    pub author: String,
    pub email: String,
    pub date_iso: String,
    pub timestamp: i64,
    pub subject: String,
    pub refs: Vec<String>,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_sha: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlameCommit {
    pub author: String,
    pub timestamp: i64,
    pub summary: String,
    pub uncommitted: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlameLine {
    pub sha: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileBlameResult {
    pub commits: HashMap<String, BlameCommit>,
    pub lines: Vec<BlameLine>,
    pub total_lines: usize,
    pub truncated: bool,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CheckoutBranchOptions {
    #[serde(default)]
    pub create_new: bool,
    #[serde(default)]
    pub is_remote: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckoutBranchResult {
    pub branch: String,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CherryPickResult {
    pub ok: bool,
    pub summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InitialRootResult {
    pub root_path: String,
    pub is_explicit: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenExternalResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revealed: Option<bool>,
}
