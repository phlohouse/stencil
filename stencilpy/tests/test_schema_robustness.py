from __future__ import annotations

import openpyxl
import pytest
import yaml

from stencilpy.errors import StencilError, VersionError
from stencilpy.schema import StencilSchema
from stencilpy.versioning import resolve_version


def _schema(**extra):
    data = {
        "name": "s",
        "discriminator": {"cells": ["A1"]},
        "versions": {
            "v1": {
                "fields": {
                    "a": {"cell": "B1", "type": "str"},
                    "b": {"cell": "B2", "type": "str"},
                    "c": {"cell": "B3", "type": "str"},
                }
            }
        },
    }
    data.update(extra)
    return data


def _book(tmp_path, cells):
    wb = openpyxl.Workbook()
    for ref, val in cells.items():
        wb.active[ref] = val
    path = tmp_path / "f.xlsx"
    wb.save(path)
    return path


def test_utf8_schema_roundtrip(tmp_path):
    data = _schema(description="µg/L")
    path = tmp_path / "s.stencil.yaml"
    path.write_bytes(yaml.safe_dump(data, allow_unicode=True).encode("utf-8"))
    assert StencilSchema.from_file(path).description == "µg/L"


def test_empty_fields_and_validation_are_empty():
    data = _schema()
    data["versions"]["v1"]["validation"] = None
    data["versions"]["v2"] = {"fields": None}
    schema = StencilSchema.from_dict(data)
    assert schema.versions["v2"].fields == {}


@pytest.mark.parametrize("key", ["fields", "validation"])
def test_non_mapping_fields_rejected(key):
    data = _schema()
    data["versions"]["v1"][key] = ["x"]
    with pytest.raises(StencilError):
        StencilSchema.from_dict(data)


def test_versions_list_rejected():
    with pytest.raises(StencilError):
        StencilSchema.from_dict(_schema(versions=["v1"]))


def test_validation_entry_not_mapping_rejected():
    data = _schema()
    data["versions"]["v1"]["validation"] = {"a": "nope"}
    with pytest.raises(StencilError):
        StencilSchema.from_dict(data)


def test_weak_match_not_inferred(tmp_path):
    schema = StencilSchema.from_dict(_schema())
    path = _book(tmp_path, {"A1": "v3", "B1": "x"})  # 1 of 3 fields
    with pytest.raises(VersionError):
        resolve_version(schema, path)


def test_strong_match_inferred(tmp_path):
    schema = StencilSchema.from_dict(_schema())
    path = _book(tmp_path, {"A1": "v3", "B1": "x", "B2": "y"})  # 2 of 3
    assert resolve_version(schema, path).version_key == "v1"


def test_inference_disabled(tmp_path):
    schema = StencilSchema.from_dict(_schema(inference=False))
    path = _book(tmp_path, {"A1": "v3", "B1": "x", "B2": "y", "B3": "z"})
    with pytest.raises(VersionError):
        resolve_version(schema, path)


def test_custom_min_ratio(tmp_path):
    schema = StencilSchema.from_dict(_schema(inference={"min_ratio": 0.9}))
    path = _book(tmp_path, {"A1": "v3", "B1": "x", "B2": "y"})
    with pytest.raises(VersionError):
        resolve_version(schema, path)


@pytest.mark.parametrize("bad", ["yes", {"min_ratio": 2}, {"foo": 1}, {"min_ratio": "a"}])
def test_bad_inference_rejected(bad):
    with pytest.raises(StencilError):
        StencilSchema.from_dict(_schema(inference=bad))


@pytest.mark.parametrize(
    "bad",
    [
        {"range": "A1:B", "type": "table", "columns": {"A": "a"}, "header": "yes"},
        {"range": "A1:B", "type": "table", "header": True},
        {"range": "A1:A", "header": True},
        {
            "range": "A1:B",
            "type": "table",
            "orientation": "vertical",
            "columns": {"1": "a"},
            "header": True,
        },
        {"range": "A1:B", "type": "table", "columns": {"A": None, "B": None}},
    ],
)
def test_bad_table_options_rejected(bad):
    data = _schema()
    data["versions"]["v1"]["fields"] = {"a": bad}
    with pytest.raises(StencilError):
        StencilSchema.from_dict(data)
