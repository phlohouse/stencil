from __future__ import annotations

import datetime
import re
from collections.abc import Callable
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import openpyxl
from openpyxl.worksheet.worksheet import Worksheet

from .addressing import RangeAddress, parse_cell, parse_range, _col_to_index, _index_to_col
from .errors import CellsError, StencilError
from .formulas import FormulaChecker
from .scalar_refs import is_header_footer_ref, read_scalar_ref
from .schema import FieldDef, ELEMENT_TYPE_MAP
from .sources import WorkbookSource, load_workbook


def extract_fields(
    excel_path: str | WorkbookSource,
    fields: dict[str, FieldDef],
    *,
    wb: openpyxl.Workbook | None = None,
    errors: dict[str, StencilError] | None = None,
    uncalculated: dict[str, list[str]] | None = None,
    cells: dict[str, list[str]] | None = None,
) -> dict[str, Any]:
    """Extract all non-computed fields from an Excel file.

    With ``errors``, a field that cannot be read is recorded there and left out,
    rather than ending the extraction. With ``uncalculated``, the cells of formulas
    that were never calculated are recorded there instead of warned about. ``cells``
    takes the cell of each value of a list.
    """
    owned = wb is None
    if owned:
        read_only = not any(
            field.uses_header_footer_ref or field.is_grid_list for field in fields.values()
        )
        wb = load_workbook(excel_path, read_only=read_only)
    try:
        # Read-only worksheets replay their XML stream for each ``cell()`` call.
        # Materialize each sheet once, then serve every overlapping range from memory.
        worksheet_cache: dict[str | None, _CachedWorksheet] = {}

        checker = FormulaChecker(excel_path)
        result: dict[str, Any] = {}
        try:
            for name, field_def in fields.items():
                if field_def.is_computed:
                    continue
                for cached in worksheet_cache.values():
                    cached.misses.clear()
                try:
                    result[name] = _extract_field(wb, field_def, worksheet_cache, cells)
                except StencilError as error:
                    if errors is None:
                        raise
                    errors[name] = error
                    continue
                # Empty mapped cells may be formulas that were never calculated.
                for sheet, cached in worksheet_cache.items():
                    if not cached.misses:
                        continue
                    if uncalculated is None:
                        checker.warn(excel_path, name, sheet, cached.misses)
                    elif formulas := checker.formula_cells(sheet, cached.misses):
                        prefix = f"{sheet}!" if sheet else ""
                        uncalculated.setdefault(name, []).extend(prefix + ref for ref in formulas)
        finally:
            checker.close()
        return result
    finally:
        if owned:
            wb.close()


def read_cell(excel_path: str | Path, cell_ref: str) -> Any:
    """Read a single scalar value from an Excel file."""
    wb = load_workbook(excel_path, read_only=not is_header_footer_ref(cell_ref))
    try:
        return read_scalar_ref(wb, cell_ref)
    finally:
        wb.close()


def _extract_field(
    wb: openpyxl.Workbook,
    field_def: FieldDef,
    worksheet_cache: dict[str | None, "_CachedWorksheet"],
    cells: dict[str, list[str]] | None = None,
) -> Any:
    if field_def.cell:
        return _extract_cell(wb, field_def, worksheet_cache)
    elif field_def.range:
        return _extract_range(wb, field_def, worksheet_cache, cells)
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
    return _coerce_scalar(value, field_def.resolved_type_str, field_def.name)


def _extract_range(
    wb: openpyxl.Workbook,
    field_def: FieldDef,
    worksheet_cache: dict[str | None, "_CachedWorksheet"],
    cells: dict[str, list[str]] | None = None,
) -> Any:
    rng = parse_range(field_def.range)
    ws = _cached_worksheet(wb, worksheet_cache, rng.sheet)

    if field_def.is_table:
        return _extract_table(ws, rng, field_def)
    elif field_def.is_dict:
        return _extract_dict(ws, rng, field_def)
    return _extract_list(ws, rng, field_def, cells)


