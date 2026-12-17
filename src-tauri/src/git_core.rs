use crate::git_runner::{
    assert_safe_ref, detect_language, run_git, run_git_bytes, run_git_for_paths, run_git_full,
    run_git_raw, run_git_with_input, to_posix_path, MAX_PATH_ARGS_CHARS,
};
use crate::shell_ops::{save_last_workspace_root, AppState};
use crate::text_file::{
    decode_text, detect_eol, hash_bytes, mtime_ms, resolve_repo_file, RepoFileErrorKind,
    MAX_EDIT_FILE_BYTES,
};
use crate::types::*;
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use rayon::prelude::*;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, State};

const SKIP_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    ".venv",
    "venv",
    "dist",
    "dist-electron",
    "release",
    "build",
    "target",
    "out",
    ".next",
    ".nuxt",
    ".cache",
    "__pycache__",
    "bin",
    "obj",
    ".idea",
    ".vs",
];

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn discover_git_repos(root_path: &str, max_depth: usize) -> Vec<String> {
    fn walk(dir: &Path, depth: usize, max_depth: usize, repos: &mut Vec<String>) {
        if depth > max_depth {
            return;
        }
        let Ok(read_dir) = fs::read_dir(dir) else {
            return;
        };
        let mut subdirs = Vec::new();
        let mut has_git = false;
        for entry in read_dir.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name == ".git" {
                has_git = true;
            } else if entry.file_type().map(|t| t.is_dir()).unwrap_or(false)
                && !SKIP_DIRS.contains(&name.as_str())
                && !name.starts_with('.')
            {
                subdirs.push(entry.path());
            }
        }
        if has_git {
            repos.push(dir.to_string_lossy().to_string());
        }
        for sub in subdirs {
            walk(&sub, depth + 1, max_depth, repos);
        }
    }

    let mut repos = Vec::new();
    walk(Path::new(root_path), 0, max_depth, &mut repos);
    repos.sort();
    repos
}

fn map_status_code(c: char) -> String {
    match c {
        '?' => "?",
        'A' => "A",
        'D' => "D",
        'R' => "R",
        'C' => "C",
        'U' => "U",
        _ => "M",
    }
    .to_string()
}

fn make_changed_file(
    repo_id: &str,
    path: &str,
    old_path: Option<String>,
    index_ch: char,
    work_ch: char,
    untracked: bool,
) -> ChangedFile {
    // Porcelain v2 uses '.' for an unmodified side; normalize it to the same
    // blank value porcelain v1 used so the rest of the status logic is shared.
    let index_ch = if index_ch == '.' { ' ' } else { index_ch };
    let work_ch = if work_ch == '.' { ' ' } else { work_ch };
    let staged = !untracked && index_ch != ' ';
    let unstaged = !untracked && work_ch != ' ';
    let primary = if untracked {
        '?'
    } else if work_ch != ' ' && index_ch == ' ' {
        work_ch
    } else if index_ch != ' ' {
        index_ch
    } else {
        work_ch
    };
    ChangedFile {
        repo_id: repo_id.to_string(),
        path: to_posix_path(path),
        old_path,
        status: map_status_code(primary),
        index_status: index_ch.to_string(),
        worktree_status: work_ch.to_string(),
        staged,
        unstaged,
        untracked,
    }
}

/// Parses `git status --porcelain=v2 --branch -z`. Porcelain v2 puts the HEAD
/// OID, branch, upstream and ahead/behind counts in the same process output,
/// which lets us avoid a second `git rev-parse HEAD` spawn per repository.
fn parse_porcelain_v2_z(
    repo_id: &str,
    raw: &str,
) -> (String, Option<String>, u64, u64, String, Vec<ChangedFile>) {
    let tokens: Vec<&str> = raw.split('\0').collect();
    let mut branch = "HEAD".to_string();
    let mut upstream = None;
    let mut ahead = 0u64;
    let mut behind = 0u64;
    let mut head_sha = String::new();
    let mut changes = Vec::new();
    let mut i = 0;

    while i < tokens.len() {
        let entry = tokens[i];
        i += 1;
        if entry.is_empty() {
            continue;
        }

        if let Some(rest) = entry.strip_prefix("# branch.oid ") {
            let oid = rest.trim();
            if oid != "(initial)" {
                head_sha = oid.to_string();
            }
        } else if let Some(rest) = entry.strip_prefix("# branch.head ") {
            let head = rest.trim();
            branch = if head == "(detached)" {
                "HEAD (detached)".to_string()
            } else {
                head.to_string()
            };
        } else if let Some(rest) = entry.strip_prefix("# branch.upstream ") {
            let up = rest.trim();
            if !up.is_empty() {
                upstream = Some(up.to_string());
            }
        } else if let Some(rest) = entry.strip_prefix("# branch.ab ") {
            for part in rest.split_whitespace() {
                if let Some(n) = part.strip_prefix('+') {
                    ahead = n.parse().unwrap_or(0);
                } else if let Some(n) = part.strip_prefix('-') {
                    behind = n.parse().unwrap_or(0);
                }
            }
        } else if entry.starts_with("# ") {
            continue;
        } else if let Some(path) = entry.strip_prefix("? ") {
            changes.push(make_changed_file(repo_id, path, None, '?', '?', true));
        } else if entry.starts_with("! ") {
            continue;
        } else if entry.starts_with("1 ") {
            // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
            let parts: Vec<&str> = entry.splitn(9, ' ').collect();
            if parts.len() < 9 {
                continue;
            }
            let xy = parts[1];
            let index_ch = xy.chars().next().unwrap_or(' ');
            let work_ch = xy.chars().nth(1).unwrap_or(' ');
            changes.push(make_changed_file(
                repo_id, parts[8], None, index_ch, work_ch, false,
            ));
        } else if entry.starts_with("2 ") {
            // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>
            let parts: Vec<&str> = entry.splitn(10, ' ').collect();
            if parts.len() < 10 {
                continue;
            }
            let xy = parts[1];
            let index_ch = xy.chars().next().unwrap_or(' ');
            let work_ch = xy.chars().nth(1).unwrap_or(' ');
            let old_path = if i < tokens.len() {
                let orig = tokens[i];
                i += 1;
                if orig.is_empty() {
                    None
                } else {
                    Some(to_posix_path(orig))
                }
            } else {
                None
            };
            changes.push(make_changed_file(
                repo_id, parts[9], old_path, index_ch, work_ch, false,
            ));
        } else if entry.starts_with("u ") {
            // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
            let parts: Vec<&str> = entry.splitn(11, ' ').collect();
            if parts.len() < 11 {
                continue;
            }
            let xy = parts[1];
            let index_ch = xy.chars().next().unwrap_or(' ');
            let work_ch = xy.chars().nth(1).unwrap_or(' ');
            changes.push(make_changed_file(
                repo_id, parts[10], None, index_ch, work_ch, false,
            ));
        }
    }

    changes.sort_by(|a, b| a.path.cmp(&b.path));
    (branch, upstream, ahead, behind, head_sha, changes)
}

fn get_repo_summary(root_path: &str, repo_path: &str) -> RepoSummary {
    let root = Path::new(root_path);
    let repo = Path::new(repo_path);
    let rel = repo
        .strip_prefix(root)
        .map(|p| {
            let s = p.to_string_lossy().to_string();
            if s.is_empty() {
                ".".to_string()
            } else {
                s
            }
        })
        .unwrap_or_else(|_| repo_path.to_string());
    let name = if rel == "." {
        repo.file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| repo_path.to_string())
    } else {
        rel.clone()
    };
    let id = to_posix_path(repo_path);

    match run_git(
        repo_path,
        &[
            "--no-optional-locks",
            "status",
            "--porcelain=v2",
            "--branch",
            "-uall",
            "-z",
        ],
    ) {
        Ok(status_raw) => {
            let (branch, upstream, ahead, behind, head_sha, changes) =
                parse_porcelain_v2_z(&id, &status_raw);
            RepoSummary {
                id,
                name: to_posix_path(&name),
                path: repo_path.to_string(),
                relative_path: to_posix_path(&rel),
                branch,
                head_sha,
                upstream,
                ahead,
                behind,
                changes,
                error: None,
            }
        }
        Err(e) => RepoSummary {
            id,
            name: to_posix_path(&name),
            path: repo_path.to_string(),
            relative_path: to_posix_path(&rel),
            branch: "unknown".to_string(),
            head_sha: String::new(),
            upstream: None,
            ahead: 0,
            behind: 0,
            changes: Vec::new(),
            error: Some(e),
        },
    }
}

fn sort_repos(repos: &mut [RepoSummary]) {
    repos.sort_by(|a, b| {
        let a_active = (!a.changes.is_empty() || a.ahead > 0) as u8;
        let b_active = (!b.changes.is_empty() || b.ahead > 0) as u8;
        b_active.cmp(&a_active).then_with(|| a.name.cmp(&b.name))
    });
}

fn git_pool() -> &'static rayon::ThreadPool {
    static POOL: std::sync::OnceLock<rayon::ThreadPool> = std::sync::OnceLock::new();
    POOL.get_or_init(|| {
        rayon::ThreadPoolBuilder::new()
            .num_threads(8)
            .build()
            .unwrap_or_else(|_| {
                rayon::ThreadPoolBuilder::new()
                    .num_threads(4)
                    .build()
                    .expect("could not create git worker pool")
            })
    })
}

/// Runs blocking git work off Tauri's IPC/event-loop thread so the UI stays
/// responsive and separate commands can execute concurrently.
async fn run_blocking<T, F>(f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| format!("Background task failed: {e}"))
}

fn scan_repo_paths(
    root_path: &str,
    repo_paths: &[String],
    stream_progress: bool,
    app: Option<AppHandle>,
) -> Vec<RepoSummary> {
    if !stream_progress || app.is_none() {
        let mut repos = git_pool().install(|| {
            repo_paths
                .par_iter()
                .map(|rp| get_repo_summary(root_path, rp))
                .collect::<Vec<_>>()
        });
        sort_repos(&mut repos);
        return repos;
    }

    let app = app.unwrap();
    let total = repo_paths.len();
    let completed = std::sync::Mutex::new(Vec::<RepoSummary>::with_capacity(total));
    let last_emit = std::sync::Mutex::new(Instant::now() - Duration::from_millis(200));

    git_pool().install(|| {
        repo_paths.par_iter().for_each(|rp| {
            let summary = get_repo_summary(root_path, rp);
            let mut list = completed.lock().unwrap();
            list.push(summary);
            let should_emit = {
                let mut last = last_emit.lock().unwrap();
                if last.elapsed() >= Duration::from_millis(100) {
                    *last = Instant::now();
                    true
                } else {
                    false
                }
            };
            if should_emit {
                let mut snap = list.clone();
                drop(list);
                sort_repos(&mut snap);
                let _ = app.emit(
                    "workspace-scan-progress",
                    ScanProgressPayload {
                        root_path: root_path.to_string(),
                        repos: snap,
                        total_count: total,
                    },
                );
            }
        });
    });

    let mut repos = completed.into_inner().unwrap();
    sort_repos(&mut repos);
    repos
}

