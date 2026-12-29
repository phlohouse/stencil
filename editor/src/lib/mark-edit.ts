/** Changes to one mark: where it is, what a new one reads, and the columns of a table. */
import {
  colIndexToLetter,
  isRangeSelection,
  letterToColIndex,
  normalizeRange,
  parseAddress,
} from './addressing';
import { guessColumnTypes } from './column-types';
import { getSheetData, type CellValue, type SheetData, type Workbook } from './excel';
import { buildColumnMapping, findBestTableHeaderRow, getHorizontalColumnGroups, suggestFieldName, tableName } from './field-guess';
import { slugify } from './field-naming';
import { nextFieldName, nextFreeName } from './field-order';
import { applySelectionToField, filterMappingKeysToRange, typeForShape } from './field-refs';
import { readAs, SCALARS } from './marks';
import { resolveOpenEndedEndRow } from './open-ended';
import type { CellAddress, Selection, StencilField } from './types';

export interface Region {
  sheet: string;
  start: CellAddress;
  end: CellAddress;
}

function splitRef(ref: string, defaultSheet: string): { sheet: string; cells: string } {
  const at = ref.lastIndexOf('!');
  return at < 0 ? { sheet: defaultSheet, cells: ref } : { sheet: ref.slice(0, at), cells: ref.slice(at + 1) };
}

/** The cells that a field reads in this workbook, or null for one that reads none. */
export function regionOf(field: StencilField, workbook: Workbook | null, defaultSheet: string): Region | null {
  const ref = field.cell ?? field.range;
  if (!ref || /^(header|footer):/i.test(splitRef(ref, '').cells)) return null;
  const { sheet, cells } = splitRef(ref, defaultSheet);
  const [first, last] = cells.toUpperCase().split(':');
  try {
    const start = parseAddress(first);
    if (!last) return { sheet, start, end: start };
    if (/\d$/.test(last)) return { sheet, ...normalizeRange(start, parseAddress(last)) };
    const col = letterToColIndex(last);
    let row = start.row;
    try {
      if (workbook) {
        row = resolveOpenEndedEndRow(getSheetData(workbook, sheet), {
          startRow: start.row,
          startCol: start.col,
          endCol: col,
          blankRows: field.blankRows,
        });
      }
    } catch { /* The workbook has no such sheet, so the first row is all that is known. */ }
    return { sheet, start, end: { col, row } };
  } catch {
    return null;
  }
}

export function isAcross(field: StencilField): boolean {
  return field.type === 'table' && field.tableOrientation !== 'vertical';
}

/** Whether the first row of the range names most of its columns, as the reader sees it too. */
function firstRowRepeats(columns: Record<string, string>, sheet: SheetData, row: number): boolean {
  let filled = 0;
  let same = 0;
  for (const [key, name] of Object.entries(columns)) {
    const text = String(sheet.data[row]?.[letterToColIndex(key)] ?? '').trim();
    if (!text) continue;
    filled += 1;
    if (slugify(text) === slugify(name)) same += 1;
  }
  return same >= 2 && same * 2 >= filled;
}

/** The row that holds the headings of a table, or null for one without them. */
export function headingRow(field: StencilField, region: Region, sheet: SheetData): number | null {
  if (!isAcross(field)) return null;
  if (field.header ?? firstRowRepeats(field.columns ?? {}, sheet, region.start.row)) return region.start.row;
  return field.header === false ? null : region.start.row > 0 ? region.start.row - 1 : null;
}

/** The rows of a table that hold values. */
export function firstValueRow(field: StencilField, region: Region, sheet: SheetData): number {
  return headingRow(field, region, sheet) === region.start.row ? region.start.row + 1 : region.start.row;
}

/**
 * Says of every column whether it is read and under which name, and whether the first row holds
 * the headings. So a column can be renamed without its heading turning into a row of values.
 */
export function tidyTable(field: StencilField, region: Region, sheet: SheetData): StencilField {
  if (!isAcross(field)) return field;
  const given = field.columns ?? {};
  const header = field.header ?? firstRowRepeats(given, sheet, region.start.row);
  const columns: Record<string, string> = {};
  const leftOut = new Set(field.leftOut ?? []);
  for (const group of getHorizontalColumnGroups(region, sheet, region.start.row)) {
    const keys = Array.from({ length: group.endCol - group.startCol + 1 }, (_, i) => colIndexToLetter(group.startCol + i));
    if (keys.every((key) => leftOut.has(key))) continue;
    let name = given[keys[0]];
    if (!name) {
      const hasValues = sheet.data
        .slice(region.start.row + (header ? 1 : 0), region.end.row + 1)
        .some((row) => row?.[group.startCol] != null && row[group.startCol] !== '');
      if (!hasValues || given[keys[0]] === '') {
        keys.forEach((key) => leftOut.add(key));
        continue;
      }
      name = `column_${keys[0].toLowerCase()}`;
    }
    const taken = Object.values(columns);
    const free = nextFreeName(taken, name);
    keys.forEach((key) => { columns[key] = free; });
  }
  if (Object.keys(columns).length === 0) return field;
  const types = Object.entries(field.columnTypes ?? {}).filter(([key]) => columns[key]);
  return {
    ...field,
    header,
    columns,
    columnTypes: types.length > 0 ? Object.fromEntries(types) : undefined,
    leftOut: leftOut.size > 0 ? [...leftOut].sort((a, b) => letterToColIndex(a) - letterToColIndex(b)) : undefined,
  };
}

