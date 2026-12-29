# Stencil Editor

The Stencil Editor is a desktop application for visually creating `.stencil.yaml` schemas. It's built with [Tauri](https://tauri.app/) (Rust backend) and React (TypeScript frontend).

## Overview

Open a workbook. The editor marks the values and tables that it recognises on the sheet. You then:

1. Look at the marks it isn't sure about
2. Change names and types by clicking them
3. Drag over anything it missed
4. Save the `.stencil.yaml` file, or try it on more workbooks in the Batch tab

## Getting Started

### Building from Source

The editor lives in the `editor/` directory:

```bash
cd editor
npm install
npm run tauri dev       # Development mode
npm run tauri build     # Production build
```

## Marking a Form

### Open a Workbook

Choose an `.xlsx` or `.xlsm` file, or drop it on the window. When the stencil has no marks yet, the editor adds them:

- A label with a value beside or below it becomes a value. This also works where a form has several columns of labels.
- A block of rows under a row of headings becomes a table, with a name and a type for each column.
- The title of the form becomes the cell that tells this form from others. Without a title, the editor uses the first label.

The line above the sheet says how many marks there are, and how many of them need a look. **Check them** goes through those one by one.

### Change a Mark

Each mark shows its name on the sheet. The name is beside a single value and on top of a table. Click it to open a small box:

- **Name** is the name of the column in the table that comes out. The editor changes spaces and capitals for you.
- The list under it shows every way to read the cell and what each one gives. You can't pick a type that doesn't fit the value.
- **Rows** says where a table or a list ends: at the first empty line, or after these rows.
- **Don't read it** removes the mark.
- **More options** has the other settings: tables with their headings in the first column, pairs, and how many empty lines may be inside a table.

Click a heading of a table to change the name and type of that column, or to leave the column out. A renamed column keeps its heading, so the heading doesn't turn into a row of values.

### Add a Mark

Click a cell to read one value, or drag over several to read a table or a list. The box suggests a name from the label or heading, and a type from the values. Press **Read it** to keep it. **Look for more** looks through the workbook again for values that have no mark.

### Move and Resize

- Drag the name of a mark to move it.
- Drag an edge or a corner to resize it. A table keeps the names of the columns it still has. When you drag its lower edge, it ends there.

### The Values Panel

**Values** shows what the marks read from the open workbook: each value, and each table with its columns and its first row. Click a line to go to that mark. Right-click a value to move it up or down, or to copy it.

## Advanced

**Advanced** holds the settings that most forms don't need.

### How This Form Is Recognised

This is the cell that tells this form from others, such as its title or a version number. **Pick another cell** takes the next cell you click. If you pick more than one cell, the editor uses the first one that matches. **Use a page header or footer** takes the text that Excel prints at the top or bottom of the page instead. It is saved as `header:right`, `footer:center` or `Cover!header:first:right`.

### Kinds of This Form

When a form gets a new layout, add it as another kind. In the YAML file, a kind is a version. Choose a workbook with the new layout, unless it is the open one. Each mark moves to where its label is now. The line above the sheet counts the marks it couldn't find or found more than once. Workbooks of the old kind keep loading.

**What differs between them** compares two kinds: marks that were added, removed or changed, and rules that differ.

### Problems

This shows what would go wrong later: marks that read the same cells, table columns outside their table, and kinds that can't be told apart. **Show** goes to the mark.

### Values Worked Out from Others

This is a value made from other values, such as `{first_name} {last_name}`.

### Rules

`min`, `max`, `pattern` and `required` describe the values that a kind expects. stencilpy uses them to pick the right kind when a workbook doesn't say which kind it is. A rule that doesn't match can therefore pick the wrong kind. `stencil extract --strict` also applies them to the values and fails on the first workbook that breaks one. `stencil validate <schema> <file>` reports broken rules without extracting.

### Description and YAML

The description is for people. The YAML is the file as it will be saved, and **File** saves it or opens another one.

## Theme

The editor ships dark and light themes built from the same token set, so both stay
readable: status colours (problems, errors, diff badges) have a light counterpart, and the
text ladder keeps helper text and placeholders legible. The theme button in the header
switches between them and the choice is remembered.

## Working with the Sheet

### Keyboard

With the sheet focused (click any cell):

| Key | Action |
|-----|--------|
| Arrow keys | Move the selection |
| Shift + arrows | Extend the selection from its anchor |
| Enter | Read the selected cells, or open the mark they are in |
| Escape | Close the box and clear the selection, or cancel a drag |
| Delete / Backspace | Remove the mark under the selection |
| Ctrl/Cmd + C | Copy the selected range as tab separated text |
| Ctrl/Cmd + Z | Undo the last change |
| Ctrl/Cmd + Shift + Z (or Ctrl + Y) | Redo |

### Undo & Redo

You can undo every change to the marks with the buttons at the top or the keys above. You can also undo opening another stencil. While you type in a text field, the keys undo your typing instead.

