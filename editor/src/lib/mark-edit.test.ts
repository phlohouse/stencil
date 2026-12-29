import { describe, expect, it } from 'vitest';
import type { CellValue, SheetData } from './excel';
import { headingRow, kindsOf, newMark, readingsOf, resizeMark, setColumn, tidyTable } from './mark-edit';
import type { Selection, StencilField } from './types';

const ROWS: CellValue[][] = [
  ['Results', null, null, null],
  ['Test', 'Result', null, 'Units'],
  ['ALT', 31, 'x', 'U/L'],
  ['AST', 27.5, null, 'U/L'],
  [null, null, null, null],
  ['Reviewed', 'yes', null, null],
];

const sheet: SheetData = {
  name: 'Lab',
  data: ROWS,
  cells: ROWS.map((row) => row.map((value) => ({ value }))),
  rows: ROWS.length,
  cols: 4,
  hiddenCols: [],
  colWidths: [],
};

function cells(startCol: number, startRow: number, endCol = startCol, endRow = startRow): Selection {
  return { start: { col: startCol, row: startRow }, end: { col: endCol, row: endRow } };
}

const table = () => newMark(cells(0, 1, 3, 3), 'table', sheet, 'Lab', []);

describe('newMark', () => {
  it('reads one cell under the label beside it, with a type that fits', () => {
    expect(newMark(cells(1, 5), 'value', sheet, 'Lab', [])).toMatchObject({ name: 'reviewed', cell: 'B6', type: 'str' });
    expect(newMark(cells(1, 5), 'value', sheet, 'Lab', [{ name: 'reviewed', cell: 'A9' }]).name).toBe('reviewed_2');
  });

  it('names every column that holds values, also one without a heading', () => {
    expect(table()).toMatchObject({
      range: 'A2:D',
      openEnded: true,
      header: true,
      columns: { A: 'test', B: 'result', C: 'column_c', D: 'units' },
      columnTypes: { B: 'float' },
    });
  });

  it('keeps the heading of a list out of its values', () => {
    expect(newMark(cells(1, 1, 1, 3), 'list', sheet, 'Lab', [])).toMatchObject({ name: 'result', range: 'B3:B4', type: 'list[float]' });
    expect(newMark(cells(0, 1, 0, 3), 'list', sheet, 'Lab', [])).toMatchObject({ range: 'A2:A4' });
  });

  it('calls a table without a title after its sheet or its first heading', () => {
    const plain = { ...sheet, name: 'Results 2', data: ROWS.slice(1), cells: sheet.cells.slice(1), rows: 5 };
    expect(newMark(cells(0, 0, 3, 2), 'table', plain, 'Lab', []).name).toBe('results_2');
    expect(newMark(cells(0, 0, 3, 2), 'table', { ...plain, name: 'Sheet1' }, 'Lab', []).name).toBe('test_table');
  });

  it('offers what the chosen cells can be', () => {
    expect(kindsOf(cells(1, 1))).toEqual(['value']);
    expect(kindsOf(cells(1, 1, 1, 4))).toEqual(['list', 'table']);
    expect(kindsOf(cells(1, 1, 2, 4))).toEqual(['table', 'list']);
  });
});

describe('a table', () => {
  const region = { sheet: 'Lab', ...cells(0, 1, 3, 3) };

  it('keeps its heading when every column gets another name', () => {
    let field = table();
    for (const key of ['A', 'B', 'C', 'D']) field = setColumn(field, [key], `mine_${key.toLowerCase()}`);
    expect(field.header).toBe(true);
    expect(headingRow(field, region, sheet)).toBe(1);
  });

  it('leaves a column out, and reads it again', () => {
    const without = setColumn(table(), ['C'], null);
    expect(without.columns).toEqual({ A: 'test', B: 'result', D: 'units' });
    expect(tidyTable(without, region, sheet).leftOut).toEqual(['C']);
    expect(setColumn(without, ['C'], 'note', 'str')).toMatchObject({ leftOut: undefined, columnTypes: { B: 'float', C: 'str' } });
  });

  it('keeps the names of the columns it still has when it is resized', () => {
    const field = setColumn(table(), ['B'], 'outcome');
    const next = resizeMark(field, region, cells(1, 1, 3, 3), sheet, 'Lab');
    expect(next).toMatchObject({ range: 'B2:D', openEnded: true, header: true, columns: { B: 'outcome', C: 'column_c', D: 'units' } });
  });

  it('ends where someone drags its lower edge to', () => {
    const next = resizeMark(table(), region, cells(0, 1, 3, 2), sheet, 'Lab');
    expect(next).toMatchObject({ range: 'A2:D3', openEnded: false });
  });

  it('has no heading once its first row is a row of values', () => {
    const next = resizeMark(table(), region, cells(0, 2, 3, 3), sheet, 'Lab') as StencilField;
    expect(next).toMatchObject({ range: 'A3:D', header: false, columns: { A: 'test', B: 'result', D: 'units' } });
  });
});

describe('readingsOf', () => {
  it('puts what reads every value first, with what it gives', () => {
    const [first, ...rest] = readingsOf([3, 4.5]);
    expect(first).toEqual({ type: 'str', reads: '“3”' });
    expect(rest).toContainEqual({ type: 'float', reads: '3.0' });
    expect(rest).toContainEqual({ type: 'date', reads: null });
    expect(rest.some(({ type }) => type === 'int')).toBe(false);
  });
});
