import re
import warnings
import zipfile

import openpyxl
import pytest

from stencilpy import UncalculatedFormulaWarning
from stencilpy import formulas
from stencilpy.extractor import extract_fields
from stencilpy.schema import FieldDef


def _make(path, cells):
    wb = openpyxl.Workbook()
    ws = wb.active
    for ref, value in cells.items():
        ws[ref] = value
    wb.save(path)
    return path


def _extract(path, **fields):
    defs = {n: FieldDef(name=n, **kw) for n, kw in fields.items()}
    return extract_fields(path, defs)


def _count_opens(monkeypatch):
    calls = []
    real = formulas.zipfile.ZipFile

    def counting(*a, **kw):
        calls.append(a)
        return real(*a, **kw)

    monkeypatch.setattr(formulas.zipfile, "ZipFile", counting)
    return calls


def test_scalar_formula_without_cache_warns(tmp_path):
    p = _make(tmp_path / "f.xlsx", {"B2": "=1+1"})
    with pytest.warns(UncalculatedFormulaWarning) as rec:
        result = _extract(p, total={"cell": "B2"})
    assert result["total"] is None
    msg = str(rec[0].message)
    assert "total" in msg and "B2" in msg and "f.xlsx" in msg
    assert "Excel or LibreOffice" in msg


def test_range_formula_warns_once_and_caps(tmp_path):
    p = _make(tmp_path / "r.xlsx", {f"A{i}": f"=1+{i}" for i in range(1, 11)})
    with pytest.warns(UncalculatedFormulaWarning) as rec:
        _extract(p, vals={"range": "A1:A10", "type_str": "list[int]"})
    ours = [w for w in rec if issubclass(w.category, UncalculatedFormulaWarning)]
    assert len(ours) == 1
    msg = str(ours[0].message)
    assert "A1" in msg and "5 more" in msg and "A10" not in msg


def test_plain_empty_cell_does_not_warn(tmp_path):
    p = _make(tmp_path / "e.xlsx", {"A1": "x"})
    with warnings.catch_warnings():
        warnings.simplefilter("error")
        result = _extract(p, empty={"cell": "B2"}, rng={"range": "C1:C3", "type_str": "list[str]"})
    assert result["empty"] is None


def test_formula_with_cached_value_does_not_warn(tmp_path):
    p = _make(tmp_path / "c.xlsx", {"B2": "=1+1"})
    out = tmp_path / "cached.xlsx"
    with zipfile.ZipFile(p) as zin, zipfile.ZipFile(out, "w") as zout:
        for item in zin.infolist():
            data = zin.read(item.filename)
            if item.filename == "xl/worksheets/sheet1.xml":
                text = data.decode()
                new = re.sub(r"<f>1\+1</f><v\s*/>|<f>1\+1</f><v></v>", "<f>1+1</f><v>2</v>", text)
                assert new != text
                data = new.encode()
            zout.writestr(item, data)
    with warnings.catch_warnings():
        warnings.simplefilter("error")
        result = _extract(out, total={"cell": "B2", "type_str": "int"})
    assert result["total"] == 2


def test_no_nones_never_opens_second_view(tmp_path, monkeypatch):
    p = _make(tmp_path / "n.xlsx", {"A1": "a", "A2": "b"})
    calls = _count_opens(monkeypatch)
    _extract(p, one={"cell": "A1"}, many={"range": "A1:A2", "type_str": "list[str]"})
    assert calls == []


def test_second_view_opened_once_per_workbook(tmp_path, monkeypatch):
    p = _make(tmp_path / "o.xlsx", {"A1": "=1", "B1": "=2"})
    calls = _count_opens(monkeypatch)
    with pytest.warns(UncalculatedFormulaWarning) as rec:
        _extract(p, a={"cell": "A1"}, b={"cell": "B1"})
    assert len(calls) == 1
    assert len([w for w in rec if issubclass(w.category, UncalculatedFormulaWarning)]) == 2
