/** Finds where the marks of one kind of a form belong in a workbook with another layout. */
import { colIndexToLetter, letterToColIndex } from './addressing';
import { getSheetData, getSheetNames, type SheetData, type Workbook } from './excel';
import { slugify } from './field-naming';
import { applySelectionToField } from './field-refs';
import { headingRow, isAcross, regionOf, tidyTable, type Region } from './mark-edit';
import { refOf, type Doubts } from './picked';
import type { CellAddress, StencilField } from './types';

type Side = 'left' | 'above';
const SIDES: Side[] = ['left', 'above'];

/** The nearest words to the left of a cell, or right above it: what the form calls the value. */
function labelOf(sheet: SheetData, at: CellAddress, side: Side): { text: string; cell: CellAddress } | null {
  let { col, row } = at;
  do {
    if (side === 'left') col -= 1;
    else row -= 1;
    const value = sheet.data[row]?.[col];
    if (value !== null && value !== undefined && value !== '') {
      const text = typeof value === 'string' ? slugify(value) : '';
      return text ? { text, cell: { col, row } } : null;
    }
  } while (side === 'left' && col > 0 && at.col - col < 3);
  return null;
}

function sheetOf(workbook: Workbook | null, name: string): SheetData | null {
  return workbook?.getWorksheet(name) ? getSheetData(workbook, name) : null;
}

/** Every place with one of these words, nearest first. */
function findWords(sheet: SheetData, words: Set<string>, near: CellAddress): CellAddress[] {
  const found: CellAddress[] = [];
  sheet.data.forEach((cells, row) => cells?.forEach((value, col) => {
    if (typeof value === 'string' && words.has(slugify(value))) found.push({ col, row });
  }));
  const far = (cell: CellAddress) => Math.abs(cell.row - near.row) + Math.abs(cell.col - near.col);
  return found.sort((a, b) => far(a) - far(b));
}

function followValue(field: StencilField, region: Region, sheet: SheetData, before: SheetData | null, defaultSheet: string): {
  field: StencilField;
  question?: string;
} {
  const labels = SIDES.map((side) => ({ side, ...(before && labelOf(before, region.start, side)) }));
  const known = labels.find(({ side, text }) => text && (text === field.name || side === 'left')) ?? labels.find(({ text }) => text);
  const words = new Set([field.name, ...(known?.text ? [known.text] : [])]);
  if (SIDES.some((side) => words.has(labelOf(sheet, region.start, side)?.text ?? ''))) return { field };

  const from = known?.cell ?? region.start;
  const places = findWords(sheet, words, from).flatMap((label) => {
    // As far from its label as it was, or else the first cell beside or under it.
    const steps = known?.cell
      ? [{ col: region.start.col - known.cell.col, row: region.start.row - known.cell.row }]
      : [{ col: 1, row: 0 }, { col: 0, row: 1 }];
    return steps
      .map((step) => ({ col: label.col + step.col, row: label.row + step.row }))
      .filter(({ col, row }) => sheet.data[row]?.[col] !== null && sheet.data[row]?.[col] !== undefined)
      .slice(0, 1);
  });
  const [place] = places;
  if (!place) {
    return { field, question: `Nothing on this sheet is called ${field.name} any more. Is this still the right place?` };
  }
  const end = { col: place.col + region.end.col - region.start.col, row: place.row + region.end.row - region.start.row };
  const moved = applySelectionToField(field, { start: place, end }, { sheetName: region.sheet, defaultSheet, sourceRange: region });
  return places.length > 1 ? { field: moved, question: `More than one place is called ${field.name}. Is this the right one?` } : { field: moved };
}

