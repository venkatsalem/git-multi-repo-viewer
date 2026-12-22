import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import type { GitViewerApi } from "../../shared/api";
import { initPlatform } from "../utils/platform";
import type {
  AmendInfo,
  AmendRequest,
  BranchCompareResult,
  BranchListResult,
  CommitFileChange,
  CommitInfo,
  CommitResultItem,
  CommitSearchQuery,
  DiffContentResult,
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
  MessageBoxRequest,
  PruneRemoteBranchesResult,
  PushPreviewItem,
  PushResultItem,
  RepoBatchResultItem,
  RepoDetails,
  RepoRefs,
  RepoSummary,
  ResetPreview,
  RevertPreview,
  SaveFileResult,
  StashEntry,
  TagListResult,
  WorkspaceChangedPayload,
  WorkspaceScanResult,
} from "../../shared/types";

export interface ActiveMessageBox {
  req: MessageBoxRequest;
  resolve: (index: number) => void;
}

type MessageBoxListener = (box: ActiveMessageBox | null) => void;

const messageQueue: ActiveMessageBox[] = [];
let messageListener: MessageBoxListener | null = null;

export function subscribeMessageBox(listener: MessageBoxListener): () => void {
  messageListener = listener;
  listener(messageQueue[0] ?? null);
  return () => {
    if (messageListener === listener) {
      messageListener = null;
    }
  };
}

export function resolveActiveMessageBox(index: number): void {
  const current = messageQueue.shift();
  if (current) {
    current.resolve(index);
  }
  messageListener?.(messageQueue[0] ?? null);
}

function enqueueMessageBox(req: MessageBoxRequest): Promise<number> {
  return new Promise((resolve) => {
    messageQueue.push({ req, resolve });
    if (messageQueue.length === 1) {
      messageListener?.(messageQueue[0]);
    }
  });
}

function subscribeEvent<T>(eventName: string, handler: (payload: T) => void): () => void {
  let cancelled = false;
  let unlisten: (() => void) | undefined;

  listen<T>(eventName, (ev) => {
    if (!cancelled) {
      handler(ev.payload);
    }
  }).then((fn) => {
    if (cancelled) {
      fn();
    } else {
      unlisten = fn;
    }
  });

  return () => {
    cancelled = true;
    unlisten?.();
  };
}

