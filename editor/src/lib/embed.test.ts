// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listenToHost } from './embed';

const yaml = `name: lab
versions:
  old: {fields: {patient: {cell: B2}}}
  new: {fields: {results: {range: "A10:B20", type: table, columns: {A: analyte, B: {name: value, type: float}}}}}
`;

function host(data: unknown, origin = window.location.origin, source: Window = window.parent) {
  window.dispatchEvent(new MessageEvent('message', { data, origin, source }));
}

describe('listenToHost', () => {
  let stop = () => {};
  afterEach(() => { stop(); vi.restoreAllMocks(); });

  it('opens what the application around it sends, and nobody else', () => {
    const posted = vi.spyOn(window.parent, 'postMessage').mockImplementation(() => {});
    const handlers = { open: vi.fn(), theme: vi.fn(), undo: vi.fn(), advanced: vi.fn(), show: vi.fn(), fail: vi.fn() };
    stop = listenToHost(handlers);
    expect(posted).toHaveBeenCalledWith({ type: 'stencil:ready' }, window.location.origin);

    const workbook = new ArrayBuffer(1);
    host({ type: 'stencil:open', workbook }, 'https://elsewhere.example');
    expect(handlers.open).not.toHaveBeenCalled();

    host({ type: 'stencil:open', workbook, schema: yaml, version: 'new', theme: 'light' });
    const opened = handlers.open.mock.calls[0][0];
    expect(opened.versionIndex).toBe(1);
    expect(opened.schema.versions[1].fields[0].columnTypes).toEqual({ B: 'float' });
    expect(handlers.theme).toHaveBeenCalledWith('light');

    host({ type: 'stencil:open', workbook, name: 'new_lab' });
    expect(handlers.open.mock.calls[1][0].schema.name).toBe('new_lab');

    host({ type: 'stencil:open', workbook, schema: 'versions: [' });
    expect(handlers.fail).toHaveBeenCalledOnce();
  });
});
