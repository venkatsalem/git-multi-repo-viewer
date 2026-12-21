use crate::git_runner::{git_executable, run_blocking, run_git_raw};
use crate::text_file::{
    apply_eol, encode_text, hash_bytes, mtime_ms, resolve_repo_file, write_in_place,
    RepoFileErrorKind, MAX_EDIT_FILE_BYTES,
};
use crate::types::*;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[derive(Default)]
pub struct AppState {
    pub initial_root: Mutex<Option<String>>,
    pub editor_dirty: Mutex<bool>,
    pub editor_label: Mutex<Option<String>>,
    pub allow_close: Mutex<bool>,
    pub repo_paths: Arc<Mutex<HashSet<String>>>,
    pub path_locks: Arc<Mutex<HashMap<String, Arc<Mutex<()>>>>>,
    pub watcher_stop: Mutex<Option<std::sync::mpsc::Sender<()>>>,
    /// Cached (workspace root, discovered repository paths). Workspace scans reuse
    /// this instead of walking the directory tree every 15 seconds; a manual
    /// refresh passes `rediscover = true` to pick up newly added repositories.
    pub discovered_repos: Mutex<Option<(String, Vec<String>)>>,
}

fn path_key(p: &Path) -> String {
    let s = p.to_string_lossy().to_string();
    if cfg!(any(target_os = "windows", target_os = "macos")) {
        s.to_lowercase()
    } else {
        s
    }
}

pub fn load_last_workspace_root(app: &AppHandle) -> Option<String> {
    let dir = app.path().app_data_dir().ok()?;
    let file = dir.join("workspace-state.json");
    let raw = fs::read_to_string(file).ok()?;
    let parsed: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let candidate = parsed.get("lastRootPath")?.as_str()?.trim().to_string();
    if !candidate.is_empty() && Path::new(&candidate).is_dir() {
        Some(candidate)
    } else {
        None
    }
}

pub fn save_last_workspace_root(app: &AppHandle, root_path: &str) {
    let clean = root_path.trim();
    if clean.is_empty() || !Path::new(clean).is_dir() {
        return;
    }
    if let Ok(dir) = app.path().app_data_dir() {
        let _ = fs::create_dir_all(&dir);
        let file = dir.join("workspace-state.json");
        let body = serde_json::json!({ "lastRootPath": clean });
        let _ = fs::write(file, serde_json::to_string_pretty(&body).unwrap_or_default());
    }
}

#[tauri::command]
pub fn get_platform() -> String {
    #[cfg(target_os = "windows")]
    {
        "win32".to_string()
    }
    #[cfg(target_os = "macos")]
    {
        "darwin".to_string()
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        "linux".to_string()
    }
}

#[tauri::command]
pub async fn check_git() -> GitAvailability {
    run_blocking(|| {
        let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
        let home_str = home.to_string_lossy().to_string();
        match run_git_raw(&home_str, &["--version"], None) {
            Ok(res) if res.success => GitAvailability {
                ok: true,
                version: Some(String::from_utf8_lossy(&res.stdout).trim().to_string()),
                error: None,
            },
            Ok(res) => {
                let mut message = res.stderr.trim().to_string();
                if message.is_empty() {
                    message = format!("{} --version failed", git_executable());
                }
                #[cfg(target_os = "macos")]
                if message.to_lowercase().contains("xcrun")
                    || message.to_lowercase().contains("xcode-select")
                    || message.to_lowercase().contains("developer")
                {
                    message = "Git is not installed. Run \"xcode-select --install\" in Terminal, or install Git with Homebrew (\"brew install git\").".to_string();
                }
                GitAvailability {
                    ok: false,
                    version: None,
                    error: Some(message),
                }
            }
            Err(e) => GitAvailability {
                ok: false,
                version: None,
                error: Some(e),
            },
        }
    })
    .await
    .unwrap_or_else(|e| GitAvailability {
        ok: false,
        version: None,
        error: Some(e),
    })
}

