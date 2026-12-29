/** The sheet with the names on it, the box that changes them, and the panel beside it. */
import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import type { useSchema } from '../hooks/useSchema';
import type { useSpreadsheet } from '../hooks/useSpreadsheet';
import { formatAddress, formatRange, isRangeSelection, letterToColIndex } from '../lib/addressing';
import { autoMark } from '../lib/auto-mark';
import { getSheetData, type CellValue } from '../lib/excel';
import { applySelectionToField } from '../lib/field-refs';
import {
  columnKeys, firstValueRow, headingRow, isAcross, kindsOf, newMark, readingsOf, regionOf, resizeMark, setColumn,
  tidyTable, type NewKind, type Region,
} from '../lib/mark-edit';
import { TYPE_WORDS } from '../lib/marks';
import { doubtsByRef, refOf, type Doubts, type Picked } from '../lib/picked';
import { findSchemaProblems } from '../lib/problems';
import type { CellAddress, GestureResult, Selection, StencilField } from '../lib/types';
import { AdvancedPanel } from './AdvancedPanel';
import { FieldDialog } from './FieldDialog';
import { FormKinds } from './FormKinds';
import { GuessStrip } from './GuessStrip';
import { KnownBy } from './KnownBy';
import { MarkBox, type Reading } from './MarkBox';
import { ReadPanel } from './ReadPanel';
import { SpreadsheetView } from './SpreadsheetView';
import { Button } from './ui/button';

const KIND_WORDS: Record<NewKind, string> = { table: 'A table', list: 'A list of values', value: 'One value' };
const LISTS = ['str', 'int', 'float', 'bool'];
const NOWHERE: Selection = { start: { col: 0, row: 0 }, end: { col: 0, row: 0 } };

export type SidePanel = 'values' | 'advanced' | null;

/** What the parts around the sheet can ask of it. */
export interface SheetEditorHandle {
  show: (name: string, column?: string | null) => void;
}

interface SheetEditorProps {
  ref?: Ref<SheetEditorHandle>;
  /** The name of the application that the reader sees. */
  app: string;
  schema: ReturnType<typeof useSchema>;
  spreadsheet: ReturnType<typeof useSpreadsheet>;
  doubts: Doubts;
  onDoubts: (doubts: Doubts) => void;
  picked: Picked | null;
  onPick: (picked: Picked | null) => void;
  panel: SidePanel;
  onPanel: (panel: SidePanel) => void;
  onSwitchVersion: (index: number) => void;
  onAddVersion: (says: string, copyFrom?: number, workbook?: ArrayBuffer) => void;
  onAskVersion: (file: File | null) => Promise<string | null>;
}

interface DialogState {
  field: StencilField | null;
  sheet: string;
  selection: Selection;
}

