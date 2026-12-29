import type { NewKind } from './mark-edit';
import type { CellAddress, Selection, StencilField } from './types';

/** What the box beside the sheet is about: a mark, one column of a table, or cells to read. */
export type Picked =
  | { kind: 'mark'; name: string; column: string | null; cell?: CellAddress }
  | { kind: 'new'; sheet: string; selection: Selection; as: NewKind; field: StencilField };

/** What to ask about a mark, by the cells it reads, so that a new name keeps the question. */
export type Doubts = Readonly<Record<string, string>>;

export const refOf = (field: StencilField): string => field.cell ?? field.range ?? field.name;

export function doubtsByRef(fields: StencilField[], byName: Record<string, string>): Doubts {
  return Object.fromEntries(fields.flatMap((field) => (byName[field.name] ? [[refOf(field), byName[field.name]]] : [])));
}
