from __future__ import annotations

import datetime
import re
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import openpyxl
from openpyxl.worksheet.worksheet import Worksheet

from .addressing import RangeAddress, parse_cell, parse_range, _index_to_col
from .errors import StencilError
from .scalar_refs import is_header_footer_ref, read_scalar_ref
from .schema import FieldDef, ELEMENT_TYPE_MAP


def extract_fields(
    excel_path: str | Path,
    fields: dict[str, FieldDef],
    *,
    wb: openpyxl.Workbook | None = None,
) -> dict[str, Any]:
    """Extract all non-computed fields from an Excel file."""
    owned = wb is None
    if owned:
        read_only = not any(
            field.uses_header_footer_ref or field.is_grid_list for field in fields.values()
        )
        wb = openpyxl.load_workbook(str(excel_path), read_only=read_only, data_only=True)
    try:
        # Read-only worksheets replay their XML stream for each ``cell()`` call.
        # Materialize each sheet once, then serve every overlapping range from memory.
        worksheet_cache: dict[str | None, _CachedWorksheet] = {}

        result: dict[str, Any] = {}
        for name, field_def in fields.items():
            if field_def.is_computed:
                continue
            result[name] = _extract_field(wb, field_def, worksheet_cache)
        return result
    finally:
        if owned:
            wb.close()


def read_cell(excel_path: str | Path, cell_ref: str) -> Any:
    """Read a single scalar value from an Excel file."""
    wb = openpyxl.load_workbook(
        str(excel_path),
        read_only=not is_header_footer_ref(cell_ref),
        data_only=True,
    )
    try:
        return read_scalar_ref(wb, cell_ref)
    finally:
        wb.close()


def _extract_field(
    wb: openpyxl.Workbook,
    field_def: FieldDef,
    worksheet_cache: dict[str | None, "_CachedWorksheet"],
) -> Any:
    if field_def.cell:
        return _extract_cell(wb, field_def, worksheet_cache)
    elif field_def.range:
        return _extract_range(wb, field_def, worksheet_cache)
    else:
        raise ValueError(f"Field '{field_def.name}' has no cell or range")


def read_scalar_ref_cached(
    wb: openpyxl.Workbook,
    ref: str,
    worksheet_cache: dict[str | None, "_CachedWorksheet"],
) -> Any:
    """Like ``read_scalar_ref`` but plain cell refs go through the per-sheet row cache."""
    if is_header_footer_ref(ref):
        return read_scalar_ref(wb, ref)
    addr = parse_cell(ref)
    ws = _cached_worksheet(wb, worksheet_cache, addr.sheet)
    return ws.cell(row=addr.row, column=addr.col).value


def _extract_cell(
    wb: openpyxl.Workbook,
    field_def: FieldDef,
    worksheet_cache: dict[str | None, "_CachedWorksheet"] | None = None,
) -> Any:
    if worksheet_cache is None:
        worksheet_cache = {}
    value = read_scalar_ref_cached(wb, field_def.cell, worksheet_cache)
    return _coerce_scalar(value, field_def.resolved_type_str)


def _extract_range(
    wb: openpyxl.Workbook,
    field_def: FieldDef,
    worksheet_cache: dict[str | None, "_CachedWorksheet"],
) -> Any:
    rng = parse_range(field_def.range)
    ws = _cached_worksheet(wb, worksheet_cache, rng.sheet)

    if field_def.is_table:
        return _extract_table(ws, rng, field_def)
    elif field_def.is_dict:
        return _extract_dict(ws, rng, field_def)
    elif field_def.is_list:
        return _extract_list(ws, rng, field_def)
    else:
        return _extract_list(ws, rng, field_def)


def _extract_list(ws: Worksheet, rng: RangeAddress, field_def: FieldDef) -> list[Any]:
    if field_def.is_grid_list and rng.end_row is None:
        raise StencilError(f"Grid field '{field_def.name}' must have a bounded range")
    rows = _read_range_rows(ws, rng, field_def.resolved_blank_rows)
    element_type_str = field_def.resolved_type_str
    elem_type = ELEMENT_TYPE_MAP.get(element_type_str, str)

    if field_def.is_grid_list:
        return [
            _coerce_value(value, elem_type)
            for row in rows
            for value in row
            if value not in (None, "")
        ]
    result = []
    for row in rows:
        result.append(_coerce_value(row[0], elem_type))
    return result