#[tauri::command]
pub async fn scan_workspace(
    app: AppHandle,
    state: State<'_, AppState>,
    root_path: String,
    rediscover: Option<bool>,
    stream_progress: Option<bool>,
) -> Result<WorkspaceScanResult, String> {
    save_last_workspace_root(&app, &root_path);

    // Reuse the repository list unless this is a manual refresh or the root
    // changed. Missing folders are pruned here; newly added repositories show
    // up on the next manual refresh.
    let cached = if rediscover.unwrap_or(false) {
        None
    } else {
        state.discovered_repos.lock().ok().and_then(|guard| {
            guard.as_ref().and_then(|(root, paths)| {
                if root == &root_path {
                    Some(
                        paths
                            .iter()
                            .filter(|p| Path::new(p.as_str()).is_dir())
                            .cloned()
                            .collect::<Vec<_>>(),
                    )
                } else {
                    None
                }
            })
        })
    };

    let app_for_scan = app.clone();
    let root_for_scan = root_path.clone();
    let stream = stream_progress.unwrap_or(false);
    let (repos, repo_paths) = run_blocking(move || {
        let repo_paths = cached.unwrap_or_else(|| discover_git_repos(&root_for_scan, 5));
        let repos = scan_repo_paths(&root_for_scan, &repo_paths, stream, Some(app_for_scan));
        (repos, repo_paths)
    })
    .await?;

    if let Ok(mut cache) = state.discovered_repos.lock() {
        *cache = Some((root_path.clone(), repo_paths));
    }

    if let Ok(mut set) = state.repo_paths.lock() {
        set.clear();
        for r in &repos {
            let canon = fs::canonicalize(&r.path).unwrap_or_else(|_| PathBuf::from(&r.path));
            let s = canon.to_string_lossy().to_string();
            set.insert(if cfg!(any(target_os = "windows", target_os = "macos")) {
                s.to_lowercase()
            } else {
                s
            });
        }
    }

    Ok(WorkspaceScanResult {
        root_path,
        repos,
        scanned_at: now_ms(),
    })
}

#[tauri::command]
pub async fn scan_repos(
    root_path: String,
    repo_paths: Vec<String>,
) -> Result<Vec<RepoSummary>, String> {
    run_blocking(move || {
        let mut repos = git_pool().install(|| {
            repo_paths
                .par_iter()
                .map(|rp| get_repo_summary(&root_path, rp))
                .collect::<Vec<_>>()
        });
        sort_repos(&mut repos);
        repos
    })
    .await
}

