from __future__ import annotations

from collections.abc import Iterable, Iterator
import fnmatch
from pathlib import Path
from typing import Any, overload

from pydantic import BaseModel
from pydantic import ValidationError as PydanticValidationError

from .batch import BatchExtractionResult, ExtractionFailure, ExtractionSuccess
from .computed import get_computed_fields, resolve_computed
from .concurrent import extract_concurrent, iter_concurrent, should_fallback_to_sequential
from .errors import StencilError, UncalculatedFormulaWarning, ValidationError, VersionError
from .extractor import extract_fields
from .inspection import FieldProblem, Inspection, inspect_workbook, match_schema
from .models import build_all_models, get_or_create_model
from .schema import StencilSchema
from .sources import (
    SUPPORTED_EXTENSIONS,
    ExcelInput,
    WorkbookSource,
    is_in_memory,
    load_workbook,
    source_name,
    to_in_memory,
)
from .validation import check_values
from .versioning import ResolvedVersion, resolve_version

try:
    from ._version import __version__
except ImportError:  # pragma: no cover - source tree without a build
    try:
        from importlib.metadata import PackageNotFoundError, version

        __version__ = version("stencilpy")
    except PackageNotFoundError:
        __version__ = "0.0.0"

__all__ = [
    "__version__",
    "BatchExtractionResult",
    "ExtractionFailure",
    "ExtractionSuccess",
    "FieldProblem",
    "Inspection",
    "Stencil",
    "StencilError",
    "UncalculatedFormulaWarning",
    "VersionError",
    "ValidationError",
]

def _find_excel_files(directory: Path) -> list[Path]:
    return sorted(
        p for p in directory.rglob("*")
        if p.suffix.lower() in SUPPORTED_EXTENSIONS and not p.name.startswith("~$")
    )


def _matches_include(path: Path, include: str | Iterable[str] | None) -> bool:
    if include is None:
        return True

    patterns = [include] if isinstance(include, str) else list(include)
    if not patterns:
        return True

    targets = {path.name, path.as_posix()}
    for pattern in patterns:
        if any(fnmatch.fnmatch(target, pattern) for target in targets):
            return True
    return False


def _filter_batch_paths(
    paths: Iterable[str | Path],
    *,
    include: str | Iterable[str] | None,
    relative_to: Path | None = None,
) -> list[Path]:
    filtered: list[Path] = []
    for raw_path in paths:
        path = Path(raw_path)
        match_target = path
        if relative_to is not None:
            try:
                match_target = path.relative_to(relative_to)
            except ValueError:
                match_target = path
        if _matches_include(match_target, include):
            filtered.append(path)
    return filtered


