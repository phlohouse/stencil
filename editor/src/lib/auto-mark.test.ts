import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { autoMark } from './auto-mark';

type Cells = Record<string, ExcelJS.CellValue>;

function book(sheets: Record<string, Cells>, formats: Record<string, string> = {}): ExcelJS.Workbook {
  const workbook = new ExcelJS.Workbook();
  for (const [name, cells] of Object.entries(sheets)) {
    const sheet = workbook.addWorksheet(name);
    for (const [ref, value] of Object.entries(cells)) {
      sheet.getCell(ref).value = value;
      if (/^([A-Z]9|A1|[AD][3-7])$/.test(ref)) sheet.getCell(ref).font = { bold: true };
      if (formats[ref]) sheet.getCell(ref).numFmt = formats[ref];
    }
  }
  return workbook;
}

const VISIT: Cells = {
  A1: 'Site visit form', F1: 'Rev 4',
  A3: 'Visitor', B3: 'Ana Ruiz', D3: 'Site', E3: 'Leeds General',
  A4: 'Seen on', B4: new Date(Date.UTC(2026, 11, 1)), D4: 'Room', E4: '3B',
  A5: 'Participant', B5: 'P-0147', D5: 'Started', E5: '09:30',
  A6: 'Study', B6: 'RS-214', D6: 'Finished', E6: '10:05',
  A7: 'Visit', B7: 3, D7: 'Monitor', E7: 'Tom Bell',
  A9: 'What', B9: 'Value', C9: 'Unit', D9: 'Method',
  A10: 'pulse', B10: 61.5, C10: 'bpm', D10: 'Monitor',
  A11: 'height', B11: 172, C11: 'cm', D11: 'Stadiometer',
  A12: 'weight', B12: 70.2, C12: 'kg', D12: 'Scale',
};

describe('autoMark', () => {
  it('reads a form of labels in two columns as values, and the table under it as a table', () => {
    const { fields, known, doubts } = autoMark(book({ Visit: VISIT }, { B4: 'yyyy-mm-dd' }));

    const byName = Object.fromEntries(fields.map((field) => [field.name, field]));
    expect(fields.filter((field) => field.type === 'table')).toHaveLength(1);
    expect(byName.visitor.cell).toBe('B3');
    expect(byName.site.cell).toBe('E3');
    expect(byName.seen_on).toMatchObject({ cell: 'B4', type: 'date' });
    expect(known).toEqual({ cell: 'A1', value: 'Site visit form' });
    expect(Object.keys(doubts)).toEqual(['visit']);

    const table = fields.at(-1)!;
    expect(table).toMatchObject({
      range: 'A9:D', header: true, columns: { A: 'what', B: 'value', C: 'unit', D: 'method' }, columnTypes: { B: 'float' },
    });
  });

  it('takes a table of results for a table, though half of its columns are words', () => {
    const { fields } = autoMark(book({ Lab: {
      A9: 'Test', B9: 'Result', C9: 'Unit', D9: 'Method',
      A10: 'ALT', B10: 31, C10: 'U/L', D10: 'Kinetic',
      A11: 'HIV', B11: 'negative', C11: 'index', D11: 'Strip',
      A12: 'Glucose', B12: 5.1, C12: 'mmol/L', D12: 'Hexokinase',
    } }));
    expect(fields).toHaveLength(1);
    expect(fields[0]).toMatchObject({ range: 'A9:D', columns: { A: 'test', B: 'result', C: 'unit', D: 'method' } });
  });

  it('leaves alone what is marked already', () => {
    const workbook = book({ Visit: VISIT }, { B4: 'yyyy-mm-dd' });
    const { fields } = autoMark(workbook);
    expect(autoMark(workbook, fields).fields).toEqual([]);
  });

  it('asks about a date that someone typed as text, and never gives a type that does not read it', () => {
    const { fields, doubts } = autoMark(book({ Visit: { ...VISIT, B4: '03/04/2026' } }));
    const seen = fields.find((field) => field.name === 'seen_on')!;
    expect(seen.type ?? 'str').toBe('str');
    expect(doubts.seen_on).toMatch(/typed as text/);
  });
});
