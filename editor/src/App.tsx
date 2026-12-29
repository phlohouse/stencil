import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { invoke } from '@tauri-apps/api/core';
import { BatchExtractTab } from './components/BatchExtractTab';
import { CommandPalette, type CommandPaletteItem } from './components/CommandPalette';
import { FileErrorBanner } from './components/FileErrorBanner';
import { FileMenu } from './components/FileMenu';
import { FileUpload } from './components/FileUpload';
import { LargeFileDialog } from './components/LargeFileDialog';
import { SheetEditor, type SheetEditorHandle, type SidePanel } from './components/SheetEditor';
import { Button } from './components/ui/button';
import { Input } from './components/ui/input';
import { useSchema, withMarks } from './hooks/useSchema';
import { useSpreadsheet } from './hooks/useSpreadsheet';
import { autoMark } from './lib/auto-mark';
import { browserStore } from './lib/browser-store';
import { loadEditorLaunch } from './lib/editor-launch';
import { embedded, listenToHost, sendChange, sendState, sendWorkbook } from './lib/embed';
import { getCellValue, getSheetNames, parseWorkbook, type Workbook } from './lib/excel';
import { isLargeWorkbook } from './lib/file-guard';
import { followMarks } from './lib/follow';
import { doubtsByRef, refOf, type Doubts, type Picked } from './lib/picked';
import { loadVersionFile, saveVersionFile } from './lib/storage';
import type { StencilField, StencilSchema } from './lib/types';

type AppTab = 'editor' | 'extract';
const PANEL_KEY = 'stencil-editor-panel';

function isLikelyTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

function describeWorkbookLoadError(fileName: string | undefined, error: unknown): string {
  const label = fileName ? `"${fileName}"` : 'that file';
  const detail = error instanceof Error && error.message
    ? error.message.split(':')[0].slice(0, 120)
    : '';
  return `Could not read ${label}. Stencil reads .xlsx and .xlsm workbooks, so a legacy .xls file needs saving as .xlsx first.${detail ? ` (${detail})` : ''}`;
}

/** The letter of a table's column. A page around the editor knows only its name. */
function columnKey(fields: StencilField[], table: string, column: string): string | null {
  const columns = fields.find((field) => field.name === table)?.columns ?? {};
  return Object.keys(columns).find((key) => columns[key] === column) ?? null;
}

/** What a workbook says in the cells that tell the kinds of a form apart. */
function saidIn(book: Workbook, schema: StencilSchema): string[] {
  const defaultSheet = getSheetNames(book)[0] ?? '';
  return (schema.discriminator.cells ?? []).flatMap((ref) => {
    const at = ref.lastIndexOf('!');
    try {
      const value = getCellValue(book, at < 0 ? defaultSheet : ref.slice(0, at), at < 0 ? ref : ref.slice(at + 1));
      const says = value === null ? '' : String(value).trim();
      return says ? [says] : [];
    } catch {
      return []; // A page header, or a sheet that this workbook does not have.
    }
  });
}