def _ref(field_def: FieldDef, col: int, row: int) -> str:
    """The address of one cell of a field's range, on the sheet that the range names."""
    sheet, bang, _ = (field_def.range or "").rpartition("!")
    return f"{sheet}{bang}{_index_to_col(col)}{row}"


def _extract_list(
    ws: Worksheet,
    rng: RangeAddress,
    field_def: FieldDef,
    cells: dict[str, list[str]] | None = None,
) -> list[Any]:
    if field_def.is_grid_list and rng.end_row is None:
        raise StencilError(f"Grid field '{field_def.name}' must have a bounded range")
    rows = _read_range_rows(ws, rng, field_def.resolved_blank_rows)
    element_type_str = field_def.resolved_type_str
    elem_type = ELEMENT_TYPE_MAP.get(element_type_str, str)

    found = [
        (_ref(field_def, rng.start_col + index, number), value)
        for number, row in rows
        for index, value in enumerate(row if field_def.is_grid_list else row[:1])
        if not field_def.is_grid_list or value not in (None, "")
    ]
    result = []
    wrong: dict[str, str] = {}
    for ref, value in found:
        try:
            result.append(_coerce_value(value, elem_type))
        except StencilError as error:
            wrong[ref] = str(error)
    if wrong:
        raise CellsError(field_def.name, wrong)
    if cells is not None:
        cells[field_def.name] = [ref for ref, _ in found]
    return result


def _extract_dict(ws: Worksheet, rng: RangeAddress, field_def: FieldDef) -> dict[str, str]:
    rows = _read_range_rows(ws, rng, field_def.resolved_blank_rows)
    result = {}
    for _, row in rows:
        if len(row) >= 2:
            key = str(row[0]) if row[0] is not None else ""
            val = str(row[1]) if row[1] is not None else ""
            result[key] = val
    return result


def _extract_table(ws: Worksheet, rng: RangeAddress, field_def: FieldDef) -> list[dict[str, Any]]:
    numbered = _read_range_rows(ws, rng, field_def.resolved_blank_rows)
    if not numbered:
        return []
    numbers, rows = [number for number, _ in numbered], [row for _, row in numbered]

    if field_def.table_orientation == "vertical":
        headers, records = _extract_vertical_table(rows, rng, field_def.columns)
        for key in field_def.left_out:
            row = int(key) - rng.start_row if key.isdigit() else -1
            if 0 <= row < len(headers):
                for record in records:
                    record.pop(headers[row], None)
        return _typed_records(
            records,
            field_def,
            lambda record, name: (rng.start_col + 1 + record, numbers[headers.index(name)]),
        )

    left_out = {_col_to_index(key) - rng.start_col for key in field_def.left_out if key.isalpha()}
    if field_def.columns:
        headers = _build_column_headers(field_def.columns, rng)
        data_rows = rows
        # A range may start at its header row; that row names the columns and is not
        # a record.
        headed = field_def.header
        if headed is None:
            headed = _looks_like_header_row(data_rows[0], headers)
        if headed:
            data_rows, numbers = data_rows[1:], numbers[1:]
    else:
        headers = [str(v) if v is not None else f"col_{i}" for i, v in enumerate(rows[0])]
        data_rows, numbers = rows[1:], numbers[1:]

    result = []
    for row in data_rows:
        record = {}
        for i, header in enumerate(headers):
            if i in left_out:
                continue
            record[header] = row[i] if i < len(row) else None
        result.append(record)
    return _typed_records(
        result,
        field_def,
        lambda record, name: (rng.start_col + headers.index(name), numbers[record]),
    )


