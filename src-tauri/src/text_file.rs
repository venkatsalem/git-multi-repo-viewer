use sha1::{Digest, Sha1};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

const BINARY_SNIFF_BYTES: usize = 8192;
pub const MAX_EDIT_FILE_BYTES: usize = 2 * 1024 * 1024;

const CP1252_HIGH: [u32; 32] = [
    0x20ac, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021, 0x2c6, 0x2030, 0x160, 0x2039,
    0x152, 0x8d, 0x17d, 0x8f, 0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x2dc,
    0x2122, 0x161, 0x203a, 0x153, 0x9d, 0x17e, 0x178,
];

fn detect_bom(buf: &[u8]) -> Option<&'static str> {
    if buf.len() >= 3 && buf[0] == 0xef && buf[1] == 0xbb && buf[2] == 0xbf {
        return Some("utf8bom");
    }
    if buf.len() >= 2 && buf[0] == 0xff && buf[1] == 0xfe {
        return Some("utf16le");
    }
    if buf.len() >= 2 && buf[0] == 0xfe && buf[1] == 0xff {
        return Some("utf16be");
    }
    None
}

fn decode_cp1252(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len());
    for &b in bytes {
        let cp = if (0x80..=0x9f).contains(&b) {
            CP1252_HIGH[(b - 0x80) as usize]
        } else {
            b as u32
        };
        if let Some(ch) = char::from_u32(cp) {
            out.push(ch);
        }
    }
    out
}

pub struct DecodedText {
    pub text: String,
    pub is_binary: bool,
    pub encoding: String,
}

pub fn decode_text(buf: &[u8]) -> DecodedText {
    let bom = detect_bom(buf);
    if bom == Some("utf16le") || bom == Some("utf16be") {
        let body = &buf[2..];
        if !body.len().is_multiple_of(2) {
            return DecodedText {
                text: String::new(),
                is_binary: true,
                encoding: bom.unwrap().to_string(),
            };
        }
        let mut units = Vec::with_capacity(body.len() / 2);
        for chunk in body.as_chunks::<2>().0 {
            let u = if bom == Some("utf16le") {
                u16::from_le_bytes([chunk[0], chunk[1]])
            } else {
                u16::from_be_bytes([chunk[0], chunk[1]])
            };
            units.push(u);
        }
        let text = String::from_utf16_lossy(&units);
        return DecodedText {
            text,
            is_binary: false,
            encoding: bom.unwrap().to_string(),
        };
    }

    let body = if bom == Some("utf8bom") { &buf[3..] } else { buf };
    let sniff_len = body.len().min(BINARY_SNIFF_BYTES);
    if body[..sniff_len].contains(&0) {
        return DecodedText {
            text: String::new(),
            is_binary: true,
            encoding: bom.unwrap_or("utf8").to_string(),
        };
    }

    match std::str::from_utf8(body) {
        Ok(s) => DecodedText {
            text: s.to_string(),
            is_binary: false,
            encoding: bom.unwrap_or("utf8").to_string(),
        },
        Err(_) => DecodedText {
            text: decode_cp1252(body),
            is_binary: false,
            encoding: "windows1252".to_string(),
        },
    }
}

pub fn detect_eol(text: &str) -> (&'static str, bool) {
    let bytes = text.as_bytes();
    let mut crlf = 0usize;
    let mut lf = 0usize;
    let mut cr = 0usize;
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\r' {
            if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                crlf += 1;
                i += 2;
                continue;
            }
            cr += 1;
        } else if bytes[i] == b'\n' {
            lf += 1;
        }
        i += 1;
    }
    let kinds = (crlf > 0) as u8 + (lf > 0) as u8 + (cr > 0) as u8;
    let eol = if crlf > 0 { "CRLF" } else { "LF" };
    (eol, kinds > 1 || cr > 0)
}

pub fn apply_eol(text: &str, eol: &str) -> String {
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    if eol == "CRLF" {
        normalized.replace('\n', "\r\n")
    } else {
        normalized
    }
}

pub fn encode_text(text: &str, encoding: &str) -> (Vec<u8>, String) {
    match encoding {
        "utf8bom" => {
            let mut out = Vec::with_capacity(3 + text.len());
            out.extend_from_slice(&[0xef, 0xbb, 0xbf]);
            out.extend_from_slice(text.as_bytes());
            (out, "utf8bom".to_string())
        }
        "utf16le" => {
            let mut out = vec![0xff, 0xfe];
            for u in text.encode_utf16() {
                out.extend_from_slice(&u.to_le_bytes());
            }
            (out, "utf16le".to_string())
        }
        "utf16be" => {
            let mut out = vec![0xfe, 0xff];
            for u in text.encode_utf16() {
                out.extend_from_slice(&u.to_be_bytes());
            }
            (out, "utf16be".to_string())
        }
        "windows1252" => {
            let mut map = HashMap::with_capacity(256);
            for b in 0u16..256 {
                let cp = if (0x80..=0x9f).contains(&b) {
                    CP1252_HIGH[(b - 0x80) as usize]
                } else {
                    b as u32
                };
                map.insert(cp, b as u8);
            }
            let mut out = Vec::with_capacity(text.len());
            for ch in text.chars() {
                if let Some(&byte) = map.get(&(ch as u32)) {
                    out.push(byte);
                } else {
                    return (text.as_bytes().to_vec(), "utf8".to_string());
                }
            }
            (out, "windows1252".to_string())
        }
        _ => (text.as_bytes().to_vec(), "utf8".to_string()),
    }
}