export default function App() {
  const [launchUrl] = useState(() => new URLSearchParams(window.location.hash.slice(1)).get('launch'));
  const spreadsheet = useSpreadsheet(!launchUrl && !embedded);
  const schema = useSchema();
  const [activeTab, setActiveTab] = useState<AppTab>('editor');
  const [fileError, setFileError] = useState<string | null>(null);
  const [pendingLargeBuffer, setPendingLargeBuffer] = useState<ArrayBuffer | null>(null);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [doubts, setDoubts] = useState<Doubts>({});
  const [picked, setPicked] = useState<Picked | null>(null);
  const [panel, setPanel] = useState<SidePanel>(() => {
    const stored = browserStore.getItem(PANEL_KEY);
    return embedded || stored === 'none' ? null : 'values';
  });
  const currentFileBuffer = useRef<ArrayBuffer | null>(null);
  const { loadFile, workbook } = spreadsheet;
  const { loadSchema, openSchema, setActiveVersionIndex, undo, redo, activeVersion } = schema;

  const forget = useCallback(() => {
    setDoubts({});
    setPicked(null);
  }, []);

  useEffect(() => {
    if (!launchUrl) return;
    const controller = new AbortController();
    void loadEditorLaunch(launchUrl, controller.signal).then(async (launch) => {
      if (controller.signal.aborted) return;
      if (launch.buffer) {
        if (isLargeWorkbook(launch.buffer.byteLength)) {
          setPendingLargeBuffer(launch.buffer);
        } else {
          await loadFile(launch.buffer);
          if (controller.signal.aborted) return;
          currentFileBuffer.current = launch.buffer;
        }
      }
      if (launch.schema) {
        loadSchema(launch.schema);
        setActiveVersionIndex(launch.versionIndex);
        const version = launch.schema.versions[launch.versionIndex];
        if (currentFileBuffer.current && version?.id) {
          void saveVersionFile(version.id, version.discriminatorValue, currentFileBuffer.current).catch(() => { /* ignore */ });
        }
      }
      setFileError(null);
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) {
        setFileError(`Could not open launch files. ${error instanceof Error ? error.message : String(error)}`);
      }
    });
    return () => controller.abort();
  }, [launchUrl, loadFile, loadSchema, setActiveVersionIndex]);

  const [theme, setTheme] = useState<'dark' | 'light'>(
    () => (browserStore.getItem('stencil-theme') as 'dark' | 'light') ?? 'dark',
  );

  // Inside another application, that application hands over the workbook and gets each edit.
  const [host, setHost] = useState<{ app: string } | null>(null);
  const undoRef = useRef(undo);
  const fieldsRef = useRef<StencilField[]>([]);
  useEffect(() => { undoRef.current = undo; }, [undo]);
  useEffect(() => { fieldsRef.current = activeVersion?.fields ?? []; }, [activeVersion]);
  const sheetRef = useRef<SheetEditorHandle>(null);
  useEffect(() => {
    if (!embedded) return;
    return listenToHost({
      open: ({ workbook: buffer, schema: opened, versionIndex, app }) => {
        loadFile(buffer).then((book) => {
          currentFileBuffer.current = buffer;
          const own = saidIn(book, opened)
            .map((says) => opened.versions.findIndex((entry) => entry.discriminatorValue === says))
            .find((index) => index >= 0);
          const at = versionIndex ?? own ?? 0;
          const version = opened.versions[at];
          const found = version && version.fields.length === 0 ? autoMark(book) : null;
          openSchema(found ? withMarks(opened, at, found.fields, found.known) : opened);
          setDoubts(found ? doubtsByRef(found.fields, found.doubts) : {});
          setPicked(null);
          setActiveVersionIndex(at);
          setFileError(null);
          setHost({ app });
        }).catch((error: unknown) => setFileError(describeWorkbookLoadError(undefined, error)));
      },
      theme: setTheme,
      undo: () => undoRef.current(),
      advanced: (open) => setPanel(open ? 'advanced' : null),
      show: ({ name, column }) => sheetRef.current?.show(name, column && columnKey(fieldsRef.current, name, column)),
      fail: (message) => setFileError(`Could not read this stencil. ${message}`),
    });
  }, [loadFile, openSchema, setActiveVersionIndex]);

  const editedSchema = schema.schema;
  const editedVersion = activeVersion?.discriminatorValue;
  useEffect(() => {
    if (host) sendChange(editedSchema, editedVersion);
  }, [host, editedSchema, editedVersion]);

  const left = activeVersion?.fields.filter((field) => doubts[refOf(field)]).length ?? 0;
  const pickedName = picked?.kind === 'mark' ? picked.name : null;
  const pickedColumn = picked?.kind === 'mark' && picked.column
    ? activeVersion?.fields.find((field) => field.name === picked.name)?.columns?.[picked.column] ?? null
    : null;
  useEffect(() => {
    if (!host) return;
    sendState({
      canUndo: schema.canUndo,
      advanced: panel === 'advanced',
      left,
      selected: pickedName ? { name: pickedName, column: pickedColumn } : null,
    });
  }, [host, schema.canUndo, panel, left, pickedName, pickedColumn]);

  useEffect(() => {
    document.documentElement.classList.toggle('light', theme === 'light');
    document.documentElement.classList.toggle('dark', theme === 'dark');
    browserStore.setItem('stencil-theme', theme);
  }, [theme]);

  useEffect(() => {
    if (panel !== 'advanced') browserStore.setItem(PANEL_KEY, panel ?? 'none');
  }, [panel]);

  const handleSwitchVersion = useCallback(
    (index: number) => {
      // Keep the open file with the kind it belongs to.
      const version = schema.activeVersion;
      if (version?.id && version.discriminatorValue && currentFileBuffer.current) {
        saveVersionFile(version.id, version.discriminatorValue, currentFileBuffer.current).catch(() => { /* ignore */ });
      }
      schema.setActiveVersionIndex(index);
      forget();
      spreadsheet.clearSelection();

      const next = schema.schema.versions[index];
      if (!next?.id || !next.discriminatorValue) return;
      loadVersionFile(next.id, next.discriminatorValue)
        .then((buffer) => {
          if (buffer) {
            void spreadsheet.loadFromBuffer(buffer);
            currentFileBuffer.current = buffer;
          } else if (!embedded) {
            currentFileBuffer.current = null;
            spreadsheet.reset();
          }
        })
        .catch(() => { /* ignore */ });
    },
    [forget, schema, spreadsheet],
  );

  const loadWorkbookBuffer = useCallback(
    async (buffer: ArrayBuffer, name?: string) => {
      let book: Workbook;
      try {
        book = await spreadsheet.loadFile(buffer);
      } catch (error) {
        setFileError(describeWorkbookLoadError(name, error));
        return;
      }
      setFileError(null);
      currentFileBuffer.current = buffer;
      forget();
      const version = schema.activeVersion;
      if (version && version.fields.length === 0) {
        const found = autoMark(book);
        schema.addMarks(found.fields, schema.schema.versions.length === 1 ? found.known : null);
        setDoubts(doubtsByRef(found.fields, found.doubts));
      }
      if (version?.id && version.discriminatorValue) {
        saveVersionFile(version.id, version.discriminatorValue, buffer).catch(() => { /* ignore */ });
      }
    },
    [forget, schema, spreadsheet],
  );

  const handleFileLoaded = useCallback(
    (buffer: ArrayBuffer) => {
      // A huge workbook blocks the tab while it parses, so ask first.
      if (isLargeWorkbook(buffer.byteLength)) setPendingLargeBuffer(buffer);
      else void loadWorkbookBuffer(buffer);
    },
    [loadWorkbookBuffer],
  );

  const handleImport = (imported: StencilSchema) => {
    schema.loadSchema(imported);
    forget();
  };

  const handleNew = useCallback(() => {
    spreadsheet.reset();
    schema.resetSchema();
    forget();
  }, [forget, spreadsheet, schema]);

  const handleOpenFileInEditor = useCallback(
    async ({ sourcePath, file }: { sourcePath: string; file?: File }) => {
      const name = file?.name ?? sourcePath.split('/').pop();
      try {
        if (!file && !isLikelyTauriRuntime()) return;
        const buffer = file
          ? await file.arrayBuffer()
          : new Uint8Array(await invoke<number[]>('read_file_bytes', { filePath: sourcePath })).buffer;
        await loadWorkbookBuffer(buffer, name);
        setActiveTab('editor');
      } catch (error) {
        setFileError(describeWorkbookLoadError(name, error));
      }
    },
    [loadWorkbookBuffer],
  );

  /** Adds a kind of the form, with the marks where its workbook has the values now. */
  const handleAddVersion = async (says: string, copyFrom?: number, file?: File) => {
    let book = workbook;
    let buffer: ArrayBuffer | undefined;
    if (file) {
      try {
        buffer = await file.arrayBuffer();
        book = await spreadsheet.loadFromBuffer(buffer, true);
      } catch (error) {
        setFileError(describeWorkbookLoadError(file.name, error));
        return;
      }
      currentFileBuffer.current = buffer;
      if (host) sendWorkbook(file.name, buffer);
    }
    const source = copyFrom != null ? schema.schema.versions[copyFrom] : undefined;
    let questions: Doubts = {};
    let fields: StencilField[] | undefined;
    if (book && source) {
      // The open workbook belongs to the open kind, unless it is the one with the new layout.
      const before = buffer && copyFrom === schema.activeVersionIndex ? workbook : null;
      ({ fields, questions } = followMarks(source.fields, before, book));
    } else if (book) {
      const found = autoMark(book);
      fields = found.fields;
      questions = doubtsByRef(found.fields, found.doubts);
    }
    const id = schema.addVersion(says, copyFrom, fields);
    if (buffer) saveVersionFile(id, says, buffer).catch(() => { /* ignore */ });
    setPicked(null);
    setDoubts(questions);
  };

  /** What a workbook, or the open one, says about which kind of the form it is. */
  const handleAskVersion = async (file: File | null): Promise<string | null> => {
    try {
      const book = file ? await parseWorkbook(await file.arrayBuffer()) : workbook;
      return book ? saidIn(book, schema.schema)[0] ?? null : null;
    } catch {
      return null; // The form then has to say it itself.
    }
  };

  const togglePanel = (which: Exclude<SidePanel, null>) => setPanel((now) => (now === which ? null : which));

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!event.metaKey && !event.ctrlKey) return;
      const key = event.key.toLowerCase();
      if (key === 'k') {
        event.preventDefault();
        setCommandPaletteOpen((current) => !current);
        return;
      }
      // Text inputs keep the browser's own undo, and an open dialog is a half-finished edit.
      const target = event.target as HTMLElement | null;
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(target?.tagName ?? '') || target?.isContentEditable) return;
      if (document.querySelector('[role="dialog"]')) return;
      if (key === 'n' && !embedded) {
        event.preventDefault();
        handleNew();
      } else if (key === 'y' || (key === 'z' && event.shiftKey)) {
        event.preventDefault();
        redo();
      } else if (key === 'z') {
        event.preventDefault();
        undo();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleNew, redo, undo]);

  const commands: CommandPaletteItem[] = [
    ...(embedded ? [] : [
      { id: 'global:new', label: 'New stencil', group: 'Stencil', keywords: ['create reset'], onSelect: handleNew },
      { id: 'global:editor-tab', label: 'Go to the sheet', group: 'Stencil', keywords: ['tab editor'], onSelect: () => setActiveTab('editor') },
      { id: 'global:extract-tab', label: 'Go to Batch', group: 'Stencil', keywords: ['tab extract'], onSelect: () => setActiveTab('extract') },
    ]),
    { id: 'global:undo', label: 'Undo', group: 'Stencil', keywords: ['revert history'], onSelect: undo },
    { id: 'global:redo', label: 'Redo', group: 'Stencil', keywords: ['repeat history'], onSelect: redo },
    { id: 'global:advanced', label: 'Advanced', group: 'Stencil', keywords: ['yaml rules versions kinds recognise'], onSelect: () => setPanel('advanced') },
    ...schema.schema.versions.map((version, index) => ({
      id: `version:${version.id ?? index}`,
      label: `Open the kind ${version.discriminatorValue}`,
      group: 'Kinds',
      hint: index === schema.activeVersionIndex ? 'Open' : undefined,
      keywords: ['version switch'],
      onSelect: () => handleSwitchVersion(index),
    })),
    ...spreadsheet.sheetNames.map((name) => ({
      id: `sheet:${name}`,
      label: `Go to the sheet ${name}`,
      group: 'Sheets',
      hint: name === spreadsheet.activeSheet ? 'Open' : undefined,
      keywords: ['tab workbook'],
      onSelect: () => { setActiveTab('editor'); setPicked(null); spreadsheet.switchSheet(name); },
    })),
    ...(activeVersion?.fields ?? []).map((field) => ({
      id: `field:${field.name}`,
      label: field.name,
      group: 'Marks',
      hint: field.cell ?? field.range,
      keywords: ['field go to change'],
      onSelect: () => { flushSync(() => setActiveTab('editor')); sheetRef.current?.show(field.name); },
    })),
  ];

  const largeFile = (
    <LargeFileDialog
      sizeBytes={pendingLargeBuffer?.byteLength ?? null}
      onConfirm={() => {
        const buffer = pendingLargeBuffer;
        setPendingLargeBuffer(null);
        if (buffer) void loadWorkbookBuffer(buffer);
      }}
      onCancel={() => setPendingLargeBuffer(null)}
    />
  );
  const problem = fileError && <FileErrorBanner message={fileError} onDismiss={() => setFileError(null)} />;

  if (embedded && !host) {
    return (
      <div className="flex min-h-screen flex-col bg-surface text-sm text-text-secondary">
        {problem || <p role="status" className="m-auto">Opening the workbook...</p>}
      </div>
    );
  }

  return (
    <div className={`flex h-screen flex-col bg-bg ${embedded ? '' : 'p-3'}`}>
      <CommandPalette open={commandPaletteOpen} onOpenChange={setCommandPaletteOpen} items={commands} />
      {largeFile}
      {problem}
      <div className={`flex min-h-0 flex-1 flex-col overflow-hidden bg-surface ${embedded ? '' : 'rounded-xl border border-border-strong'}`}>
        {!embedded && (
          <header className="flex h-12 shrink-0 items-center gap-3 border-b border-border bg-surface px-3">
            <span className="hidden text-sm font-semibold text-text md:inline">Stencil</span>
            <div className="inline-flex rounded-lg border border-border p-0.5">
              {(['editor', 'extract'] as const).map((tab) => (
                <Button
                  key={tab}
                  variant={activeTab === tab ? 'secondary' : 'ghost'}
                  size="xs"
                  aria-pressed={activeTab === tab}
                  className={activeTab === tab ? '' : 'text-text-secondary'}
                  onClick={() => setActiveTab(tab)}
                >
                  {tab === 'editor' ? 'Sheet' : 'Batch'}
                </Button>
              ))}
            </div>
            <label className="flex min-w-0 items-center gap-2 text-[13px] text-text-secondary">
              <span className="hidden shrink-0 lg:inline">Call this form</span>
              <Input
                value={schema.schema.name}
                onChange={(event) => schema.setName(event.target.value)}
                aria-label="Call this form"
                placeholder="lab_report"
                spellCheck={false}
                className="h-8 w-48 min-w-0 bg-surface font-mono text-[13px] md:text-[13px]"
              />
            </label>
            <div className="ml-auto flex items-center gap-1.5">
              {activeTab === 'editor' && workbook && (
                <>
                  <Button variant="ghost" size="sm" disabled={!schema.canUndo} title="Undo (Ctrl+Z)" onClick={undo}>Undo</Button>
                  <Button variant="ghost" size="sm" disabled={!schema.canRedo} title="Redo (Ctrl+Shift+Z)" onClick={redo}>Redo</Button>
                  <Button variant={panel === 'values' ? 'secondary' : 'ghost'} size="sm" aria-pressed={panel === 'values'} onClick={() => togglePanel('values')}>Values</Button>
                  <Button variant={panel === 'advanced' ? 'secondary' : 'ghost'} size="sm" aria-pressed={panel === 'advanced'} onClick={() => togglePanel('advanced')}>Advanced</Button>
                </>
              )}
              <FileMenu schema={schema.schema} onNew={handleNew} onOpenWorkbook={handleFileLoaded} onImportSchema={handleImport} />
              <Button
                variant="outline"
                size="sm"
                aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}
                title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}
                onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
              >
                {theme === 'dark' ? 'Light' : 'Dark'}
              </Button>
            </div>
          </header>
        )}
        {activeTab === 'extract' ? (
          <div className="min-h-0 flex-1 overflow-hidden">
            <BatchExtractTab schema={schema.schema} onOpenFileInEditor={handleOpenFileInEditor} />
          </div>
        ) : workbook && spreadsheet.sheetData ? (
          <SheetEditor
            ref={sheetRef}
            app={host?.app ?? 'Stencil'}
            schema={schema}
            spreadsheet={spreadsheet}
            doubts={doubts}
            onDoubts={setDoubts}
            picked={picked}
            onPick={setPicked}
            panel={panel}
            onPanel={setPanel}
            onSwitchVersion={handleSwitchVersion}
            onAddVersion={(...added) => void handleAddVersion(...added)}
            onAskVersion={handleAskVersion}
          />
        ) : (
          <FileUpload onFileLoaded={handleFileLoaded} />
        )}
      </div>
    </div>
  );
}
