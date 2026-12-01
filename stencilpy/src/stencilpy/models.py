from __future__ import annotations

import datetime
import keyword
import re
from typing import Any

import pydantic
from pydantic import BaseModel, ConfigDict, Field, create_model

from .schema import FieldDef, StencilSchema, TYPE_MAP


_RESERVED = frozenset(dir(BaseModel))


def _pydantic_at_least(major: int, minor: int) -> bool:
    try:
        parts = pydantic.VERSION.split(".")
        return (int(parts[0]), int(parts[1])) >= (major, minor)
    except (ValueError, IndexError):
        return False


_HAS_SERIALIZE_BY_ALIAS = _pydantic_at_least(2, 11)


class _AliasDumpBase(BaseModel):
    """Fallback for pydantic < 2.11: dump by alias unless told otherwise."""

    model_config = ConfigDict(populate_by_name=True)

    def model_dump(self, **kwargs: Any) -> dict[str, Any]:  # type: ignore[override]
        kwargs.setdefault("by_alias", True)
        return super().model_dump(**kwargs)


def _is_safe_name(name: str) -> bool:
    return (
        name.isidentifier()
        and not keyword.iskeyword(name)
        and not name.startswith(("_", "model_"))
        and name not in _RESERVED
    )


def _safe_attr_names(names: list[str]) -> dict[str, str]:
    """Map each schema field name to a unique, safe Python attribute name."""
    used = {n for n in names if _is_safe_name(n)}
    out: dict[str, str] = {}
    for n in names:
        if _is_safe_name(n):
            out[n] = n
            continue
        base = "field_" + (re.sub(r"\W", "_", n).strip("_") or "x")
        cand, i = base, 2
        while cand in used or not _is_safe_name(cand):
            cand = f"{base}_{i}"
            i += 1
        used.add(cand)
        out[n] = cand
    return out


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

    attr_names = _safe_attr_names(list(version.fields))
    for name, field_def in version.fields.items():
        attr = attr_names[name]
        if attr != name:
            field_def_alias = {"alias": name}
        else:
            field_def_alias = {}
        python_type = field_def.python_type
        field_kwargs = {**_build_field_kwargs(field_def), **field_def_alias}

        if field_def.validation and field_def.validation.required:
            field_definitions[attr] = (python_type | None, Field(**field_kwargs))
        else:
            field_definitions[attr] = (python_type | None, Field(default=None, **field_kwargs))

    class_name = _make_class_name(schema.name, version_key)
    if _HAS_SERIALIZE_BY_ALIAS:
        model_cls = create_model(
            class_name,
            __config__=ConfigDict(populate_by_name=True, serialize_by_alias=True),
            **field_definitions,
        )
    else:
        model_cls = create_model(
            class_name, __base__=_AliasDumpBase, **field_definitions
        )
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
