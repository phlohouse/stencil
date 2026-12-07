from __future__ import annotations

import multiprocessing
import sys
import time
from collections import deque
from collections.abc import Iterable, Iterator
from concurrent.futures import FIRST_COMPLETED, Future, ProcessPoolExecutor, wait
from pathlib import Path
from typing import Any

from pydantic import BaseModel

from .errors import StencilError

try:
    from tqdm import tqdm
except ImportError:  # pragma: no cover
    tqdm = None  # type: ignore[assignment]


from .errors import ValidationError, VersionError

_ERROR_CLASSES: dict[str, type[StencilError]] = {
    "StencilError": StencilError,
    "VersionError": VersionError,
    "ValidationError": ValidationError,
}

_BOOTSTRAP_ERROR_SNIPPETS = (
    "current process has finished its bootstrapping phase",
    "you are not using fork to start your child processes",
    "forgotten to use the proper idiom in the main module",
    "safe importing of main module",
)


class _ExtractionResult:
    """Serialisable result from a worker process."""

    __slots__ = ("path", "data", "schema_name", "version_key", "error")

    def __init__(
        self,
        path: Path,
        data: dict[str, Any] | None = None,
        schema_name: str | None = None,
        version_key: str | None = None,
        error: StencilError | None = None,
    ) -> None:
        self.path = path
        self.data = data
        self.schema_name = schema_name
        self.version_key = version_key
        self.error = error

    def __getstate__(self) -> dict[str, Any]:
        state: dict[str, Any] = {s: getattr(self, s) for s in self.__slots__}
        if state["error"] is not None:
            state["_error_cls"] = type(state["error"]).__name__
            state["_error_msg"] = str(state["error"])
            state["error"] = None
        return state

    def __setstate__(self, state: dict[str, Any]) -> None:
        cls_name = state.pop("_error_cls", None)
        msg = state.pop("_error_msg", None)
        for s in self.__slots__:
            object.__setattr__(self, s, state[s])
        if cls_name is not None:
            err_cls = _ERROR_CLASSES.get(cls_name, StencilError)
            object.__setattr__(self, "error", err_cls(msg))


def should_fallback_to_sequential(exc: BaseException) -> bool:
    """Return True when process-pool startup failed before work could begin."""
    if isinstance(exc, ConnectionResetError):
        return True
    if not isinstance(exc, RuntimeError):
        return False

    message = str(exc).lower()
    return any(snippet in message for snippet in _BOOTSTRAP_ERROR_SNIPPETS)


def _mp_context() -> multiprocessing.context.BaseContext:
    """Start worker processes without ``fork``.

    Forking a process that has started threads (tqdm, a web server, a test
    runner) can deadlock the child, and Python 3.14 stops using it by default.
    Linux uses ``forkserver``, which is quick to start and matches 3.14;
    macOS and Windows already default to ``spawn``.
    """
    if sys.platform.startswith("linux"):
        return multiprocessing.get_context("forkserver")
    return multiprocessing.get_context("spawn")


# Per-process cache of parsed Stencil objects, keyed by schema paths.
_STENCIL_CACHE: dict[tuple[Path, ...], list[Any]] = {}


def _get_stencils(schema_paths: list[Path]) -> list[Any]:
    key = tuple(Path(p) for p in schema_paths)
    stencils = _STENCIL_CACHE.get(key)
    if stencils is None:
        from . import Stencil

        stencils = [Stencil(sp) for sp in key]
        _STENCIL_CACHE[key] = stencils
    return stencils


def _init_worker(schema_paths: list[Path]) -> None:
    """ProcessPoolExecutor initializer: parse schemas once per worker."""
    _get_stencils(schema_paths)


def _version_key_of(stencil: Any, schema: Any, model: BaseModel) -> str:
    """Recover the resolved version key from the model class cache."""
    prefix = f"{schema.name}:"
    for cache_key, cls in stencil._flat_cache.items():
        if cls is type(model) and cache_key.startswith(prefix):
            return cache_key[len(prefix):]
    raise StencilError(f"Could not determine version for schema '{schema.name}'")


def _extract_single(
    schema_paths: list[Path],
    excel_path: Path,
    validate: bool = False,
) -> _ExtractionResult:
    """Worker function for process-based extraction.

    Stencil objects are built once per process. The workbook is opened once
    per schema attempt: ``_extract_with_schema`` resolves the version and
    extracts using the same workbook.
    """
    for stencil in _get_stencils(schema_paths):
        for schema in stencil._schemas:
            try:
                model = stencil._extract_with_schema(
                    schema, excel_path, validate=validate
                )
                return _ExtractionResult(
                    path=excel_path,
                    data=model.model_dump(),
                    schema_name=schema.name,
                    version_key=_version_key_of(stencil, schema, model),
                )
            except VersionError:
                continue
            except StencilError as e:
                return _ExtractionResult(path=excel_path, error=e)

    return _ExtractionResult(
        path=excel_path,
        error=VersionError(
            f"No schema version matched the discriminator in '{excel_path}'"
        ),
    )


def _format_seconds(timeout: float) -> str:
    return f"{timeout:g}s"


