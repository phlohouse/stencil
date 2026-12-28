import { useState, useCallback, useEffect, type FormEvent } from 'react';
import type { Selection, StencilField } from '../lib/types';
import type { SheetData } from '../lib/excel';
import { FIELD_TYPES } from '../lib/types';
import { formatRange, normalizeRange, isRangeSelection, formatAddress, colIndexToLetter, letterToColIndex, parseAddress } from '../lib/addressing';
import {
  applySelectionToField,
  defaultTypeForShape,
  filterMappingKeysToRange,
  isTypeCompatibleWithShape,
  SCALAR_TYPES,
  typeForShape,
} from '../lib/field-refs';
import { normalizeBlankRows, resolveOpenEndedEndRow } from '../lib/open-ended';
import { guessColumnTypes } from '../lib/column-types';
import { slugify } from '../lib/field-naming';
import { Button } from './ui/button';
import { Checkbox } from './ui/checkbox';
import { Input } from './ui/input';
import { Label } from './ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from './ui/select';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from './ui/sheet';

interface ColumnGroup {
  startCol: number;
  endCol: number;
}

function isColumnLetterKey(key: string): boolean {
  return /^[A-Z]+$/.test(key);
}

function isRowNumberKey(key: string): boolean {
  return /^\d+$/.test(key);
}

function filterMappingsForOrientation(
  columns: Record<string, string>,
  orientation: 'horizontal' | 'vertical',
): Record<string, string> {
  const entries = Object.entries(columns).filter(([key]) =>
    orientation === 'horizontal' ? isColumnLetterKey(key) : isRowNumberKey(key),
  );
  return Object.fromEntries(entries);
}


function summarizeMappingValues(columns: Record<string, string>, limit = 4): string[] {
  return Object.values(columns)
    .map((value) => value.trim())
    .filter(Boolean)
    .slice(0, limit);
}

function formatPreviewValue(value: unknown): string {
  if (value == null || value === '') return '';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  return String(value);
}

interface PreviewCell {
  value: string;
  colSpan?: number;
  rowSpan?: number;
}

function buildRangePreview(
  sheetData: SheetData | null,
  normalized: { start: { col: number; row: number }; end: { col: number; row: number } },
  isRange: boolean,
): PreviewCell[][] {
  if (!sheetData) return [];

  const maxRows = isRange ? 6 : 1;
  const maxCols = isRange ? 6 : 1;
  const rows: PreviewCell[][] = [];

  for (
    let row = normalized.start.row;
    row <= normalized.end.row && row < sheetData.rows && rows.length < maxRows;
    row += 1
  ) {
    const currentRow: PreviewCell[] = [];
    let visibleCols = 0;
    for (let col = normalized.start.col; col <= normalized.end.col && col < sheetData.cols; col += 1) {
      const cellInfo = sheetData.cells[row]?.[col];
      const merge = cellInfo?.merge;
      if (merge && !merge.isAnchor) {
        continue;
      }

      const colSpan = merge
        ? Math.min(merge.right, normalized.end.col, normalized.start.col + maxCols - 1) - col + 1
        : 1;
      const rowSpan = merge
        ? Math.min(merge.bottom, normalized.end.row, normalized.start.row + maxRows - 1) - row + 1
        : 1;

      currentRow.push({
        value: formatPreviewValue(sheetData.data[row]?.[col]),
        colSpan,
        rowSpan,
      });

      visibleCols += colSpan;
      if (visibleCols >= maxCols) {
        break;
      }
    }
    rows.push(currentRow);
  }

  return rows;
}

function fuzzyFieldMatch(slug: string, names: string[]): string | null {
  if (names.length === 0) return null;

  const slugTokens = slug.split('_').filter(Boolean);

  let bestName: string | null = null;
  let bestScore = 0;

  for (const name of names) {
    // Exact match
    if (name === slug) return name;

    const nameTokens = name.split('_').filter(Boolean);

    // Count shared tokens (order-independent)
    const shared = slugTokens.filter((t) =>
      nameTokens.some((nt) => nt === t || nt.startsWith(t) || t.startsWith(nt)),
    ).length;

    const maxTokens = Math.max(slugTokens.length, nameTokens.length);
    if (maxTokens === 0) continue;

    const score = shared / maxTokens;

    // Require at least half the tokens to overlap
    if (score > bestScore && score >= 0.5) {
      bestScore = score;
      bestName = name;
    }
  }

  return bestName;
}

