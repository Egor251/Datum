"""Plugin discovery / state / activation for Datum feature plugins.

See ``datum/plugins/__init__.py`` for the contract. The manager deliberately
does NOT import the operation registry: a plugin entry module registers its
ops itself via the normal ``@op`` decorator when imported.
"""

from __future__ import annotations

import importlib.util
import json
import os
import shutil
import sys
import tomllib
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

_MANIFEST = "plugin.toml"
_ENTRY_DEFAULT = "python/plugin_entry.py"


def repo_root() -> Path:
    # py/datum/plugins/manager.py -> repo root is three parents up from plugins/.
    return Path(__file__).resolve().parents[3]


def bundled_dir() -> Path:
    return repo_root() / "plugins"


def user_dir() -> Path:
    env = os.environ.get("DATUM_PLUGINS_DIR")
    if env:
        return Path(env)
    return Path.home() / ".datum" / "plugins"


def state_file() -> Path:
    return user_dir() / "enabled.json"


@dataclass(slots=True)
class PluginRecord:
    id: str
    name: str
    version: str
    description: str
    kind: str
    path: str
    source: str  # "bundled" | "user"
    entry: str
    ui: str | None
    ops: list[str] = field(default_factory=list)
    solvers: list[str] = field(default_factory=list)
    enabled: bool = True
    loaded: bool = False
    error: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


#: Ids whose entry module was successfully imported in this process.
_LOADED: set[str] = set()
_ERRORS: dict[str, str] = {}


def _read_state() -> dict[str, bool]:
    try:
        data = json.loads(state_file().read_text(encoding="utf-8"))
        if isinstance(data, dict):
            return {str(k): bool(v) for k, v in data.items()}
    except (OSError, ValueError):
        pass
    return {}


def _write_state(state: dict[str, bool]) -> None:
    path = state_file()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)


def _parse_manifest(plugin_dir: Path, source: str, state: dict[str, bool]) -> PluginRecord | None:
    mf = plugin_dir / _MANIFEST
    if not mf.is_file():
        return None
    try:
        raw = tomllib.loads(mf.read_text(encoding="utf-8"))
    except (OSError, tomllib.TOMLDecodeError) as e:
        return PluginRecord(
            id=plugin_dir.name, name=plugin_dir.name, version="0.0.0",
            description="", kind="unknown", path=str(plugin_dir), source=source,
            entry=_ENTRY_DEFAULT, ui=None, enabled=False,
            error=f"bad manifest: {e}",
        )
    p = raw.get("plugin") if isinstance(raw.get("plugin"), dict) else raw
    pid = str(p.get("id") or plugin_dir.name)
    entry = str(p.get("entry") or _ENTRY_DEFAULT)
    ui = p.get("ui")
    ops = [str(x) for x in (p.get("ops") or [])]
    solvers = [str(x) for x in (p.get("solvers") or [])]
    enabled = state.get(pid, True)
    return PluginRecord(
        id=pid,
        name=str(p.get("name") or pid),
        version=str(p.get("version") or "0.0.0"),
        description=str(p.get("description") or ""),
        kind=str(p.get("kind") or "feature"),
        path=str(plugin_dir),
        source=source,
        entry=entry,
        ui=str(ui) if ui else None,
        ops=ops,
        solvers=solvers,
        enabled=enabled,
        loaded=pid in _LOADED,
        error=_ERRORS.get(pid),
    )


def discover_plugins() -> list[PluginRecord]:
    """All plugins from bundled + user roots. User copy wins on duplicate id."""
    state = _read_state()
    found: dict[str, PluginRecord] = {}
    for root, source in ((bundled_dir(), "bundled"), (user_dir(), "user")):
        if not root.is_dir():
            continue
        for child in sorted(root.iterdir()):
            if not child.is_dir():
                continue
            rec = _parse_manifest(child, source, state)
            if rec is None:
                continue
            # User plugin with same id overrides the bundled record.
            if rec.id in found and source == "bundled":
                continue
            found[rec.id] = rec
    return sorted(found.values(), key=lambda r: (r.source != "user", r.id))


def list_plugins() -> list[dict[str, Any]]:
    return [r.to_dict() for r in discover_plugins()]


def _entry_path(rec: PluginRecord) -> Path:
    p = Path(rec.entry)
    return p if p.is_absolute() else Path(rec.path) / p


