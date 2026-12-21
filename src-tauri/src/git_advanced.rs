use crate::git_runner::{assert_safe_ref, run_blocking, run_git, run_git_full, run_git_raw};
use crate::types::*;
use std::collections::HashMap;

fn truncate_err(msg: &str) -> String {
    if msg.chars().count() > 800 {
        let s: String = msg.chars().take(800).collect();
        format!("{}…", s)
    } else {
        msg.to_string()
    }
}

fn fail_op(err: String, summary: &str) -> GitOpResult {
    GitOpResult {
        ok: false,
        summary: summary.to_string(),
        error: Some(truncate_err(&err)),
        conflicts: None,
        noop: None,
    }
}

fn require_stash(repo_path: &str, stash: &StashRef) -> Result<String, String> {
    let valid_sha = (7..=64).contains(&stash.sha.len())
        && stash.sha.chars().all(|c| c.is_ascii_hexdigit());
    if !valid_sha {
        return Err("Invalid stash reference.".to_string());
    }
    let ref_name = format!("stash@{{{}}}", stash.index);
    let current = run_git(repo_path, &["rev-parse", "--verify", "--quiet", &ref_name])
        .unwrap_or_default()
        .trim()
        .to_string();
    if current.is_empty() || !current.eq_ignore_ascii_case(&stash.sha) {
        return Err(
            "The stash list changed (another window or a command line?). Refresh and try again."
                .to_string(),
        );
    }
    Ok(ref_name)
}

#[tauri::command]
pub async fn stash_list(repo_path: String) -> Result<Vec<StashEntry>, String> {
    run_blocking(move || stash_list_sync(repo_path)).await?
}

fn stash_list_sync(repo_path: String) -> Result<Vec<StashEntry>, String> {
    let out = run_git(&repo_path, &["stash", "list", "--format=%gd%x1f%H%x1f%ct%x1f%gs"])?;
    let mut entries = Vec::new();
    for line in out.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.split('\x1f').collect();
        let ref_str = parts.first().copied().unwrap_or("");
        let sha = parts.get(1).copied().unwrap_or("");
        let ts = parts.get(2).copied().unwrap_or("0");
        let subject = parts.get(3).copied().unwrap_or("");
        let idx_str = ref_str
            .strip_prefix("stash@{")
            .and_then(|s| s.strip_suffix('}'));
        let Some(idx) = idx_str.and_then(|s| s.parse::<usize>().ok()) else {
            continue;
        };
        if sha.is_empty() {
            continue;
        }
        let (branch, message) = if let Some(rest) = subject
            .strip_prefix("WIP on ")
            .or_else(|| subject.strip_prefix("On "))
        {
            if let Some((b, m)) = rest.split_once(": ") {
                (b.to_string(), m.to_string())
            } else {
                (String::new(), subject.to_string())
            }
        } else {
            (String::new(), subject.to_string())
        };

        entries.push(StashEntry {
            index: idx,
            stash_ref: ref_str.to_string(),
            sha: sha.to_string(),
            message,
            branch,
            timestamp: ts.parse::<i64>().unwrap_or(0),
        });
    }
    Ok(entries)
}

#[tauri::command]
pub async fn stash_push(repo_path: String, options: Option<StashPushOptions>) -> GitOpResult {
    run_blocking(move || stash_push_sync(repo_path, options))
        .await
        .unwrap_or_else(|e| fail_op(e, "Stash failed"))
}

fn stash_push_sync(repo_path: String, options: Option<StashPushOptions>) -> GitOpResult {
    let opts = options.unwrap_or_default();
    let mut args = vec!["stash", "push"];
    if opts.include_untracked {
        args.push("--include-untracked");
    }
    let msg_owned = opts.message.as_deref().unwrap_or("").trim().to_string();
    if !msg_owned.is_empty() {
        args.push("-m");
        args.push(&msg_owned);
    }

    match run_git_full(&repo_path, &args) {
        Ok((stdout, _)) => {
            if stdout.to_lowercase().contains("no local changes to save") {
                GitOpResult {
                    ok: true,
                    summary: if opts.include_untracked {
                        "No local changes to stash.".to_string()
                    } else {
                        "No tracked changes to stash (tick \"Include untracked files\" to stash new files).".to_string()
                    },
                    error: None,
                    conflicts: None,
                    noop: Some(true),
                }
            } else {
                GitOpResult {
                    ok: true,
                    summary: "Stashed working changes.".to_string(),
                    error: None,
                    conflicts: None,
                    noop: None,
                }
            }
        }
        Err(e) => fail_op(e, "Stash failed"),
    }
}

