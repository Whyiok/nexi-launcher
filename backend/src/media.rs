//! Loopback file server used for banners, icons, screenshots and backgrounds.
//!
//! Mirrors ``nexi/media.py``: only files registered through ``url_for`` are
//! reachable; the token is the first 24 hex chars of the SHA-1 of
//! ``resolved path|mtime_ns|size``, so repeated calls reuse the same URL.

use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::UNIX_EPOCH;

use sha1::{Digest, Sha1};

const MAX_ENTRIES: usize = 1024;
const CHUNK: usize = 256 * 1024;

fn content_type(path: &Path) -> String {
    let lower = path
        .extension()
        .map(|ext| ext.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    match lower.as_str() {
        "gif" => "image/gif".into(),
        "png" => "image/png".into(),
        "jpg" | "jpeg" | "jfif" => "image/jpeg".into(),
        "webp" => "image/webp".into(),
        "bmp" => "image/bmp".into(),
        "avif" => "image/avif".into(),
        "mp4" => "video/mp4".into(),
        "webm" => "video/webm".into(),
        "svg" => "image/svg+xml".into(),
        "html" => "text/html; charset=utf-8".into(),
        "js" => "text/javascript; charset=utf-8".into(),
        "css" => "text/css; charset=utf-8".into(),
        "json" => "application/json".into(),
        _ => "application/octet-stream".into(),
    }
}

struct Registry {
    entries: HashMap<String, PathBuf>,
    order: Vec<String>,
    base: Option<String>,
}

static REGISTRY: OnceLock<Mutex<Registry>> = OnceLock::new();

fn registry() -> &'static Mutex<Registry> {
    REGISTRY.get_or_init(|| {
        Mutex::new(Registry {
            entries: HashMap::new(),
            order: Vec::new(),
            base: None,
        })
    })
}

fn mtime_nanos(path: &Path) -> i64 {
    std::fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|dur| (dur.as_secs() as i64) * 1_000_000_000 + dur.subsec_nanos() as i64)
        .unwrap_or(0)
}

fn resolve_path(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

/// Publish *path* on the loopback server and return a URL for it.
pub fn url_for(path: &Path) -> String {
    let Ok(meta) = std::fs::metadata(path) else {
        return String::new();
    };
    let resolved = resolve_path(path);
    let stamp = format!(
        "{}|{}|{}",
        resolved.to_string_lossy(),
        mtime_nanos(&resolved),
        meta.len()
    );
    let mut hasher = Sha1::new();
    hasher.update(stamp.as_bytes());
    let digest = hasher.finalize();
    let token: String = digest.iter().take(12).map(|b| format!("{b:02x}")).collect();
    let suffix = path
        .extension()
        .map(|ext| format!(".{}", ext.to_string_lossy().to_lowercase()))
        .unwrap_or_default();
    let base = {
        let mut guard = registry().lock().unwrap();
        if guard.base.is_none() {
            guard.base = start_server();
        }
        guard.entries.insert(token.clone(), path.to_path_buf());
        if let Some(pos) = guard.order.iter().position(|item| item == &token) {
            guard.order.remove(pos);
        }
        guard.order.push(token.clone());
        while guard.order.len() > MAX_ENTRIES {
            let old = guard.order.remove(0);
            guard.entries.remove(&old);
        }
        guard.base.clone().unwrap_or_default()
    };
    if base.is_empty() {
        return String::new();
    }
    format!("{base}/{token}{suffix}")
}

fn start_server() -> Option<String> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).ok()?;
    let port = listener.local_addr().ok()?.port();
    std::thread::Builder::new()
        .name("nexi-media".into())
        .spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { continue };
                std::thread::spawn(move || {
                    let _ = handle_client(stream);
                });
            }
        })
        .ok()?;
    Some(format!("http://127.0.0.1:{port}"))
}

fn handle_client(mut stream: TcpStream) -> std::io::Result<()> {
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut request_line = String::new();
    reader.read_line(&mut request_line)?;
    let mut range_header = String::new();
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line)? == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        let lower = line.to_lowercase();
        if let Some(rest) = lower.strip_prefix("range:") {
            range_header = rest.trim().to_string();
        }
    }
    let target = request_line.split_whitespace().nth(1).unwrap_or("/");
    let path_part = target.split('?').next().unwrap_or("/");
    let token = path_part
        .trim_matches('/')
        .split('.')
        .next()
        .unwrap_or("")
        .to_string();
    let path: Option<PathBuf> = {
        let mut guard = registry().lock().unwrap();
        if let Some(found) = guard.entries.get(&token).cloned() {
            if let Some(pos) = guard.order.iter().position(|item| item == &token) {
                guard.order.remove(pos);
                guard.order.push(token.clone());
            }
            Some(found)
        } else {
            None
        }
    };
    let Some(path) = path else {
        stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")?;
        return Ok(());
    };
    let Ok(meta) = std::fs::metadata(&path) else {
        stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")?;
        return Ok(());
    };
    let size = meta.len();
    let (mut start, mut end, mut partial) = (0u64, size.saturating_sub(1), false);
    let range = range_header.trim();
    if let Some(spec) = range.strip_prefix("bytes=") {
        if let Some((left, right)) = spec.split_once('-') {
            if !left.is_empty() || !right.is_empty() {
                partial = true;
                if !left.is_empty() {
                    start = left.trim().parse::<u64>().unwrap_or(0);
                    if !right.is_empty() {
                        end = right.trim().parse::<u64>().unwrap_or(size - 1).min(size.saturating_sub(1));
                    }
                } else {
                    let tail = right.trim().parse::<u64>().unwrap_or(0);
                    start = size.saturating_sub(tail);
                    end = size.saturating_sub(1);
                }
                if start > end || start >= size {
                    let _ = stream.write_all(
                        format!(
                            "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{size}\r\nContent-Length: 0\r\n\r\n"
                        )
                        .as_bytes(),
                    );
                    return Ok(());
                }
            }
        }
    }
    let length = if size == 0 { 0 } else { end - start + 1 };
    let mut head = format!(
        "HTTP/1.1 {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nAccept-Ranges: bytes\r\nCache-Control: max-age=86400, immutable\r\nAccess-Control-Allow-Origin: *\r\n",
        if partial { "206 Partial Content" } else { "200 OK" },
        content_type(&path),
        length
    );
    if partial {
        head.push_str(&format!("Content-Range: bytes {start}-{end}/{size}\r\n"));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes())?;
    let mut file = File::open(&path)?;
    file.seek(SeekFrom::Start(start))?;
    let mut remaining = length;
    let mut buffer = vec![0u8; CHUNK];
    while remaining > 0 {
        let want = remaining.min(CHUNK as u64) as usize;
        let read = file.read(&mut buffer[..want])?;
        if read == 0 {
            break;
        }
        stream.write_all(&buffer[..read])?;
        remaining -= read as u64;
    }
    Ok(())
}