#[tauri::command]
pub fn get_initial_root(app: AppHandle, state: State<AppState>) -> InitialRootResult {
    if let Ok(guard) = state.initial_root.lock() {
        if let Some(ref explicit) = *guard {
            if Path::new(explicit).is_dir() {
                return InitialRootResult {
                    root_path: explicit.clone(),
                    is_explicit: true,
                };
            }
        }
    }

    for arg in std::env::args().skip(1) {
        if arg.starts_with('-') || arg == "." {
            continue;
        }
        let p = Path::new(&arg);
        if p.is_dir() {
            return InitialRootResult {
                root_path: fs::canonicalize(p)
                    .unwrap_or_else(|_| p.to_path_buf())
                    .to_string_lossy()
                    .to_string(),
                is_explicit: true,
            };
        }
    }

    if let Some(last) = load_last_workspace_root(&app) {
        return InitialRootResult {
            root_path: last,
            is_explicit: true,
        };
    }

    let home = dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .to_string_lossy()
        .to_string();
    InitialRootResult {
        root_path: home,
        is_explicit: false,
    }
}

#[tauri::command]
pub fn open_root_in_new_window(root_path: String) -> Result<(), String> {
    if root_path.trim().is_empty() {
        return Ok(());
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    Command::new(exe)
        .arg(&root_path)
        .spawn()
        .map_err(|e| format!("Failed to open new window: {}", e))?;
    Ok(())
}

#[tauri::command]
pub fn set_theme_source(window: tauri::WebviewWindow, source: String) -> Result<(), String> {
    let theme = match source.as_str() {
        "dark" => Some(tauri::Theme::Dark),
        "light" => Some(tauri::Theme::Light),
        _ => None,
    };
    window.set_theme(theme).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn show_window(window: tauri::WebviewWindow) -> Result<(), String> {
    window.show().map_err(|e| e.to_string())
}

#[cfg(target_os = "windows")]
fn windows_explorer_select_arg(path: &str) -> String {
    // Explorer expects native backslashes and `/select,"<path>"` quoting;
    // forwarding mixed separators or a quoted whole switch opens the wrong folder.
    format!("/select,\"{}\"", path.replace('/', "\\"))
}

#[tauri::command]
pub fn show_in_explorer(target_path: String, is_file: Option<bool>) -> Result<(), String> {
    if target_path.trim().is_empty() {
        return Ok(());
    }
    #[cfg(target_os = "windows")]
    let normalized = target_path.replace('/', "\\");
    #[cfg(not(target_os = "windows"))]
    let normalized = target_path.clone();

    let p = Path::new(&normalized);
    let treat_as_file = is_file.unwrap_or(false) || (p.exists() && p.is_file());

    #[cfg(target_os = "windows")]
    {
        if treat_as_file && p.exists() {
            Command::new("explorer.exe")
                .raw_arg(windows_explorer_select_arg(&normalized))
                .spawn()
                .map_err(|e| e.to_string())?;
        } else {
            let dir = if p.is_dir() {
                p
            } else {
                p.parent().unwrap_or(p)
            };
            let _ = open::that(dir);
        }
        Ok(())
    }

    #[cfg(target_os = "macos")]
    {
        if treat_as_file && p.exists() {
            Command::new("open")
                .args(["-R", &normalized])
                .spawn()
                .map_err(|e| e.to_string())?;
        } else {
            let dir = if p.is_dir() {
                p
            } else {
                p.parent().unwrap_or(p)
            };
            let _ = open::that(dir);
        }
        Ok(())
    }

    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        let dir = if p.is_dir() {
            p
        } else {
            p.parent().unwrap_or(p)
        };
        open::that(dir).map_err(|e| e.to_string())
    }
}

#[tauri::command]
pub fn open_terminal(target_path: String) -> Result<(), String> {
    if target_path.trim().is_empty() {
        return Ok(());
    }
    let p = Path::new(&target_path);
    let dir = if p.is_dir() {
        p.to_path_buf()
    } else {
        p.parent().unwrap_or(p).to_path_buf()
    };
    let dir_str = dir.to_string_lossy().to_string();

    #[cfg(target_os = "windows")]
    {
        if Command::new("wt.exe").args(["-d", &dir_str]).spawn().is_err() {
            let mut cmd = Command::new("cmd.exe");
            cmd.args(["/c", "start", "cmd.exe", "/K"])
                .current_dir(&dir)
                .creation_flags(0x08000000);
            let _ = cmd.spawn();
        }
        Ok(())
    }

    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .args(["-a", "Terminal", &dir_str])
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        Command::new("x-terminal-emulator")
            .current_dir(&dir)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }
}