def load_plugin(rec: PluginRecord) -> None:
    if rec.id in _LOADED:
        return
    entry = _entry_path(rec)
    if not entry.is_file():
        raise FileNotFoundError(f"entry not found: {entry}")
    # Make both the plugin root and its python/ dir importable for siblings.
    root = Path(rec.path)
    for extra in (root, root / "python"):
        if extra.is_dir() and str(extra) not in sys.path:
            sys.path.insert(0, str(extra))
    mod_name = f"datum_plugin_{rec.id.replace('-', '_')}"
    spec = importlib.util.spec_from_file_location(mod_name, entry)
    if spec is None or spec.loader is None:
        raise ImportError(f"cannot build module spec for {entry}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[mod_name] = module
    spec.loader.exec_module(module)
    _LOADED.add(rec.id)
    _ERRORS.pop(rec.id, None)


def load_enabled_plugins() -> list[dict[str, Any]]:
    """Import every enabled plugin entry. Failures are captured, never raised:
    one broken plugin must not take down the core registry."""
    result = []
    for rec in discover_plugins():
        if not rec.enabled:
            result.append({"id": rec.id, "loaded": False, "skipped": "disabled"})
            continue
        if rec.id in _LOADED:
            result.append({"id": rec.id, "loaded": True, "cached": True})
            continue
        try:
            load_plugin(rec)
            result.append({"id": rec.id, "loaded": True})
        except Exception as e:  # noqa: BLE001 - boundary: report to manager/UI
            _ERRORS[rec.id] = f"{type(e).__name__}: {e}"
            result.append({"id": rec.id, "loaded": False, "error": _ERRORS[rec.id]})
    return result


def set_enabled(plugin_id: str, enabled: bool) -> dict[str, Any]:
    rec = next((r for r in discover_plugins() if r.id == plugin_id), None)
    if rec is None:
        raise KeyError(f"unknown plugin: {plugin_id}")
    state = _read_state()
    state[plugin_id] = bool(enabled)
    _write_state(state)
    rec.enabled = enabled
    restart_required = not enabled  # unloading ops needs a process restart
    loaded_now = False
    if enabled and plugin_id not in _LOADED:
        try:
            load_plugin(rec)
            loaded_now = True
        except Exception as e:  # noqa: BLE001
            _ERRORS[plugin_id] = f"{type(e).__name__}: {e}"
            raise
    return {
        "id": plugin_id,
        "enabled": enabled,
        "loaded": plugin_id in _LOADED,
        "loaded_now": loaded_now,
        "restart_required": restart_required,
        "note": "Отключение полностью применится после перезапуска Datum." if restart_required else "",
    }


def install_plugin(source: str) -> dict[str, Any]:
    """Install a local plugin directory or .zip into the user plugin root."""
    src = Path(source).expanduser()
    if not src.exists():
        raise FileNotFoundError(source)
    user_root = user_dir()
    user_root.mkdir(parents=True, exist_ok=True)
    if src.is_dir():
        if not (src / _MANIFEST).is_file():
            raise ValueError(f"в каталоге нет {_MANIFEST}: {src}")
        dest = user_root / src.name
        if dest.resolve() == src.resolve():
            pass  # already inside user root
        else:
            if dest.exists():
                shutil.rmtree(dest)
            shutil.copytree(src, dest)
    elif src.suffix.lower() == ".zip":
        import zipfile
        with zipfile.ZipFile(src) as zf:
            names = zf.namelist()
            root_name = names[0].split("/")[0] if names else ""
            zf.extractall(user_root)
        dest = user_root / root_name if root_name and (user_root / root_name / _MANIFEST).is_file() else user_root
        if not (dest / _MANIFEST).is_file():
            # Maybe manifest sits at zip root.
            if (user_root / _MANIFEST).is_file():
                dest = user_root
            else:
                raise ValueError("в архиве не найден plugin.toml")
    else:
        raise ValueError("source must be a plugin directory or .zip")
    rec = _parse_manifest(dest, "user", _read_state())
    if rec is None:
        raise ValueError("plugin.toml не читается после установки")
    state = _read_state()
    state.setdefault(rec.id, True)
    _write_state(state)
    try:
        load_plugin(rec)
    except Exception as e:  # noqa: BLE001
        _ERRORS[rec.id] = f"{type(e).__name__}: {e}"
    return rec.to_dict()


def uninstall_plugin(plugin_id: str) -> dict[str, Any]:
    rec = next((r for r in discover_plugins() if r.id == plugin_id), None)
    if rec is None:
        raise KeyError(f"unknown plugin: {plugin_id}")
    if rec.source != "user":
        raise PermissionError("встроенный плагин нельзя удалить — можно только отключить")
    shutil.rmtree(rec.path, ignore_errors=True)
    state = _read_state()
    state.pop(plugin_id, None)
    _write_state(state)
    _LOADED.discard(plugin_id)
    _ERRORS.pop(plugin_id, None)
    return {"id": plugin_id, "uninstalled": True, "restart_required": True}
