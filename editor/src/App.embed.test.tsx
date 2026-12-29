// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import ExcelJS from 'exceljs';
import { afterEach, expect, it, vi } from 'vitest';
import App from './App';
import * as embed from './lib/embed';
import type { Picked } from './lib/picked';
import type { StencilField } from './lib/types';

vi.mock('./lib/embed', async (original) => ({ ...await original<typeof embed>(), embedded: true }));
vi.mock('./components/SpreadsheetView', () => ({
  SpreadsheetView: ({ fields, box }: { fields: StencilField[]; box: Picked | null }) => (
    <div data-testid="sheet">{fields.map((field) => field.name).join(',')}{box ? ' box' : ''}</div>
  ),
}));

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function host(data: unknown) {
  act(() => { window.dispatchEvent(new MessageEvent('message', { data, origin: window.location.origin, source: window.parent })); });
}

it('marks a new workbook, and takes its buttons from the application around it', async () => {
  const posted: Array<{ type: string; [key: string]: unknown }> = [];
  vi.spyOn(window.parent, 'postMessage').mockImplementation((message: unknown) => { posted.push(message as typeof posted[0]); });
  const last = (type: string) => posted.filter((message) => message.type === type).at(-1);
  const book = new ExcelJS.Workbook();
  book.addWorksheet('Visit').addRows([['Visitor', 'Ana Ruiz'], ['Study', 'RS-214'], ['Site', 'Leeds']]);
  book.addWorksheet('Samples').addRows([['Sample', 'Tube', 'Volume'], ['S-1', 'EDTA', 4], ['S-2', 'EDTA', 4]]);
  const workbook = await book.xlsx.writeBuffer() as ArrayBuffer;

  render(<App />);
  host({ type: 'stencil:open', workbook, name: 'visits', app: 'phlo' });
  await waitFor(() => expect(last('stencil:change')).toBeTruthy());

  expect(last('stencil:change')).toMatchObject({ name: 'visits', schema: expect.stringContaining('visitor:\n        cell: B1') });
  expect(last('stencil:state')).toEqual({ type: 'stencil:state', canUndo: false, advanced: false, left: expect.any(Number), selected: null });
  expect(screen.queryByRole('banner')).toBeNull();

  host({ type: 'stencil:show', name: 'study' });
  expect(last('stencil:state')).toMatchObject({ selected: { name: 'study', column: null } });
  expect(screen.getByTestId('sheet').textContent).toMatch(/study.* box$/);

  host({ type: 'stencil:show', name: 'samples', column: 'volume' });
  expect(last('stencil:state')).toMatchObject({ selected: { name: 'samples', column: 'volume' } });

  host({ type: 'stencil:advanced', open: true });
  expect(last('stencil:state')).toMatchObject({ advanced: true });
  expect(screen.getByText('Kinds of this form')).toBeTruthy();
});

it('opens the kind that the workbook says it is', async () => {
  const posted: Array<{ type: string; [key: string]: unknown }> = [];
  vi.spyOn(window.parent, 'postMessage').mockImplementation((message: unknown) => { posted.push(message as typeof posted[0]); });
  const book = new ExcelJS.Workbook();
  book.addWorksheet('Visit').addRows([['Site visit 2027'], ['Clinic', 'North'], ['Visitor', 'Ana Ruiz']]);
  const schema = `name: visits
discriminator: {cells: [A1]}
versions:
  Site visit: {fields: {visitor: {cell: B2}}}
  Site visit 2027: {fields: {clinic: {cell: B2}, visitor: {cell: B3}}}
`;

  render(<App />);
  host({ type: 'stencil:open', workbook: await book.xlsx.writeBuffer(), schema });
  await waitFor(() => expect(posted.at(-1)).toMatchObject({ type: 'stencil:state' }));

  expect(posted.find(({ type }) => type === 'stencil:change')).toMatchObject({ version: 'Site visit 2027' });
  expect(screen.getByTestId('sheet').textContent).toBe('clinic,visitor');
});

it('hands over the workbook of a kind that someone adds', async () => {
  const posted: Array<{ type: string; [key: string]: unknown }> = [];
  vi.spyOn(window.parent, 'postMessage').mockImplementation((message: unknown) => { posted.push(message as typeof posted[0]); });
  const written = async (title: string) => {
    const book = new ExcelJS.Workbook();
    book.addWorksheet('Visit').addRows([[title], ['Visitor', 'Ana Ruiz']]);
    return await book.xlsx.writeBuffer() as ArrayBuffer;
  };
  const schema = `name: visits
discriminator: {cells: [A1]}
versions:
  Site visit: {fields: {visitor: {cell: B2}}}
`;
  render(<App />);
  host({ type: 'stencil:open', workbook: await written('Site visit'), schema });
  await waitFor(() => expect(posted.at(-1)).toMatchObject({ type: 'stencil:state' }));
  expect(posted.some(({ type }) => type === 'stencil:workbook')).toBe(false);

  host({ type: 'stencil:advanced', open: true });
  fireEvent.click(screen.getByText('Add a kind'));
  const next = await written('Site visit 2027');
  const file = Object.assign(new File([next], 'Rev5.xlsx'), { arrayBuffer: async () => next });
  fireEvent.change(screen.getByLabelText(/A workbook with the new layout/), { target: { files: [file] } });
  await waitFor(() => expect(screen.getByDisplayValue('Site visit 2027')).toBeTruthy());
  fireEvent.click(screen.getByText('Add it'));

  await waitFor(() => expect(posted.filter(({ type }) => type === 'stencil:change').at(-1)).toMatchObject({ version: 'Site visit 2027' }));
  expect(posted.find(({ type }) => type === 'stencil:workbook')).toEqual({ type: 'stencil:workbook', filename: 'Rev5.xlsx', workbook: next });
});