def _typed_records(
    records: list[dict[str, Any]],
    field_def: FieldDef,
    place: Callable[[int, str], tuple[int, int]],
) -> list[dict[str, Any]]:
    """Convert the columns that declare a type, naming every cell that does not fit.

    ``place`` gives the column and row of one value, from its record and its name.
    """
    if not field_def.column_types:
        return records
    wrong: dict[str, str] = {}
    for number, record in enumerate(records):
        for name, type_str in field_def.column_types.items():
            value = record.get(name)
            if value is None or (isinstance(value, str) and not value.strip()):
                if name in record:
                    record[name] = None
                continue
            try:
                record[name] = _coerce_typed(value, type_str, None)
            except StencilError as error:
                wrong[_ref(field_def, *place(number, name))] = f"{name}: {error}"
    if wrong:
        raise CellsError(field_def.name, wrong)
    return records


def _extract_vertical_table(
    rows: list[list[Any]],
    rng: RangeAddress,
    columns: dict[str, str] | None = None,
) -> tuple[list[str], list[dict[str, Any]]]:
    """Return the names of the rows, and a record for each column beside them."""
    max_cols = max((len(row) for row in rows), default=0)
    if max_cols <= 1:
        return [], []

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

    return headers, records


def _looks_like_header_row(row: list[Any], headers: list[str]) -> bool:
    """True when a row repeats the mapped column names, so it is the header row.

    Half of them is enough: the schema may give some columns a name of its own.
    """
    compared = 0
    matched = 0
    for value, header in zip(row, headers):
        if value is None or not str(value).strip():
            continue
        compared += 1
        if _normalize_name(str(value)) == _normalize_name(header):
            matched += 1
    return matched >= 2 and matched * 2 >= compared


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
        # (row, col) of cells read as None since the last clear; the formula check
        # inspects these only when there are any.
        self.misses: set[tuple[int, int]] = set()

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
            if value is None:
                self.misses.add((row, column))
        return SimpleNamespace(value=value)


def _read_range_rows(
    ws: Worksheet | _CachedWorksheet,
    rng: RangeAddress,
    blank_rows: int = 1,
) -> list[tuple[int, list[Any]]]:
    """Read rows from a range, each with its number on the sheet.

    Bounded ranges are read as-is (trailing blank rows are stripped). Open-ended
    ranges read until ``blank_rows`` consecutive fully blank rows are found.
    """
    if rng.end_row is not None:
        return _read_bounded_range(ws, rng)
    else:
        return _read_open_ended_range(ws, rng, blank_rows)


def _read_bounded_range(ws: Worksheet, rng: RangeAddress) -> list[tuple[int, list[Any]]]:
    rows = []
    for row_idx in range(rng.start_row, rng.end_row + 1):
        row_data = []
        for col_idx in range(rng.start_col, rng.end_col + 1):
            row_data.append(_read_cell_value(ws, row_idx, col_idx))
        rows.append((row_idx, row_data))
    # Strip trailing empty rows
    while rows and all(v is None for v in rows[-1][1]):
        rows.pop()
    return rows


def _read_open_ended_range(
    ws: _CachedWorksheet,
    rng: RangeAddress,
    blank_rows: int = 1,
) -> list[tuple[int, list[Any]]]:
    """Read until ``blank_rows`` consecutive blank rows are found.

    Shorter runs of blank rows are skipped: they separate data, they are not data
    themselves, so they never appear in the result.
    """
    tolerance = max(1, blank_rows)
    rows: list[tuple[int, list[Any]]] = []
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
            rows.append((row_idx, row_data))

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


def _coerce_scalar(value: Any, type_str: str, field_name: str | None = None) -> Any:
    if value is None:
        return None
    if type_str in _SCALAR_COERCERS:
        return _coerce_typed(value, type_str, field_name)
    if type_str in {"any", "table", "dict[str, str]"} or type_str.startswith("list["):
        return value
    raise StencilError(f"Unknown scalar type '{type_str}'")


