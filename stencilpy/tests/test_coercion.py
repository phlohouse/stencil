import datetime

import pytest

from stencilpy.errors import StencilError
from stencilpy.extractor import _coerce_scalar, _coerce_value

D = datetime.date(2024, 1, 2)
DT = datetime.datetime(2024, 1, 2, 3, 4, 5)


def both(value, type_str, target):
    a = _coerce_scalar(value, type_str)
    b = _coerce_value(value, target)
    assert a == b
    return a


@pytest.mark.parametrize("v", [True, 1, 1.0, "true", "TRUE", " Yes ", "y", "T", "1", "on", "ON"])
def test_bool_true(v):
    assert both(v, "bool", bool) is True


@pytest.mark.parametrize("v", [False, 0, 0.0, "false", "FALSE", "No", "n", "f", "0", " off "])
def test_bool_false(v):
    assert both(v, "bool", bool) is False


@pytest.mark.parametrize("v", [2, -1, 0.5, "maybe", "2", "nope"])
def test_bool_invalid(v):
    with pytest.raises(StencilError, match="not a valid boolean"):
        _coerce_scalar(v, "bool")
    with pytest.raises(StencilError):
        _coerce_value(v, bool)


def test_bool_error_names_value():
    with pytest.raises(StencilError, match="maybe"):
        _coerce_scalar("maybe", "bool")


def test_bool_empty_string_is_none():
    assert both("", "bool", bool) is None
    assert both("   ", "bool", bool) is None


@pytest.mark.parametrize("v", [3, 3.0, "3", " 3 ", "3.0"])
def test_int_ok(v):
    r = both(v, "int", int)
    assert r == 3 and isinstance(r, int)


@pytest.mark.parametrize("v", [3.7, "3.7", "abc", True, "", float("nan")])
def test_int_invalid(v):
    with pytest.raises(StencilError):
        _coerce_scalar(v, "int")
    with pytest.raises(StencilError):
        _coerce_value(v, int)


def test_int_fraction_message():
    with pytest.raises(StencilError, match="3.7 is not a whole number"):
        _coerce_scalar(3.7, "int")


def test_float():
    assert both("2.5", "float", float) == 2.5
    assert both(2, "float", float) == 2.0
    with pytest.raises(StencilError, match="abc"):
        _coerce_scalar("abc", "float")
    with pytest.raises(StencilError):
        _coerce_value("abc", float)


def test_date_and_datetime_passthrough():
    assert _coerce_scalar(DT, "datetime") == DT
    assert _coerce_scalar(DT, "date") == D
    assert _coerce_scalar(D, "date") == D
    assert _coerce_scalar("2024-01-02", "date") == D
    assert _coerce_scalar("2024-01-02T03:04:05", "datetime") == DT


def test_excel_serials():
    assert _coerce_scalar(45292, "date") == datetime.date(2024, 1, 1)
    assert _coerce_scalar(45292.5, "datetime") == datetime.datetime(2024, 1, 1, 12, 0)
    assert _coerce_scalar(45292.5, "date") == datetime.date(2024, 1, 1)


def test_date_errors():
    with pytest.raises(StencilError, match="not-a-date"):
        _coerce_scalar("not-a-date", "date")
    with pytest.raises(StencilError, match="not-a-date"):
        _coerce_scalar("not-a-date", "datetime")
    with pytest.raises(StencilError, match="time"):
        _coerce_scalar(datetime.time(12, 0), "datetime")
    with pytest.raises(StencilError):
        _coerce_scalar(datetime.time(12, 0), "date")
    with pytest.raises(StencilError):
        _coerce_scalar(True, "date")


def test_field_name_in_error():
    with pytest.raises(StencilError, match="Field 'qty'"):
        _coerce_scalar(1.5, "int", "qty")
    with pytest.raises(StencilError, match="Field 'flags'"):
        _coerce_value("zzz", bool, "flags")
