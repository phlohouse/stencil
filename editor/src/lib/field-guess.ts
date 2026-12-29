/** What a new mark is probably called, from the words around it on the sheet. */
import { colIndexToLetter } from './addressing';
import type { SheetData } from './excel';
import { slugify } from './field-naming';
import { filterMappingKeysToRange } from './field-refs';
import type { Selection } from './types';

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

/** A name for a table without a title: its sheet's, where it is all there is, or its first heading. */
export function tableName(sheet: SheetData, row: number, col: number): string {
  const own = row === 0 ? slugify(sheet.name) : '';
  if (own && !/^(sheet|table|tabelle|feuil|hoja|blad|foglio|planilha)?_?\d*$/.test(own)) return own;
  const heading = sheet.data[row]?.[col];
  const first = typeof heading === 'string' ? slugify(heading) : '';
  return first ? `${first}_table` : 'table';
}

export function suggestFieldName(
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

export function guessTableColumns(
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

export function getHorizontalColumnGroups(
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

export function formatColumnGroupLabel(group: ColumnGroup): string {
  const start = colIndexToLetter(group.startCol);
  const end = colIndexToLetter(group.endCol);
  return group.startCol === group.endCol ? `${start}:` : `${start}-${end}:`;
}

export function getColumnGroupValue(columns: Record<string, string>, group: ColumnGroup): string {
  return columns[colIndexToLetter(group.startCol)] ?? '';
}

export function setColumnGroupValue(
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

export function findBestTableHeaderRow(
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
export function buildColumnMapping({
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
