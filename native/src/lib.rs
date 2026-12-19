//! Native accelerators for the Nexi Launcher.
//!
//! The launcher is pure Python and stays that way: everything here is
//! optional. `nexi/native.py` looks for `nexi_native.pyd` next to the package
//! and falls back to the Python implementation when it is missing, so a
//! source checkout or a build without Rust still works.

use pyo3::prelude::*;

mod hash;
mod iso;
mod text_utils;
mod version_range;

#[pyfunction]
fn version_range_matches(game: &str, expr: &str) -> bool {
    version_range::matches_range(game, expr)
}

#[pyfunction]
fn version_range_matches_any(game: &str, ranges: Vec<String>) -> bool {
    version_range::matches_any(game, &ranges)
}

#[pyfunction]
fn version_range_is_release(value: &str) -> bool {
    version_range::is_release_version(value)
}

#[pyfunction]
fn version_range_variants(value: &str) -> Vec<String> {
    version_range::version_variants(value)
}

#[pyfunction]
fn util_safe_filename(name: &str) -> String {
    text_utils::safe_filename(name)
}

#[pyfunction]
fn util_format_count(value: i64) -> String {
    text_utils::format_count(value)
}

#[pyfunction]
fn util_atomic_write_text(path: &str, text: &str) -> bool {
    text_utils::atomic_write_text(path, text)
}

#[pymodule]
fn nexi_native(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_function(wrap_pyfunction!(iso::render_isometric, m)?)?;
    m.add_function(wrap_pyfunction!(hash::sha1_files, m)?)?;
    m.add_function(wrap_pyfunction!(version_range_matches, m)?)?;
    m.add_function(wrap_pyfunction!(version_range_matches_any, m)?)?;
    m.add_function(wrap_pyfunction!(version_range_is_release, m)?)?;
    m.add_function(wrap_pyfunction!(version_range_variants, m)?)?;
    m.add_function(wrap_pyfunction!(util_safe_filename, m)?)?;
    m.add_function(wrap_pyfunction!(util_format_count, m)?)?;
    m.add_function(wrap_pyfunction!(util_atomic_write_text, m)?)?;
    Ok(())
}
