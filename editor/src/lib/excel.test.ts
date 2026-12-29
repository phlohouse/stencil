import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { getSheetData, isDateFormat, type CellValue } from './excel';

function shown(value: ExcelJS.CellValue, numFmt: string): CellValue {
  const workbook = new ExcelJS.Workbook();
  const cell = workbook.addWorksheet('Sheet1').getCell('A1');
  cell.value = value;
  cell.numFmt = numFmt;
  return getSheetData(workbook, 'Sheet1').data[0][0];
}

describe('dates on the sheet', () => {
  const day = new Date(Date.UTC(2026, 11, 1));
  const morning = new Date(Date.UTC(2026, 11, 1, 9, 30));

  it('are the same for every reader, whatever the format of the cell', () => {
    expect(shown(day, 'dd/mm/yyyy')).toBe('2026-12-01');
    expect(shown(day, 'mm-dd-yy')).toBe('2026-12-01');
    expect(shown({ formula: 'TODAY()', result: day } as ExcelJS.CellFormulaValue, 'dd/mm/yyyy')).toBe('2026-12-01');
    expect(shown(46357, 'dd/mm/yyyy')).toBe('2026-12-01');
  });

  it('keep their time, and a time alone has no day', () => {
    expect(shown(morning, 'dd/mm/yyyy hh:mm')).toBe('2026-12-01 09:30');
    expect(shown(new Date(Date.UTC(1899, 11, 30, 9, 30)), 'hh:mm')).toBe('09:30');
  });
});

describe('isDateFormat', () => {
  it('looks past words, colours and locales', () => {
    expect(isDateFormat('[$-F800]dddd, mmmm dd, yyyy')).toBe(true);
    expect(isDateFormat('mmm yy')).toBe(true);
    for (const format of ['General', '0.00', '0.0 "mg/dL"', '[Red]0.0', '0.0 \\d', '[h]:mm']) {
      expect(isDateFormat(format)).toBe(false);
    }
  });
});