export function SheetEditor({
  ref, app, schema, spreadsheet, doubts, onDoubts, picked, onPick, panel, onPanel, onSwitchVersion, onAddVersion, onAskVersion,
}: SheetEditorProps) {
  const { workbook, sheetNames, activeSheet, sheetData, selection } = spreadsheet;
  const { switchSheet, setSelection, clearSelection } = spreadsheet;
  const defaultSheet = sheetNames[0] ?? '';
  const version = schema.activeVersion;
  const fields = useMemo(() => version?.fields ?? [], [version]);
  const [picking, setPicking] = useState(false);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [note, setNote] = useState<{ text: string; fields: StencilField[] } | null>(null);
  const [showHiddenColumns, setShowHiddenColumns] = useState(false);
  const [revealToken, setRevealToken] = useState(0);
  const [focusToken, setFocusToken] = useState(0);

  const place = useCallback((field: StencilField) => regionOf(field, workbook, defaultSheet), [workbook, defaultSheet]);
  const sheetOf = useCallback(
    (name: string) => (name === activeSheet ? sheetData : workbook && sheetNames.includes(name) ? getSheetData(workbook, name) : null),
    [activeSheet, sheetData, sheetNames, workbook],
  );
  const unsure = useMemo(() => fields.filter((field) => doubts[refOf(field)]), [doubts, fields]);

  const openDialog = useCallback((field: StencilField | null, at?: Region) => {
    const region = field ? place(field) : at;
    setDialog({
      field,
      sheet: region?.sheet ?? activeSheet,
      selection: region ? { start: region.start, end: region.end } : NOWHERE,
    });
  }, [activeSheet, place]);

  /** Go to a mark, on whichever sheet it is, and open its box there. */
  const show = useCallback((name: string, column: string | null = null) => {
    const field = fields.find((entry) => entry.name === name);
    if (!field) return;
    const region = place(field);
    const sheet = region && sheetOf(region.sheet);
    if (!region || !sheet) {
      openDialog(field);
      return;
    }
    const cell = {
      col: column ? letterToColIndex(column) : region.start.col,
      row: column ? headingRow(field, region, sheet) ?? region.start.row : region.start.row,
    };
    if (region.sheet !== activeSheet) switchSheet(region.sheet);
    setSelection({ start: cell, end: cell });
    setRevealToken((token) => token + 1);
    onPick({ kind: 'mark', name, column, cell: column ? cell : undefined });
  }, [activeSheet, fields, onPick, openDialog, place, setSelection, sheetOf, switchSheet]);

  useImperativeHandle(ref, () => ({ show }), [show]);

  const at = picked?.kind === 'mark' ? unsure.findIndex((field) => field.name === picked.name) : -1;
  const step = (by: 1 | -1) => {
    if (unsure.length === 0) return;
    const next = at < 0 ? (by > 0 ? 0 : unsure.length - 1) : (at + by + unsure.length) % unsure.length;
    show(unsure[next].name);
  };
  const close = useCallback(() => {
    onPick(null);
    clearSelection();
    setFocusToken((token) => token + 1);
  }, [clearSelection, onPick]);
  /** Closes the box of a mark that has its answer, and opens the next one that needs a look. */
  const answered = (field: StencilField) => {
    const ref = refOf(field);
    if (!doubts[ref]) {
      close();
      return;
    }
    const rest = Object.fromEntries(Object.entries(doubts).filter(([key]) => key !== ref));
    onDoubts(rest);
    const next = unsure.find((entry, index) => index > at && entry.name !== field.name)
      ?? unsure.find((entry) => entry.name !== field.name);
    if (next) show(next.name);
    else close();
  };

  const look = () => {
    if (!workbook) return;
    const found = autoMark(workbook, fields);
    schema.addMarks(found.fields, found.known);
    onDoubts({ ...doubts, ...doubtsByRef(found.fields, found.doubts) });
    setNote(found.fields.length > 0
      ? null
      : { fields, text: fields.length > 0 ? 'Nothing more was found.' : 'Nothing was found.' });
  };

  const fieldAt = useCallback((cell: CellAddress): { field: StencilField; region: Region } | null => {
    for (const field of fields) {
      const region = place(field);
      if (region?.sheet === activeSheet
        && cell.row >= region.start.row && cell.row <= region.end.row
        && cell.col >= region.start.col && cell.col <= region.end.col) return { field, region };
    }
    return null;
  }, [activeSheet, fields, place]);

  /** What a click or a drag on the sheet means, with the cells it ended on. */
  const handleGesture = (result: GestureResult) => {
    if (!sheetData) return;
    const field = result.fieldName ? fields.find((entry) => entry.name === result.fieldName) : undefined;
    if (field) {
      const region = place(field);
      if (region && result.kind === 'resize-field') {
        schema.saveField(field.name, resizeMark(field, region, result.selection, sheetData, defaultSheet));
      }
      if (result.kind === 'move-field' && result.moved) {
        schema.saveField(field.name, applySelectionToField(field, result.selection, {
          sheetName: activeSheet, defaultSheet, sourceRange: result.sourceRange,
        }));
      }
      clearSelection();
      onPick({ kind: 'mark', name: field.name, column: null });
      return;
    }

    const { start, end } = result.selection;
    const value = sheetData.data[start.row]?.[start.col] ?? null;
    if (picking) {
      const ref = formatAddress(start);
      setPicking(false);
      clearSelection();
      if (value === null || String(value).trim() === '') return;
      schema.setDiscriminator(activeSheet === defaultSheet ? ref : `${activeSheet}!${ref}`);
      schema.setVersionDiscriminatorValue(String(value).trim());
      return;
    }
    const merge = sheetData.cells[start.row]?.[start.col]?.merge;
    const single = !isRangeSelection(start, end) || (merge?.right === end.col && merge?.bottom === end.row);
    const hit = single ? fieldAt(start) : null;
    if (hit) {
      const across = isAcross(hit.field);
      const heading = headingRow(hit.field, hit.region, sheetData);
      onPick({
        kind: 'mark',
        name: hit.field.name,
        column: across ? columnKeys(hit.region, sheetData, heading, start.col)[0] : null,
        cell: across ? start : undefined,
      });
      return;
    }
    // A click on an empty cell closes a box. The next one, or Enter, reads that cell.
    if (single && value === null && boxWasOpen.current && !result.byKey) {
      onPick(null);
      return;
    }
    const chosen = single ? { start, end: start } : { start, end };
    const [as] = kindsOf(chosen);
    onPick({ kind: 'new', sheet: activeSheet, selection: chosen, as, field: makeNew(chosen, as) });
  };

  const makeNew = (chosen: Selection, as: NewKind): StencilField => newMark(
    chosen, as, sheetData!, defaultSheet, fields,
    schema.schema.versions.filter((entry) => entry !== version).flatMap((entry) => entry.fields.map((field) => field.name)),
  );

  // A press on the sheet closes the box before the click says what it is about.
  const boxWasOpen = useRef(false);
  const handleSelection = (next: Selection) => {
    if (picked) onPick(null);
    setSelection(next);
  };
  useEffect(() => {
    const note = () => { boxWasOpen.current = picked !== null; };
    window.addEventListener('mousedown', note, true);
    return () => window.removeEventListener('mousedown', note, true);
  }, [picked]);

  useEffect(() => {
    if (!picked && !picking) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || dialog || event.defaultPrevented) return;
      setPicking(false);
      close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [close, dialog, picked, picking]);

  const saveDialog = (saved: StencilField) => {
    const blank = Object.entries(saved.columns ?? {}).filter(([, name]) => !name).map(([key]) => key);
    let next = saved;
    if (blank.length > 0 && !isAcross(saved)) {
      next = {
        ...saved,
        columns: Object.fromEntries(Object.entries(saved.columns ?? {}).filter(([, name]) => name)),
        leftOut: blank,
      };
    }
    const region = place(next);
    const sheet = region && sheetOf(region.sheet);
    if (region && sheet) next = tidyTable(next, region, sheet);
    if (dialog?.field) schema.saveField(dialog.field.name, next);
    else schema.addField(next);
    setDialog(null);
    onPick(null);
    clearSelection();
    setFocusToken((token) => token + 1);
  };

  const problems = findSchemaProblems(fields, schema.schema.versions, version?.discriminatorValue, defaultSheet);
  const cells = schema.schema.discriminator.cells?.filter(Boolean) ?? [];

  const box = picked && sheetData
    ? describeBox({
      picked, fields, place, sheet: sheetData, doubts,
      save: (name, field) => {
        const ref = doubts[refOf(fields.find((entry) => entry.name === name)!)];
        schema.saveField(name, field);
        if (ref) onDoubts({ ...doubts, [refOf(field)]: ref });
        if (picked.kind === 'mark' && field.name !== name) onPick({ ...picked, name: field.name });
      },
      saveNew: (field) => onPick(picked.kind === 'new' ? { ...picked, field } : picked),
      renew: (as) => picked.kind === 'new' && onPick({ ...picked, as, field: makeNew(picked.selection, as) }),
      add: (field) => { schema.addField(field); close(); },
      remove: (field) => { schema.removeField(field.name); answered(field); },
      answered,
      close,
      more: (field, isNew) => {
        if (isNew) openDialog(null, { sheet: activeSheet, ...(picked.kind === 'new' ? picked.selection : NOWHERE) });
        else openDialog(field);
        onPick(null);
      },
    })
    : null;

  if (!sheetData) return null;
  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      <div className="flex min-w-0 flex-1 flex-col">
        <GuessStrip app={app} fields={fields} unsure={unsure.length} at={at < 0 ? null : at + 1} note={note?.fields === fields ? note.text : null} onStep={step} onLook={look} />
        {picking && (
          <p role="status" className="shrink-0 border-b border-border bg-discriminator-soft px-3 py-1.5 text-[13px] text-text">
            Click the cell that says which form this is, such as its title. Press Esc to stop.
          </p>
        )}
        <div className="min-h-0 flex-1 overflow-hidden">
          <SpreadsheetView
            sheetData={sheetData}
            sheetNames={sheetNames}
            activeSheet={activeSheet}
            selection={selection}
            revealToken={revealToken}
            focusToken={focusToken}
            showHiddenColumns={showHiddenColumns}
            fields={fields}
            activeFieldName={picked?.kind === 'mark' ? picked.name : null}
            activeColumn={picked?.kind === 'mark' && picked.column ? letterToColIndex(picked.column) : null}
            discriminatorCells={cells}
            doubts={new Set(unsure.map((field) => field.name))}
            box={box}
            onSetSelection={handleSelection}
            onEndSelection={handleGesture}
            onClearSelection={close}
            onSelectField={() => { if (picked?.kind === 'new') onPick(null); }}
            onEditField={(name) => { const field = fields.find((entry) => entry.name === name); if (field) openDialog(field); }}
            onDeleteField={(name) => { schema.removeField(name); onPick(null); }}
          />
        </div>
        <div className="flex h-8 shrink-0 items-center border-t border-border bg-surface text-xs text-text-muted">
          <div className="flex min-w-0 items-center overflow-x-auto">
            {sheetNames.map((name) => (
              <button
                key={name}
                type="button"
                aria-pressed={name === activeSheet}
                onClick={() => { onPick(null); switchSheet(name); }}
                className={`h-8 shrink-0 border-r border-border px-3.5 ${name === activeSheet ? 'bg-elevated font-medium text-text' : 'text-text-secondary hover:text-text'}`}
              >
                {name}
              </button>
            ))}
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-3 px-3">
            {problems.length > 0 && (
              <button type="button" className="text-doubt-ink hover:underline" onClick={() => onPanel('advanced')}>
                {problems.length} problem{problems.length === 1 ? '' : 's'}
              </button>
            )}
            {sheetData.hiddenCols.some(Boolean) && (
              <button type="button" className="hover:text-text" onClick={() => setShowHiddenColumns(!showHiddenColumns)}>
                {showHiddenColumns ? 'Hide the hidden columns' : 'Show the hidden columns'}
              </button>
            )}
            {selection && <span>{formatRange(selection.start, selection.end)}</span>}
          </div>
        </div>
      </div>
      {panel === 'values' && (
        <ReadPanel fields={fields} workbook={workbook} place={place} selected={picked?.kind === 'mark' ? picked : null} onShow={show} onMove={schema.moveField} onCopy={schema.duplicateField} />
      )}
      {panel === 'advanced' && (
        <AdvancedPanel
          schema={schema.schema}
          version={version}
          workbook={workbook}
          defaultSheet={defaultSheet}
          edit={schema}
          known={(
            <KnownBy
              cells={cells}
              workbook={workbook}
              sheetNames={sheetNames}
              picking={picking}
              onPick={() => { onPick(null); setPicking(!picking); }}
              onAdd={(ref, value) => { schema.setDiscriminator(ref); schema.setVersionDiscriminatorValue(value); }}
              onRemove={schema.removeDiscriminator}
            />
          )}
          kinds={(
            <FormKinds
              versions={schema.schema.versions}
              activeIndex={schema.activeVersionIndex}
              onSwitch={onSwitchVersion}
              onAdd={onAddVersion}
              onRemove={schema.removeVersion}
              onRename={schema.setVersionDiscriminatorValue}
              onAsk={onAskVersion}
            />
          )}
          onShow={(field) => show(field.name)}
          onWorkOut={() => setDialog({ field: null, sheet: activeSheet, selection: NOWHERE })}
          onClose={() => onPanel(null)}
        />
      )}
      {dialog && (
        <FieldDialog
          open
          selection={dialog.selection}
          activeSheet={dialog.sheet}
          defaultSheet={defaultSheet}
          sheetData={sheetOf(dialog.sheet)}
          initialField={dialog.field}
          startComputed={!dialog.field && dialog.selection === NOWHERE}
          otherVersionFieldNames={[...new Set(schema.schema.versions.filter((entry) => entry !== version).flatMap((entry) => entry.fields.map((field) => field.name)))]}
          currentVersionFieldNames={fields.map((field) => field.name)}
          onSave={saveDialog}
          onCancel={() => { setDialog(null); setFocusToken((token) => token + 1); }}
        />
      )}
    </div>
  );
}

