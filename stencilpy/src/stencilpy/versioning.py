from __future__ import annotations

import datetime
from dataclasses import dataclass

import openpyxl

from .errors import VersionError
from .extractor import _CachedWorksheet, _extract_field, read_scalar_ref_cached
from .schema import FieldDef, StencilSchema
from .sources import WorkbookSource, load_workbook
from .validation import matches_scalar


@dataclass(frozen=True)
class CheckedCell:
    cell: str
    value: str


@dataclass(frozen=True)
class ResolvedVersion:
    version_key: str
    matched_cell: str | None
    checked_cells: list[CheckedCell]
    matched_by: str


def resolve_version(
    schema: StencilSchema,
    excel_path: str | WorkbookSource,
    *,
    wb: openpyxl.Workbook | None = None,
) -> ResolvedVersion:
    owned = wb is None
    if owned:
        wb = load_workbook(
            excel_path,
            read_only=not (schema.uses_header_footer_refs or schema.uses_grid_lists),
        )
    try:
        checked_cells: list[CheckedCell] = []
        worksheet_cache: dict[str | None, _CachedWorksheet] = {}

        for cell_ref in schema.discriminator_cells:
            try:
                discriminator_value = _read_discriminator_value(wb, cell_ref, worksheet_cache)
            except Exception as exc:
                checked_cells.append(CheckedCell(cell=cell_ref, value=f"<error: {exc}>"))
                continue

            checked_cells.append(CheckedCell(cell=cell_ref, value=discriminator_value))
            if discriminator_value in schema.versions:
                return ResolvedVersion(
                    version_key=discriminator_value,
                    matched_cell=cell_ref,
                    checked_cells=checked_cells,
                    matched_by="discriminator",
                )

        inferred_version = _infer_version_from_layout(schema, wb, worksheet_cache)
        if inferred_version is not None:
            return ResolvedVersion(
                version_key=inferred_version,
                matched_cell=None,
                checked_cells=checked_cells,
                matched_by="inference",
            )
    finally:
        if owned:
            wb.close()

    checked_summary = ", ".join(f"{item.cell}={item.value!r}" for item in checked_cells) or "<none>"
    if not schema.discriminator_cells:
        raise VersionError(
            "No schema version could be inferred from the layout for "
            f"'{excel_path}' and the schema has no discriminator cells configured"
        )
    raise VersionError(
        "No schema version matched configured discriminator cells and layout inference "
        f"was inconclusive for '{excel_path}' (checked: {checked_summary})"
    )


def _read_discriminator_value(
    wb: openpyxl.Workbook,
    cell_ref: str,
    worksheet_cache: dict[str | None, _CachedWorksheet] | None = None,
) -> str:
    value = read_scalar_ref_cached(wb, cell_ref, {} if worksheet_cache is None else worksheet_cache)
    if value is None:
        return ""
    if isinstance(value, datetime.datetime) and value.time() == datetime.time():
        value = value.date()  # Excel has no plain dates; the editor shows the day alone too.
    return str(value).strip()


def _infer_version_from_layout(
    schema: StencilSchema,
    wb: openpyxl.Workbook,
    worksheet_cache: dict[str | None, _CachedWorksheet] | None = None,
) -> str | None:
    if not schema.inference_enabled:
        return None
    candidates: list[tuple[float, str]] = []
    # Sheets are read lazily on first use, so a field pointing at a missing
    # sheet fails its own check instead of aborting the whole inference.
    if worksheet_cache is None:
        worksheet_cache = {}

    for version_key, version in schema.versions.items():
        total_fields = 0
        valid_fields = 0

        for field in version.fields.values():
            if field.is_computed or (field.cell is None and field.range is None):
                continue
            total_fields += 1
            if _field_extracts_with_expected_type(wb, field, worksheet_cache):
                valid_fields += 1

        if total_fields == 0 or valid_fields == 0:
            continue
        if valid_fields / total_fields < schema.inference_min_ratio:
            continue

        confidence = (valid_fields * valid_fields) / total_fields
        candidates.append((confidence, version_key))

    if not candidates:
        return None

    candidates.sort(reverse=True)
    best_confidence, best_version = candidates[0]
    if len(candidates) > 1 and abs(best_confidence - candidates[1][0]) < 1e-9:
        return None
    return best_version


def _field_extracts_with_expected_type(
    wb: openpyxl.Workbook,
    field: FieldDef,
    worksheet_cache: dict[str | None, _CachedWorksheet],
) -> bool:
    try:
        value = _extract_field(wb, field, worksheet_cache)
    except Exception:
        return False

    if field.is_table:
        return isinstance(value, list) and any(isinstance(row, dict) and row for row in value)
    if field.is_dict:
        return isinstance(value, dict) and any(_has_value(item) for item in value.values())
    if field.is_list:
        return isinstance(value, list) and any(_has_value(item) for item in value)
    if field.is_scalar:
        if not _has_value(value):
            return False
        return _passes_scalar_validation(field, value)
    return _has_value(value)


def _passes_scalar_validation(field: FieldDef, value: object) -> bool:
    if not isinstance(value, field.python_type):
        return False
    return matches_scalar(field, value)


def _has_value(value: object) -> bool:
    if value is None:
        return False
    if isinstance(value, str):
        return bool(value.strip())
    return True
