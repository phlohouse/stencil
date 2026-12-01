from __future__ import annotations

import warnings

import openpyxl
import pytest
import yaml

from stencilpy import Stencil
from stencilpy.models import get_or_create_model
from stencilpy.schema import StencilSchema

NAMES = ["model_config", "json", "model_dump", "schema", "my field", "class", "2nd", "copy", "_private"]


@pytest.fixture
def stencil_and_file(tmp_path):
    fields = {"plain": {"cell": "B1", "type": "str"}}
    wb = openpyxl.Workbook()
    ws = wb.active
    ws["A1"] = "v1"
    ws["B1"] = "ordinary"
    for i, name in enumerate(NAMES):
        cell = f"B{i + 2}"
        fields[name] = {"cell": cell, "type": "str"}
        ws[cell] = f"val-{i}"
    fields["num"] = {"cell": "C1", "type": "int"}
    ws["C1"] = 5
    schema = {
        "name": "reserved",
        "discriminator": {"cells": ["A1"]},
        "versions": {"v1": {"fields": fields, "validation": {"num": {"min": 0, "max": 10}, "model_config": {"pattern": "^[a-z]"}}}},
    }
    sp = tmp_path / "s.stencil.yaml"
    sp.write_text(yaml.safe_dump(schema))
    xp = tmp_path / "f.xlsx"
    wb.save(xp)
    return sp, xp


def test_reserved_names_extract_and_dump(stencil_and_file):
    sp, xp = stencil_and_file
    with warnings.catch_warnings():
        warnings.simplefilter("error")
        result = Stencil(sp).extract(xp)
        dumped = result.model_dump()
        dumped_json = result.model_dump(mode="json")
    expected = {n: f"val-{i}" for i, n in enumerate(NAMES)}
    for d in (dumped, dumped_json):
        for k, v in expected.items():
            assert d[k] == v
        assert d["plain"] == "ordinary"
        assert d["num"] == 5
    assert result.plain == "ordinary"
    assert callable(result.model_dump)
    assert callable(result.json)


def test_validation_still_attached(stencil_and_file):
    sp, _ = stencil_and_file
    cls = get_or_create_model(StencilSchema.from_file(sp), "v1")
    with pytest.raises(Exception):
        cls.model_validate({"num": 99})
    with pytest.raises(Exception):
        cls.model_validate({"model_config": "X1", "num": 1})
    ok = cls.model_validate({"model_config": "x", "my field": "y", "num": 1})
    assert ok.model_dump()["model_config"] == "x"
    assert ok.model_dump()["my field"] == "y"
