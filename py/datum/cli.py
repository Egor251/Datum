"""CLI Datum.

Команды не перечисляются здесь: они строятся из реестра операций
(`datum.tools.registry`), того же, из которого собираются инструменты MCP. Так
человек и агент гарантированно имеют одинаковые возможности — списки не ведутся
руками и потому не расходятся.
"""

from __future__ import annotations

import sys


def _configure_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is None:
            continue
        try:
            reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass


def _install_log_hook() -> None:
    try:
        from datum.log import log_exception
    except Exception:
        return
    old_hook = sys.excepthook
    def hook(exc_type, exc, tb):
        try:
            log_exception("cli.unhandled", exc, {"argv": sys.argv[:8]})
        except Exception:
            pass
        return old_hook(exc_type, exc, tb)
    sys.excepthook = hook


_configure_stdio()
_install_log_hook()

from datum.tools.cli_adapter import build_parser, main

__all__ = ["main", "build_parser"]


if __name__ == "__main__":
    sys.exit(main())