const BLOCKED_OPEN_EXTS: &[&str] = &[
    ".bat", ".cmd", ".exe", ".com", ".scr", ".pif", ".cpl", ".msc", ".msi", ".msp", ".mst", ".vb",
    ".vbs", ".vbe", ".js", ".jse", ".ws", ".wsf", ".wsh", ".hta", ".lnk", ".url", ".scf", ".reg",
    ".ps1", ".psm1", ".psd1", ".ps1xml", ".psc1", ".application", ".appref-ms", ".gadget",
    ".settingcontent-ms", ".library-ms", ".inf", ".ins", ".isp", ".jar", ".py", ".pyw", ".pyz",
    ".rb", ".pl", ".php", ".diagcab", ".xll", ".chm", ".command", ".app", ".tool", ".terminal",
    ".workflow", ".action", ".pkg", ".dmg", ".scpt", ".applescript", ".webloc", ".inetloc",
    ".fileloc",
];

#[tauri::command]
pub async fn open_file_external(
    state: State<'_, AppState>,
    repo_path: String,
    file_path: String,
) -> Result<OpenExternalResult, String> {
    let repo_paths = Arc::clone(&state.repo_paths);
    run_blocking(move || {
        let allowed = repo_paths
            .lock()
            .map(|s| {
                if s.is_empty() {
                    true
                } else {
                    let canon =
                        fs::canonicalize(&repo_path).unwrap_or_else(|_| PathBuf::from(&repo_path));
                    s.contains(&path_key(&canon)) || s.contains(&path_key(Path::new(&repo_path)))
                }
            })
            .unwrap_or(true);

        if !allowed {
            return OpenExternalResult {
                ok: false,
                error: Some("This repository is not open in this window.".to_string()),
                revealed: None,
            };
        }

        match resolve_repo_file(&repo_path, &file_path) {
            Ok(abs) => {
                let ext = abs
                    .extension()
                    .map(|e| format!(".{}", e.to_string_lossy().to_lowercase()))
                    .unwrap_or_default();
                if BLOCKED_OPEN_EXTS.contains(&ext.as_str()) {
                    let _ = show_in_explorer(abs.to_string_lossy().to_string(), Some(true));
                    return OpenExternalResult {
                        ok: true,
                        error: None,
                        revealed: Some(true),
                    };
                }
                match open::that(&abs) {
                    Ok(()) => OpenExternalResult {
                        ok: true,
                        error: None,
                        revealed: None,
                    },
                    Err(e) => OpenExternalResult {
                        ok: false,
                        error: Some(e.to_string()),
                        revealed: None,
                    },
                }
            }
            Err(e) => OpenExternalResult {
                ok: false,
                error: Some(e.message),
                revealed: None,
            },
        }
    })
    .await
}

#[tauri::command]
pub async fn stat_file(repo_path: String, file_path: String) -> FileStatResult {
    run_blocking(move || match resolve_repo_file(&repo_path, &file_path) {
        Ok(abs) => match fs::metadata(&abs) {
            Ok(meta) => FileStatResult {
                exists: true,
                mtime_ms: Some(mtime_ms(&meta)),
                size: Some(meta.len()),
            },
            Err(_) => FileStatResult {
                exists: false,
                mtime_ms: None,
                size: None,
            },
        },
        Err(_) => FileStatResult {
            exists: false,
            mtime_ms: None,
            size: None,
        },
    })
    .await
    .unwrap_or(FileStatResult {
        exists: false,
        mtime_ms: None,
        size: None,
    })
}