### Column Widths

Drag the right edge of a column header to widen a column; double-click the edge to go back
to the width stored in the workbook. Widths are remembered per sheet while the editor is open.

Dates are shown year first (`2026-12-01`, or `2026-12-01 09:30`), whatever the cell's own format or the
browser's language.

### Large Sheets

The grid renders only the rows and columns in view (plus a small buffer), so workbooks
with thousands of rows stay responsive and every cell is reachable. Dragging a
selection past the edge of the grid keeps scrolling, and column widths follow the
workbook's own column widths.

### Batch Extract

Switch to the **Batch** tab to try the stencil on several workbooks:

- Upload files or select a directory
- See extraction results for each file
- Identify which files fail and why

### Find in the Sheet

Press **Ctrl+F** (or **Cmd+F** on macOS) in the grid to open the find bar. It floats over
the grid, so opening it never moves the sheet or the sidebars, and it searches every cell
of the active sheet, case-insensitively by default:

- matches are highlighted in the grid and the current one is boxed
- **Enter** / **Shift+Enter** (or the Prev/Next buttons) step through the matches and wrap around
- **Match case** narrows the search
- **Escape** closes the bar and returns focus to the grid

### Large Workbooks

Opening a workbook of 20 MB or more asks for confirmation first, because the editor keeps
the whole sheet in memory and a large file can make the tab unresponsive. Cancel keeps the
current workbook; confirming loads it as usual.

### Inside Another Application

A web application can show the editor in a frame. Serve the built files (`stencilpy/ui_dist` in the installed package) from the application's own origin, under any path, and open `index.html#embed`:

1. The frame posts `{type: 'stencil:ready'}` to the page around it.
2. The page answers with `{type: 'stencil:open', workbook, schema, version, name, theme, app}`. `workbook` is an `ArrayBuffer`. Leave out `schema` (YAML text) for a new stencil, and give its `name` instead. The editor then marks what it recognises. Leave out `version` to show the kind that the workbook says it is. `app` is what the application calls itself, for sentences such as "phlo marked 11 values".
3. The frame posts `{type: 'stencil:change', name, schema, version}` once it is open and after every edit. The page decides when to save.

An embedded editor shows only the line above the sheet and the sheet itself. It has no header, no Values panel and no Batch tab, and it keeps nothing in the browser. The page draws its own buttons and sends:

| Message | What it does |
|---------|--------------|
| `{type: 'stencil:undo'}` | Undoes the last change |
| `{type: 'stencil:advanced', open: true}` | Opens or closes the Advanced panel |
| `{type: 'stencil:show', name, column}` | Goes to a mark, or to one column of a table by its name, and opens its box |
| `{type: 'stencil:theme', theme: 'light'}` | Changes the theme |

The frame posts `{type: 'stencil:state', canUndo, advanced, left, selected}` whenever the page should draw its buttons differently. `left` is how many marks still need a look. `selected` is the mark that is open, as `{name, column}`, or `null`.

When someone adds a kind with a workbook of its own, the frame posts `{type: 'stencil:workbook', filename, workbook}`. The sheet shows that workbook from then on. `workbook` is an `ArrayBuffer`.

## Architecture

```
editor/
├── src/
│   ├── components/          # React components
│   │   ├── SheetEditor        # The sheet, the box and the panel beside it
│   │   ├── SpreadsheetView    # Spreadsheet renderer, find bar and marks
│   │   ├── MarkBox            # The box that names and types a mark
│   │   ├── GuessStrip         # The line above the sheet
│   │   ├── ReadPanel          # What the marks read
│   │   ├── AdvancedPanel      # Kinds, rules, problems and YAML
│   │   ├── FieldDialog        # More options for one mark
│   │   └── BatchExtractTab    # Batch extraction
│   ├── hooks/
│   │   ├── useSchema          # The stencil, with undo
│   │   └── useSpreadsheet     # The workbook and the selection
│   ├── lib/
│   │   ├── auto-mark          # Marks what a workbook holds
│   │   ├── suggestions        # Finds values and tables on a sheet
│   │   ├── mark-edit          # Moves, resizes and reshapes a mark
│   │   ├── follow             # Finds marks again in a new layout
│   │   ├── embed              # Messages to and from the page around it
│   │   ├── excel              # Reads workbooks
│   │   ├── storage            # Keeps the open workbook in the browser
│   │   └── yaml-export        # YAML writing and reading
│   ├── App.tsx                # Root component
│   └── main.tsx               # Entry point
├── src-tauri/                 # Rust/Tauri backend
├── package.json
└── vite.config.ts
```

### Key Libraries

- **React** — UI framework
- **Tauri** — Desktop app shell (Rust)
- **ExcelJS** — Excel file parsing in the browser
- **js-yaml** — YAML serialization
- **Tailwind CSS** — Styling