#[tauri::command]
pub fn watch_workspace(
    app: AppHandle,
    state: State<AppState>,
    root_path: String,
) -> Result<(), String> {
    if let Ok(mut stop_guard) = state.watcher_stop.lock() {
        if let Some(tx) = stop_guard.take() {
            let _ = tx.send(());
        }
        if !Path::new(&root_path).is_dir() {
            return Ok(());
        }

        let (stop_tx, stop_rx) = mpsc::channel::<()>();
        *stop_guard = Some(stop_tx);

        std::thread::spawn(move || {
            let (ev_tx, ev_rx) = mpsc::channel();
            let Ok(mut watcher) = RecommendedWatcher::new(
                move |res| {
                    let _ = ev_tx.send(res);
                },
                notify::Config::default(),
            ) else {
                return;
            };

            if watcher
                .watch(Path::new(&root_path), RecursiveMode::Recursive)
                .is_err()
            {
                return;
            }

            let mut last_emit = Instant::now() - Duration::from_secs(2);
            loop {
                if stop_rx.try_recv().is_ok() {
                    break;
                }
                match ev_rx.recv_timeout(Duration::from_millis(400)) {
                    Ok(Ok(event)) => {
                        let relevant = event.paths.iter().any(|p| {
                            let s = p.to_string_lossy();
                            !s.contains("node_modules")
                                && !s.contains("index.lock")
                                && !s.contains("\\.git\\objects")
                                && !s.contains("/.git/objects")
                        });
                        if relevant && last_emit.elapsed() >= Duration::from_millis(800) {
                            last_emit = Instant::now();
                            let _ = app.emit("workspace-changed", ());
                        }
                    }
                    Ok(Err(_)) | Err(mpsc::RecvTimeoutError::Timeout) => {}
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }
        });
    }
    Ok(())
}

#[tauri::command]
pub async fn get_repo_commits(
    repo: RepoRefArg,
    limit: Option<usize>,
    branch_ref: Option<String>,
) -> Vec<CommitInfo> {
    run_blocking(move || {
        git_pool().install(|| get_repo_commits_sync(repo, limit, branch_ref))
    })
    .await
    .unwrap_or_default()
}

fn get_repo_commits_sync(
    repo: RepoRefArg,
    limit: Option<usize>,
    branch_ref: Option<String>,
) -> Vec<CommitInfo> {
    let lim = limit.unwrap_or(60).to_string();
    let format = "--format=%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%at%x1f%D%x1f%s%x1f%b%x1e";
    let mut args = vec![
        "log".to_string(),
        "-n".to_string(),
        lim,
        "--date-order".to_string(),
        format.to_string(),
    ];
    if let Some(ref br) = branch_ref {
        let trimmed = br.trim();
        if trimmed == "--all" {
            args.push("--all".to_string());
        } else if !trimmed.is_empty() {
            let Ok(safe) = assert_safe_ref(trimmed, "branch ref") else {
                return Vec::new();
            };
            args.push(safe);
        }
    }
    args.push("--".to_string());
    let arg_refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();

    let Ok(log_out) = run_git(&repo.path, &arg_refs) else {
        return Vec::new();
    };

    let showing_default_branch = branch_ref
        .as_deref()
        .map(|b| b.trim().is_empty())
        .unwrap_or(true);
    let unpushed_set: HashSet<String> =
        if showing_default_branch && repo.ahead == Some(0) {
            HashSet::new()
        } else {
            run_git(&repo.path, &["rev-list", "@{u}..HEAD"])
                .unwrap_or_default()
                .lines()
                .map(|l| l.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        };

    let mut commits = Vec::new();
    for record in log_out.split('\x1e') {
        let trimmed = record.trim();
        if trimmed.is_empty() {
            continue;
        }
        let fields: Vec<&str> = trimmed.split('\x1f').collect();
        if fields.len() < 9 {
            continue;
        }
        let sha = fields[0].trim().to_string();
        let short_sha = fields[1].trim().to_string();
        let parent_shas = fields[2]
            .split_whitespace()
            .map(|s| s.to_string())
            .collect();
        let author = fields[3].to_string();
        let email = fields[4].to_string();
        let date_iso = fields[5].to_string();
        let timestamp = fields[6].trim().parse::<i64>().unwrap_or(0);
        let refs: Vec<String> = fields[7]
            .split(',')
            .map(|r| r.trim().to_string())
            .filter(|r| !r.is_empty())
            .collect();
        let subject = fields[8].to_string();
        let body = if fields.len() > 9 {
            fields[9..].join("\x1f").trim().to_string()
        } else {
            String::new()
        };
        let unpushed = unpushed_set.contains(&sha);

        commits.push(CommitInfo {
            repo_id: repo.id.clone(),
            repo_name: repo.name.clone(),
            repo_path: repo.path.clone(),
            sha,
            short_sha,
            parent_shas,
            author,
            email,
            date_iso,
            timestamp,
            subject,
            body,
            refs,
            unpushed,
        });
    }
    commits
}

fn parse_numstat_map(numstat_raw: &str) -> HashMap<String, (Option<i64>, Option<i64>)> {
    let mut map = HashMap::new();
    let tokens: Vec<&str> = numstat_raw.split('\0').collect();
    let mut ni = 0;
    while ni < tokens.len() {
        let tok = tokens[ni];
        ni += 1;
        if tok.is_empty() {
            continue;
        }
        let parts: Vec<&str> = tok.split('\t').collect();
        if parts.len() < 3 {
            continue;
        }
        let add = if parts[0] == "-" {
            None
        } else {
            parts[0].parse::<i64>().ok()
        };
        let del = if parts[1] == "-" {
            None
        } else {
            parts[1].parse::<i64>().ok()
        };
        let mut file_path = parts[2..].join("\t");
        if file_path.is_empty() && ni + 1 < tokens.len() {
            ni += 1;
            file_path = tokens[ni].to_string();
            ni += 1;
        }
        if !file_path.is_empty() {
            map.insert(to_posix_path(&file_path), (add, del));
        }
    }
    map
}

#[tauri::command]
pub async fn get_commit_files(
    repo_path: String,
    sha: String,
) -> Result<Vec<CommitFileChange>, String> {
    run_blocking(move || get_commit_files_sync(repo_path, sha)).await?
}

fn get_commit_files_sync(
    repo_path: String,
    sha: String,
) -> Result<Vec<CommitFileChange>, String> {
    let clean_sha = assert_safe_ref(&sha, "commit")?;
    let name_status = run_git(
        &repo_path,
        &["diff-tree", "--root", "--no-commit-id", "--name-status", "-r", "-M", "-z", &clean_sha],
    )?;
    let numstat = run_git(
        &repo_path,
        &["diff-tree", "--root", "--no-commit-id", "--numstat", "-r", "-M", "-z", &clean_sha],
    )?;
    let stat_map = parse_numstat_map(&numstat);

    let mut results = Vec::new();
    let tokens: Vec<&str> = name_status.split('\0').collect();
    let mut i = 0;
    while i < tokens.len() {
        let status_tok = tokens[i];
        i += 1;
        if status_tok.is_empty() {
            continue;
        }
        let code = status_tok.chars().next().unwrap_or('M');
        if code == 'R' || code == 'C' {
            let old_p = to_posix_path(tokens.get(i).copied().unwrap_or(""));
            let new_p = to_posix_path(tokens.get(i + 1).copied().unwrap_or(""));
            i += 2;
            let (additions, deletions) = stat_map.get(&new_p).copied().unwrap_or((None, None));
            results.push(CommitFileChange {
                path: new_p,
                old_path: Some(old_p),
                status: map_status_code(code),
                additions,
                deletions,
                matches_base: None,
            });
        } else {
            let file_p = to_posix_path(tokens.get(i).copied().unwrap_or(""));
            i += 1;
            let (additions, deletions) = stat_map.get(&file_p).copied().unwrap_or((None, None));
            results.push(CommitFileChange {
                path: file_p,
                old_path: None,
                status: map_status_code(code),
                additions,
                deletions,
                matches_base: None,
            });
        }
    }

    results.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(results)
}

#[tauri::command]
pub async fn list_repo_files(repo_path: String) -> Result<Vec<FileEntry>, String> {
    run_blocking(move || list_repo_files_sync(repo_path)).await
}

fn list_repo_files_sync(repo_path: String) -> Vec<FileEntry> {
    let Ok(out) = run_git(&repo_path, &["ls-files", "-co", "--exclude-standard", "-z"]) else {
        return Vec::new();
    };
    let mut files: Vec<FileEntry> = out
        .split('\0')
        .filter(|s| !s.is_empty())
        .map(|raw| {
            let normalized = to_posix_path(raw);
            let name = normalized
                .rsplit('/')
                .next()
                .unwrap_or(&normalized)
                .to_string();
            FileEntry {
                path: normalized,
                name,
            }
        })
        .collect();
    files.sort_by(|a, b| a.path.cmp(&b.path));
    files
}

#[tauri::command]
pub async fn get_repo_refs(repo_path: String) -> Result<RepoRefs, String> {
    run_blocking(move || get_repo_refs_sync(repo_path)).await
}

fn get_repo_refs_sync(repo_path: String) -> RepoRefs {
    let branches = run_git(
        &repo_path,
        &[
            "for-each-ref",
            "--sort=-committerdate",
            "--format=%(refname:short)",
            "refs/heads",
            "refs/remotes",
        ],
    )
    .unwrap_or_default()
    .lines()
    .map(|l| l.trim().to_string())
    .filter(|s| !s.is_empty() && !s.ends_with("/HEAD"))
    .collect();

    let tags = run_git(&repo_path, &["tag", "--sort=-creatordate"])
        .unwrap_or_default()
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|s| !s.is_empty())
        .take(50)
        .collect();

    RepoRefs { branches, tags }
}

struct SourceReadResult {
    content: String,
    label: String,
    file_path: String,
    is_binary: bool,
    meta: Option<WorkingFileMeta>,
    read_only_reason: Option<String>,
}

fn read_working_source(repo_path: &str, file_path: &str) -> SourceReadResult {
    let label = format!("Working Tree ({})", file_path);
    let missing = || SourceReadResult {
        content: String::new(),
        label: format!("Working Tree ({} — deleted/missing)", file_path),
        file_path: file_path.to_string(),
        is_binary: false,
        meta: None,
        read_only_reason: Some("missing".to_string()),
    };

    let mut contained_reason: Option<String> = None;
    let abs_path = match resolve_repo_file(repo_path, file_path) {
        Ok(p) => p,
        Err(e) => match e.kind {
            RepoFileErrorKind::Outside => {
                contained_reason = Some("symlink-outside".to_string());
                Path::new(repo_path).join(file_path)
            }
            RepoFileErrorKind::GitDir => {
                contained_reason = Some("not-working-tree".to_string());
                Path::new(repo_path).join(file_path)
            }
            _ => return missing(),
        },
    };

    let Ok(pre) = fs::metadata(&abs_path) else {
        return missing();
    };
    if !pre.is_file() {
        return missing();
    }
    if pre.len() as usize > MAX_EDIT_FILE_BYTES {
        return SourceReadResult {
            content: format!(
                "[File too large to display ({:.2} MB)]",
                pre.len() as f64 / 1024.0 / 1024.0
            ),
            label,
            file_path: file_path.to_string(),
            is_binary: true,
            meta: None,
            read_only_reason: Some("too-large".to_string()),
        };
    }

    let Ok(buf) = fs::read(&abs_path) else {
        return missing();
    };
    if buf.len() > MAX_EDIT_FILE_BYTES {
        return SourceReadResult {
            content: format!(
                "[File too large to display ({:.2} MB)]",
                buf.len() as f64 / 1024.0 / 1024.0
            ),
            label,
            file_path: file_path.to_string(),
            is_binary: true,
            meta: None,
            read_only_reason: Some("too-large".to_string()),
        };
    }

    let decoded = decode_text(&buf);
    if decoded.is_binary {
        return SourceReadResult {
            content: "[Binary file]".to_string(),
            label,
            file_path: file_path.to_string(),
            is_binary: true,
            meta: None,
            read_only_reason: Some("binary".to_string()),
        };
    }

    let (eol, mixed) = detect_eol(&decoded.text);
    let read_only_reason = if mixed {
        Some("mixed-eol".to_string())
    } else {
        contained_reason
    };

    let meta = if read_only_reason.is_some() {
        None
    } else {
        let stat = fs::metadata(&abs_path).unwrap_or(pre);
        Some(WorkingFileMeta {
            repo_path: repo_path.to_string(),
            file_path: file_path.to_string(),
            abs_path: abs_path.to_string_lossy().to_string(),
            encoding: decoded.encoding,
            eol: eol.to_string(),
            hash: hash_bytes(&buf),
            mtime_ms: mtime_ms(&stat),
            size: stat.len(),
        })
    };

    SourceReadResult {
        content: decoded.text,
        label,
        file_path: file_path.to_string(),
        is_binary: false,
        meta,
        read_only_reason,
    }
}

fn read_compare_source(source: &CompareSource) -> SourceReadResult {
    match source {
        CompareSource::Empty { label } => SourceReadResult {
            content: String::new(),
            label: label.clone().unwrap_or_else(|| "(empty)".to_string()),
            file_path: String::new(),
            is_binary: false,
            meta: None,
            read_only_reason: None,
        },
        CompareSource::Working { repo_path, file_path } => read_working_source(repo_path, file_path),
        CompareSource::Staged { repo_path, file_path } => {
            let spec = format!(":{}", file_path);
            match run_git_bytes(repo_path, &["show", &spec]) {
                Ok(buf) => {
                    if buf.len() > MAX_EDIT_FILE_BYTES {
                        return SourceReadResult {
                            content: "[Binary or oversized file]".to_string(),
                            label: format!("Staged ({})", file_path),
                            file_path: file_path.clone(),
                            is_binary: true,
                            meta: None,
                            read_only_reason: None,
                        };
                    }
                    let decoded = decode_text(&buf);
                    if decoded.is_binary {
                        SourceReadResult {
                            content: "[Binary or oversized file]".to_string(),
                            label: format!("Staged ({})", file_path),
                            file_path: file_path.clone(),
                            is_binary: true,
                            meta: None,
                            read_only_reason: None,
                        }
                    } else {
                        SourceReadResult {
                            content: decoded.text,
                            label: format!("Staged ({})", file_path),
                            file_path: file_path.clone(),
                            is_binary: false,
                            meta: None,
                            read_only_reason: None,
                        }
                    }
                }
                Err(_) => SourceReadResult {
                    content: String::new(),
                    label: format!("Staged ({} — not in index)", file_path),
                    file_path: file_path.clone(),
                    is_binary: false,
                    meta: None,
                    read_only_reason: None,
                },
            }
        }
        CompareSource::Rev {
            repo_path,
            file_path,
            git_ref,
        } => {
            let safe_ref = match assert_safe_ref(git_ref, "ref") {
                Ok(r) => r,
                Err(_) => {
                    return SourceReadResult {
                        content: String::new(),
                        label: format!("{} ({} — absent)", git_ref, file_path),
                        file_path: file_path.clone(),
                        is_binary: false,
                        meta: None,
                        read_only_reason: None,
                    };
                }
            };
            let spec = format!("{}:{}", safe_ref, file_path);
            match run_git_bytes(repo_path, &["show", &spec]) {
                Ok(buf) => {
                    if buf.len() > MAX_EDIT_FILE_BYTES {
                        return SourceReadResult {
                            content: "[Binary or oversized file]".to_string(),
                            label: format!("{} ({})", git_ref, file_path),
                            file_path: file_path.clone(),
                            is_binary: true,
                            meta: None,
                            read_only_reason: None,
                        };
                    }
                    let decoded = decode_text(&buf);
                    if decoded.is_binary {
                        SourceReadResult {
                            content: "[Binary or oversized file]".to_string(),
                            label: format!("{} ({})", git_ref, file_path),
                            file_path: file_path.clone(),
                            is_binary: true,
                            meta: None,
                            read_only_reason: None,
                        }
                    } else {
                        SourceReadResult {
                            content: decoded.text,
                            label: format!("{} ({})", git_ref, file_path),
                            file_path: file_path.clone(),
                            is_binary: false,
                            meta: None,
                            read_only_reason: None,
                        }
                    }
                }
                Err(_) => SourceReadResult {
                    content: String::new(),
                    label: format!("{} ({} — absent)", git_ref, file_path),
                    file_path: file_path.clone(),
                    is_binary: false,
                    meta: None,
                    read_only_reason: None,
                },
            }
        }
    }
}

#[tauri::command]
pub async fn get_diff(
    left: CompareSource,
    right: CompareSource,
) -> Result<DiffContentResult, String> {
    run_blocking(move || get_diff_sync(left, right)).await
}

fn get_diff_sync(left: CompareSource, right: CompareSource) -> DiffContentResult {
    let l = read_compare_source(&left);
    let r = read_compare_source(&right);
    let ref_path = if !r.file_path.is_empty() {
        &r.file_path
    } else {
        &l.file_path
    };
    let is_right_working = matches!(right, CompareSource::Working { .. });
    let right_editable = if is_right_working && !l.is_binary {
        r.meta
    } else {
        None
    };
    let right_read_only_reason = if !is_right_working {
        Some("not-working-tree".to_string())
    } else if l.is_binary && r.read_only_reason.is_none() {
        Some("binary".to_string())
    } else {
        r.read_only_reason
    };

    DiffContentResult {
        left_content: l.content,
        right_content: r.content,
        left_label: l.label,
        right_label: r.label,
        language: detect_language(ref_path),
        is_binary: l.is_binary || r.is_binary,
        error: None,
        right_editable,
        right_read_only_reason,
    }
}

/// Returns unified patch text (`git diff`) for the given repo paths.
/// Untracked files are emitted as new-file diffs via `git diff --no-index`.
#[tauri::command]
pub async fn get_diff_text(
    repo_path: String,
    paths: Vec<String>,
    untracked_paths: Vec<String>,
    mode: Option<DiffTextMode>,
) -> Result<String, String> {
    run_blocking(move || get_diff_text_sync(repo_path, paths, untracked_paths, mode)).await?
}

fn get_diff_text_sync(
    repo_path: String,
    paths: Vec<String>,
    untracked_paths: Vec<String>,
    mode: Option<DiffTextMode>,
) -> Result<String, String> {
    let mode = mode.unwrap_or(DiffTextMode::Head);
    let mut out = String::new();

    if !paths.is_empty() {
        let mut base_args: Vec<&str> = vec!["diff", "--no-color", "--no-ext-diff"];
        match mode {
            DiffTextMode::Head => {
                // An unborn branch has no HEAD; staged files are the best baseline.
                if run_git(&repo_path, &["rev-parse", "--verify", "--quiet", "HEAD"]).is_ok() {
                    base_args.push("HEAD");
                } else {
                    base_args.push("--cached");
                }
            }
            DiffTextMode::Staged => base_args.push("--cached"),
            DiffTextMode::Working => {}
        }
        for chunk in crate::git_runner::chunk_paths(&paths) {
            let mut args = base_args.clone();
            args.push("--");
            args.extend_from_slice(&chunk);
            let (stdout, _) = run_git_full(&repo_path, &args)?;
            out.push_str(&stdout);
        }
    }

    if mode != DiffTextMode::Staged {
        for path in &untracked_paths {
            let res = run_git_raw(
                &repo_path,
                &[
                    "diff",
                    "--no-color",
                    "--no-ext-diff",
                    "--no-index",
                    "--",
                    "/dev/null",
                    path,
                ],
                None,
            )?;
            // `--no-index` exits 1 whenever the files differ, so stdout is the
            // signal that a patch was produced.
            if !res.stdout.is_empty() {
                if !out.is_empty() && !out.ends_with('\n') {
                    out.push('\n');
                }
                out.push_str(&String::from_utf8_lossy(&res.stdout));
            } else if !res.success && !res.stderr.trim().is_empty() {
                return Err(res.stderr.trim().to_string());
            }
        }
    }

    Ok(out)
}

#[tauri::command]
pub async fn read_file(
    repo_path: String,
    file_path: String,
) -> Result<FileContentResult, String> {
    run_blocking(move || read_file_sync(repo_path, file_path)).await
}

fn read_file_sync(repo_path: String, file_path: String) -> FileContentResult {
    let res = read_working_source(&repo_path, &file_path);
    FileContentResult {
        content: res.content,
        language: detect_language(&file_path),
        is_binary: res.is_binary,
        error: None,
        editable: res.meta,
        read_only_reason: res.read_only_reason,
    }
}

#[tauri::command]
pub fn stage_files(repo_path: String, paths: Vec<String>) -> Result<(), String> {
    if paths.is_empty() {
        return Ok(());
    }
    run_git_for_paths(&repo_path, &["add", "-A"], &paths)
}

#[tauri::command]
pub fn unstage_files(repo_path: String, paths: Vec<String>) -> Result<(), String> {
    for chunk in crate::git_runner::chunk_paths(&paths) {
        let mut reset_args = vec!["reset", "HEAD", "--"];
        reset_args.extend_from_slice(&chunk);
        if run_git(&repo_path, &reset_args).is_err() {
            let mut rm_args = vec!["rm", "--cached", "-r", "--"];
            rm_args.extend_from_slice(&chunk);
            run_git(&repo_path, &rm_args)?;
        }
    }
    Ok(())
}

#[tauri::command]
pub fn discard_files(
    repo_path: String,
    paths: Vec<String>,
    untracked_paths: Vec<String>,
) -> Result<(), String> {
    for chunk in crate::git_runner::chunk_paths(&paths) {
        let mut co_args = vec!["checkout", "HEAD", "--"];
        co_args.extend_from_slice(&chunk);
        if run_git(&repo_path, &co_args).is_err() {
            let mut restore_args = vec!["restore", "--staged", "--worktree", "--"];
            restore_args.extend_from_slice(&chunk);
            run_git(&repo_path, &restore_args)?;
        }
    }
    if !untracked_paths.is_empty() {
        run_git_for_paths(&repo_path, &["clean", "-fd"], &untracked_paths)?;
    }
    Ok(())
}

fn validate_new_branch_name(repo_path: &str, new_branch_name: Option<&str>) -> Result<Option<String>, String> {
    let clean = new_branch_name.unwrap_or("").trim().to_string();
    if clean.is_empty() {
        return Ok(None);
    }
    if run_git(repo_path, &["check-ref-format", "--branch", &clean]).is_err() {
        return Err(format!("Invalid branch name: \"{}\"", clean));
    }
    Ok(Some(clean))
}

fn run_switch_or_checkout(
    repo_path: &str,
    switch_args: &[&str],
    checkout_args: &[&str],
) -> Result<(), String> {
    match run_git(repo_path, switch_args) {
        Ok(_) => Ok(()),
        Err(msg) => {
            if msg.contains("is not a git command") || msg.contains("unknown option") {
                run_git(repo_path, checkout_args).map(|_| ())
            } else {
                Err(msg)
            }
        }
    }
}

#[tauri::command]
pub async fn checkout_branch(
    repo_path: String,
    target_branch: String,
    options: Option<CheckoutBranchOptions>,
) -> Result<CheckoutBranchResult, String> {
    run_blocking(move || checkout_branch_sync(repo_path, target_branch, options)).await?
}

fn checkout_branch_sync(
    repo_path: String,
    target_branch: String,
    options: Option<CheckoutBranchOptions>,
) -> Result<CheckoutBranchResult, String> {
    let opts = options.unwrap_or_default();
    let clean = target_branch.trim().to_string();
    if clean.is_empty() {
        return Err("Branch name cannot be empty.".to_string());
    }
    assert_safe_ref(&clean, "branch name")?;

    if opts.create_new {
        run_switch_or_checkout(&repo_path, &["switch", "-c", &clean], &["checkout", "-b", &clean])?;
        return Ok(CheckoutBranchResult {
            summary: format!("Created and switched to {}", clean),
            branch: clean,
        });
    }

    if opts.is_remote {
        let local_name = clean
            .split_once('/')
            .map(|(_, rest)| rest.to_string())
            .unwrap_or_else(|| clean.clone());
        let head_ref = format!("refs/heads/{}", local_name);
        let local_exists = run_git(&repo_path, &["show-ref", "--verify", "--quiet", &head_ref]).is_ok();
        if local_exists {
            run_switch_or_checkout(&repo_path, &["switch", &local_name], &["checkout", &local_name])?;
            return Ok(CheckoutBranchResult {
                summary: format!("Switched to {}", local_name),
                branch: local_name,
            });
        }
        run_switch_or_checkout(
            &repo_path,
            &["switch", "-c", &local_name, "--track", &clean],
            &["checkout", "-t", &clean],
        )?;
        return Ok(CheckoutBranchResult {
            summary: format!("Switched to {} (tracking {})", local_name, clean),
            branch: local_name,
        });
    }

    run_switch_or_checkout(&repo_path, &["switch", &clean], &["checkout", &clean])?;
    Ok(CheckoutBranchResult {
        summary: format!("Switched to {}", clean),
        branch: clean,
    })
}

#[tauri::command]
pub async fn commit_across_repos(
    targets: Vec<CommitActionTarget>,
    message: String,
    new_branch_name: Option<String>,
) -> Result<Vec<CommitResultItem>, String> {
    run_blocking(move || commit_across_repos_sync(targets, message, new_branch_name)).await?
}

fn commit_across_repos_sync(
    targets: Vec<CommitActionTarget>,
    message: String,
    new_branch_name: Option<String>,
) -> Result<Vec<CommitResultItem>, String> {
    let trimmed = message.trim().to_string();
    if trimmed.is_empty() {
        return Err("Commit message cannot be empty.".to_string());
    }
    let active: Vec<CommitActionTarget> = targets
        .into_iter()
        .filter(|t| !t.paths.is_empty())
        .collect();
    if active.is_empty() {
        return Ok(Vec::new());
    }

    let clean_branch = validate_new_branch_name(&active[0].repo_path, new_branch_name.as_deref())?;
    let mut results = Vec::with_capacity(active.len());

    for target in active {
        let step: Result<(String, String), String> = (|| {
            if let Some(ref b) = clean_branch {
                checkout_branch_sync(
                    target.repo_path.clone(),
                    b.clone(),
                    Some(CheckoutBranchOptions {
                        create_new: true,
                        is_remote: false,
                    }),
                )?;
            }
            run_git_for_paths(&target.repo_path, &["add", "-A"], &target.paths)?;
            let total_chars: usize = target.paths.iter().map(|p| p.len() + 3).sum();
            if total_chars > MAX_PATH_ARGS_CHARS {
                let nul_paths = target.paths.join("\0");
                run_git_with_input(
                    &target.repo_path,
                    &["commit", "-m", &trimmed, "--pathspec-from-file=-", "--pathspec-file-nul"],
                    nul_paths.as_bytes(),
                )?;
            } else {
                let mut args = vec!["commit", "-m", &trimmed, "--"];
                for p in &target.paths {
                    args.push(p.as_str());
                }
                run_git(&target.repo_path, &args)?;
            }
            let sha = run_git(&target.repo_path, &["rev-parse", "--short", "HEAD"])?
                .trim()
                .to_string();
            let branch = run_git(&target.repo_path, &["rev-parse", "--abbrev-ref", "HEAD"])?
                .trim()
                .to_string();
            Ok((sha, branch))
        })();

        match step {
            Ok((sha, branch)) => results.push(CommitResultItem {
                repo_path: target.repo_path,
                repo_name: target.repo_name,
                ok: true,
                sha: Some(sha),
                branch: Some(branch),
                error: None,
            }),
            Err(e) => results.push(CommitResultItem {
                repo_path: target.repo_path,
                repo_name: target.repo_name,
                ok: false,
                sha: None,
                branch: None,
                error: Some(e),
            }),
        }
    }
    Ok(results)
}

#[tauri::command]
pub async fn commit_staged_across_repos(
    targets: Vec<StagedCommitTarget>,
    message: String,
    new_branch_name: Option<String>,
) -> Result<Vec<CommitResultItem>, String> {
    run_blocking(move || commit_staged_across_repos_sync(targets, message, new_branch_name)).await?
}

fn commit_staged_across_repos_sync(
    targets: Vec<StagedCommitTarget>,
    message: String,
    new_branch_name: Option<String>,
) -> Result<Vec<CommitResultItem>, String> {
    let trimmed = message.trim().to_string();
    if trimmed.is_empty() {
        return Err("Commit message cannot be empty.".to_string());
    }
    if targets.is_empty() {
        return Ok(Vec::new());
    }

    let clean_branch = validate_new_branch_name(&targets[0].repo_path, new_branch_name.as_deref())?;
    let mut results = Vec::with_capacity(targets.len());

    for target in targets {
        let step: Result<(String, String), String> = (|| {
            if let Some(ref b) = clean_branch {
                checkout_branch_sync(
                    target.repo_path.clone(),
                    b.clone(),
                    Some(CheckoutBranchOptions {
                        create_new: true,
                        is_remote: false,
                    }),
                )?;
            }
            run_git(&target.repo_path, &["commit", "-m", &trimmed])?;
            let sha = run_git(&target.repo_path, &["rev-parse", "--short", "HEAD"])?
                .trim()
                .to_string();
            let branch = run_git(&target.repo_path, &["rev-parse", "--abbrev-ref", "HEAD"])?
                .trim()
                .to_string();
            Ok((sha, branch))
        })();

        match step {
            Ok((sha, branch)) => results.push(CommitResultItem {
                repo_path: target.repo_path,
                repo_name: target.repo_name,
                ok: true,
                sha: Some(sha),
                branch: Some(branch),
                error: None,
            }),
            Err(e) => results.push(CommitResultItem {
                repo_path: target.repo_path,
                repo_name: target.repo_name,
                ok: false,
                sha: None,
                branch: None,
                error: Some(e),
            }),
        }
    }
    Ok(results)
}

#[tauri::command]
pub fn stage_all(repo_path: String) -> Result<(), String> {
    run_git(&repo_path, &["add", "-A"]).map(|_| ())
}

#[tauri::command]
pub fn unstage_all(repo_path: String) -> Result<(), String> {
    if run_git(&repo_path, &["reset", "HEAD"]).is_err() {
        run_git(&repo_path, &["rm", "--cached", "-r", "."])?;
    }
    Ok(())
}

#[tauri::command]
pub fn ignore_pattern(
    repo_path: String,
    pattern: String,
    target: String,
    untrack_paths: Option<Vec<String>>,
) -> Result<IgnoreFileResult, String> {
    let cleaned = to_posix_path(&pattern)
        .trim_start_matches('/')
        .trim()
        .to_string();
    if cleaned.is_empty() {
        return Err("Ignore pattern cannot be empty.".to_string());
    }
    let entry = if cleaned.starts_with('/') {
        cleaned.clone()
    } else {
        format!("/{}", cleaned)
    };

    let target_file_path = if target == "gitignore" {
        Path::new(&repo_path).join(".gitignore")
    } else {
        let resolved_exclude = run_git(&repo_path, &["rev-parse", "--git-path", "info/exclude"])?
            .trim()
            .to_string();
        let p = Path::new(&resolved_exclude);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            Path::new(&repo_path).join(p)
        }
    };

    if let Some(parent) = target_file_path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }

    let existing = fs::read_to_string(&target_file_path).unwrap_or_default();
    let existing_lines: Vec<String> = existing
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .collect();
    let already_present = existing_lines.contains(&entry) || existing_lines.contains(&cleaned);

    if !already_present {
        let eol = if existing.contains("\r\n") { "\r\n" } else { "\n" };
        let needs_nl = !existing.is_empty() && !existing.ends_with('\n') && !existing.ends_with('\r');
        let addition = format!("{}{}{}", if needs_nl { eol } else { "" }, entry, eol);
        use std::io::Write;
        let mut f = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&target_file_path)
            .map_err(|e| e.to_string())?;
        f.write_all(addition.as_bytes()).map_err(|e| e.to_string())?;
    }

    if let Some(paths) = untrack_paths {
        if !paths.is_empty() {
            let _ = run_git_for_paths(&repo_path, &["rm", "--cached", "-r"], &paths);
        }
    }

    let rel = target_file_path
        .strip_prefix(&repo_path)
        .map(|p| to_posix_path(&p.to_string_lossy()))
        .unwrap_or_else(|_| to_posix_path(&target_file_path.to_string_lossy()));

    Ok(IgnoreFileResult {
        already_present,
        pattern: entry,
        target_file: rel,
    })
}

