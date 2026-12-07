from __future__ import annotations

import io
import shutil
import warnings
from pathlib import Path

import openpyxl
import pytest

import stencilpy
from stencilpy import Stencil, StencilError, UncalculatedFormulaWarning
from stencilpy import concurrent as conc


class TestInMemoryWorkbooks:
    def test_bytesio_matches_path(self, sample_schema_yaml: Path, sample_excel_v2: Path) -> None:
        stencil = Stencil(sample_schema_yaml)
        from_path = stencil.extract(sample_excel_v2)
        from_buffer = stencil.extract(io.BytesIO(sample_excel_v2.read_bytes()))
        assert from_buffer.model_dump() == from_path.model_dump()

    def test_raw_bytes(self, sample_schema_yaml: Path, sample_excel_v2: Path) -> None:
        stencil = Stencil(sample_schema_yaml)
        model = stencil.extract(sample_excel_v2.read_bytes())
        assert model.model_dump() == stencil.extract(sample_excel_v2).model_dump()

    def test_open_binary_file(self, sample_schema_yaml: Path, sample_excel_v1: Path) -> None:
        stencil = Stencil(sample_schema_yaml)
        with open(sample_excel_v1, "rb") as fh:
            model = stencil.extract(fh)
        assert model.model_dump() == stencil.extract(sample_excel_v1).model_dump()

    def test_multiple_schemas_reread_the_buffer(
        self, schema_dir: Path, sample_excel_v2: Path
    ) -> None:
        # Sorts first and never matches, so the buffer is read again for the
        # second schema.
        (schema_dir / "a_other.stencil.yaml").write_text(
            "name: other\ninference: false\ndiscriminator: {cells: [A1]}\n"
            "versions:\n  nope:\n    fields:\n      x: {cell: B1}\n"
        )
        stencil = Stencil(schema_dir)
        assert [s.name for s in stencil._schemas][0] == "other"
        model = stencil.extract(io.BytesIO(sample_excel_v2.read_bytes()))
        assert model.model_dump() == stencil.extract(sample_excel_v2).model_dump()

    def test_text_mode_file_is_rejected(self, sample_schema_yaml: Path) -> None:
        with pytest.raises(TypeError, match="binary mode"):
            Stencil(sample_schema_yaml).extract(io.StringIO("not a workbook"))

    def test_batch_of_buffers_is_rejected_clearly(
        self, sample_schema_yaml: Path, sample_excel_v2: Path
    ) -> None:
        stencil = Stencil(sample_schema_yaml)
        buffer = io.BytesIO(sample_excel_v2.read_bytes())
        with pytest.raises(TypeError, match="in-memory workbook"):
            stencil.extract([buffer, buffer])
        with pytest.raises(TypeError, match="in-memory workbook"):
            stencil.iter_extract(buffer)

    def test_uncalculated_formula_warning_names_upload(self, tmp_path: Path) -> None:
        schema = tmp_path / "f.stencil.yaml"
        schema.write_text(
            "name: f\ndiscriminator: {cells: [A1]}\n"
            "versions:\n  '1':\n    fields:\n      total: {cell: B1, type: int}\n"
        )
        wb = openpyxl.Workbook()
        wb.active["A1"] = "1"
        wb.active["B1"] = "=1+1"
        buffer = io.BytesIO()
        wb.save(buffer)
        buffer.seek(0)
        buffer.name = "uploads/report.xlsx"  # type: ignore[attr-defined]
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            Stencil(schema).extract(buffer)
        messages = [str(w.message) for w in caught if w.category is UncalculatedFormulaWarning]
        assert messages and "'report.xlsx'" in messages[0]


class TestUnsupportedFileTypes:
    def test_directory_scan_skips_xls_and_xlsb(
        self, sample_schema_yaml: Path, sample_excel_v2: Path, tmp_path: Path
    ) -> None:
        data = tmp_path / "data"
        data.mkdir()
        shutil.copy(sample_excel_v2, data / "good.xlsx")
        (data / "legacy.xls").write_bytes(b"\xd0\xcf\x11\xe0")
        (data / "binary.xlsb").write_bytes(b"PK")
        result = Stencil(sample_schema_yaml).extract(data, progress=False, concurrent=False)
        assert [s.path.name for s in result.successes] == ["good.xlsx"]
        assert not result.failures

    @pytest.mark.parametrize("suffix", [".xls", ".xlsb", ".XLS"])
    def test_explicit_path_gives_clear_error(
        self, sample_schema_yaml: Path, tmp_path: Path, suffix: str
    ) -> None:
        path = tmp_path / f"old{suffix}"
        path.write_bytes(b"junk")
        with pytest.raises(StencilError, match="not supported.*as .xlsx"):
            Stencil(sample_schema_yaml).extract(path)

    def test_explicit_xls_in_batch_is_a_failure(
        self, sample_schema_yaml: Path, sample_excel_v2: Path, tmp_path: Path
    ) -> None:
        old = tmp_path / "old.xls"
        old.write_bytes(b"junk")
        result = Stencil(sample_schema_yaml).extract(
            [sample_excel_v2, old], progress=False, concurrent=False
        )
        assert len(result.successes) == 1
        assert "not supported" in str(result.failures[0].error)


class TestPackaging:
    def test_version_is_exposed(self) -> None:
        assert isinstance(stencilpy.__version__, str) and stencilpy.__version__

    def test_py_typed_marker_ships(self) -> None:
        assert (Path(stencilpy.__file__).parent / "py.typed").is_file()


def test_worker_pool_does_not_fork() -> None:
    assert conc._mp_context().get_start_method() != "fork"
