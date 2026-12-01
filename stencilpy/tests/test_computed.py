import datetime
from decimal import Decimal

import pytest

from stencilpy.computed import get_field_references, resolve_computed
from stencilpy.errors import StencilError
from stencilpy.schema import FieldDef


class TestFieldReferences:
    def test_simple(self):
        refs = get_field_references("{first_name} {last_name}")
        assert refs == ["first_name", "last_name"]

    def test_expression(self):
        refs = get_field_references("{weight} / ({height} ** 2)")
        assert refs == ["weight", "height"]

    def test_no_refs(self):
        refs = get_field_references("plain text")
        assert refs == []

    def test_duplicate_refs(self):
        refs = get_field_references("{a} + {a}")
        assert refs == ["a", "a"]


class TestResolveComputed:
    def test_string_concat(self):
        fields = {
            "full_name": FieldDef(name="full_name", computed="{first_name} {last_name}"),
        }
        values = {"first_name": "Jane", "last_name": "Doe"}
        result = resolve_computed(fields, values)
        assert result["full_name"] == "Jane Doe"

    def test_arithmetic(self):
        fields = {
            "bmi": FieldDef(name="bmi", computed="{weight} / ({height} ** 2)"),
        }
        values = {"weight": 70.0, "height": 1.75}
        result = resolve_computed(fields, values)
        assert abs(result["bmi"] - 22.857142857142858) < 0.001

    def test_dependency_chain(self):
        fields = {
            "b": FieldDef(name="b", computed="{a} * 2"),
            "c": FieldDef(name="c", computed="{b} + 1"),
        }
        values = {"a": 5}
        result = resolve_computed(fields, values)
        assert result["b"] == 10
        assert result["c"] == 11

    def test_circular_dependency(self):
        fields = {
            "a": FieldDef(name="a", computed="{b} + 1"),
            "b": FieldDef(name="b", computed="{a} + 1"),
        }
        with pytest.raises(ValueError, match="Circular"):
            resolve_computed(fields, {})

    def test_none_value(self):
        fields = {
            "result": FieldDef(name="result", computed="{missing}"),
        }
        values = {"missing": None}
        result = resolve_computed(fields, values)
        assert result["result"] is None


def _calc(expr, **values):
    fields = {"out": FieldDef(name="out", computed=expr)}
    return resolve_computed(fields, values)["out"]


class TestTypedValues:
    def test_datetime_attr(self):
        assert _calc("{d}.year", d=datetime.datetime(2024, 1, 5)) == 2024

    def test_date_method(self):
        assert _calc("{d}.strftime('%Y-%m')", d=datetime.date(2024, 1, 5)) == "2024-01"

    def test_date_arithmetic(self):
        d = _calc("({b} - {a}).days", a=datetime.date(2024, 1, 1), b=datetime.date(2024, 1, 11))
        assert d == 10

    def test_decimal(self):
        assert _calc("{x} * 2", x=Decimal("1.5")) == Decimal("3.0")

    def test_string_method_and_helpers(self):
        assert _calc("{n}.upper()", n="abc") == "ABC"
        assert _calc("max({a}, {b}) + len({s})", a=1, b=4, s="xy") == 6
        assert _calc("{a} if {a} > 1 else 0", a=3) == 3

    def test_none_stays_none(self):
        assert _calc("{a} is None", a=None) is True


class TestSandbox:
    @pytest.mark.parametrize("expr", [
        "[c for c in ().__class__.__base__.__subclasses__() if c.__name__=='BuiltinImporter'][0].load_module('os').getcwd()",
        "__import__('os').getcwd()",
        "().__class__",
        "{x}.__class__",
        "{x}.__class__.__mro__",
        "getattr({x}, 'upper')",
        "(lambda: 1)()",
        "open('/etc/passwd')",
        "eval('1')",
        "'{0.__class__}'.format({x})",
        "[i for i in (1, 2)]",
        "f'{ {x} }'",
        "unknown_name + 1",
        "{x}.upper(*[])",
        "(y := 1)",
    ])
    def test_rejected(self, expr):
        with pytest.raises(StencilError):
            _calc(expr, x="abc")

    def test_huge_exponent_rejected(self):
        with pytest.raises(StencilError):
            _calc("{a} ** {b}", a=9, b=10**9)
        with pytest.raises(StencilError):
            _calc("pow(9, 10**9)")

    def test_huge_repeat_rejected(self):
        with pytest.raises(StencilError):
            _calc("{s} * 10000000", s="abc")
