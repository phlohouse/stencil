from __future__ import annotations

import openpyxl

from stencilpy import ExtractionFailure, ExtractionSuccess, Stencil
from stencilpy.cli import main
from stencilpy.errors import StencilError


def _corrupt(tmp_dir):
    path = tmp_dir / "corrupt.xlsx"
    path.write_bytes(b"this is not a zip file")
    return path


def test_sequential_batch_corrupt_file_is_failure(
    sample_schema_yaml, sample_excel_v2, tmp_dir
):
    bad = _corrupt(tmp_dir)
    results = Stencil(sample_schema_yaml).extract(
        [sample_excel_v2, bad], concurrent=False, progress=False
    )
    assert isinstance(results.results[0], ExtractionSuccess)
    assert isinstance(results.results[1], ExtractionFailure)
    assert isinstance(results.results[1].error, StencilError)
    assert len(results.successes) == 1 and len(results.failures) == 1


def test_sequential_batch_missing_sheet_is_failure(tmp_dir):
    schema = tmp_dir / "s.stencil.yaml"
    schema.write_text(
        "name: s\ndiscriminator: {cells: ['Data!A1']}\n"
        "versions:\n  v1:\n    discriminator: v1\n    fields:\n      x: {cell: 'Data!B2'}\n"
    )

    def make(name, sheet):
        wb = openpyxl.Workbook()
        wb.active.title = sheet
        wb[sheet]["B2"] = "hello"
        wb[sheet]["A1"] = "v1"
        path = tmp_dir / name
        wb.save(path)
        return path

    good, odd = make("good.xlsx", "Data"), make("odd.xlsx", "Other")
    results = Stencil(schema).extract([good, odd], concurrent=False, progress=False)
    assert len(results.successes) == 1
    assert isinstance(results.results[1], ExtractionFailure)
    assert isinstance(results.results[1].error, StencilError)
    assert "Data" in str(results.results[1].error)


def test_cli_single_file_corrupt_workbook(sample_schema_yaml, tmp_dir, capsys):
    bad = _corrupt(tmp_dir)
    assert main(["extract", str(sample_schema_yaml), str(bad)]) == 1
    err = capsys.readouterr().err
    assert err.startswith("Error:")
    assert "Traceback" not in err
    assert len(err.strip().splitlines()) == 1