#[tauri::command]
pub fn set_skip_worktree(repo_path: String, paths: Vec<String>, skip: bool) -> Result<(), String> {
    if paths.is_empty() {
        return Ok(());
    }
    let flag = if skip {
        "--skip-worktree"
    } else {
        "--no-skip-worktree"
    };
    run_git_for_paths(&repo_path, &["update-index", flag], &paths)
}

#[tauri::command]
pub fn get_skip_worktree_files(repo_path: String) -> Result<Vec<String>, String> {
    let raw = run_git(&repo_path, &["ls-files", "-v"])?;
    Ok(raw
        .lines()
        .filter_map(|line| line.strip_prefix("S ").map(to_posix_path))
        .collect())
}

#[tauri::command]
pub async fn remote_action(
    repo_path: String,
    action: String,
) -> Result<GitRemoteActionResult, String> {
    run_blocking(move || remote_action_sync(repo_path, action)).await
}

fn remote_action_sync(repo_path: String, action: String) -> GitRemoteActionResult {
    let args: Vec<&str> = match action.as_str() {
        "fetch" => vec!["fetch", "--prune"],
        "pull" => vec!["pull", "--no-edit"],
        _ => vec!["push"],
    };
    match run_git_full(&repo_path, &args) {
        Ok((stdout, stderr)) => {
            let combined = format!("{}\n{}", stdout, stderr).trim().to_string();
            GitRemoteActionResult {
                ok: true,
                output: if combined.is_empty() {
                    format!("git {} completed.", action)
                } else {
                    combined
                },
                error: None,
            }
        }
        Err(e) => GitRemoteActionResult {
            ok: false,
            output: String::new(),
            error: Some(e),
        },
    }
}

