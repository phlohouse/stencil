from __future__ import annotations

import datetime

import openpyxl
import pytest
import yaml

from stencilpy import Stencil, StencilError, VersionError


def lab_schema(name="lab_report", cells=("A1",), versions=("v1",)):
    fields = {
        "patient": {"cell": "B3"},
        "collected": {"cell": "B4", "type": "date"},
        "note": {"cell": "B5"},
        "results": {
            "range": "A7:C",
            "type": "table",
            "columns": {
                "A": "analyte",
                "B": {"name": "value", "type": "float"},
                "C": {"name": "measured", "type": "date"},
            },
        },
        "flags": {"range": "E7:E", "type": "list[int]"},
    }
    version = {"fields": fields, "validation": {"note": {"required": False}}}
    return {
        "name": name,
        "discriminator": {"cells": list(cells)},
        "versions": {key: version for key in versions},
    }


def write(path, schema):
    path.write_text(yaml.safe_dump(schema, sort_keys=False))
    return path


def workbook(path, **changes):
    cells = {
        "A1": "v1",
        "B3": "Ann",
        "B4": datetime.date(2026, 1, 14),
        "A7": "Glucose",
        "B7": "5.4",
        "C7": datetime.datetime(2026, 1, 15),
        "A8": "Sodium",
        "B8": 139,
        "C8": None,
        "E7": 1,
        **changes,
    }
    book = openpyxl.Workbook()
    for ref, value in cells.items():
        book.active[ref] = value
    book.save(path)
    return path


@pytest.fixture
def lab(tmp_path):
    return Stencil(write(tmp_path / "lab.stencil.yaml", lab_schema()))


def problems(inspection):
    return {(item.field, item.kind, item.message) for item in inspection.problems}


def test_table_columns_come_out_as_their_types(lab, tmp_path):
    report = lab.extract(workbook(tmp_path / "a.xlsx"))
    assert report.results == [
        {"analyte": "Glucose", "value": 5.4, "measured": datetime.date(2026, 1, 15)},
        {"analyte": "Sodium", "value": 139.0, "measured": None},
    ]


def test_a_value_that_does_not_fit_its_column_names_its_cell(lab, tmp_path):
    path = workbook(tmp_path / "a.xlsx", B8="high")
    with pytest.raises(StencilError, match="Field 'results', B8: value: 'high' is not a number"):
        lab.extract(path)


def test_columns_that_read_across_take_types_too(tmp_path):
    schema = lab_schema()
    schema["versions"]["v1"]["fields"] = {
        "samples": {
            "range": "A3:C4",
            "type": "table",
            "orientation": "vertical",
            "columns": {"3": "sample", "4": {"name": "weight", "type": "float"}},
        }
    }
    path = workbook(tmp_path / "a.xlsx", A3="Sample", B3="S1", C3="S2", A4="Weight", B4="1", C4=2)
    report = Stencil(write(tmp_path / "s.stencil.yaml", schema)).extract(path)
    assert report.samples == [{"sample": "S1", "weight": 1.0}, {"sample": "S2", "weight": 2.0}]


@pytest.mark.parametrize(
    ("column", "message"),
    [
        ({"name": "value", "type": "number"}, "unknown type 'number' for B"),
        ({"type": "float"}, "takes a 'name' and a 'type' for B"),
        ({"name": "value", "unit": "mg"}, "takes a 'name' and a 'type' for B"),
    ],
)
def test_a_column_that_is_written_wrong_is_refused(tmp_path, column, message):
    schema = lab_schema()
    schema["versions"]["v1"]["fields"]["results"]["columns"]["B"] = column
    with pytest.raises(StencilError, match=message):
        Stencil(write(tmp_path / "s.stencil.yaml", schema))


def test_a_workbook_that_fits_has_no_problems(lab, tmp_path):
    inspection = lab.inspect(workbook(tmp_path / "a.xlsx").read_bytes())
    assert inspection.problems == []
    assert inspection.schema.name == "lab_report"
    assert inspection.version.version_key == "v1"
    assert inspection.values["patient"] == "Ann"
    assert inspection.values["note"] is None


def test_every_problem_is_listed_in_the_order_of_the_fields(lab, tmp_path):
    path = workbook(tmp_path / "a.xlsx", B3=None, B4="soon", B8="high", E7="x")
    assert [(item.field, item.ref, item.kind, item.message) for item in lab.inspect(path).problems] == [
        ("patient", "B3", "empty", "no value"),
        ("collected", "B4", "invalid", "'soon' is not a valid date"),
        ("results", "B8", "invalid", "value: 'high' is not a number"),
        ("flags", "E7", "invalid", "'x' is not a number"),
    ]


