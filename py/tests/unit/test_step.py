from pathlib import Path

import pytest

from datum.geom.step import STEP_SUFFIXES, StepImportError, load_step


def test_only_step_suffixes_are_accepted(tmp_path: Path):
    other = tmp_path / "part.stl"
    other.write_bytes(b"solid")
    with pytest.raises(StepImportError, match="not a STEP file"):
        load_step(other)


def test_suffixes_declared():
    assert ".step" in STEP_SUFFIXES and ".stp" in STEP_SUFFIXES