fn resolve_upstream_for_push(repo_path: &str) -> Result<(String, String, String), String> {
    let branch = run_git(repo_path, &["rev-parse", "--abbrev-ref", "HEAD"])?
        .trim()
        .to_string();
    if branch.is_empty() || branch == "HEAD" {
        return Err("Cannot push: repository is in detached HEAD state.".to_string());
    }

    let remote_key = format!("branch.{}.remote", branch);
    let merge_key = format!("branch.{}.merge", branch);
    let remote = run_git(repo_path, &["config", "--get", &remote_key])
        .unwrap_or_default()
        .trim()
        .to_string();
    let merge = run_git(repo_path, &["config", "--get", &merge_key])
        .unwrap_or_default()
        .trim()
        .to_string();

    if !remote.is_empty() && !merge.is_empty() {
        let merge_ref = if merge.starts_with("refs/") {
            merge
        } else {
            format!("refs/heads/{}", merge)
        };
        let short_branch = merge_ref.strip_prefix("refs/heads/").unwrap_or(&merge_ref);
        let display = format!("{}/{}", remote, short_branch);
        return Ok((remote, merge_ref, display));
    }

    let upstream = run_git(
        repo_path,
        &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
    )
    .unwrap_or_default()
    .trim()
    .to_string();

    if let Some((fallback_remote, remote_branch)) = upstream.split_once('/') {
        if !fallback_remote.is_empty() && !remote_branch.is_empty() {
            return Ok((
                fallback_remote.to_string(),
                format!("refs/heads/{}", remote_branch),
                format!("{}/{}", fallback_remote, remote_branch),
            ));
        }
    }

    Err(format!("No upstream branch configured for '{}'.", branch))
}

#[tauri::command]
pub async fn push_commits(targets: Vec<PushTarget>) -> Result<Vec<PushResultItem>, String> {
    run_blocking(move || push_commits_sync(targets)).await?
}

fn push_commits_sync(targets: Vec<PushTarget>) -> Result<Vec<PushResultItem>, String> {
    let results = git_pool().install(|| {
        targets
            .par_iter()
            .map(|target| {
                let res: Result<String, String> = (|| {
                    let head_sha = run_git(&target.repo_path, &["rev-parse", "HEAD"])?
                        .trim()
                        .to_string();
                    let Some(ref sha_raw) = target.commit_sha else {
                        run_git(&target.repo_path, &["push"])?;
                        return Ok("Pushed branch".to_string());
                    };
                    if sha_raw == &head_sha {
                        run_git(&target.repo_path, &["push"])?;
                        return Ok("Pushed branch".to_string());
                    }
                    let commit_sha = assert_safe_ref(sha_raw, "commit")?;
                    if run_git(
                        &target.repo_path,
                        &["merge-base", "--is-ancestor", &commit_sha, "HEAD"],
                    )
                    .is_err()
                    {
                        return Err("Selected commit is not on the current branch.".to_string());
                    }
                    let (remote, merge_ref, display_target) =
                        resolve_upstream_for_push(&target.repo_path)?;
                    let spec = format!("{}:{}", commit_sha, merge_ref);
                    run_git(&target.repo_path, &["push", &remote, &spec])?;
                    let short: String = sha_raw.chars().take(7).collect();
                    Ok(format!("Pushed up to {} → {}", short, display_target))
                })();

                match res {
                    Ok(summary) => PushResultItem {
                        repo_id: target.repo_id.clone(),
                        repo_name: target.repo_name.clone(),
                        repo_path: target.repo_path.clone(),
                        ok: true,
                        summary,
                        error: None,
                    },
                    Err(e) => PushResultItem {
                        repo_id: target.repo_id.clone(),
                        repo_name: target.repo_name.clone(),
                        repo_path: target.repo_path.clone(),
                        ok: false,
                        summary: String::new(),
                        error: Some(e),
                    },
                }
            })
            .collect()
    });
    Ok(results)
}

const PUSH_PREVIEW_MAX_COMMITS: usize = 300;

/// Lists exactly what `push_commits` would send for one target: the commits
/// in `@{u}..<tip>`, where tip is HEAD or the selected commit.
fn preview_one_push(target: &PushTarget) -> Result<PushPreviewItem, String> {
    let repo = &target.repo_path;
    let branch = run_git(repo, &["rev-parse", "--abbrev-ref", "HEAD"])?
        .trim()
        .to_string();
    if branch.is_empty() || branch == "HEAD" {
        return Err("Cannot push: repository is in detached HEAD state.".to_string());
    }
    let upstream = run_git(
        repo,
        &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
    )
    .map_err(|_| format!("No upstream branch configured for '{}'.", branch))?
    .trim()
    .to_string();

    let tip = match target.commit_sha.as_deref() {
        None => "HEAD".to_string(),
        Some(sha) => {
            let safe = assert_safe_ref(sha, "commit")?;
            if run_git(repo, &["merge-base", "--is-ancestor", &safe, "HEAD"]).is_err() {
                return Err("Selected commit is not on the current branch.".to_string());
            }
            safe
        }
    };
    let range = format!("@{{u}}..{}", tip);

    let total = run_git(repo, &["rev-list", "--count", &range])?
        .trim()
        .parse::<u64>()
        .unwrap_or(0);
    let limit = PUSH_PREVIEW_MAX_COMMITS.to_string();
    let log_out = run_git(
        repo,
        &[
            "log",
            "-n",
            &limit,
            "--date-order",
            "--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1e",
            &range,
            "--",
        ],
    )?;

    let mut commits = Vec::new();
    for record in log_out.split('') {
        let trimmed = record.trim();
        if trimmed.is_empty() {
            continue;
        }
        let fields: Vec<&str> = trimmed.split('').collect();
        if fields.len() < 5 {
            continue;
        }
        commits.push(PushPreviewCommit {
            sha: fields[0].trim().to_string(),
            short_sha: fields[1].trim().to_string(),
            author: fields[2].to_string(),
            date_iso: fields[3].to_string(),
            subject: fields[4].to_string(),
        });
    }

    let display = resolve_upstream_for_push(repo)
        .map(|(_, _, d)| d)
        .unwrap_or(upstream);
    Ok(PushPreviewItem {
        repo_id: target.repo_id.clone(),
        repo_name: target.repo_name.clone(),
        repo_path: target.repo_path.clone(),
        branch,
        upstream: display,
        total,
        truncated: (commits.len() as u64) < total,
        commits,
        error: None,
    })
}

#[tauri::command]
pub async fn get_push_preview(
    targets: Vec<PushTarget>,
) -> Result<Vec<PushPreviewItem>, String> {
    run_blocking(move || get_push_preview_sync(targets)).await?
}

fn get_push_preview_sync(targets: Vec<PushTarget>) -> Result<Vec<PushPreviewItem>, String> {
    Ok(git_pool().install(|| {
        targets
            .par_iter()
            .map(|target| match preview_one_push(target) {
                Ok(item) => item,
                Err(e) => PushPreviewItem {
                    repo_id: target.repo_id.clone(),
                    repo_name: target.repo_name.clone(),
                    repo_path: target.repo_path.clone(),
                    branch: String::new(),
                    upstream: String::new(),
                    total: 0,
                    truncated: false,
                    commits: Vec::new(),
                    error: Some(e),
                },
            })
            .collect()
    }))
}

#[tauri::command]
pub async fn fetch_all_repos(
    repos: Vec<RepoBatchTarget>,
) -> Result<Vec<RepoBatchResultItem>, String> {
    run_blocking(move || fetch_all_repos_sync(repos)).await?
}

fn fetch_all_repos_sync(
    repos: Vec<RepoBatchTarget>,
) -> Result<Vec<RepoBatchResultItem>, String> {
    let results = git_pool().install(|| {
        repos
            .par_iter()
            .map(|repo| {
                let remotes_raw = match run_git(&repo.path, &["remote"]) {
                    Ok(s) => s.trim().to_string(),
                    Err(e) => {
                        return RepoBatchResultItem {
                            repo_id: repo.id.clone(),
                            repo_name: repo.name.clone(),
                            repo_path: repo.path.clone(),
                            status: "error".to_string(),
                            summary: "Fetch failed".to_string(),
                            error: Some(e),
                        };
                    }
                };
                if remotes_raw.is_empty() {
                    return RepoBatchResultItem {
                        repo_id: repo.id.clone(),
                        repo_name: repo.name.clone(),
                        repo_path: repo.path.clone(),
                        status: "skipped".to_string(),
                        summary: "No git remotes configured".to_string(),
                        error: None,
                    };
                }
                match run_git_full(&repo.path, &["fetch", "--all", "--prune"]) {
                    Ok((stdout, stderr)) => {
                        let combined = format!("{}\n{}", stdout, stderr).trim().to_string();
                        let updated = !combined.is_empty();
                        RepoBatchResultItem {
                            repo_id: repo.id.clone(),
                            repo_name: repo.name.clone(),
                            repo_path: repo.path.clone(),
                            status: if updated { "updated" } else { "up-to-date" }.to_string(),
                            summary: if updated {
                                combined.lines().next().unwrap_or("Updated").to_string()
                            } else {
                                "Already up to date".to_string()
                            },
                            error: None,
                        }
                    }
                    Err(e) => RepoBatchResultItem {
                        repo_id: repo.id.clone(),
                        repo_name: repo.name.clone(),
                        repo_path: repo.path.clone(),
                        status: "error".to_string(),
                        summary: "Fetch failed".to_string(),
                        error: Some(e),
                    },
                }
            })
            .collect()
    });
    Ok(results)
}

