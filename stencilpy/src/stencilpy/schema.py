from __future__ import annotations

import datetime
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml

from .addressing import parse_range
from .errors import StencilError
from .scalar_refs import is_header_footer_ref


# Mapping of type strings to Python types
TYPE_MAP: dict[str, Any] = {
    "str": str,
    "int": int,
    "float": float,
    "bool": bool,
    "datetime": datetime.datetime,
    "date": datetime.date,
    "any": Any,
    "list[str]": list[str],
    "list[int]": list[int],
    "list[float]": list[float],
    "list[bool]": list[bool],
    "table": list[dict[str, Any]],
    "dict[str, str]": dict[str, str],
}

SCALAR_TYPES = {"str", "int", "float", "bool", "datetime", "date"}
LIST_TYPES = {"list[str]", "list[int]", "list[float]", "list[bool]"}
ELEMENT_TYPE_MAP: dict[str, Any] = {
    "list[str]": str,
    "list[int]": int,
    "list[float]": float,
    "list[bool]": bool,
}


@dataclass
class ValidationDef:
    min: float | None = None
    max: float | None = None
    pattern: str | None = None
    required: bool = True


@dataclass
class FieldDef:
    name: str
    cell: str | None = None
    range: str | None = None
    type_str: str | None = None
    orientation: str | None = None
    computed: str | None = None
    columns: dict[str, str] | None = None
    #: Type of a table's columns, by column name. A column without one keeps the
    #: value as the workbook holds it.
    column_types: dict[str, str] = field(default_factory=dict)
    #: The columns (or rows) of a table's range that are not read.
    left_out: frozenset[str] = frozenset()
    blank_rows: int = 1
    #: Whether the first row of a table with ``columns`` holds its headings. When this
    #: is not said, a first row that repeats the names is taken for them.
    header: bool | None = None
    validation: ValidationDef | None = None

    @property
    def resolved_type_str(self) -> str:
        """Return the type string, applying defaults based on cell vs range."""
        if self.type_str is not None:
            return self.type_str
        if self.computed is not None:
            return "any"
        if self.cell is not None:
            return "str"
        if self.range is not None:
            return "list[str]"
        raise StencilError(f"Field '{self.name}' has no cell, range, or computed")

    @property
    def python_type(self) -> Any:
        ts = self.resolved_type_str
        if ts not in TYPE_MAP:
            raise StencilError(f"Unknown type '{ts}' for field '{self.name}'")
        return TYPE_MAP[ts]

    @property
    def is_computed(self) -> bool:
        return self.computed is not None

    @property
    def is_table(self) -> bool:
        return self.resolved_type_str == "table"

    @property
    def is_dict(self) -> bool:
        return self.resolved_type_str == "dict[str, str]"

    @property
    def is_list(self) -> bool:
        return self.resolved_type_str in LIST_TYPES

    @property
    def is_scalar(self) -> bool:
        return self.resolved_type_str in SCALAR_TYPES

    @property
    def uses_header_footer_ref(self) -> bool:
        return self.cell is not None and is_header_footer_ref(self.cell)

    @property
    def is_grid_list(self) -> bool:
        return self.is_list and self.orientation == "grid"

    @property
    def element_type(self) -> Any:
        ts = self.resolved_type_str
        return ELEMENT_TYPE_MAP.get(ts)

    @property
    def table_orientation(self) -> str:
        if self.orientation and self.orientation.lower() in {"vertical", "horizontal"}:
            return self.orientation.lower()
        return "horizontal"

    @property
    def resolved_blank_rows(self) -> int:
        """Number of consecutive blank rows that end an open-ended range."""
        return max(1, self.blank_rows)


@dataclass
class VersionDef:
    version_key: str
    extends: str | None = None
    fields: dict[str, FieldDef] = field(default_factory=dict)