def test_each_wrong_cell_of_a_range_is_named(tmp_path):
    schema = lab_schema()
    version = schema["versions"]["v1"]
    version["fields"]["results"] |= {"range": "Data!A6:C", "blank_rows": 2}
    version["fields"]["flags"]["blank_rows"] = 3
    version["fields"]["weights"] = {
        "range": "G3:I4",
        "type": "table",
        "orientation": "vertical",
        "columns": {"3": "sample", "4": {"name": "weight", "type": "float"}},
    }
    version["validation"]["flags"] = {"max": 5}
    lab = Stencil(write(tmp_path / "s.stencil.yaml", schema))
    path = workbook(
        tmp_path / "a.xlsx", E7=1, E9=9, G3="Sample", H3="S1", I3="S2", G4="Weight", H4=1, I4="light"
    )
    book = openpyxl.load_workbook(path)
    data = book.create_sheet("Data")
    for row in (["Analyte", "Value", "Measured"], ["Glucose", "low"], [], ["Sodium", "high", "later"]):
        data.append(row)
    data.insert_rows(1, 5)
    book.save(path)
    assert [(item.field, item.ref, item.message) for item in lab.inspect(path).problems] == [
        ("results", "Data!B7", "value: 'low' is not a number"),
        ("results", "Data!B9", "value: 'high' is not a number"),
        ("results", "Data!C9", "measured: 'later' is not a valid date"),
        ("flags", "E9", "9 is above the maximum 5"),
        ("weights", "I4", "weight: 'light' is not a number"),
    ]


def test_a_date_can_tell_the_version(tmp_path):
    lab = Stencil(write(tmp_path / "s.stencil.yaml", lab_schema(versions=("2026-12-01",))))
    path = workbook(tmp_path / "a.xlsx", A1=datetime.date(2026, 12, 1))
    assert lab.inspect(path).version.matched_by == "discriminator"


def test_a_table_that_moved_is_empty_and_said_so(lab, tmp_path):
    moved = {"A7": None, "B7": None, "C7": None, "A9": "Glucose", "B9": 5.4}
    path = workbook(tmp_path / "a.xlsx", **{**moved, "A8": None, "B8": None})
    assert lab.extract(path).results == []
    assert problems(lab.inspect(path)) == {("results", "empty", "no value")}


def test_values_beside_the_named_columns_are_a_problem(tmp_path):
    schema = lab_schema()
    del schema["versions"]["v1"]["fields"]["results"]["columns"]["C"]
    lab = Stencil(write(tmp_path / "s.stencil.yaml", schema))
    found = problems(lab.inspect(workbook(tmp_path / "a.xlsx")))
    assert found == {("results", "unnamed", "column C has values but no name")}


def test_a_formula_that_was_never_calculated_is_explained(lab, tmp_path, recwarn):
    path = workbook(tmp_path / "a.xlsx", B3="=UPPER(A7)")
    (problem,) = lab.inspect(path).problems
    assert problem.kind == "empty"
    assert "B3 holds a formula that was never calculated" in problem.message
    assert not recwarn.list


def test_rules_and_computed_fields_are_checked(tmp_path):
    schema = lab_schema()
    version = schema["versions"]["v1"]
    version["fields"]["label"] = {"computed": "str({ratio}) + '!'"}
    version["fields"]["ratio"] = {"computed": "1 / ({patient_count} - 1)"}
    version["fields"]["patient_count"] = {"cell": "D3", "type": "int"}
    version["validation"]["flags"] = {"max": 5}
    lab = Stencil(write(tmp_path / "s.stencil.yaml", schema))
    found = lab.inspect(workbook(tmp_path / "a.xlsx", D3=1, E7=9)).problems
    assert [(item.field, item.kind) for item in found] == [("flags", "rule"), ("ratio", "invalid")]
    assert "9 is above the maximum 5" in found[0].message
    assert "division by zero" in found[1].message
    fits = lab.inspect(workbook(tmp_path / "b.xlsx", D3=2))
    assert (fits.problems, fits.values["label"]) == ([], "1.0!")


def test_a_matching_version_cell_wins_over_a_similar_layout(tmp_path):
    folder = tmp_path / "stencils"
    folder.mkdir()
    write(folder / "a.stencil.yaml", lab_schema("alike", cells=("Z1",), versions=("other",)))
    write(folder / "b.stencil.yaml", lab_schema("exact"))
    stencil = Stencil(folder)
    path = workbook(tmp_path / "a.xlsx")
    assert stencil.inspect(path).schema.name == "exact"
    assert stencil.inspect(path, version="other").schema.name == "alike"
    assert [schema.name for schema in stencil.schemas] == ["alike", "exact"]
    with pytest.raises(VersionError, match="No schema has a version 'v9'"):
        stencil.inspect(path, version="v9")


def test_a_workbook_like_no_schema_is_refused(lab, tmp_path):
    book = openpyxl.Workbook()
    book.active["K40"] = "something else"
    book.save(tmp_path / "other.xlsx")
    with pytest.raises(VersionError):
        lab.inspect(tmp_path / "other.xlsx")