def _extract_dict(ws: Worksheet, rng: RangeAddress, field_def: FieldDef) -> dict[str, str]:
    rows = _read_range_rows(ws, rng, field_def.resolved_blank_rows)
    result = {}
    for row in rows:
        if len(row) >= 2:
            key = str(row[0]) if row[0] is not None else ""
            val = str(row[1]) if row[1] is not None else ""
            result[key] = val
    return result


def _extract_table(ws: Worksheet, rng: RangeAddress, field_def: FieldDef) -> list[dict[str, Any]]:
    rows = _read_range_rows(ws, rng, field_def.resolved_blank_rows)
    if not rows:
        return []

    if field_def.table_orientation == "vertical":
        return _extract_vertical_table(rows, rng, field_def.columns)

    if field_def.columns:
        headers = _build_column_headers(field_def.columns, rng)
        data_rows = rows
        # A range may start at its header row; that row names the columns and is not
        # a record.
        if data_rows and _looks_like_header_row(data_rows[0], headers):
            data_rows = data_rows[1:]
    else:
        headers = [str(v) if v is not None else f"col_{i}" for i, v in enumerate(rows[0])]
        data_rows = rows[1:]

    result = []
    for row in data_rows:
        record = {}
        for i, header in enumerate(headers):
            record[header] = row[i] if i < len(row) else None
        result.append(record)
    return result


def _extract_vertical_table(
    rows: list[list[Any]],
    rng: RangeAddress,
    columns: dict[str, str] | None = None,
) -> list[dict[str, Any]]:
    max_cols = max((len(row) for row in rows), default=0)
    if max_cols <= 1:
        return []

    headers = []
    for idx, row in enumerate(rows):
        row_key = str(rng.start_row + idx)
        if columns and row_key in columns:
            headers.append(columns[row_key])
        else:
            headers.append(str(row[0]) if row and row[0] is not None else f"row_{idx}")

    records: list[dict[str, Any]] = []
    for c in range(1, max_cols):
        record: dict[str, Any] = {}
        for r, row in enumerate(rows):
            key = headers[r]
            record[key] = row[c] if c < len(row) else None
        records.append(record)

    # Remove trailing records that are fully empty
    while records and all(v is None for v in records[-1].values()):
        records.pop()

    return records


def _looks_like_header_row(row: list[Any], headers: list[str]) -> bool:
    """True when a row repeats the mapped column names, so it is the header row."""
    compared = 0
    matched = 0
    for value, header in zip(row, headers):
        if value is None or not str(value).strip():
            continue
        compared += 1
        if _normalize_name(str(value)) == _normalize_name(header):
            matched += 1
    return compared >= 2 and matched == compared


def _normalize_name(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "_", text.strip().lower()).strip("_")


def _build_column_headers(columns: dict[str, str], rng: RangeAddress) -> list[str]:
    """Build ordered header list from explicit column mapping."""
    num_cols = rng.end_col - rng.start_col + 1
    headers = []
    for i in range(num_cols):
        col_letter = _index_to_col(rng.start_col + i)
        headers.append(columns.get(col_letter, col_letter))
    return headers


def _cached_worksheet(
    wb: openpyxl.Workbook,
    worksheet_cache: dict[str | None, "_CachedWorksheet"],
    sheet: str | None,
) -> "_CachedWorksheet":
    """Return the cached worksheet for ``sheet``, materializing it on first use."""
    if sheet not in worksheet_cache:
        worksheet_cache[sheet] = _CachedWorksheet(_get_sheet(wb, sheet))
    return worksheet_cache[sheet]


