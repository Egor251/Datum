"""Entry point of the bundled ``windtunnel`` plugin.

Importing this module registers the CFD operations in the global operation
registry (the same ``@op`` registry that feeds the HTTP API, CLI and MCP).

The implementation currently ships inside the core package
``datum.tools.ops_cfd`` (strangler-fig extraction: the feature is *activated*
as a plugin via this manifest, while its Python module and the heavy solver
runtimes under ``tools/`` stay in the repository until the physical move).
"""

from __future__ import annotations

from datum.tools import ops_cfd as _ops_cfd  # noqa: F401  (import registers @op)

PLUGIN_ID = "windtunnel"


def register() -> None:  # pragma: no cover - импорт уже всё зарегистрировал
    return None
