"""Minecraft version metadata, classpath and launch arguments."""

import json
import os
import re
import shutil
import uuid
import zipfile
from pathlib import Path

from .config import APP_NAME, ARCH, MC, OS_NAME
from .java_runtime import java_executable

# authlib-injector points the game's session servers at a third-party
# Yggdrasil provider (Ely.by); the value is the provider's API root.
ELY_JAVA_AGENT = "ely.by"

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


def list_versions():
    """Return playable versions: (id, json path), newest first."""
    result = _native_call("versions_list_versions", str(MC))
    if result is not None:
        return [(vid, Path(meta)) for vid, meta in result]
    root = MC / "versions"
    found = []
    if not root.is_dir():
        return found
    for entry in root.iterdir():
        if not entry.is_dir():
            continue
        meta = entry / f"{entry.name}.json"
        if not meta.is_file():
            meta = next(entry.glob("*.json"), None)
        if meta is None:
            continue
        try:
            data = json.loads(meta.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if "mainClass" not in data and "inheritsFrom" not in data:
            continue
        found.append((data.get("id", entry.name), meta, data.get("releaseTime", "")))
    found.sort(key=lambda item: item[2], reverse=True)
    return [(vid, meta) for vid, meta, _ in found]


def version_meta(version_id: str) -> Path:
    """Path of a version's JSON, tolerating a differently named file."""
    result = _native_call("versions_version_meta", str(MC), str(version_id))
    if result is not None:
        return Path(result)
    folder = MC / "versions" / version_id
    meta = folder / f"{version_id}.json"
    if meta.is_file():
        return meta
    if folder.is_dir():
        candidate = next(folder.glob("*.json"), None)
        if candidate is not None:
            return candidate
    return meta


def neoforge_loader_version(version_id: str) -> str:
    """The loader build in a ``neoforge-21.1.264`` profile id."""
    result = _native_call(
        "versions_neoforge_loader_version", str(version_id or "").strip())
    if result is not None:
        return result
    match = re.match(r"^neoforge-(.+)$", str(version_id or "").strip(),
                     re.IGNORECASE)
    return match.group(1) if match else ""


def fml_argument(version: dict, name: str) -> str:
    """Value of a ``--fml.*`` game argument, e.g. ``--fml.mcVersion``."""
    result = _native_call(
        "versions_fml_argument", json.dumps(version), str(name))
    if result is not None:
        return result
    game = (version.get("arguments") or {}).get("game", [])
    for index, item in enumerate(game):
        if isinstance(item, str) and item == name and index + 1 < len(game):
            return str(game[index + 1])
    return ""


def neoforge_runtime_paths(version: dict) -> list:
    """Jars NeoForge resolves through maven lookups, not the classpath.

    Since NeoForge 21.x the version JSON lists only helper libraries. FML
    finds the "neoforge" system mod (the universal jar) itself, and builds the
    game module from the NeoForm ``srg`` jar plus the installer-generated
    ``client`` overlay, using ``-DlibraryDirectory`` and the ``--fml.*``
    arguments. These jars must exist on disk but must stay off the launch
    classpath: BootstrapLauncher would turn them into an automatic module
    named "neoforge" that exports ``net.minecraft.*`` too, and the game dies
    with "Modules minecraft and neoforge export package ... to module
    mixin_synthetic".
    """
    result = _native_call(
        "versions_neoforge_runtime_paths", json.dumps(version), str(MC))
    if result is not None:
        return [Path(path) for path in result]
    loader = neoforge_loader_version(version.get("id"))
    mc_version = fml_argument(version, "--fml.mcVersion")
    neoform = fml_argument(version, "--fml.neoFormVersion")
    if not loader or not mc_version or not neoform:
        return []
    folder = MC / "libraries" / "net" / "neoforged" / "neoforge" / loader
    paths = [folder / f"neoforge-{loader}-{classifier}.jar"
             for classifier in ("universal", "client")]
    neoforge = f"{mc_version}-{neoform}"
    base = MC / "libraries" / "net" / "minecraft" / "client" / neoforge
    paths += [base / f"client-{neoforge}-{classifier}.jar"
              for classifier in ("srg", "extra")]
    return paths


def load_version(meta: Path) -> dict:
    """Load a version JSON, merging a parent version if it inherits one."""
    result = _native_call(
        "versions_load_version", str(meta), str(MC))
    if result is not None:
        return json.loads(result)
    data = json.loads(Path(meta).read_text(encoding="utf-8"))
    parent_id = data.get("inheritsFrom")
    if not parent_id:
        return data
    parent = load_version(version_meta(parent_id))

    merged = dict(parent)
    for key in ("id", "mainClass", "assets", "assetIndex", "minecraftArguments",
                "javaVersion", "jar", "logging", "complianceLevel", "type"):
        if key in data:
            merged[key] = data[key]
    merged["libraries"] = parent.get("libraries", []) + data.get("libraries", [])

    # A loader profile has no client jar of its own — it launches the jar of
    # the base version it inherits from.
    if "jar" not in merged:
        merged["jar"] = parent_id

    if "arguments" in data or "arguments" in parent:
        merged["arguments"] = {
            "game": _arg_list(parent, "game") + _arg_list(data, "game"),
            "jvm": _arg_list(parent, "jvm") + _arg_list(data, "jvm"),
        }
    return merged


def _arg_list(data: dict, side: str):
    return list((data.get("arguments") or {}).get(side, []))


def rule_allows(rules, features=None) -> bool:
    if not rules:
        return True
    result = _native_call(
        "versions_rule_allows", json.dumps(rules), json.dumps(features or {}),
        OS_NAME, ARCH)
    if result is not None:
        return bool(result)
    allowed = False
    for rule in rules:
        os_req = rule.get("os")
        feat_req = rule.get("features")
        matches = True
        if os_req:
            if "name" in os_req and os_req["name"] != OS_NAME:
                matches = False
            if "arch" in os_req and os_req["arch"] != ARCH:
                matches = False
        if feat_req:
            features = features or {}
            if any(features.get(name) != value for name, value in feat_req.items()):
                matches = False
        if matches:
            allowed = rule.get("action") == "allow"
    return allowed


def library_path(name: str) -> Path:
    result = _native_call("versions_library_path", str(name), str(MC))
    if result is not None:
        return Path(result)
    parts = name.split(":")
    group, artifact, version = parts[0], parts[1], parts[2]
    classifier = parts[3] if len(parts) > 3 else None
    file_name = f"{artifact}-{version}" + (f"-{classifier}" if classifier else "") + ".jar"
    return MC / "libraries" / group.replace(".", "/") / artifact / version / file_name


def _classifier(lib: dict):
    parts = lib.get("name", "").split(":")
    return parts[3] if len(parts) > 3 else ""


def _for_this_machine(lib: dict) -> bool:
    """Native jars are often gated by OS only, so the arch lives in the name."""
    classifier = _classifier(lib)
    if not classifier:
        return True
    if OS_NAME == "windows":
        if "linux" in classifier or "macos" in classifier or classifier.endswith("-osx"):
            return False
        if classifier.endswith("-x86") and ARCH != "x86":
            return False
        if "arm64" in classifier:
            return False
    return True


def _artifact_path(lib: dict):
    """Path of a library's plain jar, ignoring native-only classifiers."""
    downloads = lib.get("downloads") or {}
    artifact = downloads.get("artifact")
    if artifact and artifact.get("path"):
        return MC / "libraries" / artifact["path"]
    if "name" in lib and not lib.get("natives"):
        return library_path(lib["name"])
    return None


def collect_classpath(version: dict):
    result = _native_call(
        "versions_collect_classpath", json.dumps(version), str(MC),
        OS_NAME, ARCH)
    if result is not None:
        jars, missing = result
        return [Path(jar) for jar in jars], list(missing)
    jars = []
    missing = []
    seen = set()
    for lib in version.get("libraries", []):
        if not rule_allows(lib.get("rules")) or not _for_this_machine(lib):
            continue
        path = _artifact_path(lib)
        if path is None:
            continue
        # NeoForge/Forge JSONs list some vanilla libraries twice; a duplicate
        # classpath entry makes BootstrapLauncher die with "Duplicate key".
        key = str(path)
        if key in seen:
            continue
        seen.add(key)
        if path.is_file():
            jars.append(path)
        else:
            missing.append(path.name)
    return jars, missing


def client_jar(version: dict, meta: Path) -> Path:
    result = _native_call(
        "versions_client_jar", json.dumps(version), str(meta), str(MC))
    if result is not None:
        return Path(result)
    jar_id = version.get("jar") or version.get("id")
    candidate = MC / "versions" / jar_id / f"{jar_id}.jar"
    if candidate.is_file():
        return candidate
    sibling = Path(meta).with_suffix(".jar")
    if sibling.is_file():
        return sibling
    return candidate


def natives_dir(version_id: str) -> Path:
    target = MC / "versions" / version_id / "natives"
    target.mkdir(parents=True, exist_ok=True)
    return target


def _native_matches(classifier: str) -> bool:
    """True if a natives-* classifier belongs to this OS and CPU arch."""
    if not classifier.startswith("natives-"):
        return False
    rest = classifier[len("natives-"):]
    os_name = rest.split("-")[0]
    if os_name == "macos":
        os_name = "osx"
    if os_name != OS_NAME:
        return False
    if OS_NAME == "windows":
        arch = rest[len("natives-windows"):]
        return arch in ("", "-x64") if ARCH == "x64" else arch in ("", "-x86")
    if OS_NAME == "linux":
        arch = rest[len("natives-linux"):]
        return arch in ("", "-x64") if ARCH == "x64" else arch in ("", "-x86")
    return True


def extract_natives(version: dict, version_id: str):
    """Unpack native libraries, supporting both old (natives map) and
    new (natives-<os> classifier library) JSON formats."""
    result = _native_call("versions_extract_natives", json.dumps(version),
                          str(version_id), str(MC), OS_NAME, ARCH)
    if result is not None:
        return Path(result)
    target = natives_dir(version_id)
    for lib in version.get("libraries", []):
        if not rule_allows(lib.get("rules")):
            continue
        jar = None
        classifier = _classifier(lib)
        if classifier and _native_matches(classifier):
            # modern LWJGL3: the artifact itself is a natives jar
            downloads = lib.get("downloads") or {}
            artifact = downloads.get("artifact")
            if artifact and artifact.get("path"):
                jar = MC / "libraries" / artifact["path"]
            else:
                jar = library_path(lib["name"])
        else:
            # legacy: "natives" field picks the platform classifier
            natives = lib.get("natives")
            if not natives:
                continue
            native_cls = natives.get(OS_NAME)
            if not native_cls:
                continue
            native_cls = native_cls.replace("${arch}", "64" if ARCH == "x64" else "32")
            downloads = lib.get("downloads") or {}
            classified = (downloads.get("classifiers") or {}).get(native_cls)
            if classified and classified.get("path"):
                jar = MC / "libraries" / classified["path"]
            else:
                jar = library_path(lib["name"] + ":" + native_cls)
        if jar is None or not jar.is_file():
            continue
        exclude = set((lib.get("extract") or {}).get("exclude", []))
        with zipfile.ZipFile(jar) as archive:
            for info in archive.infolist():
                name = info.filename
                if info.is_dir() or name.startswith("META-INF"):
                    continue
                if any(name.startswith(prefix) for prefix in exclude):
                    continue
                archive.extract(info, target)
    return target


def expand_arg(value, variables: dict):
    result = _native_call(
        "versions_expand_arg", str(value),
        json.dumps([[str(k), str(v)] for k, v in variables.items()]))
    if result is not None:
        return result
    text = value
    for key, replacement in variables.items():
        text = text.replace("${" + key + "}", replacement)
    return text


def _materialize_assets(objects: dict, root: Path):
    """Copy index objects to their plain names (legacy/virtual layouts)."""
    for name, obj in objects.items():
        parts = Path(str(name)).parts
        if not parts or ".." in parts:
            continue
        digest = str(obj.get("hash") or "")
        if len(digest) < 2:
            continue
        source = MC / "assets" / "objects" / digest[:2] / digest
        target = root / name
        try:
            if (target.is_file()
                    and target.stat().st_size == int(obj.get("size") or 0)):
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, target)
        except (OSError, ValueError):
            continue


