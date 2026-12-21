use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

pub const MAX_PATH_ARGS_CHARS: usize = 24000;

pub fn to_posix_path(p: &str) -> String {
    p.replace('\\', "/")
}

pub fn git_executable() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        for candidate in ["/opt/homebrew/bin/git", "/usr/local/bin/git", "/usr/bin/git"] {
            if Path::new(candidate).exists() {
                return candidate;
            }
        }
        "git"
    }
    #[cfg(not(target_os = "macos"))]
    {
        "git"
    }
}

pub struct GitOutput {
    pub stdout: Vec<u8>,
    pub stderr: String,
    pub success: bool,
}

pub fn run_git_raw(repo_path: &str, args: &[&str], stdin_data: Option<&[u8]>) -> Result<GitOutput, String> {
    if !Path::new(repo_path).exists() {
        return Err(format!("Repository folder no longer exists: {}", repo_path));
    }

    let mut cmd = Command::new(git_executable());
    cmd.arg("--no-optional-locks")
        .arg("-c")
        .arg("core.quotepath=false");
    cmd.args(args);
    cmd.current_dir(repo_path);
    cmd.env("LC_MESSAGES", "C");
    cmd.env("LANGUAGE", "");
    cmd.env("GIT_TERMINAL_PROMPT", "0");
    cmd.env_remove("LC_ALL");
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    if stdin_data.is_some() {
        cmd.stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }

    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            "Git executable not found. Install Git and make sure it is on your PATH.".to_string()
        } else {
            format!("Failed to execute git: {}", e)
        }
    })?;

    if let Some(input) = stdin_data {
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(input);
        }
    }

    let output = child
        .wait_with_output()
        .map_err(|e| format!("Failed waiting for git: {}", e))?;

    Ok(GitOutput {
        stdout: output.stdout,
        stderr: String::from_utf8_lossy(&output.stderr).to_string(),
        success: output.status.success(),
    })
}

pub fn run_git_full(repo_path: &str, args: &[&str]) -> Result<(String, String), String> {
    let res = run_git_raw(repo_path, args, None)?;
    let stdout = String::from_utf8_lossy(&res.stdout).to_string();
    if !res.success {
        let err_msg = if !res.stderr.trim().is_empty() {
            res.stderr.trim().to_string()
        } else if !stdout.trim().is_empty() {
            stdout.trim().to_string()
        } else {
            format!("git {} failed", args.first().copied().unwrap_or(""))
        };
        return Err(err_msg);
    }
    Ok((stdout, res.stderr))
}

pub fn run_git(repo_path: &str, args: &[&str]) -> Result<String, String> {
    Ok(run_git_full(repo_path, args)?.0)
}

pub fn run_git_with_input(repo_path: &str, args: &[&str], input: &[u8]) -> Result<String, String> {
    let res = run_git_raw(repo_path, args, Some(input))?;
    let stdout = String::from_utf8_lossy(&res.stdout).to_string();
    if !res.success {
        let err_msg = if !res.stderr.trim().is_empty() {
            res.stderr.trim().to_string()
        } else if !stdout.trim().is_empty() {
            stdout.trim().to_string()
        } else {
            format!("git {} failed", args.first().copied().unwrap_or(""))
        };
        return Err(err_msg);
    }
    Ok(stdout)
}

pub fn run_git_bytes(repo_path: &str, args: &[&str]) -> Result<Vec<u8>, String> {
    let res = run_git_raw(repo_path, args, None)?;
    if !res.success {
        let err_msg = if !res.stderr.trim().is_empty() {
            res.stderr.trim().to_string()
        } else {
            format!("git {} failed", args.first().copied().unwrap_or(""))
        };
        return Err(err_msg);
    }
    Ok(res.stdout)
}

pub fn chunk_paths(paths: &[String]) -> Vec<Vec<&str>> {
    let mut chunks = Vec::new();
    let mut current: Vec<&str> = Vec::new();
    let mut size = 0usize;
    for p in paths {
        let cost = p.len() + 3;
        if !current.is_empty() && size + cost > MAX_PATH_ARGS_CHARS {
            chunks.push(current);
            current = Vec::new();
            size = 0;
        }
        current.push(p.as_str());
        size += cost;
    }
    if !current.is_empty() {
        chunks.push(current);
    }
    chunks
}

pub fn run_git_for_paths(repo_path: &str, base_args: &[&str], paths: &[String]) -> Result<(), String> {
    for chunk in chunk_paths(paths) {
        let mut args: Vec<&str> = Vec::with_capacity(base_args.len() + 1 + chunk.len());
        args.extend_from_slice(base_args);
        args.push("--");
        args.extend_from_slice(&chunk);
        run_git(repo_path, &args)?;
    }
    Ok(())
}

pub fn assert_safe_ref(raw: &str, label: &str) -> Result<String, String> {
    let clean = raw.trim();
    if clean.is_empty()
        || clean.starts_with('-')
        || clean.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err(format!("Invalid {}: \"{}\"", label, raw));
    }
    Ok(clean.to_string())
}

pub fn detect_language(file_path: &str) -> String {
    let base = Path::new(file_path)
        .file_name()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if base == "dockerfile" {
        return "dockerfile".to_string();
    }
    if base == "makefile" {
        return "makefile".to_string();
    }
    if base.starts_with(".env") {
        return "ini".to_string();
    }
    let ext = Path::new(&base)
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy().to_lowercase()))
        .unwrap_or_default();
    match ext.as_str() {
        ".ts" | ".tsx" | ".mts" | ".cts" => "typescript",
        ".js" | ".jsx" | ".mjs" | ".cjs" => "javascript",
        ".json" | ".jsonc" => "json",
        ".html" | ".htm" | ".vue" | ".svelte" => "html",
        ".css" => "css",
        ".scss" => "scss",
        ".less" => "less",
        ".md" | ".mdx" => "markdown",
        ".py" => "python",
        ".rs" => "rust",
        ".go" => "go",
        ".java" => "java",
        ".kt" | ".kts" => "kotlin",
        ".cs" => "csharp",
        ".cpp" | ".cc" | ".cxx" | ".h" | ".hpp" => "cpp",
        ".c" => "c",
        ".rb" => "ruby",
        ".php" => "php",
        ".sh" | ".bash" | ".zsh" => "shell",
        ".ps1" | ".psm1" => "powershell",
        ".sql" => "sql",
        ".yaml" | ".yml" => "yaml",
        ".toml" | ".ini" => "ini",
        ".xml" | ".svg" => "xml",
        ".dockerfile" => "dockerfile",
        ".bat" | ".cmd" => "bat",
        ".graphql" | ".gql" => "graphql",
        ".proto" => "protobuf",
        _ => "plaintext",
    }
    .to_string()
}

/// Runs blocking git or file I/O off Tauri's IPC/event-loop thread so the UI
/// stays responsive and separate commands can execute concurrently.
pub async fn run_blocking<T, F>(f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| format!("Background task failed: {e}"))
}
