import { letterToColIndex } from './addressing';
import type { SheetData } from './excel';
import { readAs } from './marks';

const IDENTIFIER = /(^|_)(id|code|no|number|barcode|batch|lot)$/;

/**
 * Guess the type of each named column from the rows below the header.
 *
 * A guess needs every filled cell to agree, so a column of mixed values gets none. Numbers are
 * `float`, also when this workbook only holds whole ones, because the next may not.
 */
export function guessColumnTypes(
  sheetData: SheetData | null,
  columns: Record<string, string>,
  headerRow: number,
  endRow: number,
): Record<string, string> {
  const types: Record<string, string> = {};
  if (!sheetData) return types;
  for (const [key, name] of Object.entries(columns)) {
    if (!name || !/^[A-Z]+$/.test(key)) continue;
    const col = letterToColIndex(key);
    const found = new Set<string>();
    for (let row = headerRow + 1; row <= Math.min(endRow, sheetData.rows - 1); row += 1) {
      const cell = sheetData.cells[row]?.[col];
      if (cell == null || cell.value === null || cell.value === '') continue;
      if (typeof cell.value === 'number') found.add('float');
      else if (typeof cell.value === 'boolean') found.add('bool');
      else if (readAs(cell.value, 'date') !== null) found.add(/h/i.test(cell.style?.numFmt ?? '') || /\d:\d/.test(cell.value) ? 'datetime' : 'date');
      else found.add('');
    }
    const [type] = found;
    if (found.size === 1 && type) types[key] = type === 'float' && IDENTIFIER.test(name) ? 'str' : type;
  }
  return types;
}