function followTable(field: StencilField, region: Region, sheet: SheetData, before: SheetData | null, defaultSheet: string): {
  field: StencilField;
  question?: string;
} {
  const oldHeading = headingRow(field, region, before ?? sheet);
  // Each column, by the words of its heading. Without the old workbook its name has to do.
  const wanted = Object.entries(field.columns ?? {}).map(([key, name]) => {
    const text = before && oldHeading !== null ? before.data[oldHeading]?.[letterToColIndex(key)] : null;
    return { key, name, words: new Set([name, ...(typeof text === 'string' ? [slugify(text)] : [])]) };
  });
  let best: { row: number; at: Map<string, number> } | null = null;
  for (let row = 0; row < sheet.rows; row += 1) {
    const at = new Map<string, number>();
    for (const { key, words } of wanted) {
      const col = (sheet.data[row] ?? []).findIndex((value, index) => (
        typeof value === 'string' && words.has(slugify(value)) && ![...at.values()].includes(index)
      ));
      if (col >= 0) at.set(key, col);
    }
    const nearer = best && Math.abs(row - region.start.row) < Math.abs(best.row - region.start.row);
    if (at.size * 2 >= wanted.length && at.size > 0 && (!best || at.size > best.at.size || (at.size === best.at.size && nearer))) best = { row, at };
  }
  if (!best) return { field, question: 'The headings of this table are not on the sheet any more. Is this still the right place?' };

  const found = best;
  const inside = oldHeading === region.start.row;
  const cols = [...found.at.values()];
  const start = { col: Math.min(...cols), row: inside ? found.row : found.row + 1 };
  // Columns that were added after the last one, up to the first empty heading.
  let last = Math.max(...cols);
  while (typeof sheet.data[found.row]?.[last + 1] === 'string' && sheet.data[found.row][last + 1] !== '') last += 1;
  const end = { col: last, row: start.row + region.end.row - region.start.row };
  const columns: Record<string, string> = {};
  const columnTypes: Record<string, string> = {};
  for (const { key, name } of wanted) {
    const col = found.at.get(key);
    if (col === undefined) continue;
    columns[colIndexToLetter(col)] = name;
    if (field.columnTypes?.[key]) columnTypes[colIndexToLetter(col)] = field.columnTypes[key];
  }
  const leftOut: string[] = [];
  for (let col = start.col; col <= last; col += 1) {
    const letter = colIndexToLetter(col);
    const heading = sheet.data[found.row]?.[col];
    if (columns[letter] || typeof heading !== 'string' || !heading.trim()) continue;
    const wasOut = field.leftOut?.some((key) => {
      const old = before && oldHeading !== null ? before.data[oldHeading]?.[letterToColIndex(key)] : null;
      return typeof old === 'string' && slugify(old) === slugify(heading);
    });
    if (wasOut) leftOut.push(letter);
    else columns[letter] = slugify(heading);
  }
  const placed = applySelectionToField(
    { ...field, columns: undefined, columnTypes: undefined, leftOut: undefined },
    { start, end },
    { sheetName: region.sheet, defaultSheet },
  );
  const next = tidyTable({
    ...placed,
    header: inside ? true : field.header,
    columns,
    columnTypes: Object.keys(columnTypes).length > 0 ? columnTypes : undefined,
    leftOut: leftOut.length > 0 ? leftOut : undefined,
  }, { sheet: region.sheet, start, end }, sheet);
  const gone = wanted.filter(({ key }) => !found.at.has(key)).map(({ name }) => name);
  return gone.length > 0
    ? { field: next, question: `This table has no ${gone.length > 1 ? 'columns' : 'column'} called ${gone.join(', ')} any more. Is that right?` }
    : { field: next };
}

/**
 * Moves each mark to where its label is in the new workbook. Give the workbook that the marks were
 * made on when there is one: then the words next to a value count too, not only its name.
 */
export function followMarks(fields: StencilField[], before: Workbook | null, after: Workbook): {
  fields: StencilField[];
  questions: Doubts;
} {
  const defaultSheet = getSheetNames(after)[0] ?? '';
  const oldDefault = before ? getSheetNames(before)[0] ?? '' : defaultSheet;
  const questions: Record<string, string> = {};
  const moved = fields.map((field) => {
    const old = regionOf(field, before ?? after, oldDefault);
    if (!old) return field;
    const region = old.sheet === oldDefault ? { ...old, sheet: defaultSheet } : old;
    const sheet = sheetOf(after, region.sheet);
    if (!sheet) {
      questions[refOf(field)] = `This workbook has no sheet called ${region.sheet}.`;
      return field;
    }
    const was = sheetOf(before, old.sheet);
    const next = isAcross(field)
      ? followTable(field, region, sheet, was, defaultSheet)
      : followValue(field, region, sheet, was, defaultSheet);
    if (next.question) questions[refOf(next.field)] = next.question;
    return next.field;
  });
  return { fields: moved, questions };
}
