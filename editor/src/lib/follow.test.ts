import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { followMarks } from './follow';
import type { StencilField } from './types';

type Rows = ExcelJS.CellValue[][];

function book(rows: Rows, name = 'Visit'): ExcelJS.Workbook {
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet(name).addRows(rows);
  return workbook;
}

const OLD: Rows = [
  ['Site visit form'],
  ['Visitor', 'Ana Ruiz', null, 'Site', 'Leeds'],
  ['Seen on', '2026-12-01', null, 'Visit', 3],
  [],
  ['What', 'Value', 'Unit', 'Device'],
  ['pulse', 61.5, 'bpm', 'D-118'],
  ['height', 172, 'cm', 'D-119'],
];
const FIELDS: StencilField[] = [
  { name: 'visitor', cell: 'B2' },
  { name: 'place', cell: 'E2' },
  { name: 'seen_on', cell: 'B3', type: 'date' },
  {
    name: 'measurements', type: 'table', range: 'A5:D', openEnded: true, header: true,
    columns: { A: 'measure', B: 'value', C: 'unit' }, columnTypes: { B: 'float' }, leftOut: ['D'],
  },
];

describe('followMarks', () => {
  it('leaves every mark where it is when the layout is the same', () => {
    const { fields, questions } = followMarks(FIELDS, book(OLD), book(OLD));
    expect(fields.map((field) => field.cell ?? field.range)).toEqual(['B2', 'E2', 'B3', 'A5:D']);
    expect(fields[3]).toMatchObject({ columns: { A: 'measure', B: 'value', C: 'unit' }, leftOut: ['D'] });
    expect(questions).toEqual({});
  });

  it('goes after the labels when rows and columns were added, and keeps the names someone gave', () => {
    const next = book([
      ['Site visit form 2027'],
      ['Clinic', 'North'],
      ['Visitor', 'Tom Bell', null, 'Site', 'York'],
      ['Seen on', '2027-01-05', null, 'Visit', 1],
      [],
      ['What', 'Position', 'Value', 'Unit', 'Device', 'Taken by'],
      ['pulse', 'seated', 70, 'bpm', 'D-120', 'Tom Bell'],
    ]);
    const { fields, questions } = followMarks(FIELDS, book(OLD), next);

    expect(fields.map((field) => field.cell ?? field.range)).toEqual(['B3', 'E3', 'B4', 'A6:F']);
    expect(fields[3]).toMatchObject({
      columns: { A: 'measure', B: 'position', C: 'value', D: 'unit', F: 'taken_by' },
      columnTypes: { C: 'float' },
      leftOut: ['E'],
    });
    expect(questions).toEqual({});
  });

  it('goes by the names of the marks when the old workbook is not there', () => {
    const next = book([['Site visit form'], ['Clinic', 'North'], ['Visitor', 'Tom Bell', null, 'Site', 'York']]);
    const { fields, questions } = followMarks(FIELDS.slice(0, 2), null, next);
    expect(fields.map((field) => field.cell)).toEqual(['B3', 'E2']);
    expect(Object.keys(questions)).toEqual(['E2']);
  });

  it('asks about what is not on the form any more', () => {
    const next = book([['Site visit form'], ['Visitor', 'Tom Bell'], [], ['What', 'Unit'], ['pulse', 'bpm']]);
    const { questions } = followMarks(FIELDS, book(OLD), next);
    expect(questions.B3).toMatch(/called seen_on any more/);
    expect(questions['A4:B']).toBe('This table has no column called value any more. Is that right?');
  });
});
