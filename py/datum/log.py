from __future__ import annotations

import json
import os
import traceback
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


def log_dir() -> Path:
    base = os.environ.get("LOCALAPPDATA") or os.environ.get("XDG_STATE_HOME")
    if base:
        root = Path(base) / "Datum" / "logs"
    else:
        root = Path.home() / ".local" / "state" / "datum" / "logs"
    root.mkdir(parents=True, exist_ok=True)
    return root


def log_event(kind: str, data: dict[str, Any]) -> None:
    try:
        rec = {
            "ts": datetime.now(timezone.utc).isoformat(),
            "kind": kind,
            **data,
        }
        path = log_dir() / "datum.log.jsonl"
        with path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False, default=str) + "\n")
    except Exception:
        pass


def log_exception(kind: str, exc: BaseException, data: dict[str, Any] | None = None) -> None:
    payload = dict(data or {})
    payload["error"] = f"{type(exc).__name__}: {exc}"
    payload["traceback"] = traceback.format_exc(limit=20)
    log_event(kind, payload)