fn apply_or_pop(repo_path: &str, stash: &StashRef, verb: &str) -> GitOpResult {
    let ref_name = match require_stash(repo_path, stash) {
        Ok(r) => r,
        Err(e) => return fail_op(e, &format!("Stash {} failed", verb)),
    };

    match run_git_raw(repo_path, &["stash", verb, &ref_name], None) {
        Ok(res) if res.success => GitOpResult {
            ok: true,
            summary: if verb == "pop" {
                format!("Popped {} (removed from the stash list).", ref_name)
            } else {
                format!("Applied {} (kept in the stash list).", ref_name)
            },
            error: None,
            conflicts: None,
            noop: None,
        },
        Ok(res) => {
            let stdout = String::from_utf8_lossy(&res.stdout).to_string();
            let text = if !res.stderr.trim().is_empty() {
                res.stderr.trim().to_string()
            } else {
                stdout.trim().to_string()
            };
            let all_lower = format!("{}\n{}", stdout, text).to_lowercase();
            let conflicts = all_lower.contains("conflict")
                || all_lower.contains("needs merge")
                || all_lower.contains("unmerged");
            GitOpResult {
                ok: false,
                summary: if conflicts {
                    format!(
                        "{} applied with conflicts. The stash was kept. Resolve the conflicts in the Changes tab.",
                        ref_name
                    )
                } else {
                    format!("Stash {} failed", verb)
                },
                error: Some(truncate_err(&text)),
                conflicts: Some(conflicts),
                noop: None,
            }
        }
        Err(e) => fail_op(e, &format!("Stash {} failed", verb)),
    }
}

#[tauri::command]
pub async fn stash_apply(repo_path: String, stash: StashRef) -> GitOpResult {
    run_blocking(move || apply_or_pop(&repo_path, &stash, "apply"))
        .await
        .unwrap_or_else(|e| fail_op(e, "Stash apply failed"))
}

#[tauri::command]
pub async fn stash_pop(repo_path: String, stash: StashRef) -> GitOpResult {
    run_blocking(move || apply_or_pop(&repo_path, &stash, "pop"))
        .await
        .unwrap_or_else(|e| fail_op(e, "Stash pop failed"))
}

#[tauri::command]
pub async fn stash_drop(repo_path: String, stash: StashRef) -> GitOpResult {
    run_blocking(move || {
        match require_stash(&repo_path, &stash)
            .and_then(|ref_name| run_git(&repo_path, &["stash", "drop", &ref_name]).map(|_| ref_name))
        {
            Ok(ref_name) => GitOpResult {
                ok: true,
                summary: format!("Dropped {}.", ref_name),
                error: None,
                conflicts: None,
                noop: None,
            },
            Err(e) => fail_op(e, "Stash drop failed"),
        }
    })
    .await
    .unwrap_or_else(|e| fail_op(e, "Stash drop failed"))
}

#[tauri::command]
pub async fn stash_show(repo_path: String, stash: StashRef) -> Result<String, String> {
    run_blocking(move || {
        let ref_name = require_stash(&repo_path, &stash)?;
        if let Ok(out) = run_git(&repo_path, &["stash", "show", "--include-untracked", "--stat", &ref_name]) {
            return Ok(out.trim_end().to_string());
        }
        Ok(run_git(&repo_path, &["stash", "show", "--stat", &ref_name])?
            .trim_end()
            .to_string())
    })
    .await?
}

fn list_remote_names(repo_path: &str) -> Result<Vec<String>, String> {
    let out = run_git(repo_path, &["remote"])?;
    Ok(out
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect())
}

fn require_remote(repo_path: &str, remote: &str) -> Result<String, String> {
    let clean = assert_safe_ref(remote, "remote")?;
    let remotes = list_remote_names(repo_path)?;
    if !remotes.contains(&clean) {
        return Err(format!("Unknown remote: \"{}\"", clean));
    }
    Ok(clean)
}

fn require_tag_name(repo_path: &str, name: &str) -> Result<String, String> {
    let clean = assert_safe_ref(name, "tag name")?;
    let full = format!("refs/tags/{}", clean);
    if run_git(repo_path, &["check-ref-format", &full]).is_err() {
        return Err(format!("Invalid tag name: \"{}\"", clean));
    }
    Ok(clean)
}