function suggestFieldName(
  selection: Selection,
  sheetData: SheetData | null,
  isRange: boolean,
  otherVersionFieldNames: string[] = [],
): string {
  if (!sheetData) return '';

  const candidates: string[] = [];

  if (isRange) {
    const headerRow = selection.start.row - 1;
    if (headerRow >= 0) {
      const headerValue = sheetData.data[headerRow]?.[selection.start.col];
      if (headerValue != null && typeof headerValue === 'string' && headerValue.trim()) {
        candidates.push(headerValue);
      }
    }
  } else {
    const above = selection.start.row - 1;
    if (above >= 0) {
      const val = sheetData.data[above]?.[selection.start.col];
      if (val != null && typeof val === 'string' && val.trim()) {
        candidates.push(val);
      }
    }
    const left = selection.start.col - 1;
    if (left >= 0) {
      const val = sheetData.data[selection.start.row]?.[left];
      if (val != null && typeof val === 'string' && val.trim()) {
        candidates.push(val);
      }
    }
  }

  if (candidates.length === 0) return '';

  const slug = slugify(candidates[0]);
  if (!slug) return '';

  // If an existing field name from another version fuzzy-matches, prefer it
  return fuzzyFieldMatch(slug, otherVersionFieldNames) ?? slug;
}

function guessTableColumns(
  normalized: { start: { col: number; row: number }; end: { col: number; row: number } },
  sheetData: SheetData | null,
): Record<string, string> {
  if (!sheetData) return {};
  const columns: Record<string, string> = {};
  const headerRow = findBestTableHeaderRow(normalized, sheetData);
  const groups = getHorizontalColumnGroups(normalized, sheetData, headerRow);

  for (const group of groups) {
    const val = sheetData.data[headerRow]?.[group.startCol];
    const name = val != null && String(val).trim() ? slugify(String(val)) : '';
    for (let c = group.startCol; c <= group.endCol; c++) {
      if (name) {
        columns[colIndexToLetter(c)] = name;
      }
    }
  }

  return columns;
}

function getHorizontalColumnGroups(
  normalized: { start: { col: number; row: number }; end: { col: number; row: number } },
  sheetData: SheetData,
  headerRow = findBestTableHeaderRow(normalized, sheetData),
): ColumnGroup[] {
  const groups: ColumnGroup[] = [];

  for (let c = normalized.start.col; c <= normalized.end.col; c++) {
    const merge = sheetData.cells[headerRow]?.[c]?.merge;
    if (merge && merge.left >= normalized.start.col && merge.right <= normalized.end.col) {
      if (c !== merge.left) continue;
      groups.push({ startCol: merge.left, endCol: merge.right });
      c = merge.right;
      continue;
    }
    groups.push({ startCol: c, endCol: c });
  }

  return groups;
}

function formatColumnGroupLabel(group: ColumnGroup): string {
  const start = colIndexToLetter(group.startCol);
  const end = colIndexToLetter(group.endCol);
  return group.startCol === group.endCol ? `${start}:` : `${start}-${end}:`;
}

function getColumnGroupValue(columns: Record<string, string>, group: ColumnGroup): string {
  return columns[colIndexToLetter(group.startCol)] ?? '';
}

function setColumnGroupValue(
  prev: Record<string, string>,
  group: ColumnGroup,
  value: string,
): Record<string, string> {
  const next = { ...prev };
  for (let c = group.startCol; c <= group.endCol; c++) {
    next[colIndexToLetter(c)] = value;
  }
  return next;
}