@dataclass
class StencilSchema:
    name: str
    description: str
    discriminator_cell: str
    discriminator_cells: list[str]
    versions: dict[str, VersionDef]
    source_path: Path | None = None
    # Layout inference: used when no discriminator cell matches a version key.
    inference_enabled: bool = True
    inference_min_ratio: float = 0.5

    @classmethod
    def from_file(cls, path: str | Path) -> StencilSchema:
        path = Path(path)
        if not path.exists():
            raise StencilError(f"Schema file not found: {path}")
        with open(path, encoding="utf-8") as f:
            data = yaml.safe_load(f)
        schema = cls.from_dict(data)
        schema.source_path = path
        return schema

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> StencilSchema:
        if not isinstance(data, dict):
            raise StencilError("Schema must be a YAML mapping")

        name = data.get("name")
        if not name:
            raise StencilError("Schema must have a 'name' field")

        description = data.get("description", "")

        disc = data.get("discriminator")
        if not isinstance(disc, dict):
            raise StencilError("Schema must have a 'discriminator' mapping")

        raw_discriminator_cells = disc.get("cells")
        if raw_discriminator_cells is None and disc.get("cell") is not None:
            raw_discriminator_cells = [disc["cell"]]

        if not isinstance(raw_discriminator_cells, list):
            raise StencilError(
                "Schema discriminator must define 'cells' as a list or legacy 'cell' as a string"
            )

        discriminator_cells = [
            str(cell).strip() for cell in raw_discriminator_cells if str(cell).strip()
        ]

        # No discriminator cells is allowed: the version is then inferred from the
        # layout, which is unambiguous for a single version schema.
        discriminator_cell = discriminator_cells[0] if discriminator_cells else ""

        inference_enabled, inference_min_ratio = _parse_inference(data.get("inference"))

        raw_versions = data.get("versions")
        if not raw_versions:
            raise StencilError("Schema must have at least one version")
        if not isinstance(raw_versions, dict):
            raise StencilError("Schema 'versions' must be a mapping of version key to definition")

        versions: dict[str, VersionDef] = {}
        for ver_key, ver_data in raw_versions.items():
            ver_key = str(ver_key)
            versions[ver_key] = _parse_version(ver_key, ver_data)

        _resolve_inheritance(versions)

        return cls(
            name=name,
            description=description,
            discriminator_cell=discriminator_cell,
            discriminator_cells=discriminator_cells,
            versions=versions,
            inference_enabled=inference_enabled,
            inference_min_ratio=inference_min_ratio,
        )

    @property
    def uses_grid_lists(self) -> bool:
        return any(
            field.is_grid_list
            for version in self.versions.values()
            for field in version.fields.values()
        )

    @property
    def uses_header_footer_refs(self) -> bool:
        if any(is_header_footer_ref(ref) for ref in self.discriminator_cells):
            return True
        return any(
            field.uses_header_footer_ref
            for version in self.versions.values()
            for field in version.fields.values()
        )


def _resolve_inheritance(versions: dict[str, VersionDef]) -> None:
    """Resolve extends chains, merging parent fields into child versions in-place."""
    resolved: set[str] = set()
    resolving: set[str] = set()

    def resolve(ver_key: str) -> None:
        if ver_key in resolved:
            return
        if ver_key in resolving:
            raise StencilError(f"Circular extends detected involving version '{ver_key}'")

        version = versions[ver_key]
        if version.extends is None:
            resolved.add(ver_key)
            return

        parent_key = version.extends
        if parent_key not in versions:
            raise StencilError(f"Version '{ver_key}' extends unknown version '{parent_key}'")

        resolving.add(ver_key)
        resolve(parent_key)
        resolving.discard(ver_key)

        parent = versions[parent_key]
        merged_fields: dict[str, FieldDef] = {}
        merged_fields.update(parent.fields)
        merged_fields.update(version.fields)
        version.fields = merged_fields
        resolved.add(ver_key)

    for ver_key in versions:
        resolve(ver_key)


def _parse_columns(
    field_name: str, version_key: str, raw: Any
) -> tuple[dict[str, str] | None, dict[str, str], frozenset[str]]:
    """Read ``columns``: a name for each letter (or row), ``{name, type}``, or null to leave it out."""
    if not raw:
        return None, {}, frozenset()
    where = f"'columns' of field '{field_name}' in version '{version_key}'"
    if not isinstance(raw, dict):
        raise StencilError(f"{where} must be a mapping of column to name")
    names: dict[str, str] = {}
    types: dict[str, str] = {}
    left_out: set[str] = set()
    for key, value in raw.items():
        if value is None:
            left_out.add(str(key))
            continue
        type_str = None
        if isinstance(value, dict):
            if set(value) - {"name", "type"} or not value.get("name"):
                raise StencilError(f"{where} takes a 'name' and a 'type' for {key}")
            type_str = value.get("type")
            value = value["name"]
        name = names[str(key)] = str(value)
        if type_str is None:
            continue
        if type_str not in SCALAR_TYPES:
            raise StencilError(
                f"{where} has an unknown type {type_str!r} for {key} "
                f"(use one of {', '.join(sorted(SCALAR_TYPES))})"
            )
        types[name] = type_str
    if not names:
        raise StencilError(f"{where} leaves every column out")
    return names, types, frozenset(left_out)