def _coerce_value(value: Any, target_type: type, field_name: str | None = None) -> Any:
    if value is None:
        return None
    for name, typ in (("str", str), ("int", int), ("float", float), ("bool", bool)):
        if target_type == typ:
            return _coerce_typed(value, name, field_name)
    if target_type == datetime.datetime:
        return _coerce_typed(value, "datetime", field_name)
    if target_type == datetime.date:
        return _coerce_typed(value, "date", field_name)
    return value


def _coerce_typed(value: Any, type_str: str, field_name: str | None) -> Any:
    try:
        return _SCALAR_COERCERS[type_str](value)
    except StencilError as e:
        if field_name:
            raise StencilError(f"Field '{field_name}': {e}") from None
        raise


_TRUE_STRINGS = {"true", "yes", "y", "t", "1", "on"}
_FALSE_STRINGS = {"false", "no", "n", "f", "0", "off"}


def _to_bool(value: Any) -> bool | None:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        if value == 1:
            return True
        if value == 0:
            return False
        raise StencilError(f"{value!r} is not a valid boolean (use 0 or 1)")
    if isinstance(value, str):
        text = value.strip().lower()
        if text == "":
            return None
        if text in _TRUE_STRINGS:
            return True
        if text in _FALSE_STRINGS:
            return False
    raise StencilError(f"{value!r} is not a valid boolean")


def _to_int(value: Any) -> int:
    if isinstance(value, bool):
        raise StencilError(f"{value!r} is not a number")
    if isinstance(value, int):
        return value
    if isinstance(value, str):
        try:
            number = float(value.strip())
            if value.strip().lstrip("+-").isdigit():
                return int(value.strip())
        except ValueError:
            raise StencilError(f"{value!r} is not a number") from None
    elif isinstance(value, float):
        number = value
    else:
        raise StencilError(f"{value!r} is not a number")
    if number != number or number in (float("inf"), float("-inf")):
        raise StencilError(f"{value!r} is not a whole number")
    if number != int(number):
        raise StencilError(f"{value!r} is not a whole number")
    return int(number)


def _to_float(value: Any) -> float:
    if isinstance(value, bool):
        raise StencilError(f"{value!r} is not a number")
    try:
        return float(value)
    except (ValueError, TypeError):
        raise StencilError(f"{value!r} is not a number") from None


def _excel_serial(value: Any) -> Any:
    from openpyxl.utils.datetime import from_excel

    try:
        return from_excel(value)
    except (ValueError, TypeError, OverflowError):
        raise StencilError(f"{value!r} is not a valid Excel date serial") from None


def _to_datetime(value: Any) -> datetime.datetime:
    if isinstance(value, datetime.datetime):
        return value
    if isinstance(value, datetime.date):
        return datetime.datetime(value.year, value.month, value.day)
    if isinstance(value, datetime.time):
        raise StencilError(f"{value!r} is a time without a date, expected a datetime")
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        result = _excel_serial(value)
        if not isinstance(result, datetime.datetime):
            raise StencilError(f"{value!r} is a time without a date, expected a datetime")
        return result
    try:
        return datetime.datetime.fromisoformat(str(value).strip())
    except ValueError:
        raise StencilError(f"{value!r} is not a valid datetime") from None


def _to_date(value: Any) -> datetime.date:
    if isinstance(value, datetime.datetime):
        return value.date()
    if isinstance(value, datetime.date):
        return value
    if isinstance(value, datetime.time):
        raise StencilError(f"{value!r} is a time without a date, expected a date")
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        result = _excel_serial(value)
        if not isinstance(result, datetime.datetime):
            raise StencilError(f"{value!r} is a time without a date, expected a date")
        return result.date()
    try:
        return datetime.date.fromisoformat(str(value).strip())
    except ValueError:
        raise StencilError(f"{value!r} is not a valid date") from None


_SCALAR_COERCERS = {
    "str": str,
    "int": _to_int,
    "float": _to_float,
    "bool": _to_bool,
    "datetime": _to_datetime,
    "date": _to_date,
}