function findBestTableHeaderRow(
  normalized: { start: { col: number; row: number }; end: { col: number; row: number } },
  sheetData: SheetData,
): number {
  const maxRow = Math.min(normalized.end.row, normalized.start.row + 2);
  let bestRow = normalized.start.row;
  let bestScore = Number.NEGATIVE_INFINITY;

  for (let row = normalized.start.row; row <= maxRow; row++) {
    const values = [];
    for (let col = normalized.start.col; col <= normalized.end.col; col++) {
      const value = sheetData.data[row]?.[col];
      values.push(value == null ? '' : String(value).trim());
    }

    const nonEmpty = values.filter(Boolean);
    if (nonEmpty.length === 0) continue;

    const uniqueCount = new Set(nonEmpty.map((value) => value.toLowerCase())).size;
    const repeatedPenalty = uniqueCount <= Math.ceil(nonEmpty.length / 2) ? 2 : 0;
    const headerLikeCount = nonEmpty.filter((value) => /[a-z]/i.test(value) && value.length <= 40).length;
    const numericPenalty = nonEmpty.filter((value) => /^-?\d+(\.\d+)?$/.test(value)).length;
    const mergeBonus = getHorizontalColumnGroups(normalized, sheetData, row)
      .some((group) => group.endCol > group.startCol) ? 1 : 0;
    const score = headerLikeCount - repeatedPenalty - numericPenalty + mergeBonus;

    if (score > bestScore) {
      bestScore = score;
      bestRow = row;
    }
  }

  return bestRow;
}

/** Guessed column names for the current range, with the user's edits on top. */
function buildColumnMapping({
  isTable,
  isRange,
  tableOrientation,
  range,
  sheetData,
  edits,
}: {
  isTable: boolean;
  isRange: boolean;
  tableOrientation: 'horizontal' | 'vertical';
  range: { start: { col: number; row: number }; end: { col: number; row: number } };
  sheetData: SheetData | null;
  edits: Record<string, string>;
}): Record<string, string> {
  if (!isTable || !isRange) return {};

  const guessed = tableOrientation === 'vertical'
    ? guessTableRows(range, sheetData)
    : guessTableColumns(range, sheetData);

  return {
    ...guessed,
    ...filterMappingKeysToRange(
      filterMappingsForOrientation(edits, tableOrientation),
      range,
    ),
  };
}

function guessTableRows(
  normalized: { start: { col: number; row: number }; end: { col: number; row: number } },
  sheetData: SheetData | null,
): Record<string, string> {
  if (!sheetData) return {};
  const rows: Record<string, string> = {};
  const headerCol = normalized.start.col;

  for (let r = normalized.start.row; r <= normalized.end.row; r++) {
    const val = sheetData.data[r]?.[headerCol];
    const rowKey = String(r + 1);
    if (val != null && String(val).trim()) {
      rows[rowKey] = slugify(String(val));
    }
  }

  return rows;
}

interface ParsedReference {
  sheetName: string;
  start: { col: number; row: number };
  end: { col: number; row: number };
  isRange: boolean;
  openEnded: boolean;
}

function parseReferenceInput(
  input: string,
  activeSheet: string,
  defaultSheet: string,
): ParsedReference | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  const bangIndex = trimmed.indexOf('!');
  const sheetName = bangIndex >= 0 ? trimmed.slice(0, bangIndex).trim() : activeSheet;
  const refPart = (bangIndex >= 0 ? trimmed.slice(bangIndex + 1) : trimmed).trim().toUpperCase();
  if (!refPart) return null;

  const [startRef, endRef] = refPart.split(':');
  if (!startRef) return null;

  try {
    const start = parseAddress(startRef);
    if (!endRef) {
      return {
        sheetName: sheetName || defaultSheet,
        start,
        end: start,
        isRange: false,
        openEnded: false,
      };
    }

    const openEndedMatch = endRef.match(/^([A-Z]+)$/);
    if (openEndedMatch?.[1]) {
      return {
        sheetName: sheetName || defaultSheet,
        start,
        end: { col: letterToColIndex(openEndedMatch[1]), row: start.row },
        isRange: true,
        openEnded: true,
      };
    }

    const end = parseAddress(endRef);
    return {
      sheetName: sheetName || defaultSheet,
      start,
      end,
      isRange: true,
      openEnded: false,
    };
  } catch {
    return null;
  }
}