#[tauri::command]
pub async fn sync_repositories(
    repos: Vec<RepoBatchTarget>,
    options: SyncRepoOptions,
) -> Result<Vec<RepoBatchResultItem>, String> {
    run_blocking(move || sync_repositories_sync(repos, options)).await?
}

fn sync_repositories_sync(
    repos: Vec<RepoBatchTarget>,
    options: SyncRepoOptions,
) -> Result<Vec<RepoBatchResultItem>, String> {
    let results = git_pool().install(|| {
        repos
            .par_iter()
            .map(|repo| {
                let upstream = run_git(
                    &repo.path,
                    &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
                )
                .unwrap_or_default()
                .trim()
                .to_string();

                if upstream.is_empty() {
                    return RepoBatchResultItem {
                        repo_id: repo.id.clone(),
                        repo_name: repo.name.clone(),
                        repo_path: repo.path.clone(),
                        status: "skipped".to_string(),
                        summary: "No upstream tracking branch".to_string(),
                        error: None,
                    };
                }

                if let Err(e) = run_git_full(&repo.path, &["fetch", "--prune"]) {
                    return RepoBatchResultItem {
                        repo_id: repo.id.clone(),
                        repo_name: repo.name.clone(),
                        repo_path: repo.path.clone(),
                        status: "error".to_string(),
                        summary: "Pull failed".to_string(),
                        error: Some(e),
                    };
                }

                let behind: u64 = run_git(&repo.path, &["rev-list", "--count", "HEAD..@{u}"])
                    .unwrap_or_default()
                    .trim()
                    .parse()
                    .unwrap_or(0);

                if behind == 0 {
                    return RepoBatchResultItem {
                        repo_id: repo.id.clone(),
                        repo_name: repo.name.clone(),
                        repo_path: repo.path.clone(),
                        status: "up-to-date".to_string(),
                        summary: format!("Up to date with {}", upstream),
                        error: None,
                    };
                }

                let mut pull_args = vec!["pull"];
                match options.strategy.as_str() {
                    "rebase" => pull_args.push("--rebase"),
                    "ff-only" => pull_args.push("--ff-only"),
                    _ => pull_args.push("--no-edit"),
                }
                if options.auto_stash && options.strategy != "ff-only" {
                    pull_args.push("--autostash");
                }

                match run_git_full(&repo.path, &pull_args) {
                    Ok(_) => RepoBatchResultItem {
                        repo_id: repo.id.clone(),
                        repo_name: repo.name.clone(),
                        repo_path: repo.path.clone(),
                        status: "updated".to_string(),
                        summary: format!("Pulled {} commit(s) from {}", behind, upstream),
                        error: None,
                    },
                    Err(e) => RepoBatchResultItem {
                        repo_id: repo.id.clone(),
                        repo_name: repo.name.clone(),
                        repo_path: repo.path.clone(),
                        status: "error".to_string(),
                        summary: "Pull failed".to_string(),
                        error: Some(e),
                    },
                }
            })
            .collect()
    });
    Ok(results)
}

fn format_track_label(track_raw: &str) -> String {
    let mut parts = Vec::new();
    let lower = track_raw.to_lowercase();
    if let Some(pos) = lower.find("ahead ") {
        let num: String = lower[pos + 6..]
            .chars()
            .take_while(|c| c.is_ascii_digit())
            .collect();
        if !num.is_empty() {
            parts.push(format!("↑{}", num));
        }
    }
    if let Some(pos) = lower.find("behind ") {
        let num: String = lower[pos + 7..]
            .chars()
            .take_while(|c| c.is_ascii_digit())
            .collect();
        if !num.is_empty() {
            parts.push(format!("↓{}", num));
        }
    }
    if parts.is_empty() {
        track_raw.to_string()
    } else {
        parts.join(" ")
    }
}

#[tauri::command]
pub async fn get_repo_branches(repo_path: String) -> Result<BranchListResult, String> {
    run_blocking(move || get_repo_branches_sync(repo_path)).await
}

fn get_repo_branches_sync(repo_path: String) -> BranchListResult {
    let current = run_git(&repo_path, &["rev-parse", "--abbrev-ref", "HEAD"])
        .unwrap_or_default()
        .trim()
        .to_string();

    let local_raw = run_git(
        &repo_path,
        &[
            "for-each-ref",
            "--format=%(refname:short)%1f%(committerdate:relative)%1f%(upstream:short)%1f%(upstream:track,nobracket)",
            "--sort=-committerdate",
            "refs/heads",
        ],
    )
    .unwrap_or_default();

    let remote_raw = run_git(
        &repo_path,
        &[
            "for-each-ref",
            "--format=%(refname:short)%1f%(committerdate:relative)",
            "--sort=-committerdate",
            "refs/remotes",
        ],
    )
    .unwrap_or_default();

    let mut local = Vec::new();
    for line in local_raw.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.split('\x1f').collect();
        let name = parts.first().copied().unwrap_or("").trim().to_string();
        if name.is_empty() {
            continue;
        }
        let rel_date = parts.get(1).copied().unwrap_or("").trim().to_string();
        let upstream_str = parts.get(2).copied().unwrap_or("").trim().to_string();
        let track_str = parts.get(3).copied().unwrap_or("").trim().to_string();
        let upstream = if upstream_str.is_empty() {
            None
        } else {
            Some(upstream_str)
        };

        let (sync_status, track_label) = if upstream.is_some() {
            if track_str.eq_ignore_ascii_case("gone") {
                ("gone".to_string(), Some("remote gone".to_string()))
            } else if !track_str.is_empty() {
                ("ahead-behind".to_string(), Some(format_track_label(&track_str)))
            } else {
                ("synced".to_string(), None)
            }
        } else {
            ("local-only".to_string(), None)
        };

        local.push(BranchEntry {
            name,
            relative_date: rel_date,
            upstream,
            sync_status,
            track_label,
        });
    }

    let mut remote = Vec::new();
    for line in remote_raw.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.split('\x1f').collect();
        let name = parts.first().copied().unwrap_or("").trim().to_string();
        if name.is_empty() || name.ends_with("/HEAD") {
            continue;
        }
        let rel_date = parts.get(1).copied().unwrap_or("").trim().to_string();
        remote.push(BranchEntry {
            name,
            relative_date: rel_date,
            upstream: None,
            sync_status: "synced".to_string(),
            track_label: None,
        });
    }

    BranchListResult {
        current,
        local,
        remote,
    }
}

#[tauri::command]
pub async fn checkout_branch_across_repos(
    repos: Vec<RepoBatchTarget>,
    target_branch: String,
    create_if_missing: bool,
) -> Result<Vec<RepoBatchResultItem>, String> {
    run_blocking(move || {
        checkout_branch_across_repos_sync(repos, target_branch, create_if_missing)
    })
    .await?
}

fn checkout_branch_across_repos_sync(
    repos: Vec<RepoBatchTarget>,
    target_branch: String,
    create_if_missing: bool,
) -> Result<Vec<RepoBatchResultItem>, String> {
    let clean = target_branch.trim().to_string();
    if clean.is_empty() {
        return Err("Target branch cannot be empty.".to_string());
    }
    assert_safe_ref(&clean, "branch name")?;

    let results = git_pool().install(|| {
        repos
            .par_iter()
            .map(|repo| {
                let cur = run_git(&repo.path, &["rev-parse", "--abbrev-ref", "HEAD"])
                    .unwrap_or_default()
                    .trim()
                    .to_string();
                if cur == clean {
                    return RepoBatchResultItem {
                        repo_id: repo.id.clone(),
                        repo_name: repo.name.clone(),
                        repo_path: repo.path.clone(),
                        status: "up-to-date".to_string(),
                        summary: format!("Already on {}", clean),
                        error: None,
                    };
                }

                let local_ref = format!("refs/heads/{}", clean);
                if run_git(&repo.path, &["show-ref", "--verify", "--quiet", &local_ref]).is_ok() {
                    return match run_switch_or_checkout(&repo.path, &["switch", &clean], &["checkout", &clean]) {
                        Ok(()) => RepoBatchResultItem {
                            repo_id: repo.id.clone(),
                            repo_name: repo.name.clone(),
                            repo_path: repo.path.clone(),
                            status: "updated".to_string(),
                            summary: format!("Switched to {}", clean),
                            error: None,
                        },
                        Err(e) => RepoBatchResultItem {
                            repo_id: repo.id.clone(),
                            repo_name: repo.name.clone(),
                            repo_path: repo.path.clone(),
                            status: "error".to_string(),
                            summary: "Checkout failed".to_string(),
                            error: Some(e),
                        },
                    };
                }

                let remotes_raw = run_git(
                    &repo.path,
                    &["for-each-ref", "--format=%(refname:short)", "refs/remotes"],
                )
                .unwrap_or_default();
                let remotes_list: Vec<String> = remotes_raw
                    .lines()
                    .map(|l| l.trim().to_string())
                    .filter(|s| !s.is_empty() && !s.ends_with("/HEAD"))
                    .collect();

                let origin_match = format!("origin/{}", clean);
                let suffix_match = format!("/{}", clean);
                let remote_match = remotes_list
                    .iter()
                    .find(|r| *r == &origin_match)
                    .or_else(|| remotes_list.iter().find(|r| r.ends_with(&suffix_match)));

                if let Some(rm) = remote_match {
                    return match run_switch_or_checkout(
                        &repo.path,
                        &["switch", "-c", &clean, "--track", rm],
                        &["checkout", "-t", rm],
                    ) {
                        Ok(()) => RepoBatchResultItem {
                            repo_id: repo.id.clone(),
                            repo_name: repo.name.clone(),
                            repo_path: repo.path.clone(),
                            status: "updated".to_string(),
                            summary: format!("Checked out {} (tracking {})", clean, rm),
                            error: None,
                        },
                        Err(e) => RepoBatchResultItem {
                            repo_id: repo.id.clone(),
                            repo_name: repo.name.clone(),
                            repo_path: repo.path.clone(),
                            status: "error".to_string(),
                            summary: "Checkout failed".to_string(),
                            error: Some(e),
                        },
                    };
                }

                if create_if_missing {
                    return match run_switch_or_checkout(
                        &repo.path,
                        &["switch", "-c", &clean],
                        &["checkout", "-b", &clean],
                    ) {
                        Ok(()) => RepoBatchResultItem {
                            repo_id: repo.id.clone(),
                            repo_name: repo.name.clone(),
                            repo_path: repo.path.clone(),
                            status: "updated".to_string(),
                            summary: format!("Created new branch {}", clean),
                            error: None,
                        },
                        Err(e) => RepoBatchResultItem {
                            repo_id: repo.id.clone(),
                            repo_name: repo.name.clone(),
                            repo_path: repo.path.clone(),
                            status: "error".to_string(),
                            summary: "Checkout failed".to_string(),
                            error: Some(e),
                        },
                    };
                }

                RepoBatchResultItem {
                    repo_id: repo.id.clone(),
                    repo_name: repo.name.clone(),
                    repo_path: repo.path.clone(),
                    status: "skipped".to_string(),
                    summary: format!("Branch \"{}\" not found", clean),
                    error: None,
                }
            })
            .collect()
    });
    Ok(results)
}

