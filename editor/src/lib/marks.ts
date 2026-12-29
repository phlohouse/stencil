/** The words for what a mark reads, and what a cell gives when it is read that way. */
import type { CellValue } from './excel';
import type { StencilField } from './types';

export const TYPE_WORDS: Record<string, string> = {
  str: 'Text',
  int: 'Whole number',
  float: 'Number',
  bool: 'Yes or no',
  date: 'Date',
  datetime: 'Date and time',
  'list[str]': 'List of texts',
  'list[int]': 'List of whole numbers',
  'list[float]': 'List of numbers',
  'list[bool]': 'List of yes or no',
  table: 'Table',
};

export const SCALARS = ['str', 'int', 'float', 'date', 'datetime', 'bool'] as const;

export function typeWords(field: StencilField): string {
  if (field.computed) return 'Worked out';
  const type = field.type ?? (field.range ? 'list[str]' : 'str');
  return TYPE_WORDS[type] ?? 'Pairs';
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MOMENT = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/;
const YES = new Set(['true', 'yes', 'y', 't', '1', 'on']);
const NO = new Set(['false', 'no', 'n', 'f', '0', 'off']);

/** What a cell gives when it is read as a type, or null when it cannot be read that way. */
export function readAs(value: CellValue, type: string): string | null {
  if (value === null || value === '') return '';
  const text = String(value).trim();
  const number = typeof value === 'boolean' || text === '' ? NaN : Number(text);
  switch (type) {
    case 'int':
      return Number.isInteger(number) ? String(number) : null;
    case 'float':
      return Number.isFinite(number) ? (Number.isInteger(number) ? number.toFixed(1) : String(number)) : null;
    case 'bool':
      if (typeof value === 'boolean') return value ? 'Yes' : 'No';
      return YES.has(text.toLowerCase()) ? 'Yes' : NO.has(text.toLowerCase()) ? 'No' : null;
    case 'date':
      return DAY.test(text) ? text : MOMENT.test(text) ? text.slice(0, 10) : null;
    case 'datetime':
      return MOMENT.test(text) ? text.replace('T', ' ') : DAY.test(text) ? `${text} 00:00` : null;
    default:
      return typeof value === 'string' ? value : `“${text}”`;
  }
}

/** Says what is wrong with a name, or nothing. */
export function nameProblem(name: string, taken: string[]): string | null {
  if (!name) return 'Give it a name.';
  return taken.includes(name) ? `Something else is called ${name}.` : null;
}

/** "11 values and a table", for what is marked. */
export function countWords(fields: StencilField[]): string {
  const tables = fields.filter((field) => field.type === 'table').length;
  const values = fields.length - tables;
  return [
    values && `${values} value${values === 1 ? '' : 's'}`,
    tables && (tables === 1 ? 'a table' : `${tables} tables`),
  ].filter(Boolean).join(' and ');
}