function referencesPointToSameSelection(
  ref: string | undefined,
  selection: Selection,
  activeSheet: string,
  defaultSheet: string,
): boolean {
  if (!ref) return false;
  const parsed = parseReferenceInput(ref, activeSheet, defaultSheet);
  if (!parsed) return false;
  const normalizedParsed = normalizeRange(parsed.start, parsed.end);
  const normalizedSelection = normalizeRange(selection.start, selection.end);
  return parsed.sheetName === activeSheet
    && normalizedParsed.start.col === normalizedSelection.start.col
    && normalizedParsed.start.row === normalizedSelection.start.row
    && normalizedParsed.end.col === normalizedSelection.end.col
    && normalizedParsed.end.row === normalizedSelection.end.row;
}

const AS_IN_WORKBOOK = 'as-is';

/** The type of one table column. Without one, values stay as the workbook holds them. */
function ColumnTypeSelect({ label, value, onChange }: {
  label: string;
  value: string;
  onChange: (type: string) => void;
}) {
  return (
    <Select value={value || AS_IN_WORKBOOK} onValueChange={(next) => onChange(next === AS_IN_WORKBOOK ? '' : next)}>
      <SelectTrigger size="sm" aria-label={label} className="w-28 bg-surface text-xs text-text">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={AS_IN_WORKBOOK}>as is</SelectItem>
        {[...SCALAR_TYPES].map((type) => (
          <SelectItem key={type} value={type}>{type}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** Column types without the ones left "as is" and those of columns that lost their name. */
function typesOfMappedColumns(
  types: Record<string, string>,
  columns: Record<string, string>,
): Record<string, string> | undefined {
  const kept = Object.entries(types).filter(([key, type]) => type && columns[key]);
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}

interface FieldDialogProps {
  open: boolean;
  selection: Selection;
  activeSheet: string;
  defaultSheet: string;
  sheetData: SheetData | null;
  initialField?: StencilField | null;
  title?: string;
  otherVersionFieldNames?: string[];
  currentVersionFieldNames?: string[];
  onSave: (field: StencilField) => void;
  onCancel: () => void;
}

export function FieldDialog({
  open,
  selection,
  activeSheet,
  defaultSheet,
  sheetData,
  initialField,
  title,
  otherVersionFieldNames = [],
  currentVersionFieldNames = [],
  onSave,
  onCancel,
}: FieldDialogProps) {
  const normalized = normalizeRange(selection.start, selection.end);
  const selectionIsRange = isRangeSelection(normalized.start, normalized.end);
  const selectionReference = `${activeSheet !== defaultSheet ? `${activeSheet}!` : ''}${selectionIsRange ? formatRange(normalized.start, normalized.end) : formatAddress(normalized.start)}`;
  const initialFieldReference = initialField?.cell ?? initialField?.range;
  const initialReference = initialFieldReference && referencesPointToSameSelection(initialFieldReference, selection, activeSheet, defaultSheet)
    ? initialFieldReference
    : selectionReference;
  const [referenceInput, setReferenceInput] = useState(initialReference);
  const parsedReference = parseReferenceInput(referenceInput, activeSheet, defaultSheet);
  const effectiveNormalized = parsedReference
    ? normalizeRange(parsedReference.start, parsedReference.end)
    : normalized;
  const isRange = parsedReference?.isRange ?? selectionIsRange;
  const horizontalColumnGroups = sheetData
    ? getHorizontalColumnGroups(effectiveNormalized, sheetData)
    : [];

  const [name, setName] = useState(() => initialField?.name ?? suggestFieldName(selection, sheetData, selectionIsRange, otherVersionFieldNames));
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [typeChoice, setTypeChoice] = useState(() => (
    initialField
      ? typeForShape(initialField.type, selectionIsRange)
      : defaultTypeForShape(selectionIsRange)
  ));
  const [tableOrientation, setTableOrientation] = useState<'horizontal' | 'vertical'>(
    () => initialField?.tableOrientation ?? 'horizontal',
  );
  const [openEndedChoice, setOpenEndedChoice] = useState(() => initialField?.openEnded ?? parsedReference?.openEnded ?? false);
  // An open-ended reference stays open-ended; the toggle can only add the flag.
  const openEnded = openEndedChoice || Boolean(parsedReference?.openEnded);
  const [blankRows, setBlankRows] = useState(() => normalizeBlankRows(initialField?.blankRows));
  const [computed, setComputed] = useState(() => initialField?.computed ?? '');
  const [isComputed, setIsComputed] = useState(() => Boolean(initialField?.computed));
  const [referenceError, setReferenceError] = useState<string | null>(null);
  // Column mapping edits are stored as the user makes them; the guessed names for
  // the current range and orientation are layered underneath.
  const [columnEdits, setColumnEdits] = useState<Record<string, string>>(() => initialField?.columns ?? {});
  // Types work the same way, but only for a new field: an existing one keeps what it says.
  const [typeEdits, setTypeEdits] = useState<Record<string, string>>(() => initialField?.columnTypes ?? {});

  // The reference shape decides which types are legal, so the select only offers
  // compatible types and the stored choice is coerced when the shape changes
  // (e.g. a cell field resized into a range).
  const typeOptions = FIELD_TYPES.filter((candidate) => isTypeCompatibleWithShape(candidate, isRange));
  const type = isTypeCompatibleWithShape(typeChoice, isRange)
    ? typeChoice
    : typeForShape(typeChoice, isRange);

  const columns = buildColumnMapping({
    isTable: type === 'table',
    isRange,
    tableOrientation,
    range: effectiveNormalized,
    sheetData,
    edits: columnEdits,
  });
  const guessedTypes = initialField || type !== 'table' || tableOrientation === 'vertical' || !sheetData
    ? {}
    : guessColumnTypes(
      sheetData,
      columns,
      effectiveNormalized.start.row,
      openEnded
        ? resolveOpenEndedEndRow(sheetData, {
          startRow: effectiveNormalized.start.row,
          startCol: effectiveNormalized.start.col,
          endCol: effectiveNormalized.end.col,
          blankRows,
        })
        : effectiveNormalized.end.row,
    );
  const columnTypes = { ...guessedTypes, ...typeEdits };
  const typeNotice = type === typeChoice
    ? null
    : `Type set to ${type} for a ${isRange ? 'range' : 'cell'} reference.`;

  const ref = parsedReference
    ? (
      parsedReference.isRange
        ? formatRange(effectiveNormalized.start, effectiveNormalized.end, openEnded)
        : formatAddress(parsedReference.start)
    )
    : referenceInput.trim();

  const effectiveSheetName = parsedReference?.sheetName ?? activeSheet;
  const sheetQualifiedRef =
    effectiveSheetName !== defaultSheet ? `${effectiveSheetName}!${ref}` : ref;
  const mappedValuePreview = summarizeMappingValues(columns);
  const rangeHeight = effectiveNormalized.end.row - effectiveNormalized.start.row + 1;
  const rangeWidth = effectiveNormalized.end.col - effectiveNormalized.start.col + 1;
  const valuePreview = buildRangePreview(sheetData, effectiveNormalized, isRange);
  const previewRowCount = valuePreview.length;
  const previewColCount = Math.max(
    ...valuePreview.map((row) => row.reduce((count, cell) => count + (cell.colSpan ?? 1), 0)),
    0,
  );
  const hasClippedPreview = isRange && (rangeHeight > previewRowCount || rangeWidth > previewColCount);

  const handleTypeChange = useCallback((newType: string) => {
    setTypeChoice(newType);
    if (newType === 'table') {
      setOpenEndedChoice(true);
    }
  }, []);

  const handleSubmit = (e: FormEvent) => {
      e.preventDefault();
      const trimmedName = name.trim();
      if (!trimmedName) return;

      // Re-parse here so the submitted field is derived from the current input
      // rather than from values captured earlier in the render.
      const parsed = parseReferenceInput(referenceInput, activeSheet, defaultSheet);
      if (!parsed) {
        setReferenceError('Enter a valid Excel cell or range reference.');
        return;
      }
      if (type === 'table' && !parsed.isRange) {
        setReferenceError('Table fields must use a range reference.');
        return;
      }
      if (!isTypeCompatibleWithShape(type, parsed.isRange)) {
        setReferenceError(
          parsed.isRange
            ? 'Range references need a list, dict or table type.'
            : 'Single-cell references need a scalar type (str, int, float, bool, date, datetime).',
        );
        return;
      }
      setReferenceError(null);

      if (isComputed) {
        onSave({ name: trimmedName, computed });
        return;
      }

      // Build the canonical field: reference, type and range-only metadata are
      // all derived here so nothing stale can survive an edit.
      onSave(applySelectionToField(
        {
          name: trimmedName,
          type,
          openEnded,
          blankRows: normalizeBlankRows(blankRows),
          tableOrientation,
          listOrientation: type?.startsWith('list[') ? initialField?.listOrientation : undefined,
          columns: type === 'table' && Object.keys(columns).length > 0 ? columns : undefined,
          columnTypes: typesOfMappedColumns(columnTypes, columns),
        },
        normalizeRange(parsed.start, parsed.end),
        { sheetName: parsed.sheetName, defaultSheet },
      ));
  };

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [onCancel]);

  return (
    <Sheet open={open} onOpenChange={(nextOpen) => { if (!nextOpen) onCancel(); }}>
      <SheetContent
        side="right"
        className="w-full border-l border-border bg-elevated p-0 text-text sm:max-w-xl"
      >
        <SheetHeader className="border-b border-border px-6 py-5 text-left">
          <SheetTitle className="text-lg font-semibold text-text">
            {title ?? (initialField ? 'Edit Field' : 'Define Field')}
          </SheetTitle>
          <SheetDescription className="font-mono text-sm text-text-secondary">
            {isRange ? 'Range' : 'Cell'} field
          </SheetDescription>
        </SheetHeader>

        <form onSubmit={handleSubmit} className="flex h-full min-h-0 flex-col">
          <div className="flex-1 space-y-4 overflow-y-auto px-6 py-5">
        <div className="block">
          <div className="mb-1 flex items-center justify-between gap-3">
            <Label className="text-sm text-text-secondary">Preview</Label>
            {!isComputed && (
              <span className="text-[11px] font-mono text-text-muted">
                {isRange ? `${rangeWidth} x ${rangeHeight}${openEnded ? '+' : ''}` : '1 x 1'}
              </span>
            )}
          </div>
          <div className="mb-2 text-xs font-mono text-text-muted">
            {parsedReference ? sheetQualifiedRef : 'Invalid reference'}
          </div>

          {isComputed ? (
            <div className="text-xs text-text-muted">
              Computed fields do not have a live result preview in the editor yet.
            </div>
          ) : valuePreview.length === 0 ? (
            <div className="text-xs text-text-muted">
              No preview available for this selection.
            </div>
          ) : (
            <>
              <div className={isRange ? 'overflow-hidden rounded-lg border border-border bg-surface' : ''}>
                {isRange ? (
                  <div className="overflow-auto">
                    <table className="min-w-full border-collapse text-xs">
                      <tbody>
                        {valuePreview.map((row, rowIndex) => (
                          <tr key={rowIndex}>
                            {row.map((cell, cellIndex) => (
                              <td
                                key={`${rowIndex}-${cellIndex}`}
                                colSpan={cell.colSpan}
                                rowSpan={cell.rowSpan}
                                className="max-w-[140px] border border-border px-2 py-1 font-mono text-text"
                              >
                                <div className="truncate">{cell.value || '\u00A0'}</div>
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div className="font-mono text-sm text-text">
                    {valuePreview[0]?.[0]?.value || <span className="text-text-muted">(empty)</span>}
                  </div>
                )}
              </div>

              {type === 'table' && isRange && mappedValuePreview.length > 0 && (
                <div className="mt-3">
                  <div className="mb-2 text-[11px] font-semibold uppercase tracking-[0.14em] text-text-muted">
                    Mapped Fields
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {mappedValuePreview.map((value) => (
                      <span
                        key={value}
                        className="rounded-md border border-border bg-surface px-2 py-1 font-mono text-[11px] text-text"
                      >
                        {value}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {hasClippedPreview && (
                <div className="mt-2 text-[11px] text-text-muted">
                  Showing the first {previewRowCount} rows and {previewColCount} columns.
                </div>
              )}
            </>
          )}
        </div>

        <div className="block">
          <Label className="mb-1 text-sm text-text-secondary">Reference</Label>
          <Input
            type="text"
            value={referenceInput}
            onChange={(e) => {
              setReferenceInput(e.target.value);
              if (referenceError) setReferenceError(null);
            }}
            placeholder={isRange ? 'Sheet1!A1:D20' : 'Sheet1!B4'}
            className={`bg-surface font-mono text-sm text-text ${referenceError ? 'border-red-400/70' : 'border-border-strong'}`}
          />
          <div className="mt-1 flex items-center justify-between gap-3">
            <span className="text-xs font-mono text-text-muted">
              {parsedReference ? `Saving as ${sheetQualifiedRef}` : 'Enter A1 or A1:D20 style references'}
            </span>
            <Button
              type="button"
              onClick={() => {
                setReferenceInput(initialReference);
                setReferenceError(null);
                setOpenEndedChoice(initialField?.openEnded ?? false);
              }}
              variant="ghost"
              size="xs"
              className="text-xs text-text-secondary hover:text-text"
            >
              Reset
            </Button>
          </div>
          {referenceError && (
            <p className="mt-2 text-xs text-red-600 dark:text-red-300">{referenceError}</p>
          )}
        </div>

        {/* Field name */}
        <div className="block">
          <Label className="mb-1 text-sm text-text-secondary">Field Name</Label>
          <div className="relative">
            <Input
              type="text"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setShowSuggestions(true);
              }}
              onFocus={() => setShowSuggestions(true)}
              onBlur={() => setTimeout(() => setShowSuggestions(false), 150)}
              placeholder="field_name"
              className="bg-surface font-mono text-sm text-text"
              autoFocus
            />
            {showSuggestions && otherVersionFieldNames.length > 0 && (() => {
              const currentSet = new Set(currentVersionFieldNames);
              const filtered = otherVersionFieldNames.filter(
                (n) => n !== name && (!name || n.toLowerCase().includes(name.toLowerCase())),
              );
              if (filtered.length === 0) return null;
              const missing = filtered.filter((n) => !currentSet.has(n));
              const existing = filtered.filter((n) => currentSet.has(n));
              const renderItem = (n: string) => (
                <Button
                  key={n}
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="w-full justify-start rounded-none px-3 text-sm font-mono text-text hover:bg-surface"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    setName(n);
                    setShowSuggestions(false);
                  }}
                >
                  {n}
                </Button>
              );
              return (
                <div className="absolute z-10 top-full left-0 right-0 mt-1 max-h-40 overflow-y-auto rounded-lg border border-border bg-elevated shadow-lg">
                  {missing.map(renderItem)}
                  {missing.length > 0 && existing.length > 0 && (
                    <div className="border-t border-border mx-2 my-1" />
                  )}
                  {existing.map(renderItem)}
                </div>
              );
            })()}
          </div>
        </div>

        {/* Computed toggle */}
        <label className="flex items-center gap-2 cursor-pointer">
          <Checkbox
            checked={isComputed}
            onCheckedChange={(checked) => setIsComputed(Boolean(checked))}
          />
          <span className="text-sm text-text-secondary">Computed field</span>
        </label>

        {isComputed ? (
          <div className="block">
            <Label className="mb-1 text-sm text-text-secondary">Expression</Label>
            <Input
              type="text"
              value={computed}
              onChange={(e) => setComputed(e.target.value)}
              placeholder='{first_name} {last_name}'
              className="bg-surface font-mono text-sm text-text"
            />
          </div>
        ) : (
          <>
            {/* Type */}
            <div className="block">
              <Label className="mb-1 text-sm text-text-secondary">Type</Label>
              <Select
                value={type}
                onValueChange={handleTypeChange}
              >
                <SelectTrigger className="w-full bg-surface text-sm text-text">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {typeOptions.map((t) => (
                    <SelectItem key={t} value={t}>
                      {t}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {typeNotice && (
                <p className="mt-1 text-[11px] text-text-muted">{typeNotice}</p>
              )}
            </div>

            {/* Open-ended range */}
            {isRange && (
              <div className="block">
                <label className="flex items-center gap-2 cursor-pointer">
                  <Checkbox
                    checked={openEnded}
                    onCheckedChange={(checked) => setOpenEndedChoice(Boolean(checked))}
                  />
                  <span className="text-sm text-text-secondary">
                    Open-ended range
                  </span>
                  <span className="text-xs text-text-muted font-mono">
                    ({formatRange(effectiveNormalized.start, effectiveNormalized.end, true)})
                  </span>
                </label>
                {openEnded && (
                  <div className="mt-2 flex items-center gap-2 pl-6">
                    <Label className="text-xs text-text-secondary">Stop after</Label>
                    <Input
                      type="number"
                      min={1}
                      step={1}
                      value={blankRows}
                      onChange={(e) => setBlankRows(normalizeBlankRows(Number(e.target.value)))}
                      className="h-8 w-16 bg-surface text-sm text-text"
                    />
                    <span className="text-xs text-text-muted">
                      consecutive blank {blankRows === 1 ? 'row' : 'rows'}
                    </span>
                  </div>
                )}
              </div>
            )}

            {/* Table columns */}
            {type === 'table' && isRange && (
              <div className="block">
                <Label className="mb-1 text-sm text-text-secondary">Orientation</Label>
                <Select
                  value={tableOrientation}
                  onValueChange={(value: string) => setTableOrientation(value as 'horizontal' | 'vertical')}
                >
                  <SelectTrigger className="w-full bg-surface text-sm text-text">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="horizontal">Horizontal (headers on top)</SelectItem>
                    <SelectItem value="vertical">Vertical (headers on left)</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            )}

            {/* Table columns */}
            {type === 'table' && isRange && tableOrientation === 'horizontal' && (
              <div>
                <span className="text-sm text-text-secondary mb-2 block">Column Mapping</span>
                <div className="space-y-2">
                  {horizontalColumnGroups.map((group) => (
                    <div key={`${group.startCol}-${group.endCol}`} className="flex items-center gap-2">
                      <span className="text-sm text-text-secondary font-mono w-12">
                        {formatColumnGroupLabel(group)}
                      </span>
                      <Input
                        type="text"
                        value={getColumnGroupValue(columns, group)}
                        onChange={(e) =>
                          setColumnEdits((prev) => setColumnGroupValue(prev, group, e.target.value))
                        }
                        placeholder="column_name"
                        className="h-8 flex-1 bg-surface font-mono text-sm text-text"
                      />
                      <ColumnTypeSelect
                        label={`Type of column ${formatColumnGroupLabel(group)}`}
                        value={getColumnGroupValue(columnTypes, group)}
                        onChange={(next) => setTypeEdits((prev) => setColumnGroupValue(prev, group, next))}
                      />
                    </div>
                  ))}
                </div>
              </div>
            )}

            {type === 'table' && isRange && tableOrientation === 'vertical' && (
              <div>
                <span className="text-sm text-text-secondary mb-2 block">Row Mapping</span>
                <div className="space-y-2">
                  {Array.from(
                    { length: effectiveNormalized.end.row - effectiveNormalized.start.row + 1 },
                    (_, i) => {
                      const rowNumber = effectiveNormalized.start.row + i + 1;
                      const rowKey = String(rowNumber);
                      return (
                        <div key={rowKey} className="flex items-center gap-2">
                          <span className="text-sm text-text-secondary font-mono w-10">
                            {rowNumber}:
                          </span>
                          <Input
                            type="text"
                            value={columns[rowKey] ?? ''}
                            onChange={(e) =>
                              setColumnEdits((prev) => ({
                                ...prev,
                                [rowKey]: e.target.value,
                              }))
                            }
                            placeholder="field_name"
                            className="h-8 flex-1 bg-surface font-mono text-sm text-text"
                          />
                          <ColumnTypeSelect
                            label={`Type of row ${rowNumber}`}
                            value={columnTypes[rowKey] ?? ''}
                            onChange={(next) => setTypeEdits((prev) => ({ ...prev, [rowKey]: next }))}
                          />
                        </div>
                      );
                    },
                  )}
                </div>
              </div>
            )}
          </>
        )}
          </div>

          <SheetFooter className="border-t border-border bg-elevated px-6 py-4 sm:flex-row sm:justify-end">
            <Button type="button" variant="ghost" onClick={onCancel}>
              Cancel
            </Button>
            <Button type="submit" disabled={!name.trim()}>
              {initialField ? 'Update Field' : 'Add Field'}
            </Button>
          </SheetFooter>
        </form>
      </SheetContent>
    </Sheet>
  );
}