#[tauri::command]
pub fn delete_local_branch(
    repo_path: String,
    branch_name: String,
    force: Option<bool>,
) -> Result<(), String> {
    let clean = branch_name.trim().to_string();
    if clean.is_empty() {
        return Err("Branch name cannot be empty.".to_string());
    }
    assert_safe_ref(&clean, "branch name")?;
    let flag = if force.unwrap_or(false) { "-D" } else { "-d" };
    run_git(&repo_path, &["branch", flag, &clean]).map(|_| ())
}

#[tauri::command]
pub fn cherry_pick_commits(
    repo_path: String,
    shas: Vec<String>,
    no_commit: Option<bool>,
) -> CherryPickResult {
    if shas.is_empty() {
        return CherryPickResult {
            ok: false,
            summary: "No commits selected".to_string(),
            error: Some("No commits selected.".to_string()),
        };
    }
    let no_c = no_commit.unwrap_or(false);
    let mut args = vec!["cherry-pick".to_string()];
    if no_c {
        args.push("-n".to_string());
    }
    for s in &shas {
        match assert_safe_ref(s, "commit") {
            Ok(clean) => args.push(clean),
            Err(e) => {
                return CherryPickResult {
                    ok: false,
                    summary: "Cherry-pick failed".to_string(),
                    error: Some(e),
                };
            }
        }
    }
    let arg_refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    match run_git(&repo_path, &arg_refs) {
        Ok(_) => CherryPickResult {
            ok: true,
            summary: if no_c {
                format!("Applied {} commit(s) to working tree (not committed)", shas.len())
            } else {
                format!("Cherry-picked {} commit(s) onto current branch", shas.len())
            },
            error: None,
        },
        Err(e) => CherryPickResult {
            ok: false,
            summary: "Cherry-pick failed".to_string(),
            error: Some(e),
        },
    }
}

#[tauri::command]
pub fn checkout_file_from_ref(
    repo_path: String,
    git_ref: String,
    file_path: String,
) -> Result<(), String> {
    let safe_ref = assert_safe_ref(&git_ref, "ref")?;
    run_git(&repo_path, &["checkout", &safe_ref, "--", &file_path]).map(|_| ())
}

#[tauri::command]
pub fn checkout_files_from_ref(
    repo_path: String,
    git_ref: String,
    file_paths: Vec<String>,
) -> Result<(), String> {
    if file_paths.is_empty() {
        return Ok(());
    }
    let safe_ref = assert_safe_ref(&git_ref, "ref")?;
    run_git_for_paths(&repo_path, &["checkout", &safe_ref], &file_paths)
}

#[tauri::command]
pub async fn compare_branches(
    repo: RepoRefArg,
    target_branch: String,
    mode: Option<String>,
    base_branch: Option<String>,
) -> Result<BranchCompareResult, String> {
    run_blocking(move || compare_branches_sync(repo, target_branch, mode, base_branch)).await?
}

fn compare_branches_sync(
    repo: RepoRefArg,
    target_branch: String,
    mode: Option<String>,
    base_branch: Option<String>,
) -> Result<BranchCompareResult, String> {
    let clean_target = target_branch.trim().to_string();
    if clean_target.is_empty() {
        return Err("Target branch cannot be empty.".to_string());
    }
    assert_safe_ref(&clean_target, "target branch")?;
    let clean_base = base_branch.as_deref().unwrap_or("").trim().to_string();
    if !clean_base.is_empty() {
        assert_safe_ref(&clean_base, "base branch")?;
    }
    let base_ref = if clean_base.is_empty() {
        "HEAD".to_string()
    } else {
        clean_base.clone()
    };

    let commit_range = format!("{}..{}", base_ref, clean_target);
    let commits_on_target = get_repo_commits_sync(repo.clone(), Some(80), Some(commit_range));

    let mode_str = mode.as_deref().unwrap_or("direct");
    let mut direct_changed: Option<HashSet<String>> = None;

    let (name_status_raw, numstat_raw) = if mode_str == "direct" {
        (
            run_git(
                &repo.path,
                &["diff", "--name-status", "-M", "-z", &base_ref, &clean_target, "--"],
            )
            .unwrap_or_default(),
            run_git(
                &repo.path,
                &["diff", "--numstat", "-M", "-z", &base_ref, &clean_target, "--"],
            )
            .unwrap_or_default(),
        )
    } else {
        let triple = format!("{}...{}", base_ref, clean_target);
        if let Ok(ns) = run_git(
            &repo.path,
            &["diff", "--name-status", "-M", "-z", &triple, "--"],
        ) {
            let num = run_git(&repo.path, &["diff", "--numstat", "-M", "-z", &triple, "--"])
                .unwrap_or_default();
            let direct_names = run_git(
                &repo.path,
                &["diff", "--name-only", "-z", &base_ref, &clean_target, "--"],
            )
            .unwrap_or_default();
            direct_changed = Some(
                direct_names
                    .split('\0')
                    .filter(|s| !s.is_empty())
                    .map(to_posix_path)
                    .collect(),
            );
            (ns, num)
        } else {
            (
                run_git(
                    &repo.path,
                    &["diff", "--name-status", "-M", "-z", &base_ref, &clean_target, "--"],
                )
                .unwrap_or_default(),
                run_git(
                    &repo.path,
                    &["diff", "--numstat", "-M", "-z", &base_ref, &clean_target, "--"],
                )
                .unwrap_or_default(),
            )
        }
    };

    let stat_map = parse_numstat_map(&numstat_raw);
    let mut changed_files = Vec::new();
    let tokens: Vec<&str> = name_status_raw.split('\0').collect();
    let mut i = 0;
    while i < tokens.len() {
        let status_tok = tokens[i];
        i += 1;
        if status_tok.is_empty() {
            continue;
        }
        let code = status_tok.chars().next().unwrap_or('M');
        if code == 'R' || code == 'C' {
            let old_p = to_posix_path(tokens.get(i).copied().unwrap_or(""));
            let new_p = to_posix_path(tokens.get(i + 1).copied().unwrap_or(""));
            i += 2;
            if !new_p.is_empty() {
                let (additions, deletions) = stat_map.get(&new_p).copied().unwrap_or((None, None));
                let matches_base = direct_changed.as_ref().map(|set| {
                    !(set.contains(&new_p) || (!old_p.is_empty() && set.contains(&old_p)))
                });
                changed_files.push(CommitFileChange {
                    path: new_p,
                    old_path: Some(old_p),
                    status: map_status_code(code),
                    additions,
                    deletions,
                    matches_base,
                });
            }
        } else {
            let file_p = to_posix_path(tokens.get(i).copied().unwrap_or(""));
            i += 1;
            if !file_p.is_empty() {
                let (additions, deletions) = stat_map.get(&file_p).copied().unwrap_or((None, None));
                let matches_base = direct_changed
                    .as_ref()
                    .map(|set| !set.contains(&file_p));
                changed_files.push(CommitFileChange {
                    path: file_p,
                    old_path: None,
                    status: map_status_code(code),
                    additions,
                    deletions,
                    matches_base,
                });
            }
        }
    }

    changed_files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(BranchCompareResult {
        current_branch: if clean_base.is_empty() {
            repo.branch
        } else {
            clean_base
        },
        target_branch: clean_target,
        commits_on_target,
        changed_files,
    })
}

fn redact_url(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut rest = value;
    while let Some(scheme_end) = rest.find("://") {
        let before = &rest[..scheme_end + 3];
        let after = &rest[scheme_end + 3..];
        out.push_str(before);
        // Find end of authority (first '/' or whitespace)
        let auth_end = after
            .find(|c: char| c == '/' || c.is_whitespace())
            .unwrap_or(after.len());
        let auth = &after[..auth_end];
        if let Some(at_pos) = auth.find('@') {
            let userinfo = &auth[..at_pos];
            if let Some(colon) = userinfo.find(':') {
                out.push_str(&userinfo[..colon]);
                out.push_str(":***@");
            } else {
                let lower = userinfo.to_lowercase();
                let looks_token = lower.starts_with("ghp_")
                    || lower.starts_with("gho_")
                    || lower.starts_with("ghu_")
                    || lower.starts_with("ghs_")
                    || lower.starts_with("ghr_")
                    || lower.starts_with("github_pat_")
                    || lower.starts_with("glpat-")
                    || lower.starts_with("xoxb-")
                    || lower.starts_with("xoxa-")
                    || lower.starts_with("xoxp-")
                    || lower.starts_with("akia")
                    || userinfo.len() > 30;
                if looks_token {
                    out.push_str("***@");
                } else {
                    out.push_str(userinfo);
                    out.push('@');
                }
            }
            out.push_str(&auth[at_pos + 1..]);
        } else {
            out.push_str(auth);
        }
        rest = &after[auth_end..];
    }
    out.push_str(rest);
    out
}

fn redact_config_value(key: &str, value: &str) -> String {
    let lower = key.to_lowercase();
    let is_secret = ["token", "password", "passwd", "secret", "apikey", "api-key", "extraheader"]
        .iter()
        .any(|k| lower.contains(k));
    if is_secret && !value.is_empty() {
        "***".to_string()
    } else {
        redact_url(value)
    }
}

fn norm_cfg_path(p: &Path) -> String {
    let s = to_posix_path(&p.to_string_lossy());
    if cfg!(any(target_os = "windows", target_os = "macos")) {
        s.to_lowercase()
    } else {
        s
    }
}

fn classify_config_origin(origin: &str, common_dir: &str, repo_path: &str) -> (String, String) {
    if origin.starts_with("command line") {
        return ("command".to_string(), "command line".to_string());
    }
    let clean_origin = origin.strip_prefix("file:").unwrap_or(origin);
    let file_path = Path::new(repo_path).join(clean_origin);
    let resolved = fs::canonicalize(&file_path).unwrap_or(file_path);
    let n = norm_cfg_path(&resolved);
    let c_cfg = norm_cfg_path(&Path::new(common_dir).join("config"));
    let c_wt = norm_cfg_path(&Path::new(common_dir).join("config.worktree"));
    if n == c_cfg || n == c_wt {
        return (
            "repository".to_string(),
            resolved.to_string_lossy().to_string(),
        );
    }
    let home = dirs::home_dir()
        .map(|h| norm_cfg_path(&h))
        .unwrap_or_default();
    if !home.is_empty()
        && (n == format!("{}/.gitconfig", home) || n.starts_with(&format!("{}/.config/git/", home)))
    {
        return ("global".to_string(), resolved.to_string_lossy().to_string());
    }
    if (n.ends_with("/etc/gitconfig")
        || n.ends_with("/programdata/git/config")
        || n.ends_with("/git/config"))
        && (home.is_empty() || !n.starts_with(&home))
    {
        return ("system".to_string(), resolved.to_string_lossy().to_string());
    }
    (
        "included".to_string(),
        resolved.to_string_lossy().to_string(),
    )
}

const HIGHLIGHT_KEYS: &[&str] = &[
    "user.name",
    "user.email",
    "user.signingkey",
    "commit.gpgsign",
    "tag.gpgsign",
    "gpg.format",
    "core.autocrlf",
    "core.eol",
    "core.filemode",
    "core.ignorecase",
    "core.longpaths",
    "core.symlinks",
    "core.hookspath",
    "core.editor",
    "init.defaultbranch",
    "pull.rebase",
    "pull.ff",
    "push.default",
    "push.autosetupremote",
    "fetch.prune",
    "credential.helper",
    "http.proxy",
    "http.sslverify",
    "commit.template",
];

#[tauri::command]
pub async fn get_repo_details(repo_path: String) -> Result<RepoDetails, String> {
    run_blocking(move || get_repo_details_sync(repo_path)).await?
}