#[tauri::command]
pub async fn save_file(
    app: AppHandle,
    state: State<'_, AppState>,
    req: SaveFileRequest,
) -> Result<SaveFileResult, String> {
    let path_locks = Arc::clone(&state.path_locks);
    run_blocking(move || {
        let abs_path = match resolve_repo_file(&req.repo_path, &req.file_path) {
            Ok(p) => p,
            Err(e) => {
                if e.kind == RepoFileErrorKind::Missing {
                    return SaveFileResult::Conflict {
                        disk: ConflictDisk {
                            exists: false,
                            hash: None,
                        },
                    };
                }
                return SaveFileResult::Error {
                    message: e.message,
                    code: None,
                };
            }
        };

        let key = path_key(&abs_path);
        let lock = {
            let mut map = path_locks.lock().unwrap();
            map.entry(key)
                .or_insert_with(|| Arc::new(Mutex::new(())))
                .clone()
        };
        let _guard = lock.lock().unwrap();

        let cur = match fs::read(&abs_path) {
            Ok(b) => b,
            Err(e) => {
                if e.kind() == std::io::ErrorKind::NotFound {
                    return SaveFileResult::Conflict {
                        disk: ConflictDisk {
                            exists: false,
                            hash: None,
                        },
                    };
                }
                return SaveFileResult::Error {
                    message: format!("Could not save: {}", e),
                    code: None,
                };
            }
        };

        if cur.len() > MAX_EDIT_FILE_BYTES {
            return SaveFileResult::Error {
                message: "The file is too large to edit.".to_string(),
                code: None,
            };
        }

        let cur_hash = hash_bytes(&cur);
        if !req.force && cur_hash != req.expected_hash {
            return SaveFileResult::Conflict {
                disk: ConflictDisk {
                    exists: true,
                    hash: Some(cur_hash),
                },
            };
        }

        let text = apply_eol(&req.content, &req.eol);
        let (encoded, used_encoding) = encode_text(&text, &req.encoding);
        if used_encoding != req.encoding && !req.allow_encoding_change {
            return SaveFileResult::Unencodable;
        }

        if let Err(e) = write_in_place(&abs_path, &encoded) {
            return SaveFileResult::Error {
                message: format!("Could not save: {}", e),
                code: None,
            };
        }

        let meta_fs = match fs::metadata(&abs_path) {
            Ok(m) => m,
            Err(e) => {
                return SaveFileResult::Error {
                    message: format!("Saved, but failed to stat file: {}", e),
                    code: None,
                };
            }
        };

        let new_hash = hash_bytes(&encoded);
        let abs_str = abs_path.to_string_lossy().to_string();
        let mtime = mtime_ms(&meta_fs);
        let size = meta_fs.len();

        let _ = app.emit(
            "file-changed",
            FileChangedBroadcast {
                abs_path: abs_str.clone(),
                hash: new_hash.clone(),
                mtime_ms: mtime,
                size,
            },
        );

        SaveFileResult::Saved {
            meta: WorkingFileMeta {
                repo_path: req.repo_path,
                file_path: req.file_path,
                abs_path: abs_str,
                encoding: used_encoding,
                eol: req.eol,
                hash: new_hash,
                mtime_ms: mtime,
                size,
            },
        }
    })
    .await
}

#[tauri::command]
pub fn set_editor_dirty(
    state: State<AppState>,
    dirty: bool,
    label: Option<String>,
) -> Result<(), String> {
    if let Ok(mut d) = state.editor_dirty.lock() {
        *d = dirty;
    }
    if let Ok(mut l) = state.editor_label.lock() {
        *l = label;
    }
    if !dirty {
        if let Ok(mut a) = state.allow_close.lock() {
            *a = false;
        }
    }
    Ok(())
}

#[tauri::command]
pub fn allow_window_close(app: AppHandle, state: State<AppState>) {
    if let Ok(mut a) = state.allow_close.lock() {
        *a = true;
    }
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.close();
    }
}

#[tauri::command]
pub fn set_zoom(window: tauri::WebviewWindow, factor: f64) -> Result<(), String> {
    let clamped = factor.clamp(0.5, 2.5);
    window.set_zoom(clamped).map_err(|e| e.to_string())
}

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::*;

    #[test]
    fn explorer_select_arg_uses_backslashes_and_path_quotes() {
        assert_eq!(
            windows_explorer_select_arg(r"D:\Venkat\Apps\GitSangam/src/App.tsx"),
            "/select,\"D:\\Venkat\\Apps\\GitSangam\\src\\App.tsx\""
        );
    }
}
