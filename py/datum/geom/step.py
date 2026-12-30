"""STEP as an input mesh — a thin adapter over the declared `brep` extra.

Datum's kernel is a triangle mesh, so a STEP file cannot become a part directly.
This module reads STEP with OpenCascade (through build123d, already declared as
the optional `brep` dependency) and tessellates it into a trimesh. The rest of
the import pipeline — repair, meta.json, imported() — stays unchanged.

Nothing here writes STEP: a mesh-to-B-rep conversion would be lossy and silent.
"""

from __future__ import annotations

import tempfile
from pathlib import Path

__all__ = ["load_step", "StepImportError", "STEP_SUFFIXES"]

STEP_SUFFIXES = (".step", ".stp")


class StepImportError(RuntimeError):
    """STEP reading is unavailable or the file could not be read."""


def load_step(path: str | Path) -> "trimesh.Trimesh":
    """Read a STEP file as one triangle mesh.

    Raises StepImportError with an actionable hint if the optional dependency
    is missing — never silently falls back to another format.
    """
    source = Path(path)
    if source.suffix.lower() not in STEP_SUFFIXES:
        raise StepImportError(f"not a STEP file: {source.name}")

    try:
        from build123d import export_stl, import_step
        import trimesh
    except ImportError as exc:  # pragma: no cover - depends on optional extra
        raise StepImportError(
            "STEP import needs the optional 'brep' dependency: "
            'pip install "datum[brep]" (build123d + cadquery-ocp)'
        ) from exc

    try:
        shape = import_step(str(source))
    except Exception as exc:  # noqa: BLE001 - OCP raises many unrelated types
        raise StepImportError(f"could not read STEP {source.name}: {exc}") from exc

    # Tessellation to a temporary STL keeps the adapter independent of OCP's
    # mesh API; the STL is deleted immediately afterwards.
    with tempfile.NamedTemporaryFile(suffix=".stl", delete=False) as handle:
        staging = Path(handle.name)
    try:
        export_stl(shape, str(staging))
        mesh = trimesh.load(str(staging), force="mesh")
    except Exception as exc:  # noqa: BLE001
        raise StepImportError(f"could not tessellate STEP {source.name}: {exc}") from exc
    finally:
        staging.unlink(missing_ok=True)

    if mesh.is_empty:
        raise StepImportError(f"STEP {source.name} produced an empty mesh")
    return mesh