#[tauri::command]
pub async fn tag_list(repo_path: String) -> Result<TagListResult, String> {
    run_blocking(move || tag_list_sync(repo_path)).await?
}

fn tag_list_sync(repo_path: String) -> Result<TagListResult, String> {
    let format = "%(refname)%1f%(objecttype)%1f%(objectname)%1f%(*objectname)%1f%(creatordate:unix)%1f%(taggername)%1f%(contents:subject)";
    let fmt_arg = format!("--format={}", format);
    let out = run_git(
        &repo_path,
        &["for-each-ref", "--sort=-creatordate", &fmt_arg, "refs/tags"],
    )?;
    let remotes = list_remote_names(&repo_path).unwrap_or_default();
    let upstream_remote = run_git(
        &repo_path,
        &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
    )
    .unwrap_or_default();

    let mut tags = Vec::new();
    for line in out.lines() {
        if line.is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.split('\x1f').collect();
        let ref_name = parts.first().copied().unwrap_or("");
        let Some(short_name) = ref_name.strip_prefix("refs/tags/") else {
            continue;
        };
        let obj_type = parts.get(1).copied().unwrap_or("");
        let object_sha = parts.get(2).copied().unwrap_or("").to_string();
        let peeled = parts.get(3).copied().unwrap_or("");
        let ts = parts.get(4).copied().unwrap_or("0").parse::<i64>().unwrap_or(0);
        let tagger = parts.get(5).copied().unwrap_or("");
        let subject = if parts.len() > 6 {
            parts[6..].join("\x1f")
        } else {
            String::new()
        };
        let annotated = obj_type == "tag";
        let commit_sha = if annotated && !peeled.is_empty() {
            peeled.to_string()
        } else {
            object_sha.clone()
        };
        tags.push(TagEntry {
            name: short_name.to_string(),
            annotated,
            object_sha,
            commit_sha,
            timestamp: ts,
            tagger: if annotated && !tagger.is_empty() {
                Some(tagger.to_string())
            } else {
                None
            },
            subject,
        });
    }

    let from_upstream = upstream_remote
        .trim()
        .split('/')
        .next()
        .unwrap_or("")
        .to_string();
    let default_remote = if !from_upstream.is_empty() && remotes.contains(&from_upstream) {
        Some(from_upstream)
    } else if remotes.iter().any(|r| r == "origin") {
        Some("origin".to_string())
    } else {
        remotes.first().cloned()
    };

    Ok(TagListResult {
        tags,
        remotes,
        default_remote,
    })
}

#[tauri::command]
pub async fn tag_list_remote(repo_path: String, remote: String) -> Result<HashMap<String, String>, String> {
    run_blocking(move || tag_list_remote_sync(&repo_path, &remote)).await?
}

fn tag_list_remote_sync(repo_path: &str, remote: &str) -> Result<HashMap<String, String>, String> {
    let name = require_remote(repo_path, remote)?;
    let out = run_git(repo_path, &["ls-remote", "--tags", "--refs", &name])?;
    let mut result = HashMap::new();
    for line in out.lines() {
        let trimmed = line.trim();
        if let Some((sha, ref_part)) = trimmed.split_once('\t') {
            if let Some(tag_name) = ref_part.strip_prefix("refs/tags/") {
                if sha.len() >= 40 && sha.chars().all(|c| c.is_ascii_hexdigit()) {
                    result.insert(tag_name.to_string(), sha.to_string());
                }
            }
        }
    }
    Ok(result)
}

#[tauri::command]
pub async fn tag_create(repo_path: String, req: CreateTagRequest) -> GitOpResult {
    run_blocking(move || {
        let res: Result<GitOpResult, String> = (|| {
            let name = require_tag_name(&repo_path, &req.name)?;
            let target_raw = req.target.as_deref().unwrap_or("HEAD");
            let target = assert_safe_ref(if target_raw.trim().is_empty() { "HEAD" } else { target_raw }, "commit")?;
            let target_commit = format!("{}^{{commit}}", target);
            let sha = run_git(&repo_path, &["rev-parse", "--verify", "--quiet", &target_commit])
                .map_err(|_| format!("\"{}\" is not a commit in this repository.", target))?
                .trim()
                .to_string();

            let msg = req.message.as_deref().unwrap_or("").trim().to_string();
            if msg.is_empty() {
                run_git(&repo_path, &["tag", &name, &sha])?;
            } else {
                run_git(&repo_path, &["tag", "-a", "-m", &msg, &name, &sha])?;
            }
            let short: String = sha.chars().take(7).collect();
            Ok(GitOpResult {
                ok: true,
                summary: format!(
                    "Created {} tag {} at {}.",
                    if msg.is_empty() { "lightweight" } else { "annotated" },
                    name,
                    short
                ),
                error: None,
                conflicts: None,
                noop: None,
            })
        })();
        res.unwrap_or_else(|e| fail_op(e, "Could not create the tag"))
    })
    .await
    .unwrap_or_else(|e| fail_op(e, "Could not create the tag"))
}