/** The types of a table's columns, for those whose cells all agree. */
export function withColumnTypes(field: StencilField, region: Region, sheet: SheetData): StencilField {
  if (!isAcross(field) || !field.columns) return field;
  const types = guessColumnTypes(sheet, field.columns, firstValueRow(field, region, sheet) - 1, region.end.row);
  return Object.keys(types).length > 0 ? { ...field, columnTypes: types } : field;
}

/** The type that reads every one of these values. Numbers that look whole may not be, next time. */
function typeOf(values: CellValue[]): string {
  const filled = values.filter((value) => value !== null && value !== '');
  if (filled.length === 0) return 'str';
  if (filled.every((value) => typeof value === 'number')) return filled.length === 1 && Number.isInteger(filled[0]) ? 'int' : 'float';
  if (filled.every((value) => typeof value === 'boolean')) return 'bool';
  return ['date', 'datetime'].find((type) => filled.every((value) => readAs(value, type) !== null)) ?? 'str';
}

export type NewKind = 'table' | 'list' | 'value';

export function kindsOf(selection: Selection): NewKind[] {
  if (!isRangeSelection(selection.start, selection.end)) return ['value'];
  return selection.start.row === selection.end.row ? ['list'] : selection.start.col === selection.end.col ? ['list', 'table'] : ['table', 'list'];
}

/** The heading on top of a list, when someone chose it together with the values. */
function listHeading({ start, end }: Selection, sheet: SheetData): string | null {
  if (start.col !== end.col || end.row - start.row < 2) return null;
  const top = sheet.data[start.row]?.[start.col];
  if (typeof top !== 'string' || !/^[a-z]/i.test(top.trim())) return null;
  const rest = sheet.data.slice(start.row + 1, end.row + 1).map((row) => row?.[start.col] ?? null).filter((value) => value !== null && value !== '');
  const bold = (row: number) => Boolean(sheet.cells[row]?.[start.col]?.style?.bold);
  const differs = rest.every((value) => typeof value !== 'string')
    || (!/\d/.test(top) && rest.every((value) => /\d/.test(String(value))))
    || (bold(start.row) && !bold(start.row + 1));
  return rest.length > 0 && differs ? top : null;
}

/** A mark for cells that someone chose, with a name and types taken from the sheet. */
export function newMark(
  selection: Selection,
  kind: NewKind,
  sheet: SheetData,
  defaultSheet: string,
  existing: StencilField[],
  otherNames: string[] = [],
): StencilField {
  let at = normalizeRange(selection.start, selection.end);
  const isRange = kind !== 'value';
  const heading = kind === 'list' ? listHeading(at, sheet) : null;
  if (heading !== null) at = { ...at, start: { ...at.start, row: at.start.row + 1 } };
  const own = kind === 'value' ? /^([a-z][a-z .:]*?)[\s.:-]*\d/i.exec(String(sheet.data[at.start.row]?.[at.start.col] ?? ''))?.[1] : undefined;
  const name = nextFieldName(
    existing,
    suggestFieldName(at, sheet, isRange, otherNames) || slugify(own ?? '') || (kind === 'table' ? tableName(sheet, at.start.row, at.start.col) : 'value'),
  );
  const place = { sheetName: sheet.name, defaultSheet };
  if (kind !== 'table') {
    const values = sheet.data.slice(at.start.row, at.end.row + 1).flatMap((row) => (row ?? []).slice(at.start.col, at.end.col + 1));
    const type = typeOf(values);
    const several = at.start.col !== at.end.col && at.start.row !== at.end.row;
    return applySelectionToField(
      { name, type: isRange ? typeForShape(type, true) : type, listOrientation: isRange && several ? 'grid' : undefined },
      at,
      place,
    );
  }
  const start = { col: at.start.col, row: findBestTableHeaderRow(at, sheet) };
  return shapeTable({ name, type: 'table', openEnded: true }, { sheet: sheet.name, start, end: at.end }, sheet, defaultSheet, {});
}

