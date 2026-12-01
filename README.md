# Stencil

> Lay a template over a spreadsheet. Extract structured data.

Stencil is a two-part system for extracting structured data from Excel files:

1. **Stencil Editor** — a desktop/web app for visually mapping cells and ranges in a spreadsheet to named fields, exporting `.stencil.yaml` schema files.
2. **stencilpy** — a Python library that reads a YAML schema + Excel file, auto-detects the version, and returns a dynamically-generated Pydantic model.

## Quick Start

### 1. Define a schema

Use the editor (`make dev` or `make build-app` for the desktop app), or write YAML by hand:

```yaml
name: lab_report
description: Monthly lab report from ACME Labs

discriminator:
  cells:
    - A1

versions:
  "v2.0":
    fields:
      patient_name:
        cell: B3

      sample_date:
        cell: B4
        type: datetime

      readings:
        range: D5:D
        type: list[float]

      results_table:
        range: A20:D
        type: table
        columns:
          A: analyte
          B: value
          C: unit
          D: flag
```

### 2. Extract data

```bash
pip install stencilpy
```

```python
from stencilpy import Stencil

lab = Stencil("lab_report.stencil.yaml")
report = lab.extract("january_lab.xlsx")

print(report.patient_name)        # "Jane Doe"
print(report.sample_date)         # datetime(2026, 1, 15)
print(report.readings[:3])        # [1.2, 3.4, 5.6]
print(report.results_table[0])    # {"analyte": "HIV-1", "value": "Pos", ...}

# Full Pydantic model — serialize, validate, export
print(report.model_dump())
```

## Python Library Usage

### Loading a schema

```python
from stencilpy import Stencil

# From a single file
lab = Stencil("lab_report.stencil.yaml")

# From a directory of schemas — auto-matches by discriminator
lab = Stencil.from_dir("./schemas/")
```

### Extracting data

```python
# Version is auto-detected from the discriminator cell
report = lab.extract("january_lab.xlsx")

# The result is a Pydantic BaseModel instance
print(type(report))               # <class 'LabReport_v2_0'>
print(report.patient_name)        # field access
print(report.model_dump())        # dict
print(report.model_dump_json())   # JSON string
```

### Batch processing

```python
from pathlib import Path

results = lab.extract_batch(Path("./uploads").glob("*.xlsx"))

for path, result in results:
    if isinstance(result, Exception):
        print(f"FAILED {path}: {result}")
    else:
        print(f"OK {path}: {result.patient_name}")
```

#### Streaming and timeouts

`extract()` returns a `BatchExtractionResult` in input order once the whole
batch is done. To handle results as they finish, use the generator
`iter_extract()`, which takes the same inputs (a directory, an iterable of
paths, or one file) and yields `ExtractionSuccess` / `ExtractionFailure`
items, each carrying its `path`:

```python
for item in lab.iter_extract("./uploads", max_workers=4, timeout=60):
    if isinstance(item, ExtractionFailure):
        print(f"FAILED {item.path}: {item.error}")
    else:
        save(item.path, item.model)
```

Concurrent mode yields in completion order (sequential mode in input order).
Closing the generator early shuts the worker pool down.

`timeout=SECONDS` (on `extract` and `iter_extract`) bounds each file in
concurrent mode: a file that exceeds it becomes an `ExtractionFailure`
("timed out after Ns") and the batch continues. A stuck worker cannot be
interrupted, so the pool is recycled: its processes are terminated, a new pool
starts, and other in-flight files are resubmitted. Sequential mode
(`concurrent=False`, or a single file) does not enforce timeouts.

On the CLI, `--format ndjson` streams one line per file as it completes
(to stdout or `--out`), and `--timeout SECONDS` sets the per-file limit for
batches:

```bash
stencil extract schema.stencil.yaml ./uploads --format ndjson --timeout 60
```

### Inspecting generated models

```python
# See all version models
lab.models
# {"v2.0": <class 'LabReport_v2_0'>, "v1.0": <class 'LabReport_v1_0'>}

# Get JSON Schema for integration with other tools
lab.models["v2.0"].model_json_schema()
```

### Error handling

```python
from stencilpy import Stencil, VersionError, ValidationError, StencilError

lab = Stencil("schema.stencil.yaml")

try:
    report = lab.extract("file.xlsx")
except VersionError:
    # Discriminator cell value didn't match any version
    pass
except ValidationError:
    # Extracted data didn't pass Pydantic validation
    pass
except StencilError:
    # Base class for all stencil errors
    pass
```

### Formulas without cached values