#[tauri::command]
pub async fn tag_delete(repo_path: String, name: String) -> GitOpResult {
    run_blocking(move || {
        match require_tag_name(&repo_path, &name)
            .and_then(|clean| run_git(&repo_path, &["tag", "-d", &clean]).map(|_| clean))
        {
            Ok(clean) => GitOpResult {
                ok: true,
                summary: format!("Deleted local tag {}.", clean),
                error: None,
                conflicts: None,
                noop: None,
            },
            Err(e) => fail_op(e, "Could not delete the tag"),
        }
    })
    .await
    .unwrap_or_else(|e| fail_op(e, "Could not delete the tag"))
}

#[tauri::command]
pub async fn tag_push(repo_path: String, remote: String, name: String) -> GitOpResult {
    run_blocking(move || {
        let res: Result<GitOpResult, String> = (|| {
            let remote_name = require_remote(&repo_path, &remote)?;
            let clean = require_tag_name(&repo_path, &name)?;
            let refspec = format!("refs/tags/{}:refs/tags/{}", clean, clean);
            run_git(&repo_path, &["push", &remote_name, &refspec])?;
            Ok(GitOpResult {
                ok: true,
                summary: format!("Pushed tag {} to {}.", clean, remote_name),
                error: None,
                conflicts: None,
                noop: None,
            })
        })();
        res.unwrap_or_else(|e| fail_op(e, "Could not push the tag"))
    })
    .await
    .unwrap_or_else(|e| fail_op(e, "Could not push the tag"))
}

#[tauri::command]
pub async fn tag_delete_remote(repo_path: String, remote: String, name: String) -> GitOpResult {
    run_blocking(move || {
        let res: Result<GitOpResult, String> = (|| {
            let remote_name = require_remote(&repo_path, &remote)?;
            let clean = require_tag_name(&repo_path, &name)?;
            let remote_tags = tag_list_remote_sync(&repo_path, &remote_name)?;
            if !remote_tags.contains_key(&clean) {
                return Ok(GitOpResult {
                    ok: false,
                    summary: "Could not delete the remote tag".to_string(),
                    error: Some(format!("Tag {} does not exist on {}.", clean, remote_name)),
                    conflicts: None,
                    noop: None,
                });
            }
            let ref_arg = format!("refs/tags/{}", clean);
            run_git(&repo_path, &["push", &remote_name, "--delete", &ref_arg])?;
            Ok(GitOpResult {
                ok: true,
                summary: format!("Deleted tag {} on {}.", clean, remote_name),
                error: None,
                conflicts: None,
                noop: None,
            })
        })();
        res.unwrap_or_else(|e| fail_op(e, "Could not delete the remote tag"))
    })
    .await
    .unwrap_or_else(|e| fail_op(e, "Could not delete the remote tag"))
}

fn resolve_commit(repo_path: &str, git_ref: &str) -> Result<String, String> {
    let clean = assert_safe_ref(git_ref, "commit")?;
    let spec = format!("{}^{{commit}}", clean);
    run_git(repo_path, &["rev-parse", "--verify", "--quiet", &spec])
        .map(|s| s.trim().to_string())
        .map_err(|_| format!("\"{}\" is not a commit in this repository.", clean))
}

fn current_branch_info(repo_path: &str) -> Result<(String, bool, String), String> {
    let head_sha = run_git(repo_path, &["rev-parse", "--verify", "HEAD"])
        .map_err(|_| "This repository has no commits yet.".to_string())?
        .trim()
        .to_string();
    let abbrev = run_git(repo_path, &["rev-parse", "--abbrev-ref", "HEAD"])?
        .trim()
        .to_string();
    let detached = abbrev == "HEAD";
    let branch = if detached {
        "(detached HEAD)".to_string()
    } else {
        abbrev
    };
    Ok((branch, detached, head_sha))
}

