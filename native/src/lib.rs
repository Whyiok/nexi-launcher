//! Native accelerators for the Nexi Launcher.
//!
//! The launcher is pure Python and stays that way: everything here is
//! optional. `nexi/native.py` looks for `nexi_native.pyd` next to the package
//! and falls back to the Python implementation when it is missing, so a
//! source checkout or a build without Rust still works.

use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use std::path::Path;

mod hash;
mod extras;
mod instances;
mod iso;
mod java_runtime;
mod loaders;
mod misc;
mod netops;
mod plugins;
mod serverlist;
mod snapshots;
mod modpacks;
mod vanilla;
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
fn versions_extract_natives(
    version_json: &str,
    version_id: &str,
    mc_root: &str,
    os_name: &str,
    arch: &str,
) -> String {
    versions::extract_natives(version_json, version_id, mc_root, os_name, arch)
}

#[pyfunction]
fn versions_prepare_legacy_assets(version_json: &str, game_dir: &str, mc_root: &str) -> String {
    versions::prepare_legacy_assets(version_json, game_dir, mc_root)
}

#[pyfunction]
fn java_runtime_is_intact(javaw: &str, os_name: &str) -> bool {
    java_runtime::is_intact(javaw, os_name)
}

#[pyfunction]
fn java_runtime_java_executable(
    version_json: &str,
    mc_root: &str,
    override_path: &str,
    os_name: &str,
) -> String {
    java_runtime::java_executable(version_json, mc_root, override_path, os_name)
}

#[pyfunction]
fn java_runtime_runtime_java_path(version_json: &str, mc_root: &str, os_name: &str) -> String {
    java_runtime::runtime_java_path(version_json, mc_root, os_name)
}

#[pyfunction]
fn java_runtime_platform_key(os_name: &str, arch: &str, machine: &str) -> String {
    java_runtime::java_platform_key(os_name, arch, machine)
}