def _parse_blank_rows(field_name: str, version_key: str, raw: Any) -> int:
    """Validate the optional ``blank_rows`` option on an open-ended range."""
    if raw is None:
        return 1
    if isinstance(raw, bool) or not isinstance(raw, int) or raw < 1:
        raise StencilError(
            f"Field '{field_name}' in version '{version_key}' has invalid 'blank_rows' "
            f"(expected an integer >= 1, got {raw!r})"
        )
    return raw


def _parse_header(field_name: str, version_key: str, fdata: dict[str, Any]) -> bool | None:
    """Validate the optional ``header`` option of a table with a column mapping."""
    raw = fdata.get("header")
    if raw is None:
        return None
    where = f"Field '{field_name}' in version '{version_key}'"
    if not isinstance(raw, bool):
        raise StencilError(f"{where} has invalid 'header' (expected true or false, got {raw!r})")
    if (
        fdata.get("type") != "table"
        or not fdata.get("columns")
        or fdata.get("orientation") == "vertical"
    ):
        raise StencilError(f"{where} has 'header', which only a table with 'columns' can have")
    return raw


def _parse_inference(raw: Any) -> tuple[bool, float]:
    """Parse the optional top-level ``inference`` setting.

    ``inference: false`` disables layout inference; ``inference: {min_ratio: 0.7}``
    sets the minimum share of a version's fields that must extract. Default 0.5.
    """
    if raw is None or raw is True:
        return True, 0.5
    if raw is False:
        return False, 0.5
    if not isinstance(raw, dict):
        raise StencilError("Schema 'inference' must be false or a mapping with 'min_ratio'")
    unknown = set(raw) - {"min_ratio"}
    if unknown:
        raise StencilError(f"Unknown 'inference' option(s): {', '.join(sorted(map(str, unknown)))}")
    ratio = raw.get("min_ratio", 0.5)
    if isinstance(ratio, bool) or not isinstance(ratio, (int, float)) or not 0 <= ratio <= 1:
        raise StencilError("'inference.min_ratio' must be a number between 0 and 1")
    return True, float(ratio)


def _parse_version(ver_key: str, ver_data: dict[str, Any]) -> VersionDef:
    if not isinstance(ver_data, dict):
        raise StencilError(f"Version '{ver_key}' must be a mapping")

    raw_fields = ver_data.get("fields")
    raw_validation = ver_data.get("validation")
    if raw_fields is None:
        raw_fields = {}
    if raw_validation is None:
        raw_validation = {}
    if not isinstance(raw_fields, dict):
        raise StencilError(f"'fields' in version '{ver_key}' must be a mapping")
    if not isinstance(raw_validation, dict):
        raise StencilError(f"'validation' in version '{ver_key}' must be a mapping")

    fields: dict[str, FieldDef] = {}
    for fname, fdata in raw_fields.items():
        if not isinstance(fdata, dict):
            raise StencilError(f"Field '{fname}' in version '{ver_key}' must be a mapping")

        val_data = raw_validation.get(fname)
        if val_data is not None and not isinstance(val_data, dict):
            raise StencilError(
                f"Validation for field '{fname}' in version '{ver_key}' must be a mapping"
            )
        validation = None
        if val_data:
            validation = ValidationDef(
                min=val_data.get("min"),
                max=val_data.get("max"),
                pattern=val_data.get("pattern"),
                required=val_data.get("required", True),
            )

        if fdata.get("orientation") == "grid":
            if (
                (fdata.get("type") or "list[str]") not in LIST_TYPES
                or not fdata.get("range")
                or fdata.get("cell")
                or fdata.get("computed")
            ):
                raise StencilError(f"Grid field '{fname}' must have a list type and bounded range")
            if parse_range(fdata["range"]).end_row is None:
                raise StencilError(f"Grid field '{fname}' must have a bounded range")

        columns, column_types, left_out = _parse_columns(fname, ver_key, fdata.get("columns"))
        fields[fname] = FieldDef(
            name=fname,
            cell=fdata.get("cell"),
            range=fdata.get("range"),
            type_str=fdata.get("type"),
            orientation=fdata.get("orientation"),
            computed=fdata.get("computed"),
            columns=columns,
            column_types=column_types,
            left_out=left_out,
            blank_rows=_parse_blank_rows(fname, ver_key, fdata.get("blank_rows")),
            header=_parse_header(fname, ver_key, fdata),
            validation=validation,
        )

    extends = ver_data.get("extends")
    if extends is not None:
        extends = str(extends)
    return VersionDef(version_key=ver_key, extends=extends, fields=fields)