def prepare_legacy_assets(version: dict, game_dir: Path) -> Path:
    """Assets dir for the game, materialising the pre-1.7 layouts.

    Very old versions read sounds from <game_dir>/resources
    (``map_to_resources``); 1.6–1.6.4 expect plain asset names in a
    ``virtual/<index>`` folder.
    """
    result = _native_call("versions_prepare_legacy_assets",
                          json.dumps(version), str(game_dir), str(MC))
    if result is not None:
        return Path(result)
    index_id = ((version.get("assetIndex") or {}).get("id")
                or version.get("assets") or "")
    if not index_id:
        return MC / "assets"
    index_path = MC / "assets" / "indexes" / f"{index_id}.json"
    try:
        index = json.loads(index_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return MC / "assets"
    objects = index.get("objects") or {}
    if not objects:
        return MC / "assets"
    if index.get("map_to_resources"):
        _materialize_assets(objects, Path(game_dir) / "resources")
        return MC / "assets"
    if index.get("virtual"):
        virtual = MC / "assets" / "virtual" / index_id
        _materialize_assets(objects, virtual)
        return virtual
    return MC / "assets"


def build_command(version: dict, meta: Path, player: str, ram_gb: int,
                  game_dir: Path = None, auth: dict = None,
                  extra_args=None, java_args=None):
    # Microsoft sessions come from the launcher itself; offline and
    # third-party (Ely.by) sessions are supplied by plugins through the
    # account auth providers. An offline session still has a token ("0"),
    # which older versions expect to be non-empty.
    kind = str((auth or {}).get("kind") or "microsoft")
    if not isinstance(auth, dict) or (
            not auth.get("token") and kind != "offline"):
        raise RuntimeError(
            "A signed-in account session is required to launch Minecraft.")
    version_id = version.get("id", Path(meta).stem)
    natives = extract_natives(version, version_id)
    game_directory = Path(game_dir) if game_dir else MC
    assets_root = prepare_legacy_assets(version, game_directory)

    token = str(auth.get("token") or "0")
    player_uuid = str(auth.get("uuid") or uuid.uuid3(
        uuid.NAMESPACE_DNS, "OfflinePlayer:" + str(player)))
    auth_name = str(auth.get("name") or player)
    xuid = str(auth.get("xuid") or "0")
    authlib = str(auth.get("authlib") or "")
    extra = [str(arg) for arg in (extra_args or [])]
    java = [str(arg) for arg in (java_args or [])]
    java_exe = java_executable(version)

    context = {
        "java_exe": java_exe,
        "ram_gb": int(ram_gb),
        "natives": str(natives),
        "assets_root": str(assets_root),
        "game_dir": str(game_directory),
        "kind": kind,
        "token": token,
        "player_uuid": player_uuid,
        "auth_name": auth_name,
        "xuid": xuid,
        "authlib": authlib,
        "extra_args": extra,
        "java_args": java,
        "app_name": APP_NAME,
        "mc_root": str(MC),
        "os_name": OS_NAME,
        "arch": ARCH,
    }
    result = _native_call("versions_build_command",
                          json.dumps(version), str(meta), json.dumps(context))
    if result is not None:
        command, missing = result
        return list(command), list(missing)

    jars, missing = collect_classpath(version)
    client = client_jar(version, meta)
    if not client.is_file():
        missing.append(client.name)

    classpath = os.pathsep.join(str(jar) for jar in jars + [client])
    variables = {
        "natives_directory": str(natives),
        "launcher_name": APP_NAME,
        "launcher_version": "1",
        "classpath": classpath,
        "auth_player_name": auth_name,
        "version_name": version_id,
        "game_directory": str(game_directory),
        "assets_root": str(assets_root),
        "game_assets": str(assets_root),
        "assets_index_name": (version.get("assetIndex") or {}).get("id")
        or version.get("assets", ""),
        "auth_uuid": player_uuid,
        "auth_access_token": token,
        # Pre-1.6.x versions take the token as the legacy session id.
        "auth_session": token,
        # Third-party sessions authenticate as "mojang", offline as "legacy";
        # newer versions only understand "msa" and "mojang".
        "user_type": {"ely": "mojang", "offline": "legacy"}.get(kind, "msa"),
        "version_type": version.get("type", "release"),
        "user_properties": "{}",
        "clientid": "0",
        "auth_xuid": xuid,
        "classpath_separator": os.pathsep,
        "library_directory": str(MC / "libraries"),
    }

    command = [java_exe, f"-Xmx{ram_gb}G", f"-Xms{ram_gb}G"]
    # Per-profile JVM arguments sit after the memory flags and before the
    # arguments the version JSON itself requires.
    command += java
    if authlib and kind == "ely":
        # Redirects the game's session and skin servers to the provider.
        command.append(f"-javaagent:{authlib}={ELY_JAVA_AGENT}")

    if "arguments" in version:
        for entry in version["arguments"].get("jvm", []):
            command += _resolved(entry, variables)
    else:
        command += [
            f"-Djava.library.path={natives}",
            "-cp", classpath,
        ]

    # NeoForge JSONs set "-DignoreList=client-extra,<loader>.jar" because the
    # official launcher keeps the client jar under the loader's version name.
    # We launch the base version's jar instead, so name it here too: otherwise
    # securejarhandler treats the vanilla jar as a second module that also
    # exports net.minecraft.server.
    client_name = client.name
    for index, arg in enumerate(command):
        if not arg.startswith("-DignoreList="):
            continue
        entries = [item for item in arg[len("-DignoreList="):].split(",") if item]
        if client_name not in entries:
            entries.append(client_name)
        command[index] = "-DignoreList=" + ",".join(entries)

    command.append(version["mainClass"])

    if "arguments" in version:
        for entry in version["arguments"].get("game", []):
            command += _resolved(entry, variables)
    else:
        for item in version.get("minecraftArguments", "").split():
            command.append(expand_arg(item, variables))

    # Extras such as --quickPlaySingleplayer go after the game arguments.
    command += extra

    return command, missing


def _resolved(entry, variables):
    if isinstance(entry, str):
        return [expand_arg(entry, variables)]
    if isinstance(entry, dict) and rule_allows(entry.get("rules")):
        value = entry.get("value", [])
        values = value if isinstance(value, list) else [value]
        return [expand_arg(item, variables) for item in values]
    return []


def game_version_of(meta: Path) -> str:
    """The vanilla version a profile is based on (inheritsFrom for modpacks)."""
    result = _native_call("versions_game_version_of", str(meta))
    if result is not None:
        return result
    try:
        data = json.loads(Path(meta).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return Path(meta).stem
    return str(data.get("inheritsFrom") or data.get("id") or Path(meta).stem)


def detect_loader(version: dict) -> str:
    result = _native_call("versions_detect_loader", json.dumps(version))
    if result is not None:
        return result
    blob = " ".join(
        [str(version.get("id", "")), str(version.get("inheritsFrom", "")),
         str(version.get("jar", ""))]
        + [str(lib.get("name", "")) for lib in version.get("libraries", [])]
    ).lower()
    for loader in ("neoforge", "fabric", "quilt", "forge"):
        if loader in blob:
            return loader
    return "any"