#[pyfunction]
fn java_runtime_system_java_major(os_name: &str) -> i64 {
    java_runtime::system_java_major(os_name)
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

#[pyfunction]
fn instances_screenshot_entries(game: &str) -> Vec<String> {
    instances::screenshot_entries(Path::new(game))
        .into_iter()
        .map(|item| item.to_string())
        .collect()
}

#[pyfunction]
fn instances_instance_contents(root: &str) -> String {
    instances::instance_contents(root)
}

#[pyfunction]
fn instances_installed_mod_entry(root: &str, project_id: &str, slug: &str) -> String {
    instances::installed_mod_entry(root, project_id, slug)
}

#[pyfunction]
fn instances_installed_pack_entry(
    root: &str,
    kind: &str,
    project_id: &str,
    slug: &str,
) -> String {
    instances::installed_pack_entry(root, kind, project_id, slug)
}




#[pyfunction]
fn serverlist_read_servers(path: &str) -> String { serverlist::read_servers(path) }

#[pyfunction]
fn serverlist_dumps(entries_json: &str) -> Vec<u8> { serverlist::dumps(entries_json) }

#[pyfunction]
fn serverlist_write_servers(path: &str, entries_json: &str) -> PyResult<bool> {
    serverlist::write_servers(path, entries_json).map_err(PyValueError::new_err)
}

#[pyfunction]
fn serverlist_normalize_icon(encoded: &str) -> String { serverlist::normalize_icon(encoded) }

#[pyfunction]
fn serverlist_ping(host: &str, port: i64, timeout_ms: u64) -> String {
    serverlist::ping(host, port, timeout_ms)
}

#[pyfunction]
fn net_normalize_proxy(value: &str) -> PyResult<String> {
    netops::normalize_proxy(value).map_err(PyValueError::new_err)
}

#[pyfunction]
fn net_host_is_private(host: &str) -> bool { netops::host_is_private(host) }

#[pyfunction]
fn net_url_is_private(url: &str) -> bool { netops::url_is_private(url) }

#[pyfunction]
fn net_url_host(url: &str) -> String { netops::url_host(url) }

#[pyfunction]
fn net_sanitize_url_for_log(url: &str) -> String { netops::sanitize_url_for_log(url) }

#[pyfunction]
fn net_parse_dns_servers(value: &str) -> PyResult<Vec<String>> {
    netops::parse_dns_servers(value).map_err(PyValueError::new_err)
}

#[pyfunction]
fn net_dns_answers(data: &[u8], query_id: u16) -> Vec<(String, i64)> {
    netops::dns_answers(data, query_id)
}

#[pyfunction]
fn net_dns_query(server: &str, host: &str, timeout_ms: u64) -> Vec<(String, i64)> {
    netops::dns_query(server, host, timeout_ms)
}

#[pyfunction]
fn plugins_inside(folder: &str, value: Option<&str>) -> Option<String> {
    plugins::inside_path(folder, value)
}

#[pyfunction]
fn plugins_text(raw: &str, limit: usize) -> String { plugins::text(raw, limit) }

#[pyfunction]
fn plugins_read_i18n(raw_json: &str) -> String { plugins::read_i18n_json(raw_json) }

#[pyfunction]
fn plugins_read_account_types(raw_json: &str) -> String {
    plugins::read_account_types_json(raw_json)
}

#[pyfunction]
fn plugins_image_data_url(path: Option<&str>) -> String { plugins::image_data_url(path) }

#[pyfunction]
fn plugins_read_manifest(folder: &str) -> String { plugins::read_manifest_json(folder) }

#[pyfunction]
fn plugins_scan(folder: &str) -> String { plugins::scan_json(folder) }

#[pyfunction]
fn plugins_install_optional(optional_root: &str, root: &str, state_path: &str) -> bool {
    plugins::install_optional(optional_root, root, state_path)
}

#[pyfunction]
fn plugins_discover(
    root: &str,
    builtin_root: &str,
    optional_root: &str,
    state_path: &str,
) -> String {
    plugins::discover(root, builtin_root, optional_root, state_path)
}

#[pyfunction]
fn plugins_disabled_ids(state_path: &str) -> String { plugins::disabled_ids(state_path) }

#[pyfunction]
fn plugins_write_disabled(state_path: &str, disabled_json: &str) -> bool {
    plugins::write_disabled(state_path, disabled_json)
}

#[pyfunction]
fn plugins_permission_for_method(method: &str) -> String {
    plugins::permission_for_method(method).to_string()
}

#[pyfunction]
fn plugins_public(
    manifest_json: &str,
    disabled_json: &str,
    actions_json: &str,
    error: &str,
    grants_json: &str,
) -> String {
    plugins::public(manifest_json, disabled_json, actions_json, error, grants_json)
}

#[pyfunction]
fn plugins_read_script(path: &str, max_bytes: u64) -> String {
    plugins::read_script(path, max_bytes)
}

#[pyfunction]
fn plugins_remove_avatar_files(avatars_root: &str, ident: &str) -> bool {
    plugins::remove_avatar_files(avatars_root, ident)
}

#[pyfunction]
fn plugins_builtin_data_dir(data_dir: &str, ident: &str, folder: Option<&str>) -> String {
    plugins::builtin_data_dir(data_dir, ident, folder)
}

#[pyfunction]
fn plugins_valid_id(value: &str) -> bool { plugins::is_valid_id(value) }

#[pyfunction]
fn plugins_valid_action(value: &str) -> bool { plugins::is_valid_action(value) }

#[pyfunction]
fn plugins_valid_account_kind(value: &str) -> bool { plugins::is_valid_account_kind(value) }

#[pyfunction]
fn snapshots_read_index(root: &str) -> String { snapshots::read_index(root) }

#[pyfunction]
fn snapshots_read_manifest(root: &str, snapshot_id: &str) -> String { snapshots::read_manifest(root, snapshot_id) }

#[pyfunction]
fn snapshots_collect_files(root: &str, use_cache: bool) -> String { snapshots::collect_files(root, use_cache) }

#[pyfunction]
fn snapshots_create_snapshot(root: &str, message: &str) -> PyResult<String> {
    snapshots::create_snapshot(root, message).map_err(PyValueError::new_err)
}

#[pyfunction]
fn snapshots_status(root: &str, base_id: &str) -> String { snapshots::status(root, base_id) }

#[pyfunction]
fn snapshots_diff_snapshots(root: &str, base_id: &str, target_id: &str, limit: usize) -> PyResult<String> {
    snapshots::diff_snapshots(root, base_id, target_id, limit).map_err(PyValueError::new_err)
}

#[pyfunction]
fn snapshots_state(root: &str, include_status: bool) -> String { snapshots::state(root, include_status) }

#[pyfunction]
fn snapshots_restore_snapshot(root: &str, snapshot_id: &str) -> PyResult<String> {
    snapshots::restore_snapshot(root, snapshot_id).map_err(PyValueError::new_err)
}

#[pyfunction]
fn snapshots_delete_snapshot(root: &str, snapshot_id: &str) -> PyResult<String> {
    snapshots::delete_snapshot(root, snapshot_id).map_err(PyValueError::new_err)
}

#[pyfunction]
fn snapshots_push_to_folder(root: &str, folder: &str, slug: &str) -> PyResult<String> {
    snapshots::push_to_folder(root, folder, slug).map_err(PyValueError::new_err)
}

#[pyfunction]
fn snapshots_pull_from_folder(root: &str, folder: &str, slug: &str) -> PyResult<String> {
    snapshots::pull_from_folder(root, folder, slug).map_err(PyValueError::new_err)
}

#[pyfunction]
fn extras_update_version_tuple(value: &str) -> Vec<i64> {
    extras::update_version_tuple(value)
}

#[pyfunction]
fn extras_update_is_newer(candidate: &str, current: &str) -> bool {
    extras::update_is_newer(candidate, current)
}

#[pyfunction]
fn extras_game_options_normalize(values_json: &str) -> String {
    extras::game_options_normalize(values_json)
}

#[pyfunction]
fn extras_game_options_for(values_json: &str) -> String {
    extras::game_options_for(values_json)
}

#[pyfunction]
fn extras_game_options_read_text(raw: &str) -> String {
    extras::game_options_read_text(raw)
}

#[pyfunction]
fn extras_game_options_merge_text(raw: &str, values_json: &str) -> (String, String) {
    extras::game_options_merge_text(raw, values_json)
}

#[pyfunction]
fn extras_serverlist_split_address(address: &str) -> (String, i64) {
    extras::serverlist_split_address(address)
}

#[pyfunction]
fn extras_curseforge_sort_versions(versions_json: &str) -> String {
    extras::curseforge_sort_versions(versions_json)
}

#[pyfunction]
fn extras_curseforge_project_reference(text: &str) -> bool {
    extras::curseforge_project_reference(text)
}

#[pyfunction]
fn extras_curseforge_cdn_url(file_id: &str, filename: &str) -> String {
    extras::curseforge_cdn_url(file_id, filename)
}

#[pyfunction]
fn extras_protocol_link_uri_from_args(args: Vec<String>) -> String {
    extras::protocol_link_uri_from_args(args)
}

#[pyfunction]
fn extras_crash_description(report_text: &str) -> String {
    extras::crash_description(report_text)
}

#[pyfunction]
fn extras_crash_level_name(report_text: &str, log_text: &str) -> String {
    extras::crash_level_name(report_text, log_text)
}

#[pyfunction]
fn extras_crash_excerpt(report_text: &str, log_text: &str, stderr_text: &str) -> String {
    extras::crash_excerpt(report_text, log_text, stderr_text)
}

#[pyfunction]
fn extras_crash_latest_report(game_dir: &str) -> String {
    extras::latest_crash_report(game_dir)
}

#[pyfunction]
fn extras_read_tail(path: &str, limit: usize) -> String {
    extras::read_tail(path, limit)
}

#[pyfunction]
fn extras_system_recommend_setup(total_gb_json: &str, ram_min: i64, ram_max: i64) -> String {
    extras::system_recommend_setup(total_gb_json, ram_min, ram_max)
}

#[pyfunction]
fn extras_secret_store_is_encrypted(value: &str) -> bool {
    value.starts_with("enc:v1:")
}

#[pyfunction]
fn vanilla_library_downloads(
    version_json: &str,
    mc_root: &str,
    os_name: &str,
    arch: &str,
) -> Vec<(String, String, Option<i64>, String)> {
    vanilla::library_downloads(version_json, mc_root, os_name, arch)
}

#[pyfunction]
fn modpacks_zip_member_target(base: &str, name: &str) -> String {
    modpacks::zip_member_target(base, name)
}

#[pyfunction]
fn modpacks_modpack_loader(dependencies_json: &str) -> (String, String) {
    modpacks::modpack_loader(dependencies_json)
}

#[pyfunction]
fn modpacks_curseforge_loader(manifest_json: &str) -> (String, String) {
    modpacks::curseforge_loader(manifest_json)
}

#[pyfunction]
fn modpacks_hash_algorithm(hashes_json: &str) -> (String, String) {
    modpacks::hash_algorithm(hashes_json)
}

#[pyfunction]
fn modpacks_java_available(path: &str, is_file: bool, which_java: bool) -> bool {
    modpacks::java_available(path, is_file, which_java)
}

#[pyfunction]
fn misc_jvm_preset_args(name: &str) -> Vec<String> {
    misc::jvm_preset_args(name)
}

#[pyfunction]
fn misc_jvm_preset_label(name: &str) -> String {
    misc::jvm_preset_label(name)
}

#[pyfunction]
fn misc_jvm_preset_id_for(args: Vec<String>) -> String {
    misc::jvm_preset_id_for(args)
}

#[pyfunction]
fn misc_optimizer_optimized_ram(mod_count: &str, total_gb: &str, ram_min: i64, ram_max: i64) -> i64 {
    misc::optimizer_optimized_ram(mod_count, total_gb, ram_min, ram_max)
}

#[pyfunction]
fn misc_jvm_recommended_ram(mod_count: &str, total_gb: &str, ram_min: i64, ram_max: i64) -> i64 {
    misc::jvm_recommended_ram(mod_count, total_gb, ram_min, ram_max)
}

#[pyfunction]
fn misc_mclogs_trim_to_limit(text: &str) -> String {
    misc::mclogs_trim_to_limit(text)
}

#[pyfunction]
fn misc_modrinth_primary_file(version_json: &str) -> String {
    misc::modrinth_primary_file(version_json)
}

#[pyfunction]
fn misc_modrinth_required_dependencies(version_json: &str) -> String {
    misc::modrinth_required_dependencies(version_json)
}

#[pyfunction]
fn misc_mod_versions_sort(versions_json: &str) -> String {
    misc::mod_versions_sort(versions_json)
}

#[pyfunction]
fn misc_banners_safe_name(version: &str) -> String {
    misc::banners_safe_name(version)
}

#[pyfunction]
fn misc_banners_suffix(url: &str) -> String {
    misc::banners_suffix(url)
}

#[pyfunction]
fn misc_banners_sniff_suffix(data: Vec<u8>) -> String {
    misc::banners_sniff_suffix(&data)
}

#[pyfunction]
fn misc_banners_wiki_title(version: &str) -> String {
    misc::banners_wiki_title(version)
}

#[pyfunction]
fn loaders_maven_path(coordinate: &str) -> String {
    loaders::maven_path(coordinate)
}

#[pyfunction]
fn loaders_versions_of_game(all_versions: Vec<String>, game_version: &str) -> Vec<String> {
    loaders::versions_of_game(all_versions, game_version)
}

#[pyfunction]
fn loaders_is_legacy_neoforge(game_version: &str) -> bool {
    loaders::is_legacy_neoforge(game_version)
}

#[pyfunction]
fn loaders_neoforge_prefixes(game_version: &str) -> Vec<String> {
    loaders::neoforge_prefixes(game_version)
}

#[pyfunction]
fn loaders_prism_filter_builds(entries_json: &str, game_version: &str) -> Vec<(String, String)> {
    loaders::prism_filter_builds(entries_json, game_version)
}

#[pyfunction]
fn loaders_fabric_parse_builds(data_json: &str) -> Vec<(String, String)> {
    loaders::fabric_parse_builds(data_json)
}

#[pyfunction]
fn loaders_quilt_parse_builds(data_json: &str) -> Vec<(String, String)> {
    loaders::quilt_parse_builds(data_json)
}

#[pyfunction]
fn loaders_neoforge_from_maven(all_versions_json: &str, game_version: &str) -> Vec<(String, String)> {
    loaders::neoforge_from_maven(all_versions_json, game_version)
}

#[pyfunction]
fn loaders_installer_url(loader_key: &str, game_version: &str, loader_version: &str) -> String {
    loaders::installer_url(loader_key, game_version, loader_version)
}

#[pyfunction]
fn loaders_console_java(exe: &str) -> String {
    loaders::console_java(exe)
}

#[pyfunction]
fn loaders_vanilla_versions(mc_root: &str) -> Vec<String> {
    loaders::vanilla_versions(mc_root)
}

#[pyfunction]
fn loaders_neoforge_runtime_missing(
    version_id: &str,
    mc_root: &str,
    os_name: &str,
    arch: &str,
) -> Vec<String> {
    loaders::neoforge_runtime_missing(version_id, mc_root, os_name, arch)
}

#[pyfunction]
fn loaders_find_loader_profile(
    loader_key: &str,
    game_version: &str,
    loader_version: &str,
    mc_root: &str,
    os_name: &str,
    arch: &str,
) -> String {
    loaders::find_loader_profile(
        loader_key,
        game_version,
        loader_version,
        mc_root,
        os_name,
        arch,
    )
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
    m.add_function(wrap_pyfunction!(versions_extract_natives, m)?)?;
    m.add_function(wrap_pyfunction!(versions_prepare_legacy_assets, m)?)?;
    m.add_function(wrap_pyfunction!(java_runtime_is_intact, m)?)?;
    m.add_function(wrap_pyfunction!(java_runtime_java_executable, m)?)?;
    m.add_function(wrap_pyfunction!(java_runtime_runtime_java_path, m)?)?;
    m.add_function(wrap_pyfunction!(java_runtime_platform_key, m)?)?;
    m.add_function(wrap_pyfunction!(java_runtime_system_java_major, m)?)?;
    m.add_function(wrap_pyfunction!(instances_screenshot_entries, m)?)?;
    m.add_function(wrap_pyfunction!(instances_instance_contents, m)?)?;
    m.add_function(wrap_pyfunction!(instances_installed_mod_entry, m)?)?;
    m.add_function(wrap_pyfunction!(instances_installed_pack_entry, m)?)?;
    m.add_function(wrap_pyfunction!(loaders_maven_path, m)?)?;
    m.add_function(wrap_pyfunction!(loaders_versions_of_game, m)?)?;
    m.add_function(wrap_pyfunction!(loaders_is_legacy_neoforge, m)?)?;
    m.add_function(wrap_pyfunction!(loaders_neoforge_prefixes, m)?)?;
    m.add_function(wrap_pyfunction!(loaders_prism_filter_builds, m)?)?;
    m.add_function(wrap_pyfunction!(loaders_fabric_parse_builds, m)?)?;
    m.add_function(wrap_pyfunction!(loaders_quilt_parse_builds, m)?)?;
    m.add_function(wrap_pyfunction!(loaders_neoforge_from_maven, m)?)?;
    m.add_function(wrap_pyfunction!(loaders_installer_url, m)?)?;
    m.add_function(wrap_pyfunction!(loaders_console_java, m)?)?;
    m.add_function(wrap_pyfunction!(loaders_vanilla_versions, m)?)?;
    m.add_function(wrap_pyfunction!(loaders_neoforge_runtime_missing, m)?)?;
    m.add_function(wrap_pyfunction!(loaders_find_loader_profile, m)?)?;
    m.add_function(wrap_pyfunction!(vanilla_library_downloads, m)?)?;
    m.add_function(wrap_pyfunction!(extras_update_version_tuple, m)?)?;
    m.add_function(wrap_pyfunction!(extras_update_is_newer, m)?)?;
    m.add_function(wrap_pyfunction!(extras_game_options_normalize, m)?)?;
    m.add_function(wrap_pyfunction!(extras_game_options_for, m)?)?;
    m.add_function(wrap_pyfunction!(extras_game_options_read_text, m)?)?;
    m.add_function(wrap_pyfunction!(extras_game_options_merge_text, m)?)?;
    m.add_function(wrap_pyfunction!(extras_serverlist_split_address, m)?)?;
    m.add_function(wrap_pyfunction!(extras_curseforge_sort_versions, m)?)?;
    m.add_function(wrap_pyfunction!(extras_curseforge_project_reference, m)?)?;
    m.add_function(wrap_pyfunction!(extras_curseforge_cdn_url, m)?)?;
    m.add_function(wrap_pyfunction!(extras_protocol_link_uri_from_args, m)?)?;
    m.add_function(wrap_pyfunction!(extras_crash_description, m)?)?;
    m.add_function(wrap_pyfunction!(extras_crash_level_name, m)?)?;
    m.add_function(wrap_pyfunction!(extras_crash_excerpt, m)?)?;
    m.add_function(wrap_pyfunction!(extras_crash_latest_report, m)?)?;
    m.add_function(wrap_pyfunction!(extras_read_tail, m)?)?;
    m.add_function(wrap_pyfunction!(extras_system_recommend_setup, m)?)?;
    m.add_function(wrap_pyfunction!(extras_secret_store_is_encrypted, m)?)?;

    m.add_function(wrap_pyfunction!(modpacks_zip_member_target, m)?)?;
    m.add_function(wrap_pyfunction!(modpacks_modpack_loader, m)?)?;
    m.add_function(wrap_pyfunction!(modpacks_curseforge_loader, m)?)?;
    m.add_function(wrap_pyfunction!(modpacks_hash_algorithm, m)?)?;
    m.add_function(wrap_pyfunction!(modpacks_java_available, m)?)?;
    m.add_function(wrap_pyfunction!(misc_jvm_preset_args, m)?)?;
    m.add_function(wrap_pyfunction!(misc_jvm_preset_label, m)?)?;
    m.add_function(wrap_pyfunction!(misc_jvm_preset_id_for, m)?)?;
    m.add_function(wrap_pyfunction!(misc_optimizer_optimized_ram, m)?)?;
    m.add_function(wrap_pyfunction!(misc_jvm_recommended_ram, m)?)?;
    m.add_function(wrap_pyfunction!(misc_mclogs_trim_to_limit, m)?)?;
    m.add_function(wrap_pyfunction!(misc_modrinth_primary_file, m)?)?;
    m.add_function(wrap_pyfunction!(misc_modrinth_required_dependencies, m)?)?;
    m.add_function(wrap_pyfunction!(misc_mod_versions_sort, m)?)?;
    m.add_function(wrap_pyfunction!(misc_banners_safe_name, m)?)?;
    m.add_function(wrap_pyfunction!(misc_banners_suffix, m)?)?;
    m.add_function(wrap_pyfunction!(misc_banners_sniff_suffix, m)?)?;
    m.add_function(wrap_pyfunction!(misc_banners_wiki_title, m)?)?;
    m.add_function(wrap_pyfunction!(snapshots_read_index, m)?)?;
    m.add_function(wrap_pyfunction!(snapshots_read_manifest, m)?)?;
    m.add_function(wrap_pyfunction!(snapshots_collect_files, m)?)?;
    m.add_function(wrap_pyfunction!(snapshots_create_snapshot, m)?)?;
    m.add_function(wrap_pyfunction!(snapshots_status, m)?)?;
    m.add_function(wrap_pyfunction!(snapshots_diff_snapshots, m)?)?;
    m.add_function(wrap_pyfunction!(snapshots_state, m)?)?;
    m.add_function(wrap_pyfunction!(snapshots_restore_snapshot, m)?)?;
    m.add_function(wrap_pyfunction!(snapshots_delete_snapshot, m)?)?;
    m.add_function(wrap_pyfunction!(snapshots_push_to_folder, m)?)?;
    m.add_function(wrap_pyfunction!(snapshots_pull_from_folder, m)?)?;
    m.add_function(wrap_pyfunction!(net_normalize_proxy, m)?)?;
    m.add_function(wrap_pyfunction!(net_host_is_private, m)?)?;
    m.add_function(wrap_pyfunction!(net_url_is_private, m)?)?;
    m.add_function(wrap_pyfunction!(net_url_host, m)?)?;
    m.add_function(wrap_pyfunction!(net_sanitize_url_for_log, m)?)?;
    m.add_function(wrap_pyfunction!(net_parse_dns_servers, m)?)?;
    m.add_function(wrap_pyfunction!(net_dns_answers, m)?)?;
    m.add_function(wrap_pyfunction!(net_dns_query, m)?)?;
    m.add_function(wrap_pyfunction!(plugins_inside, m)?)?;
    m.add_function(wrap_pyfunction!(plugins_text, m)?)?;
    m.add_function(wrap_pyfunction!(plugins_read_i18n, m)?)?;
    m.add_function(wrap_pyfunction!(plugins_read_account_types, m)?)?;
    m.add_function(wrap_pyfunction!(plugins_image_data_url, m)?)?;
    m.add_function(wrap_pyfunction!(plugins_read_manifest, m)?)?;
    m.add_function(wrap_pyfunction!(plugins_scan, m)?)?;
    m.add_function(wrap_pyfunction!(plugins_install_optional, m)?)?;
    m.add_function(wrap_pyfunction!(plugins_discover, m)?)?;
    m.add_function(wrap_pyfunction!(plugins_disabled_ids, m)?)?;
    m.add_function(wrap_pyfunction!(plugins_write_disabled, m)?)?;
    m.add_function(wrap_pyfunction!(plugins_permission_for_method, m)?)?;
    m.add_function(wrap_pyfunction!(plugins_public, m)?)?;
    m.add_function(wrap_pyfunction!(plugins_read_script, m)?)?;
    m.add_function(wrap_pyfunction!(plugins_remove_avatar_files, m)?)?;
    m.add_function(wrap_pyfunction!(plugins_builtin_data_dir, m)?)?;
    m.add_function(wrap_pyfunction!(plugins_valid_id, m)?)?;
    m.add_function(wrap_pyfunction!(plugins_valid_action, m)?)?;
    m.add_function(wrap_pyfunction!(plugins_valid_account_kind, m)?)?;
    m.add_function(wrap_pyfunction!(serverlist_read_servers, m)?)?;
    m.add_function(wrap_pyfunction!(serverlist_dumps, m)?)?;
    m.add_function(wrap_pyfunction!(serverlist_write_servers, m)?)?;
    m.add_function(wrap_pyfunction!(serverlist_normalize_icon, m)?)?;
    m.add_function(wrap_pyfunction!(serverlist_ping, m)?)?;
    Ok(())
}
