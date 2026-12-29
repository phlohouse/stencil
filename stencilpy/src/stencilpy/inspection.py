"""Read a workbook and say everything that is wrong with it, not only the first thing.

``Stencil.extract`` raises at the first value that does not fit. A program that
loads workbooks by itself, or shows a person why one was refused, needs all of
them, and needs to know about the ranges that came out empty: a table that has
moved is read without an error, as no rows.
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass, field
from typing import Any, Literal

from .computed import get_computed_fields, resolve_computed
from .errors import CellsError, StencilError, VersionError
from .extractor import extract_fields
from .schema import FieldDef, StencilSchema
from .sources import WorkbookSource, load_workbook
from .validation import collect_violations, is_empty
from .versioning import ResolvedVersion, resolve_version


@dataclass(frozen=True)
class FieldProblem:
    """One thing that stops a field from being used.

    ``kind`` is ``empty`` when nothing was found, ``invalid`` when a value could not
    be read as its type, ``rule`` when it breaks a validation rule, and ``unnamed``
    when a table holds values in a column that the schema gives no name.

    ``ref`` is the one cell that is wrong when only that is, and all that the field
    reads when it is the whole.
    """

    field: str
    ref: str | None
    kind: Literal["empty", "invalid", "rule", "unnamed"]
    message: str


@dataclass(frozen=True)
class Inspection:
    """What a schema reads from a workbook, and every problem with it."""

    schema: StencilSchema
    version: ResolvedVersion
    values: dict[str, Any]
    problems: list[FieldProblem] = field(default_factory=list)

    @property
    def fields(self) -> dict[str, FieldDef]:
        """The fields of the version that was read."""
        return self.schema.versions[self.version.version_key].fields


def match_schema(
    schemas: Iterable[StencilSchema], source: WorkbookSource
) -> tuple[StencilSchema, ResolvedVersion]:
    """Return the schema and version for a workbook.

    A schema whose version cell matches is chosen before one that only looks
    alike, whichever comes first.
    """
    alike: tuple[StencilSchema, ResolvedVersion] | None = None
    error: VersionError | None = None
    for schema in schemas:
        try:
            resolved = resolve_version(schema, source)
        except VersionError as exc:
            error = exc
            continue
        if resolved.matched_by == "discriminator":
            return schema, resolved
        alike = alike or (schema, resolved)
    if alike is not None:
        return alike
    raise error or VersionError(f"No schema to match '{source}' with")


def inspect_workbook(
    schema: StencilSchema, resolved: ResolvedVersion, source: WorkbookSource
) -> Inspection:
    """Read every field of one schema version, collecting the problems."""
    fields = schema.versions[resolved.version_key].fields
    errors: dict[str, StencilError] = {}
    uncalculated: dict[str, list[str]] = {}
    cells: dict[str, list[str]] = {}
    book = load_workbook(
        source, read_only=not (schema.uses_header_footer_refs or schema.uses_grid_lists)
    )
    try:
        values = extract_fields(
            source, fields, wb=book, errors=errors, uncalculated=uncalculated, cells=cells
        )
    finally:
        book.close()

    problems = []
    for name, error in errors.items():
        if isinstance(error, CellsError):
            problems += [
                FieldProblem(name, ref, "invalid", said) for ref, said in error.cells.items()
            ]
        else:
            problems.append(_problem(fields[name], "invalid", _without_name(name, error)))
    not_computed: dict[str, StencilError] = {}
    values.update(resolve_computed(get_computed_fields(fields), values, not_computed))
    if not errors:  # A value that could not be read is why the rest failed.
        problems += [
            _problem(fields[name], "invalid", str(error)) for name, error in not_computed.items()
        ]
    for violation in collect_violations(fields, values):
        if violation.rule == "required":
            continue
        name, _, index = violation.field.partition("[")
        definition = fields[name]
        ref = cells[name][int(index[:-1])] if index and name in cells else _place(definition)
        problems.append(FieldProblem(name, ref, "rule", violation.message))
    for name, value in values.items():
        definition = fields[name]
        rules = definition.validation
        if definition.is_computed or (rules is not None and not rules.required):
            continue
        if is_empty(value) or (definition.is_list and all(is_empty(item) for item in value)):
            message = "no value"
            if cells := uncalculated.get(name):
                message += (
                    f": {', '.join(cells[:5])} holds a formula that was never calculated. "
                    "Open and save the workbook in Excel"
                )
            problems.append(_problem(definition, "empty", message))
    for name, value in values.items():
        if fields[name].is_table and fields[name].columns:
            problems.extend(_unnamed(fields[name], value or []))
    order = list(fields)
    return Inspection(schema, resolved, values, sorted(problems, key=lambda p: order.index(p.field)))


def _problem(
    definition: FieldDef, kind: Literal["empty", "invalid", "rule", "unnamed"], message: str
) -> FieldProblem:
    return FieldProblem(definition.name, _place(definition), kind, message)


def _place(definition: FieldDef) -> str | None:
    return definition.cell or definition.range


def _without_name(name: str, error: StencilError) -> str:
    return str(error).removeprefix(f"Field '{name}'").lstrip(":, ")


def _unnamed(definition: FieldDef, records: list[dict[str, Any]]) -> list[FieldProblem]:
    named = set((definition.columns or {}).values())
    found = {
        name: None
        for record in records
        for name, value in record.items()
        if name not in named and not is_empty(value)
    }
    axis = "row" if definition.table_orientation == "vertical" else "column"
    return [
        _problem(definition, "unnamed", f"{axis} {name} has values but no name") for name in found
    ]
