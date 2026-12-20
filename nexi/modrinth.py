"""Modrinth search and dependency helpers."""

import json
import urllib.request

from .config import MODRINTH_API, USER_AGENT
from .net import network_event, note_failed_host, open_url
try:  # Rust ports live in nexi_native.pyd; the Python code below is the fallback.
    from . import nexi_native as _native
except ImportError:  # pragma: no cover - extension not built
    _native = None


def _native_call(name, *args):
    """Call a Rust helper, returning None when it is unavailable or fails."""
    if _native is None:
        return None
    func = getattr(_native, name, None)
    if func is None:
        return None
    try:
        return func(*args)
    except Exception:  # noqa: BLE001 - fall back to the Python implementation
        return None




def modrinth_get(path: str, params=None, timeout: float = 45):
    url = MODRINTH_API + path
    if params:
        url += "?" + urllib.parse.urlencode(params)
    request = urllib.request.Request(
        url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    try:
        with open_url(request, timeout=timeout) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        note_failed_host("api.modrinth.com")
        network_event("error", f"api.modrinth.com: HTTP {exc.code} for {path}")
        raise
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        reason = getattr(exc, "reason", exc)
        note_failed_host("api.modrinth.com")
        network_event("error", f"api.modrinth.com is unreachable ({reason})")
        raise RuntimeError(
            "Modrinth is unreachable from this network — check the "
            f"connection or a VPN ({reason})") from exc


def search_modrinth(query: str, game_version: str, loader: str,
                    project_type: str = "mod", offset: int = 0,
                    limit: int = 30):
    """(hits, total_hits) — Modrinth search is paginated by offset."""
    facets = [[f"project_type:{project_type}"]]
    if game_version:
        facets.append([f"versions:{game_version}"])
    if project_type in ("mod", "modpack") and loader and loader != "any":
        facets.append([f"categories:{loader}"])
    params = {
        "query": query,
        "limit": max(1, min(int(limit), 100)),
        "index": "relevance",
        "facets": json.dumps(facets),
    }
    if offset:
        params["offset"] = max(0, int(offset))
    data = modrinth_get("/search", params)
    return data.get("hits", []), int(data.get("total_hits") or 0)


def mod_versions(project_id: str, game_version: str, loader: str,
                 project_type: str = "mod", timeout: float = 45):
    params = {}
    if game_version and project_type != "modpack":
        params["game_versions"] = json.dumps([game_version])
    if project_type == "mod" and loader and loader != "any":
        params["loaders"] = json.dumps([loader])
    versions = modrinth_get(f"/project/{project_id}/version", params,
                            timeout=timeout)
    result = _native_call("misc_mod_versions_sort", json.dumps(versions))
    if result is not None:
        return json.loads(result)
    versions.sort(
        key=lambda v: (v.get("version_type") == "release", v.get("date_published", "")),
        reverse=True,
    )
    return versions


def project_info(project_id: str, timeout: float = 30):
    """Full Modrinth project record (loaders, game versions, license, links)."""
    return modrinth_get(f"/project/{project_id}", timeout=timeout)


def projects_info(project_ids, timeout: float = 30):
    """Bulk project records for dependency names and icons."""
    ids = [str(item) for item in project_ids if item]
    if not ids:
        return []
    data = modrinth_get("/projects", {"ids": json.dumps(ids[:100])},
                        timeout=timeout)
    return data if isinstance(data, list) else []


def primary_file(version: dict):
    result = _native_call("misc_modrinth_primary_file", json.dumps(version))
    if result is not None:
        return None if result == "None" else json.loads(result)
    files = version.get("files") or []
    for file in files:
        if file.get("primary"):
            return file
    for file in files:
        if str(file.get("filename", "")).lower().endswith(".jar"):
            return file
    return files[0] if files else None


def required_dependencies(version: dict):
    result = _native_call("misc_modrinth_required_dependencies", json.dumps(version))
    if result is not None:
        return json.loads(result)
    return [dep for dep in version.get("dependencies") or []
            if dep.get("dependency_type") == "required"]


def resolve_dependency(dep: dict, game_version: str, loader: str):
    """Look up the version to install for a required dependency, if possible."""
    version_id = dep.get("version_id")
    if version_id:
        try:
            return modrinth_get(f"/version/{version_id}")
        except (OSError, ValueError, urllib.error.HTTPError):
            return None
    project_id = dep.get("project_id")
    if not project_id:
        return None
    try:
        versions = mod_versions(project_id, game_version, loader)
    except (OSError, ValueError, urllib.error.HTTPError):
        return None
    return versions[0] if versions else None