export async function createTauriGitApi(): Promise<GitViewerApi> {
  let platform = "win32";
  try {
    platform = await invoke<string>("get_platform");
  } catch {
    const nav = typeof navigator !== "undefined" ? navigator.platform.toLowerCase() : "";
    platform = nav.includes("mac") ? "darwin" : nav.includes("win") ? "win32" : "linux";
  }
  initPlatform(platform);

  let latestSaveHandler: (() => Promise<boolean>) | null = null;
  let isDirtyFlag = false;
  let dirtyLabel: string | undefined;

  const ZOOM_STORAGE_KEY = "gitsangam.zoom.v1";
  const isMac = platform === "darwin";
  let zoomFactor = 1.0;

  const clampZoom = (value: number) =>
    Math.min(2.5, Math.max(0.5, Math.round(value * 10) / 10));

  const applyZoom = (next: number) => {
    zoomFactor = clampZoom(next);
    try {
      localStorage.setItem(ZOOM_STORAGE_KEY, String(zoomFactor));
    } catch {
      // ignore storage errors
    }
    void invoke("set_zoom", { factor: zoomFactor }).catch(() => {});
  };

  try {
    const saved = Number(localStorage.getItem(ZOOM_STORAGE_KEY));
    if (Number.isFinite(saved) && saved >= 0.5 && saved <= 2.5 && saved !== 1.0) {
      zoomFactor = clampZoom(saved);
      void invoke("set_zoom", { factor: zoomFactor }).catch(() => {});
    }
  } catch {
    // ignore storage errors
  }

  window.addEventListener("keydown", (e) => {
    if (e.altKey) return;
    const modPressed = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
    if (!modPressed) return;

    if (e.key === "=" || e.key === "+" || e.code === "NumpadAdd") {
      e.preventDefault();
      applyZoom(zoomFactor + 0.1);
    } else if (e.key === "-" || e.key === "_" || e.code === "NumpadSubtract") {
      e.preventDefault();
      applyZoom(zoomFactor - 0.1);
    } else if (e.key === "0" || e.code === "Numpad0") {
      e.preventDefault();
      applyZoom(1.0);
    }
  });

  // Handle native window close interception when editor buffer has unsaved changes
  subscribeEvent<void>("editor-close-requested", async () => {
    if (!isDirtyFlag) {
      await invoke("allow_window_close");
      return;
    }
    const labelSuffix = dirtyLabel ? ` to ${dirtyLabel}` : "";
    const choice = await enqueueMessageBox({
      type: "warning",
      message: `Save changes${labelSuffix}?`,
      detail: "Your changes will be lost if you close without saving.",
      buttons: ["Save", "Don't Save", "Cancel"],
      defaultId: 0,
      cancelId: 2,
    });

    if (choice === 0) {
      const ok = latestSaveHandler ? await latestSaveHandler().catch(() => false) : false;
      if (ok) {
        await invoke("allow_window_close");
      }
    } else if (choice === 1) {
      await invoke("allow_window_close");
    }
  });

  return {
    platform,
    checkGit: () => invoke<GitAvailability>("check_git"),
    pickFolder: async () => {
      const selected = await openDialog({
        directory: true,
        multiple: false,
        title: "Select Workspace Root Folder",
      });
      if (typeof selected === "string" && selected.trim()) {
        return selected;
      }
      return null;
    },
    openRootInNewWindow: (rootPath) => invoke("open_root_in_new_window", { rootPath }),
    getInitialRoot: () =>
      invoke<{ rootPath: string; isExplicit: boolean }>("get_initial_root"),
    scanWorkspace: (rootPath, options) =>
      invoke<WorkspaceScanResult>("scan_workspace", {
        rootPath,
        rediscover: options?.rediscover,
        streamProgress: options?.streamProgress,
      }),
    scanRepos: (rootPath, repoPaths) =>
      invoke<RepoSummary[]>("scan_repos", { rootPath, repoPaths }),
    watchWorkspace: (rootPath) => invoke("watch_workspace", { rootPath }),
    getRepoCommits: (repo, limit, branchRef, skip) =>
      invoke<CommitInfo[]>("get_repo_commits", { repo, limit, branchRef, skip }),
    searchRepoCommits: (repo, branchRef, query: CommitSearchQuery, limit, skip) =>
      invoke<CommitInfo[]>("search_repo_commits", { repo, branchRef, query, limit, skip }),
    getCommitFiles: (repoPath, sha) =>
      invoke<CommitFileChange[]>("get_commit_files", { repoPath, sha }),
    listRepoFiles: (repoPath) => invoke<FileEntry[]>("list_repo_files", { repoPath }),
    getRepoRefs: (repoPath) => invoke<RepoRefs>("get_repo_refs", { repoPath }),
    getDiff: (left, right) => invoke<DiffContentResult>("get_diff", { left, right }),
    getDiffText: (repoPath, paths, untrackedPaths, mode) =>
      invoke<string>("get_diff_text", { repoPath, paths, untrackedPaths, mode }),
    readFile: (repoPath, filePath) =>
      invoke<FileContentResult>("read_file", { repoPath, filePath }),
    stageFiles: (repoPath, paths) => invoke("stage_files", { repoPath, paths }),
    unstageFiles: (repoPath, paths) => invoke("unstage_files", { repoPath, paths }),
    discardFiles: (repoPath, paths, untrackedPaths) =>
      invoke("discard_files", { repoPath, paths, untrackedPaths }),
    commitAcrossRepos: (targets, message, newBranchName) =>
      invoke<CommitResultItem[]>("commit_across_repos", {
        targets,
        message,
        newBranchName,
      }),
    commitStagedAcrossRepos: (targets, message, newBranchName) =>
      invoke<CommitResultItem[]>("commit_staged_across_repos", {
        targets,
        message,
        newBranchName,
      }),
    stageAll: (repoPath) => invoke("stage_all", { repoPath }),
    unstageAll: (repoPath) => invoke("unstage_all", { repoPath }),
    ignorePattern: (repoPath, pattern, target, untrackPaths) =>
      invoke<IgnoreFileResult>("ignore_pattern", {
        repoPath,
        pattern,
        target,
        untrackPaths,
      }),
    setSkipWorktree: (repoPath, paths, skip) =>
      invoke("set_skip_worktree", { repoPath, paths, skip }),
    getSkipWorktreeFiles: (repoPath) =>
      invoke<string[]>("get_skip_worktree_files", { repoPath }),
    remoteAction: (repoPath, action) =>
      invoke<GitRemoteActionResult>("remote_action", { repoPath, action }),
    pushCommits: (targets) => invoke<PushResultItem[]>("push_commits", { targets }),
    getPushPreview: (targets) =>
      invoke<PushPreviewItem[]>("get_push_preview", { targets }),
    fetchAllRepos: (repos) => invoke<RepoBatchResultItem[]>("fetch_all_repos", { repos }),
    syncRepositories: (repos, options) =>
      invoke<RepoBatchResultItem[]>("sync_repositories", { repos, options }),
    getRepoBranches: (repoPath, includeRemote) =>
      invoke<BranchListResult>("get_repo_branches", { repoPath, includeRemote }),
    pruneRemoteBranches: (repoPath, remote) =>
      invoke<PruneRemoteBranchesResult>("prune_remote_branches", { repoPath, remote }),
    getRepoDetails: (repoPath) => invoke<RepoDetails>("get_repo_details", { repoPath }),
    checkoutBranch: (repoPath, targetBranch, options) =>
      invoke<{ branch: string; summary: string }>("checkout_branch", {
        repoPath,
        targetBranch,
        options,
      }),
    checkoutBranchAcrossRepos: (repos, targetBranch, createIfMissing) =>
      invoke<RepoBatchResultItem[]>("checkout_branch_across_repos", {
        repos,
        targetBranch,
        createIfMissing,
      }),
    deleteLocalBranch: (repoPath, branchName, force) =>
      invoke("delete_local_branch", { repoPath, branchName, force }),
    cherryPickCommits: (repoPath, shas, noCommit) =>
      invoke<{ ok: boolean; summary: string; error?: string }>("cherry_pick_commits", {
        repoPath,
        shas,
        noCommit,
      }),
    checkoutFileFromRef: (repoPath, ref, filePath) =>
      invoke("checkout_file_from_ref", { repoPath, gitRef: ref, filePath }),
    checkoutFilesFromRef: (repoPath, ref, filePaths) =>
      invoke("checkout_files_from_ref", { repoPath, gitRef: ref, filePaths }),
    compareBranches: (repo, targetBranch, mode, baseBranch) =>
      invoke<BranchCompareResult>("compare_branches", {
        repo,
        targetBranch,
        mode,
        baseBranch,
      }),
    fileHistory: (repoPath, filePath, limit) =>
      invoke<FileHistoryEntry[]>("file_history", { repoPath, filePath, limit }),
    fileBlame: (repoPath, filePath, rev) =>
      invoke<FileBlameResult>("file_blame", { repoPath, filePath, rev }),
    amendInfo: (repoPath) => invoke<AmendInfo>("amend_info", { repoPath }),
    amendCommit: (repoPath, req: AmendRequest) =>
      invoke<GitOpResult>("amend_commit", { repoPath, req }),
    resetPreview: (repoPath, sha) =>
      invoke<ResetPreview>("reset_preview", { repoPath, sha }),
    resetBranch: (repoPath, sha, mode) =>
      invoke<GitOpResult>("reset_branch", { repoPath, sha, mode }),
    revertPreview: (repoPath, sha) =>
      invoke<RevertPreview>("revert_preview", { repoPath, sha }),
    revertCommit: (repoPath, sha) =>
      invoke<GitOpResult>("revert_commit", { repoPath, sha }),
    tagList: (repoPath) => invoke<TagListResult>("tag_list", { repoPath }),
    tagListRemote: (repoPath, remote) =>
      invoke<Record<string, string>>("tag_list_remote", { repoPath, remote }),
    tagCreate: (repoPath, req) => invoke<GitOpResult>("tag_create", { repoPath, req }),
    tagDelete: (repoPath, name) => invoke<GitOpResult>("tag_delete", { repoPath, name }),
    tagPush: (repoPath, remote, name) =>
      invoke<GitOpResult>("tag_push", { repoPath, remote, name }),
    tagDeleteRemote: (repoPath, remote, name) =>
      invoke<GitOpResult>("tag_delete_remote", { repoPath, remote, name }),
    stashList: (repoPath) => invoke<StashEntry[]>("stash_list", { repoPath }),
    stashPush: (repoPath, options) =>
      invoke<GitOpResult>("stash_push", { repoPath, options }),
    stashApply: (repoPath, stash) =>
      invoke<GitOpResult>("stash_apply", { repoPath, stash }),
    stashPop: (repoPath, stash) => invoke<GitOpResult>("stash_pop", { repoPath, stash }),
    stashDrop: (repoPath, stash) =>
      invoke<GitOpResult>("stash_drop", { repoPath, stash }),
    stashShow: (repoPath, stash) => invoke<string>("stash_show", { repoPath, stash }),
    onWorkspaceChanged: (callback) =>
      subscribeEvent<WorkspaceChangedPayload>("workspace-changed", callback),
    onScanProgress: (callback) =>
      subscribeEvent<{
        rootPath: string;
        repos: RepoSummary[];
        totalCount: number;
      }>("workspace-scan-progress", callback),
    setThemeSource: (source) => invoke("set_theme_source", { source }),
    showInExplorer: (targetPath, isFile) =>
      invoke("show_in_explorer", { targetPath, isFile }),
    openTerminal: (targetPath) => invoke("open_terminal", { targetPath }),
    saveFile: (req) => invoke<SaveFileResult>("save_file", { req }),
    statFile: (repoPath, filePath) =>
      invoke<FileStatResult>("stat_file", { repoPath, filePath }),
    openFileExternal: (repoPath, filePath) =>
      invoke<{ ok: boolean; error?: string; revealed?: boolean }>("open_file_external", {
        repoPath,
        filePath,
      }),
    showMessage: (req) => enqueueMessageBox(req),
    setEditorDirty: ({ dirty, label }) => {
      isDirtyFlag = dirty;
      dirtyLabel = label;
      void invoke("set_editor_dirty", { dirty, label }).catch(() => {});
    },
    onFileChanged: (callback) =>
      subscribeEvent<FileChangedBroadcast>("file-changed", callback),
    onSaveRequest: (handler) => {
      latestSaveHandler = handler;
      return () => {
        if (latestSaveHandler === handler) {
          latestSaveHandler = null;
        }
      };
    },
  };
}
