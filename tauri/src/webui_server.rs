//! Loopback HTTP server for the web interface.
//!
//! The page is static files, so the Rust shell serves it itself instead of
//! waiting for the Python backend to start its own server. The window can be
//! shown immediately while the Python API process finishes loading in the
//! background; API calls are queued on the bridge until it answers.

use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::thread;
use std::time::Duration;

const INDEX: &str = "index.html";

fn webui_dir() -> Option<PathBuf> {
    if let Ok(value) = std::env::var("NEXI_WEBUI_DIR") {
        let path = PathBuf::from(value);
        if path.join(INDEX).is_file() {
            return Some(path);
        }
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("webui"));
            candidates.push(dir.join("backend").join("_internal").join("webui"));
            candidates.push(dir.join("resources").join("webui"));
            candidates.push(dir.join("_internal").join("webui"));
        }
    }
    // Development checkout: tauri/target/<profile>/nexi-launcher.exe.
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    if let Some(root) = manifest.parent() {
        candidates.push(root.join("webui"));
    }
    candidates.into_iter().find(|dir| dir.join(INDEX).is_file())
}

fn content_type(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .as_deref()
    {
        Some("html") | Some("htm") => "text/html; charset=utf-8",
        Some("js") | Some("mjs") => "application/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") | Some("map") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("woff") => "font/woff",
        Some("woff2") => "font/woff2",
        Some("ttf") => "font/ttf",
        Some("otf") => "font/otf",
        Some("wasm") => "application/wasm",
        Some("mp3") => "audio/mpeg",
        Some("ogg") => "audio/ogg",
        Some("wav") => "audio/wav",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        Some("txt") | Some("md") => "text/plain; charset=utf-8",
        Some("xml") => "application/xml",
        _ => "application/octet-stream",
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn resolve(root: &Path, raw_path: &str) -> Option<PathBuf> {
    let decoded = percent_decode(raw_path);
    let mut relative = PathBuf::new();
    for part in decoded.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            return None;
        }
        relative.push(part);
    }
    if relative.as_os_str().is_empty() {
        relative.push(INDEX);
    }
    if relative.components().any(|c| {
        matches!(c, Component::ParentDir | Component::RootDir | Component::Prefix(_))
    }) {
        return None;
    }
    let candidate = root.join(relative);
    if candidate.is_file() {
        Some(candidate)
    } else {
        None
    }
}

fn status_line(code: u16) -> &'static str {
    match code {
        200 => "200 OK",
        400 => "400 Bad Request",
        404 => "404 Not Found",
        405 => "405 Method Not Allowed",
        _ => "500 Internal Server Error",
    }
}

fn send_error(stream: &mut TcpStream, code: u16) {
    let body = format!("{}\n", status_line(code));
    let response = format!(
        "HTTP/1.1 {}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{}",
        status_line(code),
        body.len(),
        body
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

fn handle(mut stream: TcpStream, root: &Path) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    let mut request = Vec::with_capacity(4096);
    let mut chunk = [0u8; 2048];
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                request.extend_from_slice(&chunk[..n]);
                if request.windows(4).any(|w| w == b"\r\n\r\n") || request.len() > 16384 {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    if request.is_empty() {
        return;
    }
    let text = String::from_utf8_lossy(&request);
    let line = text.lines().next().unwrap_or("");
    let mut parts = line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("/");
    let is_head = method == "HEAD";
    if method != "GET" && !is_head {
        send_error(&mut stream, 405);
        return;
    }
    let raw_path = target.split(['?', '#']).next().unwrap_or("/");
    let Some(path) = resolve(root, raw_path) else {
        send_error(&mut stream, 404);
        return;
    };
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(_) => {
            send_error(&mut stream, 500);
            return;
        }
    };
    let lower = raw_path.to_ascii_lowercase();
    let revalidate = matches!(
        path.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref(),
        Some("html") | Some("htm") | Some("js") | Some("mjs") | Some("css")
            | Some("svg") | Some("json")
    ) || lower == "/" || lower.is_empty();
    let cache = if revalidate { "no-store" } else { "max-age=3600" };
    let header = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {}\r\nContent-Length: {}\r\nCache-Control: {}\r\nConnection: close\r\n\r\n",
        content_type(&path),
        bytes.len(),
        cache
    );
    let _ = stream.write_all(header.as_bytes());
    if !is_head {
        let _ = stream.write_all(&bytes);
    }
    let _ = stream.flush();
}

/// Start serving the web interface on a random loopback port.
pub fn start() -> Result<String, String> {
    let root = webui_dir().ok_or_else(|| "web interface files were not found".to_string())?;
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|err| format!("could not start the web interface server: {err}"))?;
    let port = listener
        .local_addr()
        .map_err(|err| format!("could not read the web interface port: {err}"))?
        .port();
    thread::Builder::new()
        .name("nexi-webui".into())
        .spawn(move || {
            for connection in listener.incoming() {
                match connection {
                    Ok(stream) => {
                        let root = root.clone();
                        let _ = thread::Builder::new()
                            .name("nexi-webui-conn".into())
                            .spawn(move || handle(stream, &root));
                    }
                    Err(_) => continue,
                }
            }
        })
        .map_err(|err| format!("could not start the web interface thread: {err}"))?;
    Ok(format!("http://127.0.0.1:{port}/{INDEX}"))
}
