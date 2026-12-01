"""Tests for Stencil.iter_extract, streaming CLI output and per-file timeouts."""

import json
import multiprocessing
import threading
import time

import pytest

from stencilpy import ExtractionFailure, ExtractionSuccess, Stencil, StencilError
from stencilpy import concurrent as conc
from stencilpy.cli import main

_real_extract_single = conc._extract_single


def _slow_extract_single(schema_paths, excel_path, validate=False):
    """Test double: any file whose name contains 'slow' hangs for a long time."""
    if "slow" in excel_path.name:
        time.sleep(60)
    return _real_extract_single(schema_paths, excel_path, validate)


def _summary(items):
    out = {}
    for item in items:
        out[item.path] = (
            item.model.model_dump()
            if isinstance(item, ExtractionSuccess)
            else type(item.error).__name__
        )
    return out


@pytest.fixture
def mixed_files(sample_excel_v2, sample_excel_v1, sample_excel_bad_disc):
    return [sample_excel_v2, sample_excel_bad_disc, sample_excel_v1]


@pytest.mark.parametrize("concurrent", [False, True])
def test_iter_extract_matches_extract(sample_schema_yaml, mixed_files, concurrent):
    stencil = Stencil(sample_schema_yaml)
    batch = stencil.extract(
        mixed_files, concurrent=concurrent, max_workers=2, progress=False
    )
    items = list(
        stencil.iter_extract(
            mixed_files, concurrent=concurrent, max_workers=2, progress=False
        )
    )
    assert len(items) == len(mixed_files)
    assert _summary(items) == _summary(batch.results)
    assert [r.path for r in batch.results] == mixed_files  # input order kept
    assert any(isinstance(i, ExtractionFailure) for i in items)


def test_iter_extract_single_file_and_directory(
    sample_schema_yaml, sample_excel_v2, sample_excel_v1
):
    stencil = Stencil(sample_schema_yaml)
    items = list(stencil.iter_extract(sample_excel_v2, progress=False))
    assert [i.path for i in items] == [sample_excel_v2]
    assert isinstance(items[0], ExtractionSuccess)

    items = list(
        stencil.iter_extract(sample_excel_v2.parent, progress=False, max_workers=2)
    )
    assert {i.path for i in items} == {sample_excel_v2, sample_excel_v1}

    with pytest.raises(StencilError):
        stencil.iter_extract(sample_excel_v2.parent, include="*.nomatch")


def test_early_close_does_not_hang(sample_schema_yaml, mixed_files):
    stencil = Stencil(sample_schema_yaml)
    files = mixed_files * 5
    done = threading.Event()

    def run():
        gen = stencil.iter_extract(files, max_workers=2, progress=False)
        next(gen)
        gen.close()
        done.set()

    t = threading.Thread(target=run, daemon=True)
    t.start()
    t.join(30)
    assert done.is_set(), "closing iter_extract early hung"


def test_cli_ndjson_batch_is_valid_lines(
    sample_schema_yaml, mixed_files, capsys, tmp_path
):
    folder = mixed_files[0].parent
    code = main(
        ["extract", str(sample_schema_yaml), str(folder), "--format", "ndjson",
         "--no-progress", "-j", "2"]
    )
    captured = capsys.readouterr()
    records = [json.loads(ln) for ln in captured.out.splitlines() if ln.strip()]
    assert len(records) == 3
    assert any("error" in r for r in records)
    assert any("data" in r for r in records)
    assert code == 1
    assert "Error extracting" in captured.err

    out = tmp_path / "o" / "out.ndjson"
    main(["extract", str(sample_schema_yaml), str(folder), "-f", "ndjson",
          "--no-progress", "--out", str(out)])
    assert len([json.loads(ln) for ln in out.read_text().splitlines()]) == 3


def test_cli_ndjson_streams_per_file(sample_schema_yaml, mixed_files, monkeypatch):
    events = []
    orig = Stencil._extract_one

    def spy(self, path, **kw):
        events.append("extract")
        return orig(self, path, **kw)

    class Sink:
        def write(self, text):
            events.append("write")
            return len(text)

        def flush(self):
            pass

    monkeypatch.setattr(Stencil, "_extract_one", spy)
    monkeypatch.setattr("sys.stdout", Sink())
    main(["extract", str(sample_schema_yaml), str(mixed_files[0].parent),
          "--format", "ndjson", "--no-progress", "--no-concurrent"])
    writes = [i for i, k in enumerate(events) if k == "write"]
    extracts = [i for i, k in enumerate(events) if k == "extract"]
    assert len(writes) == len(extracts) == 3
    # The first record is written before the last file is extracted.
    assert writes[0] < extracts[-1]


def test_cli_rejects_bad_timeout(sample_schema_yaml, sample_excel_v2, capsys):
    assert main(["extract", str(sample_schema_yaml), str(sample_excel_v2),
                 "--timeout", "0"]) == 1
    assert "--timeout" in capsys.readouterr().err


@pytest.mark.skipif(
    multiprocessing.get_start_method() != "fork",
    reason="test double is injected into workers via fork",
)
class TestTimeout:
    @pytest.fixture
    def slow_file(self, sample_excel_v2, tmp_path):
        slow = tmp_path / "slow.xlsx"
        slow.write_bytes(sample_excel_v2.read_bytes())
        return slow

    def test_timed_out_file_becomes_failure(
        self, monkeypatch, sample_schema_yaml, sample_excel_v2, sample_excel_v1, slow_file
    ):
        monkeypatch.setattr(conc, "_extract_single", _slow_extract_single)
        files = [sample_excel_v2, slow_file, sample_excel_v1, sample_excel_v2]
        stencil = Stencil(sample_schema_yaml)

        started = time.monotonic()
        batch = stencil.extract(files, max_workers=2, progress=False, timeout=1.5)
        assert time.monotonic() - started < 30

        assert [r.path for r in batch.results] == files
        assert [r.path for r in batch.failures] == [slow_file]
        assert "timed out after 1.5s" in str(batch.failures[0].error)
        assert len(batch.successes) == 3

    def test_iter_extract_timeout(
        self, monkeypatch, sample_schema_yaml, sample_excel_v2, slow_file
    ):
        monkeypatch.setattr(conc, "_extract_single", _slow_extract_single)
        items = list(
            Stencil(sample_schema_yaml).iter_extract(
                [slow_file, sample_excel_v2, sample_excel_v2],
                max_workers=1, progress=False, timeout=1,
            )
        )
        assert sorted(isinstance(i, ExtractionSuccess) for i in items) == [False, True, True]

    def test_cli_timeout_flag(
        self, monkeypatch, sample_schema_yaml, sample_excel_v2, tmp_path, capsys
    ):
        folder = tmp_path / "batch"
        folder.mkdir()
        (folder / "a.xlsx").write_bytes(sample_excel_v2.read_bytes())
        (folder / "slow.xlsx").write_bytes(sample_excel_v2.read_bytes())
        monkeypatch.setattr(conc, "_extract_single", _slow_extract_single)
        code = main(["extract", str(sample_schema_yaml), str(folder),
                     "--timeout", "1", "-j", "2", "--no-progress", "-f", "ndjson"])
        captured = capsys.readouterr()
        records = [json.loads(ln) for ln in captured.out.splitlines() if ln.strip()]
        assert code == 1
        assert sorted("error" in r for r in records) == [False, True]
        assert "timed out after 1s" in captured.err
