"""Draw a schema's cells and ranges over a workbook, with sheetmap.

``sheet_map`` turns a schema and a workbook into a :class:`sheetmap.SheetMap`, and
``render_maps`` writes a review page for one or more of them.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from pathlib import Path

from sheetmap import Layout, Preview, Region, SheetMap, SheetmapError, render

from .errors import StencilError
from .schema import FieldDef, StencilSchema
from .sources import load_workbook
from .versioning import resolve_version

# A sheet of raw instrument output can run to thousands of rows.
_RAW_DATA_PREVIEW = Preview(rows=40, columns=20)


@dataclass(frozen=True)
class MapSource:
    schema: str | Path
    workbook: str | Path
    key: str | None = None


def regions(
    fields: Mapping[str, FieldDef], problems: Mapping[str, str] | None = None
) -> list[Region]:
    """Return the region of every field that reads a cell or a range.

    ``problems`` gives a few words for each field that did not come out right.
    Computed fields and page headers or footers have no place on the sheet.
    """
    problems = problems or {}
    found = []
    for name, field in fields.items():
        ref = field.cell or field.range
        if ref is None or field.uses_header_footer_ref:
            continue
        kind = "cell" if field.cell else "table" if field.is_table else "list"
        labels: dict[str, Mapping[str, str]] = {}
        if field.is_table and field.columns:
            axis = "rows" if field.table_orientation == "vertical" else "columns"
            labels = {axis: field.columns}
        found.append(Region(name, ref, kind=kind, problem=problems.get(name), **labels))
    return found


def sheet_map(
    schema: StencilSchema,
    version: str,
    workbook: str | Path | bytes,
    *,
    problems: Mapping[str, str] | None = None,
    strict: bool = True,
    key: str | None = None,
) -> SheetMap:
    """Return the map of one schema version over one workbook."""
    return SheetMap(
        workbook,
        regions(schema.versions[version].fields, problems),
        title=schema.name,
        subtitle=version if isinstance(workbook, bytes) else f"{version} · {Path(workbook).name}",
        key=key,
        details={"version": version},
        strict=strict,
    )


def render_maps(sources: Iterable[MapSource], output: str | Path) -> Path:
    """Write a standalone HTML review and sibling PNG/manifest assets.

    Only mapped worksheets are included. Formula cells use cached values.
    No extraction is run and the source workbooks and schemas are never saved.
    """
    maps = [_from_files(source) for source in sources]
    if not maps:
        raise ValueError("Provide at least one schema/workbook pair")
    try:
        return render(maps, output, layout=Layout(), review=True)
    except SheetmapError as error:
        raise StencilError(str(error)) from error


def _from_files(source: MapSource) -> SheetMap:
    path = Path(source.workbook)
    schema = StencilSchema.from_file(source.schema)
    book = load_workbook(path, read_only=False)
    try:
        version = resolve_version(schema, path, wb=book).version_key
        previews = {
            name: _RAW_DATA_PREVIEW for name in book.sheetnames if name.lower() == "raw_data"
        }
    finally:
        book.close()
    found = sheet_map(schema, version, path, key=source.key or f"{schema.name}--{path.stem}")
    return SheetMap(
        found.workbook,
        found.regions,
        title=found.title,
        subtitle=found.subtitle,
        key=found.key,
        details={"schema": Path(source.schema).as_posix(), **found.details},
        preview=previews,
    )
