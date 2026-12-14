//! Parallel SHA-1 sweep.
//!
//! Verifying a vanilla install hashes thousands of small files; the time is
//! spent waiting for antivirus-scanned `open()` calls, so running several files
//! at once is what wins. The digest itself matches `hashlib.sha1`.
//!
//! Buffers are sized per file: allocating (and page-faulting) a megabyte for a
//! two-kilobyte asset made the parallel version slower than a plain loop.

use std::fs::File;
use std::io::Read;

use pyo3::prelude::*;
use rayon::prelude::*;
use sha1::{Digest, Sha1};

/// Files larger than this are hashed in chunks instead of being slurped.
const STREAM_LIMIT: u64 = 8 * 1024 * 1024;

/// Chunk size for the big files (client jars, resource packs).
const CHUNK: usize = 1 << 20;

fn hex_digest(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0F) as usize] as char);
    }
    out
}

fn sha1_of(path: &str) -> String {
    let mut file = match File::open(path) {
        Ok(file) => file,
        Err(_) => return String::new(),
    };
    let size = file.metadata().map(|meta| meta.len()).unwrap_or(0);
    let mut hasher = Sha1::new();
    if size <= STREAM_LIMIT {
        let mut buffer = Vec::with_capacity(size as usize);
        if file.read_to_end(&mut buffer).is_err() {
            return String::new();
        }
        hasher.update(&buffer);
    } else {
        let mut chunk = vec![0u8; CHUNK];
        loop {
            match file.read(&mut chunk) {
                Ok(0) => break,
                Ok(read) => hasher.update(&chunk[..read]),
                Err(_) => return String::new(),
            }
        }
    }
    hex_digest(&hasher.finalize())
}

/// SHA-1 of every file, in order. Unreadable files give an empty string.
#[pyfunction]
pub fn sha1_files(paths: Vec<String>) -> Vec<String> {
    paths.par_iter().map(|path| sha1_of(path)).collect()
}