fn count_revs(repo_path: &str, args: &[&str]) -> u64 {
    let mut full = vec!["rev-list", "--count"];
    full.extend_from_slice(args);
    run_git(repo_path, &full)
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(0)
}

fn dirty_tracked(repo_path: &str) -> Vec<String> {
    run_git(repo_path, &["diff", "--name-only", "-z", "HEAD", "--"])
        .unwrap_or_default()
        .split('\0')
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .collect()
}

fn commit_parents(repo_path: &str, sha: &str) -> usize {
    let out = run_git(repo_path, &["rev-list", "--parents", "-n", "1", sha, "--"])
        .unwrap_or_default();
    out.split_whitespace().count().saturating_sub(1)
}

#[tauri::command]
pub async fn reset_preview(repo_path: String, sha: String) -> Result<ResetPreview, String> {
    run_blocking(move || reset_preview_sync(repo_path, sha)).await?
}

fn reset_preview_sync(repo_path: String, sha: String) -> Result<ResetPreview, String> {
    let resolved = resolve_commit(&repo_path, &sha)?;
    let (branch, detached, head_sha) = current_branch_info(&repo_path)?;
    let subject = run_git(&repo_path, &["log", "-1", "--format=%s", &resolved, "--"])?
        .trim()
        .to_string();
    let upstream_raw = run_git(
        &repo_path,
        &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
    )
    .unwrap_or_default()
    .trim()
    .to_string();
    let upstream = if upstream_raw.is_empty() {
        None
    } else {
        Some(upstream_raw)
    };

    let range_drop = format!("{}..HEAD", resolved);
    let range_add = format!("HEAD..{}", resolved);
    let commits_dropped = count_revs(&repo_path, &[&range_drop]);
    let commits_added = count_revs(&repo_path, &[&range_add]);
    let commits_dropped_pushed = if upstream.is_some() && !detached {
        let unpushed = count_revs(&repo_path, &[&range_drop, "--not", "@{u}"]);
        Some(commits_dropped.saturating_sub(unpushed))
    } else {
        None
    };

    let dirty = dirty_tracked(&repo_path);
    Ok(ResetPreview {
        short_sha: resolved.chars().take(7).collect(),
        sha: resolved,
        subject,
        branch,
        detached,
        upstream,
        head_sha,
        commits_dropped,
        commits_dropped_pushed,
        commits_added,
        dirty_tracked_files: dirty.len(),
        dirty_tracked_sample: dirty.into_iter().take(6).collect(),
    })
}

#[tauri::command]
pub async fn reset_branch(repo_path: String, sha: String, mode: String) -> GitOpResult {
    run_blocking(move || reset_branch_sync(repo_path, sha, mode))
        .await
        .unwrap_or_else(|e| fail_op(e, "Reset failed"))
}

fn reset_branch_sync(repo_path: String, sha: String, mode: String) -> GitOpResult {
    let res: Result<GitOpResult, String> = (|| {
        if mode != "soft" && mode != "mixed" && mode != "hard" {
            return Err(format!("Unknown reset mode: \"{}\"", mode));
        }
        let resolved = resolve_commit(&repo_path, &sha)?;
        let (branch, _detached, head_sha) = current_branch_info(&repo_path)?;
        let mode_flag = format!("--{}", mode);
        run_git(&repo_path, &["reset", &mode_flag, &resolved, "--"])?;
        let short: String = resolved.chars().take(7).collect();
        let prev_short: String = head_sha.chars().take(7).collect();
        let extra = if head_sha == resolved {
            String::new()
        } else {
            format!("Previous tip was {} (git reflog can bring it back).", prev_short)
        };
        Ok(GitOpResult {
            ok: true,
            summary: format!("Reset {} to {} ({}). {}", branch, short, mode, extra).trim().to_string(),
            error: None,
            conflicts: None,
            noop: None,
        })
    })();
    res.unwrap_or_else(|e| fail_op(e, "Reset failed"))
}

#[tauri::command]
pub async fn revert_preview(repo_path: String, sha: String) -> Result<RevertPreview, String> {
    run_blocking(move || revert_preview_sync(repo_path, sha)).await?
}

