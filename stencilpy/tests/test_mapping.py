import hashlib
import json

import openpyxl
import pytest
import yaml

pytest.importorskip("sheetmap", reason="sheetmap needs Python 3.12")

from stencilpy import Stencil  # noqa: E402
from stencilpy.cli import main  # noqa: E402
from stencilpy.errors import StencilError  # noqa: E402
from stencilpy.inspection import FieldProblem  # noqa: E402
from stencilpy.mapping import MapSource, render_maps, sheet_map  # noqa: E402


@pytest.fixture
def map_source(tmp_path):
    schema = tmp_path / "example.stencil.yaml"
    schema.write_text(
        yaml.safe_dump(
            {
                "name": "example",
                "discriminator": {"cells": ["A1"]},
                "versions": {
                    "v1": {
                        "fields": {
                            "assay_id": {"cell": "B2"},
                            "standards": {
                                "range": "A5:C6",
                                "type": "table",
                                "columns": {"A": "standard_id", "C": "value"},
                            },
                            "legacy": {"range": "A8:C9", "type": "table"},
                            "readings": {"range": "E5:E", "type": "list[float]"},
                        }
                    }
                },
            }
        )
    )
    workbook = tmp_path / "first.xlsx"
    book = openpyxl.Workbook()
    sheet = book.active
    sheet["A1"] = "v1"
    sheet.merge_cells("B2:D2")
    sheet["B2"] = "<Example & assay>"
    sheet["A4"], sheet["C4"] = "Standard", "Result"
    sheet.merge_cells("A5:B5")
    sheet.merge_cells("A6:B6")
    sheet["A5"], sheet["C5"] = "S1", 12.5
    sheet["A6"], sheet["C6"] = "S2", 10
    sheet["A8"], sheet["C8"] = "Header", "Value"
    sheet["A9"], sheet["C9"] = "L1", 2
    sheet["E5"] = 1.5
    book.save(workbook)
    book.close()
    return MapSource(schema, workbook)


def regions(output):
    manifest = json.loads((output.parent / f"{output.stem}_assets/manifest.json").read_text())
    return manifest, {region["label"]: region for region in manifest[0]["regions"]}


def test_a_column_that_is_left_out_is_no_problem(map_source, tmp_path):
    schema = yaml.safe_load(map_source.schema.read_text())
    schema["versions"]["v1"]["fields"]["standards"]["columns"] = {"A": "standard_id", "C": None}
    map_source.schema.write_text(yaml.safe_dump(schema))

    assert render_maps([map_source], tmp_path / "map.html").exists()


def test_render_merged_columns_unnamed_headers_and_open_ranges(map_source, tmp_path):
    paths = [map_source.schema, map_source.workbook]
    before = [hashlib.sha256(p.read_bytes()).hexdigest() for p in paths]
    output = render_maps([map_source], tmp_path / "maps.html")
    _, found = regions(output)
    assert found["assay_id"]["area"] == "B2:D2"
    assert found["standards"]["axis_labels"] == ["A:B: standard_id", "C: value"]
    assert found["legacy"]["axis_labels"] == []
    assert {name: item["kind"] for name, item in found.items()} == {
        "assay_id": "cell",
        "standards": "table",
        "legacy": "table",
        "readings": "list",
    }
    html = output.read_text()
    assert "data:image/png;base64," in html
    assert 'class="range-review"' in html
    assert before == [hashlib.sha256(p.read_bytes()).hexdigest() for p in paths]


def test_batch_cli_keeps_same_version_examples_separate(map_source, tmp_path):
    second = tmp_path / "second.xlsx"
    second.write_bytes(map_source.workbook.read_bytes())
    output = tmp_path / "batch.html"
    source = ["--source", str(map_source.schema)]
    arguments = [*source, str(map_source.workbook), *source, str(second)]
    assert main(["map", *arguments, "--out", str(output)]) == 0
    manifest, _ = regions(output)
    assert len({page["png"] for page in manifest}) == 2


def test_map_rejects_invalid_inputs(map_source, tmp_path, capsys):
    with pytest.raises(ValueError, match="at least one"):
        render_maps([], tmp_path / "empty.html")
    with pytest.raises(StencilError, match="Duplicate"):
        render_maps([map_source, map_source], tmp_path / "duplicate.html")
    missing = ["--source", str(tmp_path / "missing.yaml"), str(map_source.workbook)]
    assert main(["map", *missing, "--out", str(tmp_path / "missing.html")]) == 1
    assert "Error:" in capsys.readouterr().err


def test_populated_unmapped_column_is_reported(map_source, tmp_path):
    book = openpyxl.load_workbook(map_source.workbook)
    book.active.unmerge_cells("A5:B5")
    book.active["B5"] = "unmapped value"
    book.save(map_source.workbook)
    book.close()
    with pytest.raises(StencilError, match="Column B of standards has values but no label"):
        render_maps([map_source], tmp_path / "invalid.html")


def test_a_workbook_that_no_longer_fits_is_drawn_with_its_problems(map_source):
    from sheetmap import draw

    schema = Stencil(map_source.schema).schemas[0]
    workbook = map_source.workbook.read_bytes()
    fields = schema.versions["v1"].fields
    problems = [
        FieldProblem("readings", fields["readings"].range, "empty", "no value"),
        FieldProblem("standards", "C6", "invalid", "'high' is not a number"),
    ]
    (sheet,) = draw(sheet_map(schema, "v1", workbook, problems=problems, strict=False))
    assert {region.label: region.problem for region in sheet.regions} == {
        "assay_id": None,
        "standards": None,
        "legacy": None,
        "readings": "no value",
    }
    marked = {region.label: [cell.ref for cell in region.problem_cells] for region in sheet.regions}
    assert marked["standards"] == ["C6"]


def test_cli_explains_missing_optional_renderer(monkeypatch, tmp_path, capsys):
    import builtins

    original_import = builtins.__import__

    def without_renderer(name, *args, **kwargs):
        if name == "mapping":
            raise ModuleNotFoundError("No module named 'sheetmap'", name="sheetmap")
        return original_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", without_renderer)
    source = ["--source", "schema.yaml", "example.xlsx"]
    assert main(["map", *source, "--out", str(tmp_path / "map.html")]) == 1
    assert "stencilpy[report]" in capsys.readouterr().err


def test_vertical_record_mappings_are_labelled_by_row(map_source, tmp_path):
    schema = yaml.safe_load(map_source.schema.read_text())
    schema["versions"]["v1"]["fields"] = {
        "records": {
            "range": "A4:C6",
            "type": "table",
            "orientation": "vertical",
            "columns": {"4": "name", "5": "sample_id", "6": "result"},
        }
    }
    map_source.schema.write_text(yaml.safe_dump(schema))
    _, found = regions(render_maps([map_source], tmp_path / "vertical.html"))
    assert found["records"]["axis_labels"] == ["4: name", "5: sample_id", "6: result"]