interface BoxParts {
  picked: Picked;
  fields: StencilField[];
  place: (field: StencilField) => Region | null;
  sheet: { name: string } & NonNullable<ReturnType<typeof useSpreadsheet>['sheetData']>;
  doubts: Doubts;
  save: (name: string, field: StencilField) => void;
  saveNew: (field: StencilField) => void;
  renew: (as: NewKind) => void;
  add: (field: StencilField) => void;
  remove: (field: StencilField) => void;
  answered: (field: StencilField) => void;
  close: () => void;
  more: (field: StencilField, isNew: boolean) => void;
}

/** The box for what is picked, and the cells to put it beside. */
function describeBox(parts: BoxParts): { at: Selection; content: ReactNode } | null {
  const { picked, fields, place, sheet, doubts } = parts;
  const isNew = picked.kind === 'new';
  const field = isNew ? picked.field : fields.find((entry) => entry.name === picked.name);
  const region = field && place(field);
  if (!field || !region || region.sheet !== sheet.name) return null;
  const taken = fields.filter((entry) => entry !== field).map((entry) => entry.name);
  const save = (next: StencilField) => (isNew ? parts.saveNew(next) : parts.save(field.name, next));
  const question = isNew ? undefined : doubts[refOf(field)];

  if (!isNew && picked.column) {
    const heading = headingRow(field, region, sheet);
    const col = letterToColIndex(picked.column);
    const keys = columnKeys(region, sheet, heading, col);
    const name = field.columns?.[picked.column];
    const type = field.columnTypes?.[picked.column] ?? '';
    const cell = picked.cell ?? { col, row: heading ?? region.start.row };
    const box = { start: cell, end: cell };
    if (name === undefined) {
      return {
        at: box,
        content: (
          <ColumnLeftOut
            onRead={() => save(setColumn(field, keys, freeColumn(field, picked.column!)))}
            onClose={parts.close}
          />
        ),
      };
    }
    const values = column(sheet.data, firstValueRow(field, region, sheet), region.end.row, col);
    const last = Object.values(field.columns ?? {}).every((entry) => entry === name);
    return {
      at: box,
      content: (
        <MarkBox
          key={`${refOf(field)}:${picked.column}`}
          label={`Column ${name}`}
          name={name}
          taken={Object.entries(field.columns ?? {}).filter(([key]) => !keys.includes(key)).map(([, entry]) => entry)}
          onRename={(next) => save(setColumn(field, keys, next, type))}
          readings={{
            value: type,
            choices: [
              { type: '', label: 'As it is', reads: values.length > 0 ? String(values[0]) : '' },
              ...readingsOf(values),
            ],
            onChange: (next) => save(setColumn(field, keys, name, next)),
          }}
          leave={last
            ? { label: 'Don’t read the table', onClick: () => parts.remove(field) }
            : { label: 'Leave this column out', onClick: () => { save(setColumn(field, keys, null)); parts.close(); } }}
          done="Done"
          onDone={parts.close}
        />
      ),
    };
  }

  const values = sheet.data
    .slice(region.start.row, region.end.row + 1)
    .flatMap((row) => (row ?? []).slice(region.start.col, region.end.col + 1))
    .filter((value) => value !== null && value !== '');
  const isTable = field.type === 'table';
  const isList = Boolean(field.range) && !isTable;
  const simple = isList && (field.type ?? 'list[str]').startsWith('list[');
  let readings: { value: string; choices: Reading[]; onChange: (type: string) => void } | undefined;
  if (field.cell) {
    readings = { value: field.type ?? 'str', choices: readingsOf(values.slice(0, 1)), onChange: (type) => save({ ...field, type }) };
  } else if (simple) {
    readings = {
      value: field.type ?? 'list[str]',
      choices: readingsOf(values)
        .filter(({ type }) => LISTS.includes(type))
        .map(({ type, reads }) => ({ type: `list[${type}]`, reads, label: TYPE_WORDS[type] })),
      onChange: (type) => save({ ...field, type }),
    };
  }
  const down = field.blankRows && field.blankRows > 1 ? `${field.blankRows} empty lines` : 'the first empty line';
  const rows = field.range && field.listOrientation !== 'grid' && field.tableOrientation !== 'vertical' && region.end.row >= region.start.row
    ? {
      value: field.openEnded ? 'open' : 'these',
      choices: [
        { value: 'open', label: `To ${down}` },
        { value: 'these', label: `Only these ${region.end.row - (isTable ? firstValueRow(field, region, sheet) : region.start.row) + 1}` },
      ],
      onChange: (value: string) => {
        const openEnded = value === 'open';
        const at = isNew && !openEnded ? { ...region, end: { ...region.end, row: Math.max(picked.selection.end.row, picked.selection.start.row) } } : region;
        const prefix = field.range!.includes('!') ? field.range!.slice(0, field.range!.lastIndexOf('!') + 1) : '';
        save({ ...field, openEnded, range: `${prefix}${formatRange(at.start, at.end, openEnded)}` });
      },
    }
    : undefined;
  const kinds = isNew ? kindsOf(picked.selection) : [];
  return {
    at: isNew ? picked.selection : region,
    content: (
      <MarkBox
        key={`${isNew ? `new:${picked.as}` : 'mark'}:${region.start.row}:${region.start.col}`}
        label={isNew ? 'Read these cells' : field.name}
        question={question}
        name={field.name}
        taken={taken}
        onRename={(name) => save({ ...field, name })}
        kind={kinds.length > 1 ? {
          value: (picked as Extract<Picked, { kind: 'new' }>).as,
          choices: kinds.map((value) => ({ value, label: KIND_WORDS[value] })),
          onChange: (value) => parts.renew(value as NewKind),
        } : undefined}
        rows={rows}
        readings={readings}
        hint={isTable && isAcross(field) && !isNew ? 'Click a heading to change the name of its column.' : undefined}
        leave={isNew ? { label: 'Cancel', onClick: parts.close } : { label: 'Don’t read it', onClick: () => parts.remove(field) }}
        onMore={(name) => parts.more({ ...field, name }, isNew)}
        done={isNew ? 'Read it' : question ? 'That’s right' : 'Done'}
        onDone={(name) => (isNew ? parts.add({ ...field, name }) : parts.answered(field))}
      />
    ),
  };
}

function column(data: CellValue[][], from: number, to: number, col: number): CellValue[] {
  return data.slice(from, to + 1).map((row) => row?.[col] ?? null).filter((value) => value !== null && value !== '');
}

function freeColumn(field: StencilField, key: string): string {
  const base = `column_${key.toLowerCase()}`;
  const names = Object.values(field.columns ?? {});
  return names.includes(base) ? `${base}_2` : base;
}

function ColumnLeftOut({ onRead, onClose }: { onRead: () => void; onClose: () => void }) {
  return (
    <div role="group" aria-label="A column that is not read" className="flex flex-col gap-2.5">
      <p>This column is not read.</p>
      <div className="flex justify-end gap-1.5">
        <Button variant="ghost" size="sm" className="text-[13px] text-text-secondary" onClick={onClose}>Leave it</Button>
        <Button size="sm" className="text-[13px]" onClick={onRead}>Read it</Button>
      </div>
    </div>
  );
}