fn revert_preview_sync(repo_path: String, sha: String) -> Result<RevertPreview, String> {
    let resolved = resolve_commit(&repo_path, &sha)?;
    let (branch, detached, _) = current_branch_info(&repo_path)?;
    let subject = run_git(&repo_path, &["log", "-1", "--format=%s", &resolved, "--"])?
        .trim()
        .to_string();
    let parents = commit_parents(&repo_path, &resolved);
    let mut args = vec!["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", "-z"];
    if parents > 1 {
        args.push("-m");
        args.push("--first-parent");
    }
    args.push(&resolved);
    let files_out = run_git(&repo_path, &args)?;
    let files: Vec<String> = files_out
        .split('\0')
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .collect();
    let dirty = dirty_tracked(&repo_path);
    Ok(RevertPreview {
        short_sha: resolved.chars().take(7).collect(),
        sha: resolved,
        subject,
        branch,
        detached,
        is_merge: parents > 1,
        file_count: files.len(),
        files: files.into_iter().take(10).collect(),
        dirty_tracked_files: dirty.len(),
    })
}

#[tauri::command]
pub async fn revert_commit(repo_path: String, sha: String) -> GitOpResult {
    run_blocking(move || revert_commit_sync(repo_path, sha))
        .await
        .unwrap_or_else(|e| fail_op(e, "Revert failed"))
}

fn revert_commit_sync(repo_path: String, sha: String) -> GitOpResult {
    let resolved = match resolve_commit(&repo_path, &sha) {
        Ok(s) => s,
        Err(e) => return fail_op(e, "Revert failed"),
    };
    let parents = commit_parents(&repo_path, &resolved);
    let mut args = vec!["revert", "--no-edit"];
    if parents > 1 {
        args.push("-m");
        args.push("1");
    }
    args.push(&resolved);

    match run_git(&repo_path, &args) {
        Ok(_) => {
            let head = run_git(&repo_path, &["rev-parse", "--short", "HEAD"])
                .unwrap_or_default()
                .trim()
                .to_string();
            let short: String = resolved.chars().take(7).collect();
            GitOpResult {
                ok: true,
                summary: format!("Reverted {} in new commit {}.", short, head),
                error: None,
                conflicts: None,
                noop: None,
            }
        }
        Err(err_text) => {
            let started = run_git(&repo_path, &["rev-parse", "-q", "--verify", "REVERT_HEAD"]).is_ok();
            if !started {
                return fail_op(err_text, "Revert failed");
            }
            let conflicted: Vec<String> = run_git(
                &repo_path,
                &["diff", "--name-only", "--diff-filter=U", "-z"],
            )
            .unwrap_or_default()
            .split('\0')
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .collect();
            let _ = run_git(&repo_path, &["revert", "--abort"]);
            let short: String = resolved.chars().take(7).collect();
            GitOpResult {
                ok: false,
                summary: format!(
                    "Reverting {} conflicts with later changes, so it was cancelled and nothing was changed.",
                    short
                ),
                error: Some(if !conflicted.is_empty() {
                    format!(
                        "Conflicting files: {}",
                        conflicted.into_iter().take(8).collect::<Vec<_>>().join(", ")
                    )
                } else {
                    truncate_err(&err_text)
                }),
                conflicts: Some(true),
                noop: None,
            }
        }
    }
}

#[tauri::command]
pub async fn amend_info(repo_path: String) -> Result<AmendInfo, String> {
    run_blocking(move || amend_info_sync(&repo_path)).await?
}

fn amend_info_sync(repo_path: &str) -> Result<AmendInfo, String> {
    let (_branch, _detached, head_sha) = current_branch_info(repo_path)?;
    let message = run_git(repo_path, &["log", "-1", "--format=%B", &head_sha, "--"])?;
    let subject = run_git(repo_path, &["log", "-1", "--format=%s", &head_sha, "--"])?;
    let parents = commit_parents(repo_path, &head_sha);
    let containing = run_git(
        repo_path,
        &["for-each-ref", "--contains", &head_sha, "--format=%(refname:short)", "refs/remotes"],
    )
    .unwrap_or_default();
    let staged = run_git(repo_path, &["diff", "--cached", "--name-only", "-z"]).unwrap_or_default();

    Ok(AmendInfo {
        short_sha: head_sha.chars().take(7).collect(),
        sha: head_sha,
        subject: subject.trim().to_string(),
        message: message.trim_end().to_string(),
        is_merge: parents > 1,
        pushed_to: containing
            .lines()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty() && !l.ends_with("/HEAD"))
            .collect(),
        staged_files: staged
            .split('\0')
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .collect(),
    })
}