class Stencil:
    """Main entry point for stencilpy. Load a schema and extract data from Excel files."""

    def __init__(self, path: str | Path) -> None:
        self._schemas: list[StencilSchema] = []
        path = Path(path)
        if path.is_dir():
            self._load_dir(path)
        else:
            self._schemas.append(StencilSchema.from_file(path))
        self._model_cache: dict[str, dict[str, type[BaseModel]]] = {}
        self._flat_cache: dict[str, type[BaseModel]] = {}

    @classmethod
    def from_dir(cls, path: str | Path) -> Stencil:
        """Load all .stencil.yaml files from a directory."""
        instance = cls.__new__(cls)
        instance._schemas = []
        instance._model_cache = {}
        instance._flat_cache = {}
        instance._load_dir(Path(path))
        return instance

    def _load_dir(self, path: Path) -> None:
        files = sorted(path.glob("*.stencil.yaml"))
        if not files:
            raise StencilError(f"No .stencil.yaml files found in {path}")
        for f in files:
            self._schemas.append(StencilSchema.from_file(f))

    @overload
    def extract(self, path: ExcelInput) -> BaseModel: ...

    @overload
    def extract(
        self,
        path: Iterable[str | Path],
        *,
        include: str | Iterable[str] | None = ...,
        max_workers: int | None = ...,
        progress: bool = ...,
        concurrent: bool = ...,
        validate: bool = ...,
        timeout: float | None = ...,
    ) -> BatchExtractionResult[BaseModel]: ...

    def extract(
        self,
        path: ExcelInput | Iterable[str | Path],
        *,
        include: str | Iterable[str] | None = None,
        max_workers: int | None = None,
        progress: bool = True,
        concurrent: bool = True,
        validate: bool = False,
        timeout: float | None = None,
    ) -> BaseModel | BatchExtractionResult[BaseModel]:
        """Extract data from one or many Excel files.

        Parameters
        ----------
        path:
            A single Excel file path, a directory of Excel files, or an
            iterable of paths for batch extraction. A single workbook can
            also be passed in memory, as ``bytes`` or a binary file object
            (for example a web upload or ``io.BytesIO``). Directory scans
            pick up ``.xlsx``, ``.xlsm``, ``.xltx`` and ``.xltm`` files;
            legacy ``.xls`` and binary ``.xlsb`` cannot be read.
        max_workers:
            Max worker processes for batch extraction (ignored for single
            files).
        progress:
            Show a tqdm progress bar during batch extraction.
        concurrent:
            Use multiprocessing for batch extraction. Falls back to
            sequential when ``False`` or when there is only one file.
        validate:
            Check every extracted value against the field's validation rules
            and raise :class:`ValidationError` when a rule is broken. Off by
            default so existing schemas keep extracting unchanged data.
        timeout:
            Per-file limit in seconds for concurrent batch extraction
            (``None`` = no limit). A file that exceeds it becomes an
            :class:`ExtractionFailure` ("timed out after Ns") and the batch
            continues. Not enforced in sequential mode.

        Returns
        -------
        A single Pydantic model when given one path, or a structured
        batch result when given many.
        """
        if is_in_memory(path):
            return self._extract_one(to_in_memory(path), validate=validate)
        if isinstance(path, (str, Path)) and not Path(path).is_dir():
            return self._extract_one(Path(path), validate=validate)
        return self._extract_many(
            self._resolve_batch_paths(path, include),
            max_workers=max_workers,
            progress=progress,
            concurrent=concurrent,
            validate=validate,
            timeout=timeout,
        )

    def _extract_one(self, path: WorkbookSource, *, validate: bool = False) -> BaseModel:
        last_version_error: VersionError | None = None
        for schema in self._schemas:
            try:
                return self._extract_with_schema(schema, path, validate=validate)
            except VersionError as exc:
                last_version_error = exc
                continue
        if last_version_error is not None:
            raise last_version_error
        raise VersionError(
            f"No schema version matched the discriminator in '{path}'"
        )

    @property
    def schemas(self) -> list[StencilSchema]:
        """The loaded schemas, in the order they are tried."""
        return list(self._schemas)

    def inspect(self, path: ExcelInput, *, version: str | None = None) -> Inspection:
        """Read one workbook and list everything that is wrong with it.

        Takes a path, bytes or a binary file object. Unlike :meth:`extract` it does
        not stop at the first problem, and it counts a field that came out empty as
        one, unless the field's validation says ``required: false``.

        ``version`` reads the workbook as that version of the first schema that has
        it, for a workbook that no longer matches any. Raises
        :class:`VersionError` when nothing matches.
        """
        source: WorkbookSource = to_in_memory(path) if is_in_memory(path) else Path(path)
        if version is None:
            schema, resolved = match_schema(self._schemas, source)
        else:
            for schema in self._schemas:
                if version in schema.versions:
                    break
            else:
                raise VersionError(f"No schema has a version '{version}'")
            resolved = ResolvedVersion(version, None, [], "choice")
        return inspect_workbook(schema, resolved, source)

    def _resolve_batch_paths(
        self,
        path: str | Path | Iterable[str | Path],
        include: str | Iterable[str] | None,
    ) -> list[Path]:
        if isinstance(path, (str, Path)):
            resolved = Path(path)
            if not resolved.is_dir():
                return [resolved]
            files = _filter_batch_paths(
                _find_excel_files(resolved), include=include, relative_to=resolved
            )
            if not files:
                raise StencilError(f"No Excel files found in {resolved}")
            return files
        items = None if is_in_memory(path) else list(path)
        if items is None or any(is_in_memory(p) for p in items):
            raise TypeError(
                "Batch extraction takes file paths. Pass an in-memory workbook "
                "on its own to extract()."
            )
        return _filter_batch_paths(items, include=include)

    def iter_extract(
        self,
        path: str | Path | Iterable[str | Path],
        *,
        include: str | Iterable[str] | None = None,
        max_workers: int | None = None,
        progress: bool = True,
        concurrent: bool = True,
        validate: bool = False,
        timeout: float | None = None,
    ) -> Iterator[ExtractionSuccess[BaseModel] | ExtractionFailure]:
        """Lazily extract one or many Excel files, yielding each as it finishes.

        Takes the same inputs as :meth:`extract` (a directory, an iterable of
        paths, or a single file, which yields exactly one item). Each item is
        an :class:`ExtractionSuccess` or :class:`ExtractionFailure` carrying
        its ``path``; per-file errors never raise.

        Order: sequential mode yields in input order; concurrent mode yields
        in *completion* order, so use ``item.path`` to identify files. Use
        :meth:`extract` when you need input order.

        The worker pool lives as long as the generator: closing it early
        (``gen.close()`` or leaving a ``with contextlib.closing`` / ``break``
        and dropping it) shuts the pool down and cancels queued work.

        ``timeout`` is a per-file limit in seconds (``None`` = no limit),
        enforced in concurrent mode only: a file that exceeds it yields an
        :class:`ExtractionFailure` ("timed out after Ns") and the pool is
        recycled (see ``concurrent.iter_concurrent``). Sequential mode
        cannot interrupt a running extraction, so ``timeout`` is ignored
        there.

        Raises :class:`StencilError` immediately (not on first ``next``)
        when a directory holds no Excel files.
        """
        paths = self._resolve_batch_paths(path, include)
        return self._iter_many(
            paths,
            max_workers=max_workers,
            progress=progress,
            concurrent=concurrent,
            validate=validate,
            timeout=timeout,
        )

    def _outcome_from_raw(
        self, r: Any
    ) -> ExtractionSuccess[BaseModel] | ExtractionFailure:
        """Turn a worker result into an outcome, validating in the parent."""
        if r.error is not None:
            return ExtractionFailure(r.path, r.error)
        model_cls = get_or_create_model(
            self._schema_by_name(r.schema_name),
            r.version_key,
            cache=self._flat_cache,
        )
        try:
            return ExtractionSuccess(r.path, model_cls.model_validate(r.data))
        except PydanticValidationError as e:
            return ExtractionFailure(r.path, ValidationError(str(e)))

    def _iter_sequential(
        self,
        indexed: Iterable[tuple[int, Path]],
        *,
        total: int,
        progress: bool,
        validate: bool,
    ) -> Iterator[tuple[int, ExtractionSuccess[BaseModel] | ExtractionFailure]]:
        try:
            from tqdm import tqdm as _tqdm
        except ImportError:
            _tqdm = None  # type: ignore[assignment]

        bar = _tqdm(total=total, desc="Extracting", unit="file") if (
            progress and _tqdm is not None
        ) else None
        try:
            for idx, p in indexed:
                try:
                    outcome: ExtractionSuccess[BaseModel] | ExtractionFailure = (
                        ExtractionSuccess(p, self._extract_one(p, validate=validate))
                    )
                except Exception as e:
                    err = e if isinstance(e, StencilError) else StencilError(str(e))
                    if err is not e:
                        err.__cause__ = e
                    outcome = ExtractionFailure(p, err)
                if bar is not None:
                    bar.update(1)
                yield idx, outcome
        finally:
            if bar is not None:
                bar.close()

    def _concurrent_schema_paths(self, n_files: int, concurrent: bool) -> list[Path] | None:
        if not concurrent or n_files <= 1:
            return None
        return [s.source_path for s in self._schemas if s.source_path is not None] or None

    def _iter_many(
        self,
        path_list: list[Path],
        *,
        max_workers: int | None,
        progress: bool,
        concurrent: bool,
        validate: bool,
        timeout: float | None,
    ) -> Iterator[ExtractionSuccess[BaseModel] | ExtractionFailure]:
        schema_paths = self._concurrent_schema_paths(len(path_list), concurrent)
        seen: set[int] = set()
        if schema_paths:
            try:
                for idx, raw in iter_concurrent(
                    schema_paths,
                    path_list,
                    max_workers=max_workers,
                    progress=progress,
                    validate=validate,
                    timeout=timeout,
                ):
                    seen.add(idx)
                    yield self._outcome_from_raw(raw)
                return
            except Exception as exc:
                if not should_fallback_to_sequential(exc):
                    raise
        # Sequential (or pool could not start): only files not yet yielded.
        remaining = [(i, p) for i, p in enumerate(path_list) if i not in seen]
        for _, outcome in self._iter_sequential(
            remaining, total=len(remaining), progress=progress, validate=validate
        ):
            yield outcome

    def _extract_many(
        self,
        paths: Iterable[str | Path],
        *,
        max_workers: int | None = None,
        progress: bool = True,
        concurrent: bool = True,
        validate: bool = False,
        timeout: float | None = None,
    ) -> BatchExtractionResult[BaseModel]:
        path_list = [Path(p) for p in paths]
        outcomes: list[ExtractionSuccess[BaseModel] | ExtractionFailure] | None = None

        schema_paths = self._concurrent_schema_paths(len(path_list), concurrent)
        if schema_paths:
            try:
                raw_results = extract_concurrent(
                    schema_paths,
                    path_list,
                    max_workers=max_workers,
                    progress=progress,
                    validate=validate,
                    timeout=timeout,
                )
            except Exception as exc:
                if not should_fallback_to_sequential(exc):
                    raise
            else:
                outcomes = [self._outcome_from_raw(r) for r in raw_results]

        if outcomes is None:
            outcomes = [
                o
                for _, o in self._iter_sequential(
                    enumerate(path_list),
                    total=len(path_list),
                    progress=progress and bool(path_list),
                    validate=validate,
                )
            ]

        return BatchExtractionResult(
            results=outcomes,
            successes=[o for o in outcomes if isinstance(o, ExtractionSuccess)],
            failures=[o for o in outcomes if isinstance(o, ExtractionFailure)],
        )

    @property
    def models(self) -> dict[str, type[BaseModel]]:
        """Return dict of version -> model class for all schemas."""
        result: dict[str, type[BaseModel]] = {}
        for schema in self._schemas:
            models = self._get_models(schema)
            result.update(models)
        return result

    def _schema_by_name(self, name: str) -> StencilSchema:
        for s in self._schemas:
            if s.name == name:
                return s
        raise StencilError(f"Schema '{name}' not found")

    def _get_models(self, schema: StencilSchema) -> dict[str, type[BaseModel]]:
        if schema.name not in self._model_cache:
            self._model_cache[schema.name] = build_all_models(schema, cache=self._flat_cache)
        return self._model_cache[schema.name]

    def _extract_with_schema(
        self,
        schema: StencilSchema,
        excel_path: WorkbookSource,
        version_key: str | None = None,
        *,
        validate: bool = False,
    ) -> BaseModel:
        wb = load_workbook(
            excel_path,
            read_only=not (schema.uses_header_footer_refs or schema.uses_grid_lists),
        )
        try:
            resolved_version = version_key or resolve_version(schema, excel_path, wb=wb).version_key

            version_def = schema.versions[resolved_version]
            model_cls = get_or_create_model(schema, resolved_version, cache=self._flat_cache)

            # Extract non-computed fields
            raw_values = extract_fields(excel_path, version_def.fields, wb=wb)

            # Evaluate computed fields
            computed_fields = get_computed_fields(version_def.fields)
            if computed_fields:
                computed_values = resolve_computed(computed_fields, raw_values)
                raw_values.update(computed_values)

            if validate:
                check_values(version_def.fields, raw_values, source=source_name(excel_path))

            # Build and validate model
            try:
                return model_cls.model_validate(raw_values)
            except PydanticValidationError as e:
                raise ValidationError(str(e)) from e
            except (TypeError, ValueError) as e:
                raise ValidationError(str(e)) from e
        finally:
            wb.close()
