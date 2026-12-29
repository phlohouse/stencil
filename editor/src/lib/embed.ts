/**
 * The editor inside another web application: a frame on `#embed`, from the same origin.
 *
 * The frame sends `stencil:ready`, the application answers with `stencil:open`, and the frame
 * then sends `stencil:change` for every edit. The application owns the workbook and the file, so
 * an embedded editor keeps nothing in the browser and has no header of its own. The application
 * draws those buttons: it sends `stencil:undo`, `stencil:advanced` and `stencil:show`, and gets
 * `stencil:state` whenever what they should look like changes. When someone opens a workbook of
 * their own for another kind of the form, the application gets it in `stencil:workbook`.
 */
import type { StencilSchema } from './types';
import { parseYaml, schemaToYaml } from './yaml-export';

export const embedded = typeof window !== 'undefined'
  && window.location.hash === '#embed' && window.parent !== window;

export interface EmbedOpen {
  type: 'stencil:open';
  workbook: ArrayBuffer;
  /** The stencil as YAML, or nothing for a new one. */
  schema?: string;
  /** The version to show first. Without it, the one that the workbook says it is. */
  version?: string;
  /** The name of a new stencil. */
  name?: string;
  theme?: 'light' | 'dark';
  /** What the application calls itself, for sentences such as "phlo marked 11 values". */
  app?: string;
}

interface EmbedAdvanced {
  type: 'stencil:advanced';
  open: boolean;
}

/** Go to a mark, or to one column of a table, both by name. */
interface EmbedShow {
  type: 'stencil:show';
  name: string;
  column?: string;
}

interface EmbedTheme {
  type: 'stencil:theme';
  theme: 'light' | 'dark';
}

function isMessage<T extends { type: string }>(data: unknown, type: T['type']): data is T {
  return typeof data === 'object' && data !== null && (data as { type?: unknown }).type === type;
}

function send(message: { type: string; [key: string]: unknown }): void {
  window.parent.postMessage(message, window.location.origin);
}

export function sendChange(schema: StencilSchema, version: string | undefined): void {
  send({ type: 'stencil:change', name: schema.name, schema: schemaToYaml(schema), version });
}

/** The sheet shows another workbook than the one that the application opened. */
export function sendWorkbook(filename: string, workbook: ArrayBuffer): void {
  send({ type: 'stencil:workbook', filename, workbook });
}

/** What the application needs to draw its buttons, and to light the part that someone is changing. */
export function sendState(state: {
  canUndo: boolean;
  advanced: boolean;
  /** How many marks someone should still look at. */
  left: number;
  selected: { name: string; column: string | null } | null;
}): void {
  send({ type: 'stencil:state', ...state });
}

/** Listen to the application around the frame, and tell it that the editor is ready. */
export function listenToHost(handlers: {
  open: (opened: { workbook: ArrayBuffer; schema: StencilSchema; versionIndex: number | null; app: string }) => void;
  theme: (theme: 'light' | 'dark') => void;
  undo: () => void;
  advanced: (open: boolean) => void;
  show: (mark: { name: string; column: string | null }) => void;
  fail: (message: string) => void;
}): () => void {
  const listen = (event: MessageEvent) => {
    if (event.source !== window.parent || event.origin !== window.location.origin) return;
    if (isMessage<EmbedTheme>(event.data, 'stencil:theme')) handlers.theme(event.data.theme);
    if (isMessage(event.data, 'stencil:undo')) handlers.undo();
    if (isMessage<EmbedAdvanced>(event.data, 'stencil:advanced')) handlers.advanced(event.data.open);
    if (isMessage<EmbedShow>(event.data, 'stencil:show')) handlers.show({ name: event.data.name, column: event.data.column ?? null });
    if (!isMessage<EmbedOpen>(event.data, 'stencil:open')) return;
    const { workbook, schema: yaml, version, name, theme, app = 'Stencil' } = event.data;
    if (theme) handlers.theme(theme);
    try {
      const schema = parseYaml(yaml || '{}');
      if (!yaml && name) schema.name = name;
      const found = schema.versions.findIndex((entry) => entry.discriminatorValue === version);
      handlers.open({ workbook, schema, versionIndex: found >= 0 ? found : null, app });
    } catch (error) {
      handlers.fail(error instanceof Error ? error.message : String(error));
    }
  };
  window.addEventListener('message', listen);
  send({ type: 'stencil:ready' });
  return () => window.removeEventListener('message', listen);
}