#[tauri::command]
pub async fn amend_commit(repo_path: String, req: AmendRequest) -> GitOpResult {
    run_blocking(move || {
        let res: Result<GitOpResult, String> = (|| {
            let info = amend_info_sync(&repo_path)?;
            let new_msg_opt = req.message.as_deref().map(|s| s.trim().to_string());
            if let Some(ref m) = new_msg_opt {
                if m.is_empty() {
                    return Err("The commit message cannot be empty.".to_string());
                }
            }
            let message_changed = new_msg_opt
                .as_deref()
                .map(|m| m != info.message.trim())
                .unwrap_or(false);

            if req.include_staged && info.staged_files.is_empty() && !message_changed {
                return Err("Nothing to amend: no staged changes and the message is unchanged.".to_string());
            }
            if !req.include_staged && !message_changed {
                return Err("Nothing to amend: the message is unchanged and staged changes are not included.".to_string());
            }

            let mut args = vec!["commit", "--amend"];
            let msg_val = new_msg_opt.unwrap_or_default();
            if message_changed {
                args.push("-m");
                args.push(&msg_val);
            } else {
                args.push("--no-edit");
            }
            if !req.include_staged {
                args.push("--only");
            }
            run_git(&repo_path, &args)?;
            let head = run_git(&repo_path, &["rev-parse", "--short", "HEAD"])?
                .trim()
                .to_string();
            let suffix = if let Some(first_remote) = info.pushed_to.first() {
                format!(". It was already on {}: pushing needs --force-with-lease.", first_remote)
            } else {
                ".".to_string()
            };
            Ok(GitOpResult {
                ok: true,
                summary: format!("Amended {} → {}{}", info.short_sha, head, suffix),
                error: None,
                conflicts: None,
                noop: None,
            })
        })();
        res.unwrap_or_else(|e| fail_op(e, "Amend failed"))
    })
    .await
    .unwrap_or_else(|e| fail_op(e, "Amend failed"))
}

fn status_code_str(c: char) -> String {
    match c {
        'A' | 'D' | 'R' | 'C' | 'M' => c.to_string(),
        _ => "M".to_string(),
    }
}

#[tauri::command]
pub async fn file_history(
    repo_path: String,
    file_path: String,
    limit: Option<usize>,
) -> Result<Vec<FileHistoryEntry>, String> {
    run_blocking(move || file_history_sync(repo_path, file_path, limit)).await?
}

fn file_history_sync(
    repo_path: String,
    file_path: String,
    limit: Option<usize>,
) -> Result<Vec<FileHistoryEntry>, String> {
    if file_path.is_empty() || file_path.contains('\0') {
        return Err("Invalid file path.".to_string());
    }
    let max = limit.unwrap_or(100).clamp(1, 2000);
    let max_str = max.to_string();
    let format = "--format=%x1e%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%at%x1f%P%x1f%D%x1f%s";
    let out = run_git(
        &repo_path,
        &["log", "--follow", "-M", "--name-status", "-n", &max_str, format, "--", &file_path],
    )?;

    let mut entries = Vec::new();
    for chunk in out.split('\x1e') {
        if chunk.trim().is_empty() {
            continue;
        }
        let (header, rest) = chunk.split_once('\n').unwrap_or((chunk, ""));
        let fields: Vec<&str> = header.split('\x1f').collect();
        let sha = fields.first().copied().unwrap_or("");
        if sha.is_empty() {
            continue;
        }
        let short_sha = fields.get(1).copied().unwrap_or("").to_string();
        let author = fields.get(2).copied().unwrap_or("").to_string();
        let email = fields.get(3).copied().unwrap_or("").to_string();
        let date_iso = fields.get(4).copied().unwrap_or("").to_string();
        let timestamp = fields.get(5).copied().unwrap_or("0").parse::<i64>().unwrap_or(0);
        let parents = fields.get(6).copied().unwrap_or("");
        let refs_raw = fields.get(7).copied().unwrap_or("");
        let subject = if fields.len() > 8 {
            fields[8..].join("\x1f")
        } else {
            String::new()
        };

        let change = rest.lines().find(|l| !l.trim().is_empty()).unwrap_or("");
        let cols: Vec<&str> = change.split('\t').collect();
        let first_ch = cols.first().and_then(|s| s.chars().next()).unwrap_or('M');
        let code = status_code_str(first_ch);
        let renamed = (code == "R" || code == "C") && cols.len() >= 3;

        entries.push(FileHistoryEntry {
            sha: sha.to_string(),
            short_sha,
            author,
            email,
            date_iso,
            timestamp,
            subject,
            refs: refs_raw
                .split(',')
                .map(|r| r.trim().to_string())
                .filter(|r| !r.is_empty())
                .collect(),
            path: if renamed {
                cols[2].to_string()
            } else {
                cols.get(1).copied().unwrap_or(&file_path).to_string()
            },
            old_path: if renamed {
                Some(cols[1].to_string())
            } else {
                None
            },
            status: code,
            parent_sha: parents.split_whitespace().next().map(|s| s.to_string()),
        });
    }
    Ok(entries)
}

