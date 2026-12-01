"""Tests for process-based concurrent extraction."""

import openpyxl

import stencilpy
from stencilpy import Stencil, concurrent as conc


def _dump(batch):
    out = []
    for r in batch.results:
        if hasattr(r, "model"):
            out.append((r.path, r.model.model_dump()))
        else:
            out.append((r.path, type(r.error).__name__))
    return out


def test_concurrent_matches_sequential(
    sample_schema_yaml, sample_excel_v2, sample_excel_v1, sample_excel_bad_disc
):
    files = [sample_excel_v2, sample_excel_bad_disc, sample_excel_v1, sample_excel_v2]
    seq = Stencil(sample_schema_yaml).extract(files, concurrent=False, progress=False)
    par = Stencil(sample_schema_yaml).extract(
        files, concurrent=True, max_workers=2, progress=False
    )
    assert [r.path for r in par.results] == files
    assert len(par.failures) == len(seq.failures)
    assert _dump(par) == _dump(seq)


def test_worker_parses_schema_once_and_opens_workbook_once(
    sample_schema_yaml, sample_excel_v2, sample_excel_v1, monkeypatch
):
    conc._STENCIL_CACHE.clear()

    inits = []
    orig_init = Stencil.__init__

    def counting_init(self, *a, **kw):
        inits.append(a)
        orig_init(self, *a, **kw)

    opens = []
    orig_load = openpyxl.load_workbook

    def counting_load(*a, **kw):
        opens.append(a)
        return orig_load(*a, **kw)

    monkeypatch.setattr(Stencil, "__init__", counting_init)
    monkeypatch.setattr(openpyxl, "load_workbook", counting_load)

    files = [sample_excel_v2, sample_excel_v1, sample_excel_v2]
    results = [conc._extract_single([sample_schema_yaml], f) for f in files]

    assert all(r.error is None for r in results)
    assert len(inits) == 1
    assert len(opens) == len(files)
    assert results[0].version_key != results[1].version_key
    conc._STENCIL_CACHE.clear()


def test_worker_error_semantics(sample_schema_yaml, sample_excel_bad_disc):
    conc._STENCIL_CACHE.clear()
    r = conc._extract_single([sample_schema_yaml], sample_excel_bad_disc)
    assert isinstance(r.error, stencilpy.VersionError)
    conc._STENCIL_CACHE.clear()
