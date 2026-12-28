/**
 * The editor inside another web application: a frame on `#embed`, from the same origin.
 *
 * The frame sends `stencil:ready`, the application answers with `stencil:open`, and the frame
 * then sends `stencil:change` for every edit. The application owns the workbook and the file, so
 * an embedded editor keeps nothing in the browser and has no file menu.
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
  /** The version to show first. */
  version?: string;
  /** The name of a new stencil. */
  name?: string;
  theme?: 'light' | 'dark';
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

/** Listen to the application around the frame, and tell it that the editor is ready. */
export function listenToHost(handlers: {
  open: (opened: { workbook: ArrayBuffer; schema: StencilSchema; versionIndex: number }) => void;
  theme: (theme: 'light' | 'dark') => void;
  fail: (message: string) => void;
}): () => void {
  const listen = (event: MessageEvent) => {
    if (event.source !== window.parent || event.origin !== window.location.origin) return;
    if (isMessage<EmbedTheme>(event.data, 'stencil:theme')) handlers.theme(event.data.theme);
    if (!isMessage<EmbedOpen>(event.data, 'stencil:open')) return;
    const { workbook, schema: yaml, version, name, theme } = event.data;
    if (theme) handlers.theme(theme);
    try {
      const schema = parseYaml(yaml || '{}');
      if (!yaml && name) schema.name = name;
      const found = schema.versions.findIndex((entry) => entry.discriminatorValue === version);
      handlers.open({ workbook, schema, versionIndex: Math.max(0, found) });
    } catch (error) {
      handlers.fail(error instanceof Error ? error.message : String(error));
    }
  };
  window.addEventListener('message', listen);
  send({ type: 'stencil:ready' });
  return () => window.removeEventListener('message', listen);
}
