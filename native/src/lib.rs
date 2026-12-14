//! Native accelerators for the Nexi Launcher.
//!
//! The launcher is pure Python and stays that way: everything here is
//! optional. `nexi/native.py` looks for `nexi_native.pyd` next to the package
//! and falls back to the Python implementation when it is missing, so a
//! source checkout or a build without Rust still works.

use pyo3::prelude::*;

mod hash;
mod iso;

#[pymodule]
fn nexi_native(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_function(wrap_pyfunction!(iso::render_isometric, m)?)?;
    m.add_function(wrap_pyfunction!(hash::sha1_files, m)?)?;
    Ok(())
}