def _discard_pool(executor: ProcessPoolExecutor) -> None:
    """Shut a pool down without waiting and kill its worker processes.

    Used on early close and when recycling after a timeout, so a hung worker
    can never block interpreter exit or the caller.
    """
    procs = list((getattr(executor, "_processes", None) or {}).values())
    executor.shutdown(wait=False, cancel_futures=True)
    for proc in procs:
        try:
            proc.terminate()
        except Exception:  # pragma: no cover - already gone
            pass


def iter_concurrent(
    schema_paths: list[Path],
    excel_paths: Iterable[Path],
    *,
    max_workers: int | None = None,
    progress: bool = True,
    validate: bool = False,
    timeout: float | None = None,
) -> Iterator[tuple[int, _ExtractionResult]]:
    """Extract Excel files in worker processes, yielding results as they finish.

    Yields ``(index, result)`` pairs in completion order, where ``index`` is
    the position of the file in ``excel_paths``. At most ``4 * max_workers``
    files are in flight at once (``max_workers`` when ``timeout`` is set, so a
    file's clock starts when it actually starts running).

    The pool's lifetime is tied to the generator: exhausting or closing it
    (``.close()``, garbage collection, ``break`` out of a ``for``) shuts the
    pool down and cancels queued work.

    Timeouts: a file still running ``timeout`` seconds after it was started
    yields a failure result ("timed out after Ns"). A worker stuck in a file
    cannot be interrupted, so the whole pool is recycled: its processes are
    terminated, a fresh pool is started, and the other in-flight files are
    resubmitted (their clock restarts). This keeps the batch moving at the
    cost of redoing at most ``max_workers - 1`` partially processed files per
    timeout.
    """
    paths = list(excel_paths)
    if not paths:
        return

    schema_paths = [Path(p) for p in schema_paths]
    if timeout is not None and timeout <= 0:
        raise ValueError("timeout must be a positive number of seconds")

    if max_workers is None:
        import os

        max_workers = min(os.cpu_count() or 1, len(paths))
    max_workers = max(1, max_workers)
    limit = max_workers if timeout is not None else max_workers * 4

    def new_pool() -> ProcessPoolExecutor:
        return ProcessPoolExecutor(
            max_workers=max_workers,
            mp_context=_mp_context(),
            initializer=_init_worker,
            initargs=(schema_paths,),
        )

    bar = None
    if progress and tqdm is not None:
        bar = tqdm(total=len(paths), desc="Extracting", unit="file")

    executor = new_pool()
    pending: dict[Future, tuple[int, float]] = {}
    retry: deque[int] = deque()
    todo = iter(range(len(paths)))
    try:
        while True:
            while len(pending) < limit:
                idx = retry.popleft() if retry else next(todo, None)
                if idx is None:
                    break
                fut = executor.submit(_extract_single, schema_paths, paths[idx], validate)
                pending[fut] = (idx, time.monotonic())
            if not pending:
                break

            wait_for = None
            if timeout is not None:
                earliest = min(started for _, started in pending.values())
                wait_for = max(0.0, earliest + timeout - time.monotonic())
            done, _ = wait(pending, timeout=wait_for, return_when=FIRST_COMPLETED)

            for fut in done:
                idx, _ = pending.pop(fut)
                try:
                    result = fut.result()
                except Exception as exc:
                    result = _ExtractionResult(path=paths[idx], error=StencilError(str(exc)))
                if bar is not None:
                    bar.update(1)
                yield idx, result

            if timeout is None:
                continue
            now = time.monotonic()
            expired = [f for f, (_, st) in pending.items() if now - st >= timeout]
            if not expired:
                continue
            expired_idx = [pending.pop(f)[0] for f in expired]
            survivors = [pending.pop(f)[0] for f in list(pending)]
            _discard_pool(executor)
            executor = new_pool()
            retry.extendleft(reversed(survivors))
            for idx in expired_idx:
                if bar is not None:
                    bar.update(1)
                yield idx, _ExtractionResult(
                    path=paths[idx],
                    error=StencilError(f"timed out after {_format_seconds(timeout)}"),
                )
    finally:
        if bar is not None:
            bar.close()
        if pending:
            # Closed early (or errored): never wait on possibly hung workers.
            _discard_pool(executor)
        else:
            executor.shutdown()


def extract_concurrent(
    schema_paths: list[Path],
    excel_paths: Iterable[Path],
    *,
    max_workers: int | None = None,
    progress: bool = True,
    validate: bool = False,
    timeout: float | None = None,
) -> list[_ExtractionResult]:
    """Extract many Excel files concurrently; results are in input order.

    Collects :func:`iter_concurrent`; see it for ``timeout`` semantics.
    ``max_workers`` defaults to ``min(cpu_count, len(files))``.
    """
    paths = list(excel_paths)
    results: list[_ExtractionResult] = [None] * len(paths)  # type: ignore[list-item]
    for idx, result in iter_concurrent(
        schema_paths,
        paths,
        max_workers=max_workers,
        progress=progress,
        validate=validate,
        timeout=timeout,
    ):
        results[idx] = result
    return results
