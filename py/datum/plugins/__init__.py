"""Datum plugin host: discovery, manifest and activation of feature plugins.

A plugin is a directory with a ``plugin.toml`` manifest and a Python entry
module. Importing the entry registers its ``@op`` operations in the global
``datum.tools.registry.OPS`` (the same registry that feeds REST/CLI/MCP).

Two roots are scanned:

* bundled plugins shipped with the repository: ``<repo>/plugins/<id>``;
* user plugins: ``~/.datum/plugins/<id>`` (or ``$DATUM_PLUGINS_DIR``).

Enabled state lives in ``~/.datum/plugins/enabled.json`` as ``{id: bool}``;
absent ids default to enabled for discovered plugins.
"""

from __future__ import annotations

from datum.plugins.manager import (
    PluginRecord,
    discover_plugins,
    install_plugin,
    list_plugins,
    load_enabled_plugins,
    set_enabled,
    uninstall_plugin,
)

__all__ = [
    "PluginRecord",
    "discover_plugins",
    "install_plugin",
    "list_plugins",
    "load_enabled_plugins",
    "set_enabled",
    "uninstall_plugin",
]