Values are read as last calculated by a spreadsheet application. Files written by
openpyxl, pandas and similar tools never had their formulas calculated, so those
cells extract as `None`. When a mapped cell is empty because it holds such a formula,
stencilpy emits an `UncalculatedFormulaWarning` (a `UserWarning`) once per field,
naming the file, field and cells. Open and save the file in Excel or LibreOffice to
calculate the formulas. Values are unchanged; nothing is raised.

## Phlo Export

Convert a schema into the dlt ingestion asset, Pandera schema and dbt models a
[Phlo](https://github.com/phlohouse/phlo) project needs to land and model the same workbooks:

```bash
stencil phlo lab_report.stencil.yaml --out ./my-phlo-project
```

The generated project contains a dlt asset that extracts every workbook with `stencilpy`
(one raw row per workbook), a Pandera schema for the raw rows, a typed bronze view and one
silver model per nested `list`/`dict`/`table` field. Pass a directory of `.stencil.yaml` files
instead of a single schema to generate artifacts for all of them into the same project. Models
target Trino by default; pass `--dialect duckdb` to generate them for DuckDB instead. See the
[stencilpy README](stencilpy/README.md#phlo-export) for the full file layout and options.

## YAML Schema Reference

### Field types

Type is **optional** — defaults to `str` for single cells, `list[str]` for ranges.

| Type | Description |
|------|-------------|
| `str` | Single cell → string (default) |
| `int` | Single cell → integer |
| `float` | Single cell → float |
| `bool` | Single cell → boolean (accepts true/false, yes/no, y/n, t/f, on/off, 1/0, case-insensitive; anything else is an error) |
| `datetime` | Single cell → datetime |
| `date` | Single cell → date |
| `list[T]` | 1D range → list of T |
| `dict[str, str]` | 2-column range → key-value pairs |
| `table` | 2D range → list of dicts |

### Cell addressing

```yaml
# Single cell
cell: B3

# Bounded range
range: A1:D50

# Open-ended range (reads until first empty row)
range: D5:D

# Tolerate blank rows inside the data
range: D5:D
blank_rows: 2

# Sheet-qualified
range: Sheet2!A1:D
```

### Tables

```yaml
# Headers from first row (default)
results:
  range: A1:D
  type: table

# Explicit column mapping
results:
  range: A1:D
  type: table
  columns:
    A: analyte
    B: value
    C: unit
    D: flag
```

### Computed fields

```yaml
full_name:
  computed: "{first_name} {last_name}"

bmi:
  computed: "{weight} / ({height} ** 2)"
```

### Validation

```yaml
versions:
  "v1":
    fields:
      readings:
        range: D5:D
        type: list[float]
    validation:
      readings:
        min: 0
        max: 1000
```

### Discriminator

Stencil first checks the configured discriminator cells in order. If none match a version key, it falls back to inferring the version from whichever version-specific fields are most clearly populated:

```yaml
discriminator:
  cells:
    - A1

versions:
  "Report v2.0":    # matched when A1 contains "Report v2.0"
    fields: ...
  "Report v1.0":    # matched when A1 contains "Report v1.0"
    fields: ...
```

Inference only accepts a version when at least half of its mapped fields extract with the expected type; ties between versions are rejected as ambiguous. Tune or disable it with a top-level `inference` setting:

```yaml
inference:
  min_ratio: 0.7   # default 0.5; share of a version's fields that must extract
# or: inference: false   # never infer, require a discriminator match
```

## Development

```bash
# Install everything
make install

# Run editor in browser (Vite dev server, hot reload)
make dev

# Serve the built editor instead: rebuilds on change, loads in a handful of
# requests. Use it when the page is opened over a network (a portal, a tunnel,
# a remote machine) where one request per module is slow.
cd editor && npm run dev:bundled

# Open the bundled editor UI in a browser
# In a repo checkout, this falls back to hidden `npm run dev` if needed
stencil open

# If you're outside the stencil repo, point the CLI at the editor checkout
STENCIL_EDITOR_DIR=~/dev/stencil/editor stencil open

# Run editor as desktop app (dev mode)
make dev-app

# Build desktop app (.dmg / .exe)
make build-app

# Run Python tests
make test

# Preview a release build without tagging
make release-check VERSION=0.3.5

# Cut a real release from a git tag
make release VERSION=0.3.5

# See all commands
make help
```

## Project Structure

```
stencil/
├── editor/          # React + TypeScript + Tauri desktop app
├── stencilpy/       # Python library (Pydantic, openpyxl)
├── Makefile
└── SPEC.md          # Full specification
```

## Sheet-qualified references

References may be prefixed with a sheet name: `Sheet2!A1`. Names containing spaces or punctuation use Excel's quoted form, with embedded single quotes doubled: `'My Sheet'!A1:D50`, `'Bob''s Data'!B2`.
