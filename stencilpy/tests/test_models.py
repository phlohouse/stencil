import datetime
from typing import Any

import pytest
from pydantic import BaseModel

from stencilpy.models import build_all_models, get_or_create_model
from stencilpy.schema import StencilSchema


class TestModelGeneration:
    def test_creates_model(self, sample_schema_dict):
        schema = StencilSchema.from_dict(sample_schema_dict)
        model_cls = get_or_create_model(schema, "v2.0")
        assert issubclass(model_cls, BaseModel)

    def test_model_has_fields(self, sample_schema_dict):
        schema = StencilSchema.from_dict(sample_schema_dict)
        model_cls = get_or_create_model(schema, "v2.0")
        field_names = set(model_cls.model_fields.keys())
        assert "patient_name" in field_names
        assert "sample_date" in field_names
        assert "readings" in field_names
        assert "bmi" in field_names

    def test_model_instantiation(self, sample_schema_dict):
        schema = StencilSchema.from_dict(sample_schema_dict)
        model_cls = get_or_create_model(schema, "v2.0")
        instance = model_cls(
            patient_name="Test",
            sample_date=datetime.datetime(2024, 1, 1),
            readings=[1.0, 2.0],
            results_table=[{"a": 1}],
            metadata={"k": "v"},
            weight=70.0,
            height=1.75,
            bmi="22.86",
        )
        assert instance.patient_name == "Test"

    def test_build_all_models(self, sample_schema_dict):
        schema = StencilSchema.from_dict(sample_schema_dict)
        models = build_all_models(schema)
        assert "v2.0" in models
        assert "v1.0" in models

    def test_model_caching(self, sample_schema_dict):
        cache: dict[str, type[BaseModel]] = {}
        schema = StencilSchema.from_dict(sample_schema_dict)
        m1 = get_or_create_model(schema, "v2.0", cache=cache)
        m2 = get_or_create_model(schema, "v2.0", cache=cache)
        assert m1 is m2

    def test_model_no_cache(self, sample_schema_dict):
        schema = StencilSchema.from_dict(sample_schema_dict)
        m1 = get_or_create_model(schema, "v2.0")
        m2 = get_or_create_model(schema, "v2.0")
        assert m1 is not m2

    def test_model_dump(self, sample_schema_dict):
        schema = StencilSchema.from_dict(sample_schema_dict)
        model_cls = get_or_create_model(schema, "v1.0")
        instance = model_cls(
            patient_name="John",
            readings=[1.0],
            results_table=[],
        )
        dumped = instance.model_dump()
        assert dumped["patient_name"] == "John"


def _rule_schema(type_str: str, rule: dict) -> StencilSchema:
    return StencilSchema.from_dict({
        "name": "rules",
        "discriminator": {"cells": ["A1"]},
        "versions": {
            "v1": {
                "fields": {"value": {"cell": "B2", "type": type_str}},
                "validation": {"value": rule},
            }
        },
    })


class TestConstraintsByType:
    def test_int_field_with_pattern_builds_and_validates(self):
        model_cls = get_or_create_model(_rule_schema("int", {"pattern": r"^\d+$"}), "v1")
        assert model_cls.model_validate({"value": 5}).value == 5

    @pytest.mark.parametrize("type_str", ["float", "bool", "date", "datetime"])
    def test_pattern_on_non_text_types_does_not_crash(self, type_str):
        model_cls = get_or_create_model(_rule_schema(type_str, {"pattern": "x"}), "v1")
        assert "value" in model_cls.model_fields

    @pytest.mark.parametrize("type_str", ["str", "bool", "date"])
    def test_min_max_on_non_numeric_types_does_not_crash(self, type_str):
        model_cls = get_or_create_model(_rule_schema(type_str, {"min": 0, "max": 5}), "v1")
        assert "value" in model_cls.model_fields

    def test_min_str_field_accepts_text(self):
        model_cls = get_or_create_model(_rule_schema("str", {"min": 1}), "v1")
        assert model_cls.model_validate({"value": "abc"}).value == "abc"

    def test_min_still_enforced_on_numbers(self):
        model_cls = get_or_create_model(_rule_schema("int", {"min": 1}), "v1")
        with pytest.raises(Exception):
            model_cls.model_validate({"value": 0})

    def test_pattern_searches_anywhere_like_validation(self):
        from stencilpy.schema import FieldDef, ValidationDef
        from stencilpy.validation import matches_scalar

        model_cls = get_or_create_model(_rule_schema("str", {"pattern": "AB"}), "v1")
        assert model_cls.model_validate({"value": "xxAB"}).value == "xxAB"
        field = FieldDef(name="value", cell="B2", type_str="str", validation=ValidationDef(pattern="AB"))
        assert matches_scalar(field, "xxAB") is True
        assert matches_scalar(field, "xx") is False
