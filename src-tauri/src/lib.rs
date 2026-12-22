mod git_advanced;
mod git_core;
mod git_runner;
mod shell_ops;
mod text_file;
mod types;

use shell_ops::AppState;
use tauri::{Emitter, Manager, WindowEvent};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(AppState::default())
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let state = window.state::<AppState>();
                let is_dirty = state.editor_dirty.lock().map(|d| *d).unwrap_or(false);
                let allowed = state.allow_close.lock().map(|a| *a).unwrap_or(false);
                if is_dirty && !allowed {
                    api.prevent_close();
                    let _ = window.app_handle().emit("editor-close-requested", ());
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            shell_ops::get_platform,
            shell_ops::check_git,
            shell_ops::get_initial_root,
            shell_ops::open_root_in_new_window,
            shell_ops::set_theme_source,
            shell_ops::show_window,
            shell_ops::show_in_explorer,
            shell_ops::open_terminal,
            shell_ops::open_file_external,
            shell_ops::stat_file,
            shell_ops::save_file,
            shell_ops::set_editor_dirty,
            shell_ops::allow_window_close,
            shell_ops::set_zoom,
            git_core::scan_workspace,
            git_core::scan_repos,
            git_core::watch_workspace,
            git_core::get_repo_commits,
            git_core::search_repo_commits,
            git_core::get_commit_files,
            git_core::list_repo_files,
            git_core::get_repo_refs,
            git_core::get_diff,
            git_core::get_diff_text,
            git_core::read_file,
            git_core::stage_files,
            git_core::unstage_files,
            git_core::discard_files,
            git_core::commit_across_repos,
            git_core::commit_staged_across_repos,
            git_core::stage_all,
            git_core::unstage_all,
            git_core::ignore_pattern,
            git_core::set_skip_worktree,
            git_core::get_skip_worktree_files,
            git_core::remote_action,
            git_core::push_commits,
            git_core::get_push_preview,
            git_core::fetch_all_repos,
            git_core::sync_repositories,
            git_core::get_repo_branches,
            git_core::prune_remote_branches,
            git_core::get_repo_details,
            git_core::checkout_branch,
            git_core::checkout_branch_across_repos,
            git_core::delete_local_branch,
            git_core::cherry_pick_commits,
            git_core::checkout_file_from_ref,
            git_core::checkout_files_from_ref,
            git_core::compare_branches,
            git_advanced::file_history,
            git_advanced::file_blame,
            git_advanced::amend_info,
            git_advanced::amend_commit,
            git_advanced::reset_preview,
            git_advanced::reset_branch,
            git_advanced::revert_preview,
            git_advanced::revert_commit,
            git_advanced::tag_list,
            git_advanced::tag_list_remote,
            git_advanced::tag_create,
            git_advanced::tag_delete,
            git_advanced::tag_push,
            git_advanced::tag_delete_remote,
            git_advanced::stash_list,
            git_advanced::stash_push,
            git_advanced::stash_apply,
            git_advanced::stash_pop,
            git_advanced::stash_drop,
            git_advanced::stash_show,
        ])
        .run(tauri::generate_context!())
        .expect("error while running GitSangam");
}
