/** Marks the likely values of a workbook, and says which of them a person should look at. */
import { colIndexToLetter, parseAddress } from './addressing';
import { getCellValue, getSheetData, getSheetNames, type CellValue, type SheetData, type Workbook } from './excel';
import { tableName } from './field-guess';
import { nextFieldName } from './field-order';
import { regionOf, tidyTable, withColumnTypes } from './mark-edit';
import { readAs } from './marks';
import { scanWorkbookForSuggestions, type SchemaSuggestion } from './suggestions';
import type { StencilField } from './types';

export interface AutoMarks {
  fields: StencilField[];
  /** The cell that tells this form from others, with what it says. */
  known: { cell: string; value: string } | null;
  /** What to ask about a mark, by its name. */
  doubts: Record<string, string>;
}

/** A name for a version of the form, or a number of one batch: only the first is the same in each. */
const SAME_IN_EACH = /\b(version|template|revision|rev)\b/i;
const SURE = 0.7;

function splitRef(ref: string, defaultSheet: string): { sheet: string; cell: string } {
  const at = ref.lastIndexOf('!');
  return at < 0 ? { sheet: defaultSheet, cell: ref } : { sheet: ref.slice(0, at), cell: ref.slice(at + 1) };
}

function doubtAbout(suggestion: SchemaSuggestion, field: StencilField, value: CellValue): string | null {
  if (suggestion.kind === 'table') {
    return suggestion.score < SURE ? 'Is this a table, with its headings in the first row?' : null;
  }
  if (field.type === 'int') return 'Is this a number, or a label that happens to look like one?';
  if (typeof value === 'string' && /^\d{1,2}[/.]\d{1,2}[/.]\d{2,4}$/.test(value.trim())) {
    return 'This is a date that someone typed as text, so the day and the month could be either way round.';
  }
  if (suggestion.score < SURE) return 'Is this a value that people fill in?';
  return null;
}

/** The first label on the first sheet, for a form that has no title. Its words are always there. */
function firstLabel(suggestions: SchemaSuggestion[], sheet: SheetData): AutoMarks['known'] {
  const labels = suggestions.flatMap((suggestion) => {
    if (suggestion.sheetName !== sheet.name || !suggestion.bounds) return [];
    const { startRow, startCol } = suggestion.bounds;
    const spots = suggestion.kind === 'table'
      ? [[startRow, startCol]]
      : suggestion.kind === 'field' ? [[startRow, startCol - 1], [startRow - 1, startCol]] : [];
    const words = suggestion.kind === 'table' ? suggestion.headers[0] : suggestion.kind === 'field' ? suggestion.sourceLabel : '';
    return spots
      .filter(([row, col]) => typeof sheet.data[row]?.[col] === 'string' && String(sheet.data[row][col]).startsWith(words))
      .map(([row, col]) => ({ row, col }));
  });
  const [at] = labels.sort((a, b) => a.row - b.row || a.col - b.col);
  return at
    ? { cell: `${colIndexToLetter(at.col)}${at.row + 1}`, value: String(sheet.data[at.row][at.col]).trim() }
    : null;
}

/** Marks what is not marked yet. */
export function autoMark(workbook: Workbook, existing: StencilField[] = []): AutoMarks {
  const defaultSheet = getSheetNames(workbook)[0] ?? '';
  const suggestions = scanWorkbookForSuggestions(workbook, {
    existingFields: existing,
    tellsApart: SAME_IN_EACH,
  });
  const fields: StencilField[] = [];
  const doubts: Record<string, string> = {};
  let known: AutoMarks['known'] = null;
  for (const suggestion of suggestions) {
    if (suggestion.kind === 'discriminator') {
      known ??= { cell: suggestion.cellRef, value: suggestion.discriminatorValue };
      continue;
    }
    let field = suggestion.field;
    const sheet = getSheetData(workbook, suggestion.sheetName);
    let value: CellValue = null;
    const region = field.type === 'table' ? regionOf(field, workbook, defaultSheet) : null;
    if (region) {
      field = withColumnTypes(tidyTable(field, region, sheet), region, sheet);
      if (region.start.row === 0) field = { ...field, name: tableName(sheet, 0, region.start.col) };
    }
    if (field.cell) {
      const ref = splitRef(field.cell, defaultSheet);
      value = getCellValue(workbook, ref.sheet, ref.cell);
      // A type that does not read this workbook's own value would stop the first load.
      if (field.type && readAs(value, field.type) === null) field = { ...field, type: undefined };
    }
    field = { ...field, name: nextFieldName([...existing, ...fields], field.name) };
    const doubt = doubtAbout(suggestion, field, value);
    if (doubt) doubts[field.name] = doubt;
    fields.push(field);
  }
  if (defaultSheet) known ??= firstLabel(suggestions, getSheetData(workbook, defaultSheet));
  return { fields: inSheetOrder(fields, workbook), known, doubts };
}

/** Values before tables, each from the top left, as someone reads the sheet. */
function inSheetOrder(fields: StencilField[], workbook: Workbook): StencilField[] {
  const names = getSheetNames(workbook);
  const key = (field: StencilField) => {
    const { sheet, cell } = splitRef(field.cell ?? field.range ?? 'A1', names[0] ?? '');
    const { row, col } = parseAddress(cell.split(':')[0]);
    return [field.type === 'table' ? 1 : 0, names.indexOf(sheet), row, col];
  };
  return fields
    .map((field) => ({ field, at: key(field) }))
    .sort((a, b) => a.at.map((n, i) => n - b.at[i]).find((n) => n !== 0) ?? 0)
    .map(({ field }) => field);
}