class _CachedWorksheet:
    """Lazily-read, incrementally-extended row cache for one worksheet.

    Rows are pulled from a single ``iter_rows()`` iterator only as far as callers
    ask, so a sheet with many rows below the mapped area is never fully read.
    """

    def __init__(self, worksheet: Worksheet) -> None:
        self._iter = iter(worksheet.iter_rows())
        self._rows: list[tuple[Any, ...]] = []
        self._exhausted = False

    def _ensure(self, row: int) -> None:
        """Read rows until at least ``row`` (1-based) rows are cached or the sheet ends."""
        while not self._exhausted and len(self._rows) < row:
            try:
                cells = next(self._iter)
            except StopIteration:
                self._exhausted = True
                return
            self._rows.append(tuple(cell.value for cell in cells))

    def has_row(self, row: int) -> bool:
        """True if the sheet has a row at index ``row`` (reads lazily up to it)."""
        self._ensure(row)
        return 0 < row <= len(self._rows)

    def cell(self, row: int, column: int) -> SimpleNamespace:
        value = None
        if row > 0 and column > 0:
            self._ensure(row)
            if row <= len(self._rows):
                source_row = self._rows[row - 1]
                if column <= len(source_row):
                    value = source_row[column - 1]
        return SimpleNamespace(value=value)


def _read_range_rows(
    ws: Worksheet | _CachedWorksheet,
    rng: RangeAddress,
    blank_rows: int = 1,
) -> list[list[Any]]:
    """Read rows from a range.

    Bounded ranges are read as-is (trailing blank rows are stripped). Open-ended
    ranges read until ``blank_rows`` consecutive fully blank rows are found.
    """
    if rng.end_row is not None:
        return _read_bounded_range(ws, rng)
    else:
        return _read_open_ended_range(ws, rng, blank_rows)


def _read_bounded_range(ws: Worksheet, rng: RangeAddress) -> list[list[Any]]:
    rows = []
    for row_idx in range(rng.start_row, rng.end_row + 1):
        row_data = []
        for col_idx in range(rng.start_col, rng.end_col + 1):
            row_data.append(_read_cell_value(ws, row_idx, col_idx))
        rows.append(row_data)
    # Strip trailing empty rows
    while rows and all(v is None for v in rows[-1]):
        rows.pop()
    return rows


def _read_open_ended_range(
    ws: _CachedWorksheet,
    rng: RangeAddress,
    blank_rows: int = 1,
) -> list[list[Any]]:
    """Read until ``blank_rows`` consecutive blank rows are found.

    Shorter runs of blank rows are skipped: they separate data, they are not data
    themselves, so they never appear in the result.
    """
    tolerance = max(1, blank_rows)
    rows: list[list[Any]] = []
    row_idx = rng.start_row
    blank_streak = 0

    # Rows past the end of the sheet are blank and never add data, so stop there.
    while ws.has_row(row_idx):
        row_data = []
        for col_idx in range(rng.start_col, rng.end_col + 1):
            row_data.append(_read_cell_value(ws, row_idx, col_idx))

        if all(v is None for v in row_data):
            blank_streak += 1
            if blank_streak >= tolerance:
                break
        else:
            blank_streak = 0
            rows.append(row_data)

        row_idx += 1

    return rows


def _read_cell_value(ws: Worksheet, row: int, col: int) -> Any:
    return ws.cell(row=row, column=col).value


def _get_sheet(wb: openpyxl.Workbook, sheet_name: str | None) -> Worksheet:
    if sheet_name is None:
        return wb.worksheets[0]
    if sheet_name not in wb.sheetnames:
        raise StencilError(f"Sheet '{sheet_name}' not found in workbook")
    return wb[sheet_name]


def _coerce_scalar(value: Any, type_str: str) -> Any:
    if value is None:
        return None
    type_map = {
        "str": str,
        "int": int,
        "float": float,
        "bool": bool,
        "datetime": lambda v: (
            v if isinstance(v, datetime.datetime) else datetime.datetime.fromisoformat(str(v))
        ),
        "date": lambda v: (
            v.date()
            if isinstance(v, datetime.datetime)
            else v
            if isinstance(v, datetime.date)
            else datetime.date.fromisoformat(str(v))
        ),
    }
    coercer = type_map.get(type_str)
    if coercer:
        return coercer(value)
    if type_str in {"any", "table", "dict[str, str]"} or type_str.startswith("list["):
        return value
    raise StencilError(f"Unknown scalar type '{type_str}'")


def _coerce_value(value: Any, target_type: type) -> Any:
    if value is None:
        return None
    if target_type == str:
        return str(value)
    if target_type == int:
        return int(value)
    if target_type == float:
        return float(value)
    if target_type == bool:
        return bool(value)
    return value
