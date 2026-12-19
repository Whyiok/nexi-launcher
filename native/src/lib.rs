//! Native accelerators for the Nexi Launcher.
//!
//! The launcher is pure Python and stays that way: everything here is
//! optional. `nexi/native.py` looks for `nexi_native.pyd` next to the package
//! and falls back to the Python implementation when it is missing, so a
//! source checkout or a build without Rust still works.

use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;

mod hash;
mod instances;
mod iso;
mod text_utils;
mod version_range;
mod versions;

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

#[pyfunction]
fn versions_list_versions(mc_root: &str) -> Vec<(String, String)> {
    versions::list_versions(mc_root)
}

#[pyfunction]
fn versions_version_meta(mc_root: &str, version_id: &str) -> String {
    versions::version_meta(mc_root, version_id)
}

#[pyfunction]
fn versions_neoforge_loader_version(version_id: &str) -> String {
    versions::neoforge_loader_version(version_id)
}

#[pyfunction]
fn versions_fml_argument(version_json: &str, name: &str) -> String {
    versions::fml_argument(version_json, name)
}

#[pyfunction]
fn versions_neoforge_runtime_paths(version_json: &str, mc_root: &str) -> Vec<String> {
    versions::neoforge_runtime_paths(version_json, mc_root)
}

#[pyfunction]
fn versions_load_version(meta_path: &str, mc_root: &str) -> PyResult<String> {
    versions::load_version(meta_path, mc_root).map_err(PyValueError::new_err)
}

#[pyfunction]
fn versions_rule_allows(
    rules_json: &str,
    features_json: &str,
    os_name: &str,
    arch: &str,
) -> bool {
    versions::rule_allows(rules_json, features_json, os_name, arch)
}

#[pyfunction]
fn versions_library_path(name: &str, mc_root: &str) -> String {
    versions::library_path(name, mc_root)
}

#[pyfunction]
fn versions_collect_classpath(
    version_json: &str,
    mc_root: &str,
    os_name: &str,
    arch: &str,
) -> (Vec<String>, Vec<String>) {
    versions::collect_classpath(version_json, mc_root, os_name, arch)
}

#[pyfunction]
fn versions_client_jar(version_json: &str, meta_path: &str, mc_root: &str) -> String {
    versions::client_jar(version_json, meta_path, mc_root)
}

#[pyfunction]
fn versions_expand_arg(value: &str, pairs_json: &str) -> String {
    versions::expand_arg(value, pairs_json)
}

#[pyfunction]
fn versions_build_command(
    version_json: &str,
    meta_path: &str,
    context_json: &str,
) -> PyResult<(Vec<String>, Vec<String>)> {
    versions::build_command(version_json, meta_path, context_json)
        .map_err(PyValueError::new_err)
}

#[pyfunction]
fn versions_game_version_of(meta_path: &str) -> String {
    versions::game_version_of(meta_path)
}

#[pyfunction]
fn versions_detect_loader(version_json: &str) -> String {
    versions::detect_loader(version_json)
}

#[pyfunction]
fn instances_parse_java_args(raw: &str) -> PyResult<Vec<String>> {
    instances::parse_java_args(raw).map_err(PyValueError::new_err)
}

#[pyfunction]
fn instances_instance_slug(name: &str, taken: Vec<String>) -> String {
    instances::instance_slug(name, taken)
}

#[pyfunction]
fn instances_profile_loader_version(
    version_id: &str,
    loader_key: &str,
    base: &str,
) -> String {
    instances::profile_loader_version(version_id, loader_key, base)
}

#[pyfunction]
fn instances_mods_folder_signature(root: &str) -> Vec<(String, u64, i64)> {
    instances::mods_folder_signature(root)
}

#[pyfunction]
fn instances_resolve_mod_file(mods_dir: &str, filename: &str) -> String {
    instances::resolve_mod_file(mods_dir, filename)
}

#[pyfunction]
fn instances_jar_mod_meta(path: &str) -> String {
    instances::jar_mod_meta(path)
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
    m.add_function(wrap_pyfunction!(versions_list_versions, m)?)?;
    m.add_function(wrap_pyfunction!(versions_version_meta, m)?)?;
    m.add_function(wrap_pyfunction!(versions_neoforge_loader_version, m)?)?;
    m.add_function(wrap_pyfunction!(versions_fml_argument, m)?)?;
    m.add_function(wrap_pyfunction!(versions_neoforge_runtime_paths, m)?)?;
    m.add_function(wrap_pyfunction!(versions_load_version, m)?)?;
    m.add_function(wrap_pyfunction!(versions_rule_allows, m)?)?;
    m.add_function(wrap_pyfunction!(versions_library_path, m)?)?;
    m.add_function(wrap_pyfunction!(versions_collect_classpath, m)?)?;
    m.add_function(wrap_pyfunction!(versions_client_jar, m)?)?;
    m.add_function(wrap_pyfunction!(versions_expand_arg, m)?)?;
    m.add_function(wrap_pyfunction!(versions_build_command, m)?)?;
    m.add_function(wrap_pyfunction!(versions_game_version_of, m)?)?;
    m.add_function(wrap_pyfunction!(versions_detect_loader, m)?)?;
    m.add_function(wrap_pyfunction!(instances_parse_java_args, m)?)?;
    m.add_function(wrap_pyfunction!(instances_instance_slug, m)?)?;
    m.add_function(wrap_pyfunction!(instances_profile_loader_version, m)?)?;
    m.add_function(wrap_pyfunction!(instances_mods_folder_signature, m)?)?;
    m.add_function(wrap_pyfunction!(instances_resolve_mod_file, m)?)?;
    m.add_function(wrap_pyfunction!(instances_jar_mod_meta, m)?)?;
    Ok(())
}
