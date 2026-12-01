from __future__ import annotations

import datetime
import re
from typing import Any

from pydantic import BaseModel, Field, create_model

from .schema import FieldDef, StencilSchema, TYPE_MAP


def get_or_create_model(
    schema: StencilSchema,
    version_key: str,
    cache: dict[str, type[BaseModel]] | None = None,
) -> type[BaseModel]:
    """Get or create a Pydantic model class for a schema version."""
    cache_key = f"{schema.name}:{version_key}"
    if cache is not None and cache_key in cache:
        return cache[cache_key]

    version = schema.versions[version_key]
    field_definitions: dict[str, Any] = {}

    for name, field_def in version.fields.items():
        python_type = field_def.python_type
        field_kwargs = _build_field_kwargs(field_def)

        if field_def.validation and field_def.validation.required:
            field_definitions[name] = (python_type | None, Field(**field_kwargs))
        else:
            field_definitions[name] = (python_type | None, Field(default=None, **field_kwargs))

    class_name = _make_class_name(schema.name, version_key)
    model_cls = create_model(class_name, **field_definitions)
    if cache is not None:
        cache[cache_key] = model_cls
    return model_cls


def build_all_models(
    schema: StencilSchema,
    cache: dict[str, type[BaseModel]] | None = None,
) -> dict[str, type[BaseModel]]:
    """Build Pydantic model classes for all versions in a schema."""
    return {
        ver_key: get_or_create_model(schema, ver_key, cache=cache)
        for ver_key in schema.versions
    }


def _build_field_kwargs(field_def: FieldDef) -> dict[str, Any]:
    """Build Pydantic Field() keyword arguments from validation constraints."""
    kwargs: dict[str, Any] = {}
    if field_def.validation and field_def.is_scalar:
        v = field_def.validation
        python_type = field_def.python_type
        # Pydantic raises TypeError for constraints that do not suit the type,
        # so only numbers get ge/le and only text gets pattern. validate=True
        # still checks the other cases in validation.py.
        if python_type in (int, float):
            if v.min is not None:
                kwargs["ge"] = v.min
            if v.max is not None:
                kwargs["le"] = v.max
        if v.pattern is not None and python_type is str:
            kwargs["pattern"] = v.pattern
    return kwargs


def _make_class_name(schema_name: str, version_key: str) -> str:
    """Generate a valid Python class name from schema name and version."""
    name_part = re.sub(r"[^a-zA-Z0-9]", "_", schema_name).title().replace("_", "")
    ver_part = re.sub(r"[^a-zA-Z0-9]", "_", version_key)
    return f"{name_part}_{ver_part}"
