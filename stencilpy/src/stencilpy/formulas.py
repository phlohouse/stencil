"""Detect mapped formula cells that have no cached value.

Workbooks are read with ``data_only=True``, so a formula cell yields its cached
result. Files written by openpyxl, pandas and similar tools never had their formulas
calculated, so those cells read as ``None``. The check here only runs when a mapped
cell came back empty, and it reads the raw worksheet XML (one zip handle per
workbook, parsed only as far as the last row of interest).
"""

from __future__ import annotations

import re
import warnings
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from typing import Iterable

from .addressing import _index_to_col
from .errors import UncalculatedFormulaWarning
from .sources import InMemoryWorkbook, source_name

_MAX_LISTED = 5


_NS_MAIN = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
_NS_REL = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
_NS_PKG_REL = "{http://schemas.openxmlformats.org/package/2006/relationships}"
_REF_RE = re.compile(r"([A-Z]+)(\d+)$")


def _col_index(letters: str) -> int:
    n = 0
    for ch in letters:
        n = n * 26 + ord(ch) - 64
    return n


class FormulaChecker:
    """Reports mapped cells that hold a formula but no cached value.

    Reads the worksheet XML straight from the .xlsx zip (no second openpyxl
    workbook), lazily, and only as far as the last row that needs checking.
    """

    def __init__(self, path: str | Path | InMemoryWorkbook) -> None:
        self._path = path
        self._zip: zipfile.ZipFile | None = None
        self._failed = False
        self._sheet_parts: dict[str | None, str] | None = None

    def _open(self) -> zipfile.ZipFile | None:
        if self._zip is None and not self._failed:
            try:
                src = self._path
                self._zip = zipfile.ZipFile(
                    src.open() if isinstance(src, InMemoryWorkbook) else str(src)
                )
            except Exception:
                self._failed = True
        return self._zip

    def _part_for(self, zf: zipfile.ZipFile, sheet: str | None) -> str | None:
        if self._sheet_parts is None:
            wb_xml = ET.fromstring(zf.read("xl/workbook.xml"))
            rels = {
                r.get("Id"): r.get("Target")
                for r in ET.fromstring(zf.read("xl/_rels/workbook.xml.rels")).iter(
                    _NS_PKG_REL + "Relationship"
                )
            }
            parts: dict[str | None, str] = {}
            for node in wb_xml.iter(_NS_MAIN + "sheet"):
                target = rels.get(node.get(_NS_REL + "id"))
                if not target:
                    continue
                part = target.lstrip("/") if target.startswith("/") else "xl/" + target
                parts[node.get("name")] = part
                parts.setdefault(None, part)
            self._sheet_parts = parts
        return self._sheet_parts.get(sheet)

    def formula_cells(self, sheet: str | None, cells: Iterable[tuple[int, int]]) -> list[str]:
        """Return A1 refs, in sheet order, of the (row, col) ``cells`` holding an uncalculated formula."""
        wanted = set(cells)
        if not wanted:
            return []
        zf = self._open()
        if zf is None:
            return []
        try:
            part = self._part_for(zf, sheet)
            if part is None:
                return []
            last_row = max(r for r, _ in wanted)
            found: list[tuple[int, int]] = []
            with zf.open(part) as fh:
                for _, el in ET.iterparse(fh):
                    if el.tag != _NS_MAIN + "c":
                        continue
                    m = _REF_RE.match(el.get("r", ""))
                    if m:
                        pos = (int(m.group(2)), _col_index(m.group(1)))
                        if pos in wanted and el.find(_NS_MAIN + "f") is not None:
                            v = el.find(_NS_MAIN + "v")
                            if v is None or not (v.text or "").strip():
                                found.append(pos)
                        if pos[0] > last_row:
                            break
                    el.clear()
        except Exception:
            return []
        return [f"{_index_to_col(c)}{r}" for r, c in sorted(found)]

    def warn(
        self,
        path: str | Path | InMemoryWorkbook,
        field: str,
        sheet: str | None,
        cells: Iterable[tuple[int, int]],
    ) -> None:
        refs = self.formula_cells(sheet, cells)
        if not refs:
            return
        prefix = f"{sheet}!" if sheet else ""
        shown = ", ".join(prefix + r for r in refs[:_MAX_LISTED])
        if len(refs) > _MAX_LISTED:
            shown += f" and {len(refs) - _MAX_LISTED} more"
        warnings.warn(
            f"Field '{field}' in '{source_name(path)}' maps formula cells with no cached "
            f"value ({shown}); they read as empty. Open and save the file in Excel or "
            "LibreOffice to calculate formulas.",
            UncalculatedFormulaWarning,
            stacklevel=3,
        )

    def close(self) -> None:
        if self._zip is not None:
            self._zip.close()
            self._zip = None