fn get_repo_details_sync(repo_path: String) -> Result<RepoDetails, String> {
    if repo_path.is_empty() {
        return Err("Invalid repository path".to_string());
    }
    let line = |args: &[&str]| -> String {
        run_git(&repo_path, args)
            .unwrap_or_default()
            .trim()
            .to_string()
    };

    let top_level_raw = line(&["rev-parse", "--show-toplevel"]);
    let git_dir_raw = line(&["rev-parse", "--absolute-git-dir"]);
    let common_dir_raw = line(&["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    let is_bare_raw = line(&["rev-parse", "--is-bare-repository"]);
    let branch_raw = line(&["rev-parse", "--abbrev-ref", "HEAD"]);

    let git_dir = if git_dir_raw.is_empty() {
        Path::new(&repo_path)
            .join(".git")
            .to_string_lossy()
            .to_string()
    } else {
        git_dir_raw
    };
    let common_dir = if common_dir_raw.is_empty() {
        git_dir.clone()
    } else {
        common_dir_raw
    };

    let upstream_raw = line(&["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
    let default_branch_raw = line(&["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
    let head_raw = line(&["log", "-1", "--format=%H%x1f%an%x1f%ae%x1f%aI%x1f%s"]);
    let remote_v_raw = line(&["remote", "-v"]);
    let local_refs = line(&["for-each-ref", "--format=x", "refs/heads"]);
    let remote_refs = line(&["for-each-ref", "--format=%(refname)", "refs/remotes"]);
    let tag_refs = line(&["for-each-ref", "--format=x", "refs/tags"]);
    let stash_list_raw = line(&["stash", "list"]);
    let worktrees_raw = line(&["worktree", "list", "--porcelain"]);
    let objects_raw = line(&["count-objects", "-v"]);

    let strip_ident_date = |res: Result<String, String>| -> Option<String> {
        res.ok().map(|s| {
            let trimmed = s.trim();
            let parts: Vec<&str> = trimmed.rsplitn(3, ' ').collect();
            if parts.len() == 3
                && parts[1].chars().all(|c| c.is_ascii_digit())
                && (parts[0].starts_with('+') || parts[0].starts_with('-'))
            {
                parts[2].to_string()
            } else {
                trimmed.to_string()
            }
        })
    };

    let author_res = run_git(&repo_path, &["var", "GIT_AUTHOR_IDENT"]);
    let committer_res = run_git(&repo_path, &["var", "GIT_COMMITTER_IDENT"]);
    let ident_err = author_res.is_err() || committer_res.is_err();

    // Parse config
    let cfg_out = run_git(&repo_path, &["config", "--show-origin", "-z", "--list"]).unwrap_or_default();
    let cfg_parts: Vec<&str> = cfg_out.split('\0').collect();
    let mut by_key: HashMap<String, RepoConfigEntry> = HashMap::new();
    let mut i = 0;
    while i + 1 < cfg_parts.len() {
        let origin = cfg_parts[i];
        let entry = cfg_parts[i + 1];
        i += 2;
        if origin.is_empty() || entry.is_empty() || origin.starts_with("command line") {
            continue;
        }
        let (key, value) = entry.split_once('\n').unwrap_or((entry, ""));
        let (scope, shown) = classify_config_origin(origin, &common_dir, &repo_path);
        let lower_k = key.to_lowercase();
        let is_multi = lower_k == "credential.helper"
            || lower_k == "include.path"
            || (lower_k.starts_with("remote.") && (lower_k.ends_with(".fetch") || lower_k.ends_with(".push")))
            || (lower_k.starts_with("url.") && lower_k.ends_with(".insteadof"));
        let map_key = if is_multi {
            format!("{}\0{}", key, value)
        } else {
            key.to_string()
        };
        by_key.insert(
            map_key,
            RepoConfigEntry {
                key: key.to_string(),
                value: redact_config_value(key, value),
                scope,
                origin: shown,
            },
        );
    }
    let mut all_config: Vec<RepoConfigEntry> = by_key.into_values().collect();
    all_config.sort_by(|a, b| a.key.cmp(&b.key));

    let by_key_hl: HashMap<String, &RepoConfigEntry> = all_config
        .iter()
        .map(|c| (c.key.to_lowercase(), c))
        .collect();
    let mut highlights = Vec::new();
    let mut seen_hl = HashSet::new();
    for &k in HIGHLIGHT_KEYS {
        if let Some(e) = by_key_hl.get(k) {
            highlights.push((*e).clone());
            seen_hl.insert(e.key.to_lowercase());
        }
    }
    let branch_prefix = format!("branch.{}.", branch_raw.to_lowercase());
    for e in &all_config {
        let lk = e.key.to_lowercase();
        if ((lk.starts_with("url.") && lk.ends_with(".insteadof"))
            || (lk.starts_with(&branch_prefix) && (lk.ends_with(".remote") || lk.ends_with(".merge"))))
            && !seen_hl.contains(&lk)
        {
            highlights.push(e.clone());
            seen_hl.insert(lk);
        }
    }

    let mut remote_map: HashMap<String, RepoRemoteInfo> = HashMap::new();
    let mut remote_order = Vec::new();
    for l in remote_v_raw.lines() {
        let parts: Vec<&str> = l.split_whitespace().collect();
        if parts.len() < 3 {
            continue;
        }
        let r_name = parts[0];
        let r_url = parts[1];
        let r_kind = parts[2];
        if !remote_map.contains_key(r_name) {
            remote_order.push(r_name.to_string());
            remote_map.insert(
                r_name.to_string(),
                RepoRemoteInfo {
                    name: r_name.to_string(),
                    fetch_url: String::new(),
                    push_url: String::new(),
                },
            );
        }
        if let Some(info) = remote_map.get_mut(r_name) {
            if r_kind == "(fetch)" {
                info.fetch_url = redact_url(r_url);
            } else if r_kind == "(push)" {
                info.push_url = redact_url(r_url);
            }
        }
    }
    let remotes: Vec<RepoRemoteInfo> = remote_order
        .into_iter()
        .filter_map(|n| remote_map.remove(&n))
        .collect();

    let head = if head_raw.is_empty() {
        None
    } else {
        let parts: Vec<&str> = head_raw.split('\x1f').collect();
        let sha = parts.first().copied().unwrap_or("");
        if sha.is_empty() {
            None
        } else {
            Some(RepoHeadSummary {
                sha: sha.to_string(),
                author: parts.get(1).copied().unwrap_or("").to_string(),
                email: parts.get(2).copied().unwrap_or("").to_string(),
                date: parts.get(3).copied().unwrap_or("").to_string(),
                subject: if parts.len() > 4 {
                    parts[4..].join("\x1f")
                } else {
                    String::new()
                },
            })
        }
    };

    let mut total_kb = 0u64;
    let mut has_size = false;
    for l in objects_raw.lines() {
        if let Some(v) = l
            .strip_prefix("size:")
            .or_else(|| l.strip_prefix("size-pack:"))
            .or_else(|| l.strip_prefix("size-garbage:"))
        {
            if let Ok(kb) = v.trim().parse::<u64>() {
                total_kb += kb;
                has_size = true;
            }
        }
    }

    let last_fetch_ms = fs::metadata(Path::new(&common_dir).join("FETCH_HEAD"))
        .ok()
        .map(|m| mtime_ms(&m));

    let wt_count = worktrees_raw
        .lines()
        .filter(|l| l.starts_with("worktree "))
        .count()
        .max(1);

    Ok(RepoDetails {
        path: repo_path.clone(),
        top_level: if top_level_raw.is_empty() {
            repo_path
        } else {
            top_level_raw
        },
        git_dir,
        common_dir,
        is_bare: is_bare_raw == "true",
        branch: if branch_raw.is_empty() {
            "unknown".to_string()
        } else {
            branch_raw
        },
        upstream: if upstream_raw.is_empty() {
            None
        } else {
            Some(upstream_raw)
        },
        default_branch: if default_branch_raw.is_empty() {
            None
        } else {
            Some(
                default_branch_raw
                    .strip_prefix("origin/")
                    .unwrap_or(&default_branch_raw)
                    .to_string(),
            )
        },
        head,
        remotes,
        user: RepoUserConfig {
            name: all_config
                .iter()
                .find(|c| c.key.eq_ignore_ascii_case("user.name"))
                .cloned(),
            email: all_config
                .iter()
                .find(|c| c.key.eq_ignore_ascii_case("user.email"))
                .cloned(),
        },
        author_ident: strip_ident_date(author_res),
        committer_ident: strip_ident_date(committer_res),
        ident_error: if ident_err {
            Some("Git has no author identity for this repository (user.name / user.email are not set).".to_string())
        } else {
            None
        },
        counts: RepoCounts {
            local_branches: if local_refs.is_empty() {
                0
            } else {
                local_refs.lines().count()
            },
            remote_branches: if remote_refs.is_empty() {
                0
            } else {
                remote_refs
                    .lines()
                    .filter(|r| !r.ends_with("/HEAD"))
                    .count()
            },
            tags: if tag_refs.is_empty() {
                0
            } else {
                tag_refs.lines().count()
            },
            stashes: if stash_list_raw.is_empty() {
                0
            } else {
                stash_list_raw.lines().count()
            },
            worktrees: wt_count,
        },
        last_fetch_ms,
        size_bytes: if has_size {
            Some(total_kb * 1024)
        } else {
            None
        },
        highlights,
        all_config,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_porcelain_v2_branch_and_entries() {
        let raw = concat!(
            "# branch.oid abc123\0",
            "# branch.head main\0",
            "# branch.upstream origin/main\0",
            "# branch.ab +2 -1\0",
            "1 .M N... 100644 100644 100644 aaa bbb src/main.rs\0",
            "2 R. N... 100644 100644 100644 aaa bbb R100 new name.txt\0old name.txt\0",
            "? untracked file.txt\0"
        );
        let (branch, upstream, ahead, behind, head, changes) =
            parse_porcelain_v2_z("repo", raw);
        assert_eq!(branch, "main");
        assert_eq!(upstream.as_deref(), Some("origin/main"));
        assert_eq!(ahead, 2);
        assert_eq!(behind, 1);
        assert_eq!(head, "abc123");
        assert_eq!(changes.len(), 3);

        assert_eq!(changes[0].path, "new name.txt");
        assert_eq!(changes[0].old_path.as_deref(), Some("old name.txt"));
        assert_eq!(changes[0].status, "R");
        assert!(changes[0].staged);
        assert!(!changes[0].unstaged);

        assert_eq!(changes[1].path, "src/main.rs");
        assert_eq!(changes[1].status, "M");
        assert!(changes[1].unstaged);

        assert_eq!(changes[2].path, "untracked file.txt");
        assert!(changes[2].untracked);
        assert_eq!(changes[2].status, "?");
    }

    #[test]
    fn parses_porcelain_v2_unborn_and_detached() {
        let unborn = "# branch.oid (initial)\0# branch.head main\0";
        let (branch, upstream, ahead, behind, head, changes) =
            parse_porcelain_v2_z("repo", unborn);
        assert_eq!(branch, "main");
        assert!(upstream.is_none());
        assert_eq!(ahead, 0);
        assert_eq!(behind, 0);
        assert!(head.is_empty());
        assert!(changes.is_empty());

        let detached = "# branch.oid deadbeef\0# branch.head (detached)\0";
        let (branch, _, _, _, head, _) = parse_porcelain_v2_z("repo", detached);
        assert_eq!(branch, "HEAD (detached)");
        assert_eq!(head, "deadbeef");
    }
}
