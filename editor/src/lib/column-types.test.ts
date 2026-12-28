import { describe, expect, it } from 'vitest';
import { guessColumnTypes } from './column-types';
import type { CellValue, SheetData } from './excel';

function sheet(rows: CellValue[][], formats: Record<number, string> = {}): SheetData {
  return {
    name: 'Sheet1',
    data: rows,
    cells: rows.map((row) => row.map((value, col) => ({ value, style: { numFmt: formats[col] } }))),
    rows: rows.length,
    cols: rows[0].length,
    hiddenCols: [],
    colWidths: [],
  };
}

describe('guessColumnTypes', () => {
  const columns = { A: 'sample_id', B: 'value', C: 'measured', D: 'mixed', E: 'passed', F: 'started' };
  const formats = { 2: 'dd/mm/yyyy', 5: 'yyyy-mm-dd hh:mm' };

  it('types the columns whose filled cells agree', () => {
    const data = sheet([
      ['Sample ID', 'Value', 'Measured', 'Mixed', 'Passed', 'Started'],
      [101, 4, '01/02/2026', 3, true, '01/02/2026'],
      [102, null, '02/02/2026', 'n/a', false, '02/02/2026'],
      [103, 'Total', 'signed off', 1, 'yes', 'later'],
    ], formats);
    expect(guessColumnTypes(data, columns, 0, 2)).toEqual({
      A: 'str', B: 'float', C: 'date', E: 'bool', F: 'datetime',
    });
  });

  it('leaves empty columns, unnamed columns and rows of a vertical table alone', () => {
    const data = sheet([['A', 'B'], [null, 1]]);
    expect(guessColumnTypes(data, { A: 'a', B: '', 2: 'c' }, 0, 1)).toEqual({});
    expect(guessColumnTypes(null, { A: 'a' }, 0, 1)).toEqual({});
  });
});