pub fn hash_bytes(buf: &[u8]) -> String {
    let mut hasher = Sha1::new();
    hasher.update(buf);
    let result = hasher.finalize();
    result.iter().map(|b| format!("{:02x}", b)).collect()
}

pub fn write_in_place(abs_path: &Path, data: &[u8]) -> std::io::Result<()> {
    let mut file = OpenOptions::new().read(true).write(true).open(abs_path)?;
    file.seek(SeekFrom::Start(0))?;
    file.write_all(data)?;
    file.set_len(data.len() as u64)?;
    file.sync_all()?;
    Ok(())
}

pub fn mtime_ms(meta: &fs::Metadata) -> f64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RepoFileErrorKind {
    Invalid,
    NoRepo,
    Missing,
    Outside,
    GitDir,
    NotFile,
}

#[derive(Debug)]
pub struct RepoFileError {
    pub kind: RepoFileErrorKind,
    pub message: String,
}

fn is_case_insensitive_fs() -> bool {
    cfg!(any(target_os = "windows", target_os = "macos"))
}

fn norm_path_for_cmp(p: &Path) -> String {
    let s = p.to_string_lossy().to_string();
    if is_case_insensitive_fs() {
        s.to_lowercase()
    } else {
        s
    }
}

fn is_inside(parent: &Path, child: &Path) -> bool {
    let p_norm = norm_path_for_cmp(parent);
    let c_norm = norm_path_for_cmp(child);
    let p_path = Path::new(&p_norm);
    let c_path = Path::new(&c_norm);
    c_path != p_path && c_path.starts_with(p_path)
}

pub fn resolve_repo_file(repo_path: &str, rel_path: &str) -> Result<PathBuf, RepoFileError> {
    if rel_path.is_empty()
        || rel_path.contains('\0')
        || repo_path.is_empty()
        || repo_path.contains('\0')
        || Path::new(rel_path).is_absolute()
    {
        return Err(RepoFileError {
            kind: RepoFileErrorKind::Invalid,
            message: "Invalid file path.".to_string(),
        });
    }

    // Also guard Windows drive-letter style relative checks on Unix
    if rel_path.len() >= 2 && rel_path.as_bytes()[1] == b':' {
        return Err(RepoFileError {
            kind: RepoFileErrorKind::Invalid,
            message: "Invalid file path.".to_string(),
        });
    }

    let repo_real = fs::canonicalize(repo_path).map_err(|_| RepoFileError {
        kind: RepoFileErrorKind::NoRepo,
        message: "Repository not found.".to_string(),
    })?;
    if !repo_real.join(".git").exists() {
        return Err(RepoFileError {
            kind: RepoFileErrorKind::NoRepo,
            message: "Repository not found.".to_string(),
        });
    }

    // Reject obvious '..' escapes before canonicalize
    let mut depth: i32 = 0;
    for comp in Path::new(rel_path).components() {
        match comp {
            Component::ParentDir => {
                depth -= 1;
                if depth < 0 {
                    return Err(RepoFileError {
                        kind: RepoFileErrorKind::Invalid,
                        message: "Path is outside the repository.".to_string(),
                    });
                }
            }
            Component::Normal(_) => depth += 1,
            Component::CurDir => {}
            _ => {
                return Err(RepoFileError {
                    kind: RepoFileErrorKind::Invalid,
                    message: "Invalid file path.".to_string(),
                });
            }
        }
    }

    let joined = repo_real.join(rel_path);
    let real = fs::canonicalize(&joined).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            RepoFileError {
                kind: RepoFileErrorKind::Missing,
                message: "File no longer exists.".to_string(),
            }
        } else {
            RepoFileError {
                kind: RepoFileErrorKind::Invalid,
                message: e.to_string(),
            }
        }
    })?;

    if !is_inside(&repo_real, &real) {
        return Err(RepoFileError {
            kind: RepoFileErrorKind::Outside,
            message: "File resolves outside the repository.".to_string(),
        });
    }

    if let Ok(rel) = real.strip_prefix(&repo_real) {
        for comp in rel.components() {
            if let Component::Normal(part) = comp {
                if part.to_string_lossy().eq_ignore_ascii_case(".git") {
                    return Err(RepoFileError {
                        kind: RepoFileErrorKind::GitDir,
                        message: "Files inside .git cannot be edited.".to_string(),
                    });
                }
            }
        }
    }

    let meta = fs::metadata(&real).map_err(|e| RepoFileError {
        kind: RepoFileErrorKind::Invalid,
        message: e.to_string(),
    })?;
    if !meta.is_file() {
        return Err(RepoFileError {
            kind: RepoFileErrorKind::NotFile,
            message: "Not a regular file.".to_string(),
        });
    }

    Ok(real)
}
