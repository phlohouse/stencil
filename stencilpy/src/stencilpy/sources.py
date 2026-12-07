"""Where a workbook comes from: a file on disk or bytes already in memory."""

from __future__ import annotations

import io
from dataclasses import dataclass
from pathlib import Path
from typing import IO, Any, Union

import openpyxl

from .errors import StencilError

#: File types openpyxl can read. Legacy ``.xls`` and binary ``.xlsb`` cannot be.
SUPPORTED_EXTENSIONS = frozenset({".xlsx", ".xlsm", ".xltx", ".xltm"})
UNSUPPORTED_EXTENSIONS = frozenset({".xls", ".xlsb"})


@dataclass(frozen=True)
class InMemoryWorkbook:
    """Workbook bytes held in memory, such as a web upload."""

    data: bytes
    name: str = "<in-memory workbook>"

    def open(self) -> io.BytesIO:
        return io.BytesIO(self.data)

    def __str__(self) -> str:
        return self.name


WorkbookSource = Union[Path, InMemoryWorkbook]
#: What callers may pass for a single workbook.
ExcelInput = Union[str, Path, bytes, bytearray, memoryview, IO[bytes]]


def is_in_memory(value: Any) -> bool:
    """True for raw bytes or a readable binary file object."""
    return isinstance(value, (bytes, bytearray, memoryview)) or (
        hasattr(value, "read") and not isinstance(value, (str, Path))
    )


def to_in_memory(value: Any) -> InMemoryWorkbook:
    """Read bytes or a binary file object into an :class:`InMemoryWorkbook`."""
    if isinstance(value, (bytes, bytearray, memoryview)):
        return InMemoryWorkbook(bytes(value))
    data = value.read()
    if isinstance(data, str):
        raise TypeError("Workbook file objects must be opened in binary mode ('rb')")
    raw_name = getattr(value, "name", None)
    name = Path(raw_name).name if isinstance(raw_name, (str, Path)) and raw_name else None
    return InMemoryWorkbook(bytes(data), name or InMemoryWorkbook.name)


def source_name(source: WorkbookSource | str) -> str:
    """Short label for messages: the file name, or the in-memory label."""
    if isinstance(source, InMemoryWorkbook):
        return source.name
    return Path(source).name


def check_supported(path: Path) -> None:
    """Raise a clear error for file types openpyxl cannot read."""
    suffix = path.suffix.lower()
    if suffix in UNSUPPORTED_EXTENSIONS:
        raise StencilError(
            f"'{path.name}': {suffix} files are not supported. "
            "Save the workbook as .xlsx in Excel or LibreOffice and try again."
        )


def load_workbook(
    source: WorkbookSource | str, *, read_only: bool
) -> openpyxl.Workbook:
    """Open a workbook from disk or memory with cached formula values."""
    if isinstance(source, InMemoryWorkbook):
        return openpyxl.load_workbook(source.open(), read_only=read_only, data_only=True)
    check_supported(Path(source))
    return openpyxl.load_workbook(str(source), read_only=read_only, data_only=True)