const MAX_BLAME_LINES: usize = 5000;

fn parse_blame_header(line: &str) -> Option<&str> {
    let mut parts = line.split_whitespace();
    let sha = parts.next()?;
    if !(40..=64).contains(&sha.len()) || !sha.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let _orig = parts.next()?.parse::<u64>().ok()?;
    let _final_ln = parts.next()?.parse::<u64>().ok()?;
    Some(sha)
}

#[tauri::command]
pub async fn file_blame(
    repo_path: String,
    file_path: String,
    rev: Option<String>,
) -> Result<FileBlameResult, String> {
    run_blocking(move || file_blame_sync(repo_path, file_path, rev)).await?
}

fn file_blame_sync(
    repo_path: String,
    file_path: String,
    rev: Option<String>,
) -> Result<FileBlameResult, String> {
    if file_path.is_empty() || file_path.contains('\0') {
        return Err("Invalid file path.".to_string());
    }
    let range = format!("1,{}", MAX_BLAME_LINES + 1);
    let mut args = vec![
        "blame".to_string(),
        "--line-porcelain".to_string(),
        "-L".to_string(),
        range,
    ];
    if let Some(ref r) = rev {
        if !r.trim().is_empty() {
            args.push(assert_safe_ref(r, "revision")?);
        }
    }
    args.push("--".to_string());
    args.push(file_path);

    let arg_refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    let out = match run_git(&repo_path, &arg_refs) {
        Ok(s) => s,
        Err(e) => {
            if e.to_lowercase().contains("has only 0 lines") {
                return Ok(FileBlameResult {
                    commits: HashMap::new(),
                    lines: Vec::new(),
                    total_lines: 0,
                    truncated: false,
                });
            }
            return Err(e);
        }
    };
    if out.contains('\0') {
        return Err("This looks like a binary file; blame is only available for text files.".to_string());
    }

    let mut commits: HashMap<String, BlameCommit> = HashMap::new();
    let mut lines: Vec<BlameLine> = Vec::new();
    let mut total = 0usize;
    let src: Vec<&str> = out.split('\n').collect();
    let mut i = 0;
    while i < src.len() {
        let Some(sha) = parse_blame_header(src[i]) else {
            i += 1;
            continue;
        };
        i += 1;
        let mut author = String::new();
        let mut time = 0i64;
        let mut summary = String::new();
        while i < src.len() && !src[i].starts_with('\t') {
            let l = src[i];
            if let Some(a) = l.strip_prefix("author ") {
                author = a.to_string();
            } else if let Some(t) = l.strip_prefix("author-time ") {
                time = t.trim().parse::<i64>().unwrap_or(0);
            } else if let Some(s) = l.strip_prefix("summary ") {
                summary = s.to_string();
            }
            i += 1;
        }
        let content = src
            .get(i)
            .copied()
            .unwrap_or("\t")
            .strip_prefix('\t')
            .unwrap_or("")
            .trim_end_matches('\r')
            .to_string();
        i += 1;
        total += 1;
        if !commits.contains_key(sha) {
            commits.insert(
                sha.to_string(),
                BlameCommit {
                    author,
                    timestamp: time,
                    summary,
                    uncommitted: sha.chars().all(|c| c == '0'),
                },
            );
        }
        if lines.len() < MAX_BLAME_LINES {
            lines.push(BlameLine {
                sha: sha.to_string(),
                content,
            });
        }
    }

    let truncated = total > lines.len();
    Ok(FileBlameResult {
        commits,
        lines,
        total_lines: total,
        truncated,
    })
}
