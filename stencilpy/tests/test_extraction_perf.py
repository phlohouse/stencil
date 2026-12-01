from __future__ import annotations

import openpyxl
import pytest

from stencilpy import extractor
from stencilpy.errors import StencilError
from stencilpy.extractor import extract_fields
from stencilpy.schema import FieldDef

TOTAL_ROWS = 20_000


@pytest.fixture
def big_sheet(tmp_path):
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Data"
    ws["A1"] = "v1"
    ws["A3"], ws["B3"] = "id", "name"
    for i in range(4, 9):
        ws.cell(row=i, column=1, value=i)
        ws.cell(row=i, column=2, value=f"n{i}")
    # open-ended list lives in D, ends at a blank row
    for i, v in enumerate(["x", "y", "z"], start=3):
        ws.cell(row=i, column=4, value=v)
    for i in range(20, TOTAL_ROWS + 1):
        ws.cell(row=i, column=6, value=i)
    ws.cell(row=TOTAL_ROWS, column=1, value="far")
    path = tmp_path / "big.xlsx"
    wb.save(path)
    return path


FIELDS = {
    "table": FieldDef(name="table", range="A3:B8", type_str="table"),
    "open": FieldDef(name="open", range="D3:D", type_str="list[str]"),
    "disc": FieldDef(name="disc", cell="A1"),
    "far": FieldDef(name="far", cell=f"A{TOTAL_ROWS}"),
}


def test_values_bounded_open_ended_and_far_scalar(big_sheet):
    result = extract_fields(big_sheet, FIELDS)
    assert result["table"] == [
        {"id": 4, "name": "n4"},
        {"id": 5, "name": "n5"},
        {"id": 6, "name": "n6"},
        {"id": 7, "name": "n7"},
        {"id": 8, "name": "n8"},
    ]
    assert result["open"] == ["x", "y", "z"]
    assert result["disc"] == "v1"
    assert result["far"] == "far"


def test_rows_beyond_bound_are_not_read(big_sheet, monkeypatch):
    consumed = []
    orig = extractor._CachedWorksheet.__init__

    def spy(self, worksheet):
        orig(self, worksheet)
        inner = self._iter

        def counting():
            for row in inner:
                consumed.append(1)
                yield row

        self._iter = counting()

    monkeypatch.setattr(extractor._CachedWorksheet, "__init__", spy)
    fields = {k: FIELDS[k] for k in ("table", "open", "disc")}
    result = extract_fields(big_sheet, fields)
    assert result["open"] == ["x", "y", "z"]
    # Needed: rows 1..8 for the table, plus the blank terminator for the open range.
    assert len(consumed) <= 12


def test_open_ended_range_stops_at_end_of_sheet(tmp_path):
    wb = openpyxl.Workbook()
    ws = wb.active
    for i in range(1, 6):
        ws.cell(row=i, column=1, value=i)
    path = tmp_path / "s.xlsx"
    wb.save(path)
    fields = {"v": FieldDef(name="v", range="A1:A", type_str="list[int]")}
    assert extract_fields(path, fields)["v"] == [1, 2, 3, 4, 5]


def test_missing_sheet_error_preserved(big_sheet):
    fields = {"v": FieldDef(name="v", cell="Nope!A1")}
    with pytest.raises(StencilError, match="Sheet 'Nope' not found"):
        extract_fields(big_sheet, fields)


def test_header_footer_still_work(tmp_path):
    wb = openpyxl.Workbook()
    wb.active.oddHeader.right.text = "hdr"
    wb.active["A1"] = 1
    path = tmp_path / "h.xlsx"
    wb.save(path)
    fields = {
        "h": FieldDef(name="h", cell="header:right"),
        "a": FieldDef(name="a", cell="A1", type_str="int"),
    }
    assert extract_fields(path, fields) == {"h": "hdr", "a": 1}