function shapeTable(
  field: StencilField,
  region: Region,
  sheet: SheetData,
  defaultSheet: string,
  keep: Record<string, string>,
): StencilField {
  const placed = applySelectionToField(field, region, { sheetName: region.sheet, defaultSheet });
  const columns = buildColumnMapping({
    isTable: true, isRange: true, tableOrientation: 'horizontal', range: region, sheetData: sheet, edits: {},
  });
  const headed = Object.values(columns).filter(Boolean).length >= 1
    && findBestTableHeaderRow(region, sheet) === region.start.row
    && Object.keys(columns).some((key) => typeof sheet.data[region.start.row]?.[letterToColIndex(key)] === 'string');
  const whole = { ...region, end: regionEnd(placed, region, sheet) };
  return withColumnTypes(
    tidyTable({ ...placed, header: field.header ?? headed, columns: { ...(headed ? columns : {}), ...keep } }, whole, sheet),
    whole,
    sheet,
  );
}

function regionEnd(field: StencilField, region: Region, sheet: SheetData): CellAddress {
  if (!field.openEnded) return region.end;
  return {
    col: region.end.col,
    row: resolveOpenEndedEndRow(sheet, {
      startRow: region.start.row, startCol: region.start.col, endCol: region.end.col, blankRows: field.blankRows,
    }),
  };
}

/** A mark that someone dragged to other cells. A table keeps the names of the columns it still has. */
export function resizeMark(
  field: StencilField,
  from: Region,
  selection: Selection,
  sheet: SheetData,
  defaultSheet: string,
): StencilField {
  const to = { sheet: from.sheet, ...normalizeRange(selection.start, selection.end) };
  // Someone who drags the lower edge says where the rows end.
  const openEnded = field.openEnded && to.end.row === from.end.row;
  const next = { ...field, openEnded };
  const isRange = isRangeSelection(to.start, to.end);
  if (!isAcross(field) || !isRange) {
    return applySelectionToField(next, to, { sheetName: from.sheet, defaultSheet, sourceRange: from });
  }
  const columns = filterMappingKeysToRange(field.columns ?? {}, to);
  const kept = field.leftOut?.filter((key) => letterToColIndex(key) >= to.start.col && letterToColIndex(key) <= to.end.col);
  const sameTop = to.start.row === from.start.row;
  const heading = headingRow(field, from, sheet);
  const table = shapeTable(
    { ...next, header: sameTop ? field.header : heading !== null && to.start.row > heading ? false : undefined, columns: undefined, columnTypes: undefined, leftOut: kept },
    to,
    sheet,
    defaultSheet,
    columns,
  );
  const types = { ...table.columnTypes, ...filterMappingKeysToRange(field.columnTypes ?? {}, to) };
  return { ...table, columnTypes: Object.keys(types).length > 0 ? types : undefined };
}

/** The letters of the column that a cell is in: several, where its heading is merged. */
export function columnKeys(region: Region, sheet: SheetData, heading: number | null, col: number): string[] {
  const group = getHorizontalColumnGroups(region, sheet, heading ?? region.start.row)
    .find(({ startCol, endCol }) => col >= startCol && col <= endCol) ?? { startCol: col, endCol: col };
  return Array.from({ length: group.endCol - group.startCol + 1 }, (_, i) => colIndexToLetter(group.startCol + i));
}

/** Gives a column a name and a type, or leaves it out when the name is null. */
export function setColumn(field: StencilField, keys: string[], name: string | null, type?: string): StencilField {
  const columns = { ...field.columns };
  const types = { ...field.columnTypes };
  const leftOut = new Set(field.leftOut ?? []);
  for (const key of keys) {
    delete types[key];
    if (name === null) {
      delete columns[key];
      leftOut.add(key);
      continue;
    }
    leftOut.delete(key);
    columns[key] = name;
    if (type) types[key] = type;
  }
  return {
    ...field,
    columns,
    columnTypes: Object.keys(types).length > 0 ? types : undefined,
    leftOut: leftOut.size > 0 ? [...leftOut] : undefined,
  };
}

/** The types that read all of these values, each with what it makes of the first, and the usual ones that don't. */
export function readingsOf(values: CellValue[]): Array<{ type: string; reads: string | null }> {
  const filled = values.filter((value) => value !== null && value !== '');
  const all = SCALARS.map((type) => ({
    type,
    reads: filled.every((value) => readAs(value, type) !== null) ? readAs(filled[0] ?? null, type) : null,
  }));
  return [...all.filter(({ reads }) => reads !== null), ...all.filter(({ type, reads }) => reads === null && ['float', 'date'].includes(type))];
}
