import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { FileUpload } from './components/FileUpload';
import { FileMenu } from './components/FileMenu';
import { SchemaTitle } from './components/SchemaTitle';
import { SpreadsheetView } from './components/SpreadsheetView';

import { FieldDialog } from './components/FieldDialog';
import { DiscriminatorPicker } from './components/DiscriminatorPicker';
import { VersionManager } from './components/VersionManager';
import { FileErrorBanner } from './components/FileErrorBanner';
import { BatchExtractTab } from './components/BatchExtractTab';
import { ConfigSidebar, type ConfigTab } from './components/ConfigSidebar';
import { FieldNameDialog } from './components/FieldNameDialog';
import { CommandPalette, type CommandPaletteItem } from './components/CommandPalette';
import { LargeFileDialog } from './components/LargeFileDialog';
import { Button } from './components/ui/button';
import { browserStore } from './lib/browser-store';
import { guessColumnTypes } from './lib/column-types';
import { loadEditorLaunch } from './lib/editor-launch';
import { embedded, listenToHost, sendChange } from './lib/embed';
import { useSpreadsheet } from './hooks/useSpreadsheet';
import { useSchema } from './hooks/useSchema';
import { formatAddress, formatRange, normalizeRange } from './lib/addressing';
import type { StencilField, StencilSchema, CellAddress, GestureResult } from './lib/types';
import { parseAddress, letterToColIndex } from './lib/addressing';
import { applySelectionToField } from './lib/field-refs';
import { findSchemaProblems, parseFieldRef } from './lib/problems';
import { resolveOpenEndedEndRow as resolveOpenEndedEndRowInSheet } from './lib/open-ended';
import { invoke } from '@tauri-apps/api/core';
import { scanWorkbookForSuggestions, dropSuggestionsCoveredBy, type SchemaSuggestion, type RemapFieldSuggestion } from './lib/suggestions';
import { getSheetData, type CellValue, type Workbook } from './lib/excel';
import { isLargeWorkbook } from './lib/file-guard';
import { saveVersionFile, loadVersionFile } from './lib/storage';

type Mode = 'select' | 'discriminator';
type AppTab = 'editor' | 'extract';
const CONFIG_SIDEBAR_COLLAPSED_KEY = 'stencil-editor-config-sidebar-collapsed';
const CONFIG_WIDTH_KEY = 'stencil-editor-config-width';
const CONFIG_TAB_KEY = 'stencil-editor-config-tab';

interface DialogSelectionState {
  sheetName: string;
  selection: {
    start: CellAddress;
    end: CellAddress;
  };
}

interface SuggestionPreviewState extends DialogSelectionState {
  suggestionId: string;
}

function isLikelyTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

function splitSheetRef(ref: string): { sheet?: string; value: string } {
  const idx = ref.indexOf('!');
  if (idx < 0) return { value: ref };
  return {
    sheet: ref.slice(0, idx),
    value: ref.slice(idx + 1),
  };
}

function resolveOpenEndedEndRow(
  workbook: Workbook | null,
  sheetName: string,
  start: CellAddress,
  endCol: number,
  blankRows?: number,
): number {
  if (!workbook) return start.row;

  try {
    const sheetData = getSheetData(workbook, sheetName);
    return resolveOpenEndedEndRowInSheet(sheetData, {
      startRow: start.row,
      startCol: start.col,
      endCol,
      blankRows,
    });
  } catch {
    return start.row;
  }
}

function describeWorkbookLoadError(fileName: string | undefined, error: unknown): string {
  const label = fileName ? `"${fileName}"` : 'that file';
  const detail = error instanceof Error && error.message
    ? error.message.split(':')[0].slice(0, 120)
    : '';
  return `Could not read ${label}. Stencil reads .xlsx and .xlsm workbooks, so a legacy .xls file needs saving as .xlsx first.${detail ? ` (${detail})` : ''}`;
}

function getFieldSelection(
  field: StencilField,
  workbook: Workbook | null,
  defaultSheet: string,
): { sheet?: string; start: CellAddress; end: CellAddress } | null {
  const rawRef = field.cell ?? field.range;
  if (!rawRef) return null;

  const split = splitSheetRef(rawRef);
  const [startRef, endRef] = split.value.split(':');
  if (!startRef) return null;

  const start = parseAddress(startRef.toUpperCase());
  let end = start;

  if (endRef) {
    const openEndedMatch = endRef.toUpperCase().match(/^([A-Z]+)$/);
    if (openEndedMatch?.[1]) {
      const endCol = letterToColIndex(openEndedMatch[1]);
      const sheetName = split.sheet ?? defaultSheet;
      end = {
        col: endCol,
        row: resolveOpenEndedEndRow(workbook, sheetName, start, endCol, field.blankRows),
      };
    } else {
      end = parseAddress(endRef.toUpperCase());
    }
  }

  return { sheet: split.sheet, start, end };
}

function headerCellScore(value: CellValue | undefined): number {
  if (typeof value !== 'string') return 0;
  const trimmed = value.trim();
  if (!trimmed) return 0;
  if (trimmed.length > 64) return -1;
  if (/[<>=%]/.test(trimmed)) return -2;
  if (/^\d+([./-]\d+)*$/.test(trimmed)) return -2;
  if (/^(true|false|yes|no|ok|nq|nd)$/i.test(trimmed)) return -2;
  if (/^[A-Z0-9._-]{7,}$/i.test(trimmed) && !/\s/.test(trimmed)) return -2;
  if (/[a-z]/i.test(trimmed)) return 2;
  return 0;
}

function maybePromoteSuggestedTableHeader(
  field: StencilField,
  workbook: Workbook | null,
  defaultSheet: string,
): StencilField {
  if (!workbook || field.type !== 'table' || !field.range) return field;

  const selection = getFieldSelection(field, workbook, defaultSheet);
  if (!selection) return field;
  if (selection.start.row === 0) return field;

  const sheetName = selection.sheet ?? defaultSheet;
  const sheetData = getSheetData(workbook, sheetName);
  const startCol = Math.min(selection.start.col, selection.end.col);
  const endCol = Math.max(selection.start.col, selection.end.col);
  const currentHeaderRow = selection.start.row;
  const candidateHeaderRow = currentHeaderRow - 1;

  let currentScore = 0;
  let candidateScore = 0;
  for (let col = startCol; col <= endCol; col++) {
    currentScore += headerCellScore(sheetData.data[currentHeaderRow]?.[col]);
    candidateScore += headerCellScore(sheetData.data[candidateHeaderRow]?.[col]);
  }

  if (candidateScore <= currentScore) return field;

  const nextStart = { row: candidateHeaderRow, col: startCol };
  const nextEnd = { row: selection.end.row, col: endCol };
  const nextRef = `${sheetName !== defaultSheet ? `${sheetName}!` : ''}${formatRange(nextStart, nextEnd, true)}`;
  return {
    ...field,
    range: nextRef,
    columns: undefined,
  };
}

function withGuessedTypes(field: StencilField, workbook: Workbook | null, defaultSheet: string): StencilField {
  const selection = field.columns ? getFieldSelection(field, workbook, defaultSheet) : null;
  if (!workbook || !selection || field.tableOrientation === 'vertical') return field;
  const types = guessColumnTypes(
    getSheetData(workbook, selection.sheet ?? defaultSheet),
    field.columns ?? {},
    selection.start.row,
    selection.end.row,
  );
  return Object.keys(types).length > 0 ? { ...field, columnTypes: types } : field;
}

export default function App() {
  const [launchUrl] = useState(() => new URLSearchParams(window.location.hash.slice(1)).get('launch'));
  const spreadsheet = useSpreadsheet(!launchUrl && !embedded);
  const schema = useSchema();
  const [mode, setMode] = useState<Mode>('select');
  const [showFieldDialog, setShowFieldDialog] = useState(false);
  const [editingField, setEditingField] = useState<StencilField | null>(null);
  const [editingExistingFieldName, setEditingExistingFieldName] = useState<string | null>(null);
  const [dialogSelection, setDialogSelection] = useState<DialogSelectionState | null>(null);
  const [fieldDialogTitle, setFieldDialogTitle] = useState<string | null>(null);
  const [selectedFieldName, setSelectedFieldName] = useState<string | null>(null);
  const [suggestionPreview, setSuggestionPreview] = useState<SuggestionPreviewState | null>(null);
  const [revealToken, setRevealToken] = useState(0);
  const [focusToken, setFocusToken] = useState(0);
  const [activeTab, setActiveTab] = useState<AppTab>('editor');
  const [fileError, setFileError] = useState<string | null>(null);
  const [pendingLargeBuffer, setPendingLargeBuffer] = useState<ArrayBuffer | null>(null);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [rightSidebarCollapsed, setRightSidebarCollapsed] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return browserStore.getItem(CONFIG_SIDEBAR_COLLAPSED_KEY) === 'true';
  });
  const [showHiddenColumns, setShowHiddenColumns] = useState(false);
  const [configTab, setConfigTab] = useState<ConfigTab>(() => {
    if (typeof window === 'undefined') return 'fields';
    const stored = browserStore.getItem(CONFIG_TAB_KEY) as ConfigTab | null;
    const known: ConfigTab[] = ['fields', 'suggest', 'problems', 'versions', 'yaml'];
    return stored && known.includes(stored) ? stored : 'fields';
  });
  const [configWidth, setConfigWidth] = useState<number>(() => {
    if (typeof window === 'undefined') return 340;
    const stored = Number(browserStore.getItem(CONFIG_WIDTH_KEY));
    return Number.isFinite(stored) && stored >= 260 && stored <= 640 ? stored : 340;
  });
  const [suggestions, setSuggestions] = useState<SchemaSuggestion[]>([]);
  const [activeSuggestionId, setActiveSuggestionId] = useState<string | null>(null);
  const [renamingField, setRenamingField] = useState<StencilField | null>(null);
  const currentFileBuffer = useRef<ArrayBuffer | null>(null);
  const { loadFile } = spreadsheet;
  const { loadSchema, openSchema, setActiveVersionIndex } = schema;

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

  const [pendingVersionAdd, setPendingVersionAdd] = useState<{
    sourceDiscValue: string;
    copiedFields: StencilField[];
    previousWorkbook: Workbook | null;
  } | null>(null);
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    if (typeof window !== 'undefined') {
      return (browserStore.getItem('stencil-theme') as 'dark' | 'light') ?? 'dark';
    }
    return 'dark';
  });

  // Inside another application, that application hands over the workbook and gets each edit.
  const [openedByHost, setOpenedByHost] = useState(false);
  useEffect(() => {
    if (!embedded) return;
    return listenToHost({
      open: ({ workbook, schema: opened, versionIndex }) => {
        loadFile(workbook).then(() => {
          currentFileBuffer.current = workbook;
          openSchema(opened);
          setActiveVersionIndex(versionIndex);
          setFileError(null);
          setOpenedByHost(true);
        }).catch((error: unknown) => setFileError(describeWorkbookLoadError(undefined, error)));
      },
      theme: setTheme,
      fail: (message) => setFileError(`Could not read this stencil. ${message}`),
    });
  }, [loadFile, openSchema, setActiveVersionIndex]);

  const editedSchema = schema.schema;
  const editedVersion = schema.activeVersion?.discriminatorValue;
  useEffect(() => {
    if (openedByHost) sendChange(editedSchema, editedVersion);
  }, [openedByHost, editedSchema, editedVersion]);

  useEffect(() => {
    document.documentElement.classList.toggle('light', theme === 'light');
    document.documentElement.classList.toggle('dark', theme === 'dark');
    browserStore.setItem('stencil-theme', theme);
  }, [theme]);

  useEffect(() => {
    browserStore.setItem(CONFIG_SIDEBAR_COLLAPSED_KEY, String(rightSidebarCollapsed));
  }, [rightSidebarCollapsed]);

  useEffect(() => {
    browserStore.setItem(CONFIG_WIDTH_KEY, String(configWidth));
  }, [configWidth]);

  useEffect(() => {
    browserStore.setItem(CONFIG_TAB_KEY, configTab);
  }, [configTab]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setCommandPaletteOpen((current) => !current);
      }
      if (event.key === 'Escape') {
        setCommandPaletteOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Auto-capture fingerprints when the user edits fields. Capture is skipped
  // when the workbook or the active version changes in the same update (loading
  // a file or switching version), because the fields at that point do not belong
  // to the loaded workbook yet and capturing would overwrite good fingerprints.
  const prevFingerprintInputsRef = useRef<{
    fields: StencilField[] | undefined;
    workbook: Workbook | null;
    versionIndex: number;
  } | null>(null);
  useEffect(() => {
    const fields = schema.activeVersion?.fields;
    const current = {
      fields,
      workbook: spreadsheet.workbook,
      versionIndex: schema.activeVersionIndex,
    };
    const previous = prevFingerprintInputsRef.current;
    prevFingerprintInputsRef.current = current;

    if (!previous || !fields || fields.length === 0 || !spreadsheet.workbook) return;
    if (previous.fields === fields) return;
    if (previous.workbook !== spreadsheet.workbook) return;
    if (previous.versionIndex !== schema.activeVersionIndex) return;

    schema.captureFingerprints(spreadsheet.workbook);
  }, [schema, spreadsheet.workbook, schema.activeVersionIndex]);

  const injectRemapSuggestions = useCallback(
    (remaps: import('./lib/field-fingerprints').RemapSuggestion[], fields: StencilField[]) => {
      const remapSuggestions: RemapFieldSuggestion[] = remaps.map((r) => {
        const field = fields.find((f) => f.name === r.fieldName);
        const ref = r.newRef;
        const sheetSep = ref.indexOf('!');
        const sheetName = sheetSep >= 0 ? ref.slice(0, sheetSep) : spreadsheet.sheetNames[0] ?? '';

        const updatedField: StencilField = {
          ...field!,
          ...(field?.cell ? { cell: r.newRef } : { range: r.newRef }),
          // Clear column mappings — columns likely shifted, let the dialog re-derive them
          columns: undefined,
        };

        return {
          id: `remap:${r.fieldName}`,
          kind: 'remap' as const,
          sheetName,
          score: r.confidence,
          reasons: [
            `Field moved from ${r.oldRef}`,
            `Matched values: ${r.matchedValues.slice(0, 3).join(', ')}`,
          ],
          fieldName: r.fieldName,
          oldRef: r.oldRef,
          newRef: r.newRef,
          field: updatedField,
          targetRef: r.newRef,
        };
      });

      setSuggestions(remapSuggestions);
      setActiveSuggestionId(remapSuggestions[0]?.id ?? null);
      setSuggestionPreview(null);
    },
    [spreadsheet.sheetNames],
  );

  // Complete pending version add once the NEW workbook is loaded
  useEffect(() => {
    if (!pendingVersionAdd || !spreadsheet.workbook) {
      if (pendingVersionAdd) console.log('[pending-version] waiting for workbook...');
      return;
    }
    // Wait until the workbook has actually changed (new file loaded)
    if (spreadsheet.workbook === pendingVersionAdd.previousWorkbook) {
      console.log('[pending-version] workbook unchanged, still waiting...');
      return;
    }
    console.log('[pending-version] new workbook loaded, completing version add');

    const { sourceDiscValue, copiedFields } = pendingVersionAdd;
    setPendingVersionAdd(null);

    const remaps = schema.suggestRemappings(
      sourceDiscValue,
      spreadsheet.workbook,
      copiedFields,
    );
    if (remaps.length > 0) {
      injectRemapSuggestions(remaps, copiedFields);
    }
  }, [pendingVersionAdd, spreadsheet.workbook, schema, injectRemapSuggestions]);

  const handleSwitchVersion = useCallback(
    (index: number) => {
      // Save current file for current version before switching
      const currentVersion = schema.activeVersion;
      if (currentVersion?.id && currentVersion.discriminatorValue && currentFileBuffer.current) {
        saveVersionFile(currentVersion.id, currentVersion.discriminatorValue, currentFileBuffer.current).catch(() => { /* ignore */ });
      }

      schema.setActiveVersionIndex(index);

      // Clear UI state
      setSuggestions([]);
      setActiveSuggestionId(null);
      setSuggestionPreview(null);
      setDialogSelection(null);
      setShowFieldDialog(false);
      setEditingField(null);
      setSelectedFieldName(null);
      spreadsheet.clearSelection();

      // Load the file associated with the new version
      const newVersion = schema.schema.versions[index];
      if (newVersion?.id && newVersion.discriminatorValue) {
        loadVersionFile(newVersion.id, newVersion.discriminatorValue)
          .then((buffer) => {
            if (buffer) {
              spreadsheet.loadFromBuffer(buffer);
              currentFileBuffer.current = buffer;
            } else if (!embedded) {
              currentFileBuffer.current = null;
              spreadsheet.reset();
            }
          })
          .catch(() => { /* ignore */ });
      }
    },
    [schema, spreadsheet],
  );

  const loadWorkbookBuffer = useCallback(
    async (buffer: ArrayBuffer) => {
      try {
        await spreadsheet.loadFile(buffer);
        setFileError(null);
      } catch (error) {
        setFileError(describeWorkbookLoadError(undefined, error));
        return;
      }
      currentFileBuffer.current = buffer;
      setSuggestions([]);
      setActiveSuggestionId(null);
      setSuggestionPreview(null);
      setDialogSelection(null);

      const activeVersion = schema.activeVersion;
      if (activeVersion?.id && activeVersion.discriminatorValue) {
        saveVersionFile(activeVersion.id, activeVersion.discriminatorValue, buffer).catch(() => { /* ignore */ });
      }
    },
    [spreadsheet, schema.activeVersion],
  );

  const handleFileLoaded = useCallback(
    (buffer: ArrayBuffer) => {
      // A huge workbook blocks the tab while it parses, so ask first.
      if (isLargeWorkbook(buffer.byteLength)) {
        setPendingLargeBuffer(buffer);
        return;
      }
      void loadWorkbookBuffer(buffer);
    },
    [loadWorkbookBuffer],
  );

  /**
   * Single entry point for everything a grid gesture can mean. The view always
   * hands over the final selection it resolved from the pointer, so this never
   * reads selection state that React has not committed yet.
   */
  const handleSelectionEnd = useCallback((result: GestureResult) => {
    const activeVersion = schema.activeVersion;
    const defaultSheet = spreadsheet.sheetNames[0] ?? '';
    const sheetName = spreadsheet.activeSheet;
    const { selection } = result;

    switch (result.kind) {
      case 'select-field': {
        if (result.fieldName) setSelectedFieldName(result.fieldName);
        spreadsheet.clearSelection();
        return;
      }

      case 'select-suggestion': {
        if (result.suggestionId) setActiveSuggestionId(result.suggestionId);
        return;
      }

      case 'move-field': {
        const existing = activeVersion?.fields.find((field) => field.name === result.fieldName);
        if (existing && result.moved) {
          schema.replaceField(
            existing.name,
            applySelectionToField(existing, selection, {
              sheetName,
              defaultSheet,
              sourceRange: result.sourceRange,
            }),
          );
        }
        if (existing) setSelectedFieldName(existing.name);
        spreadsheet.clearSelection();
        return;
      }

      case 'resize-field': {
        const existing = activeVersion?.fields.find((field) => field.name === result.fieldName);
        if (!existing) return;
        setSelectedFieldName(existing.name);
        setDialogSelection({ sheetName, selection });
        setEditingField(existing);
        setEditingExistingFieldName(existing.name);
        setFieldDialogTitle('Edit Field');
        setShowFieldDialog(true);
        return;
      }

      case 'resize-suggestion': {
        if (!result.suggestionId) return;
        setSuggestionPreview({
          suggestionId: result.suggestionId,
          sheetName,
          selection,
        });
        return;
      }

      default: {
        if (mode === 'discriminator') {
          const ref = formatAddress(selection.start);
          const sheetRef = sheetName !== defaultSheet ? `${sheetName}!${ref}` : ref;
          schema.setDiscriminator(sheetRef);

          // Auto-set current version's discriminator value from the cell
          const cellValue = spreadsheet.sheetData?.data[selection.start.row]?.[selection.start.col];
          if (cellValue != null) {
            schema.setVersionDiscriminatorValue(String(cellValue).trim());
          }

          setMode('select');
          spreadsheet.clearSelection();
          return;
        }

        setSelectedFieldName(null);
        setEditingField(null);
        setEditingExistingFieldName(null);
        setFieldDialogTitle(null);
        setDialogSelection({ sheetName, selection });
        setShowFieldDialog(true);
        return;
      }
    }
  }, [mode, schema, spreadsheet]);

  const handleSaveField = useCallback(
    (field: StencilField) => {
      if (editingExistingFieldName) {
        if (field.name === editingExistingFieldName) {
          schema.replaceField(editingExistingFieldName, field);
        } else {
          const validation = schema.activeVersion?.validation[editingExistingFieldName];
          schema.addField(field);
          if (validation) {
            schema.setValidation(field.name, validation);
          }
          schema.removeField(editingExistingFieldName);
        }
      } else {
        schema.addField(field);
      }
      setSelectedFieldName(field.name);
      setEditingField(null);
      setEditingExistingFieldName(null);
      // A saved field answers any suggestion covering the same region, including the
      // ones the reader defined by drawing a selection instead of pressing Accept.
      setSuggestions((current) => dropSuggestionsCoveredBy(
        current,
        [
          ...(schema.activeVersion?.fields ?? []).filter((entry) => entry.name !== field.name),
          field,
        ],
        spreadsheet.sheetNames[0] ?? '',
      ));
      setDialogSelection(null);
      setFieldDialogTitle(null);
      setShowFieldDialog(false);
      spreadsheet.clearSelection();
      setFocusToken((token) => token + 1);
    },
    [editingExistingFieldName, schema, spreadsheet],
  );

  const handleCancelDialog = useCallback(() => {
    setSuggestionPreview(null);
    setEditingField(null);
    setEditingExistingFieldName(null);
    setDialogSelection(null);
    setFieldDialogTitle(null);
    setShowFieldDialog(false);
    // The selection stays: cancelling "define field" should not throw away the
    // range the reader picked, which they may want to map differently or use
    // with the sheet's format strip.
    setFocusToken((token) => token + 1);
  }, []);

  const handleHighlightField = useCallback(
    (field: StencilField) => {
      setSelectedFieldName(field.name);
      const selection = getFieldSelection(field, spreadsheet.workbook, spreadsheet.sheetNames[0] ?? '');
      if (!selection) return;

      if (selection.sheet && selection.sheet !== spreadsheet.activeSheet) {
        spreadsheet.switchSheet(selection.sheet);
      }

      spreadsheet.setSelection({ start: selection.start, end: selection.end });
      setRevealToken((token) => token + 1);
    },
    [spreadsheet],
  );

  const renameField = useCallback((field: StencilField, nextName: string) => {
    const trimmed = nextName.trim();
    if (!trimmed || trimmed === field.name) return;

    const validation = schema.activeVersion?.validation[field.name];
    schema.addField({ ...field, name: trimmed });
    if (validation) {
      schema.setValidation(trimmed, validation);
    }
    schema.removeField(field.name);
  }, [schema]);

  const handleImport = useCallback(
    (imported: StencilSchema) => {
      schema.loadSchema(imported);
    },
    [schema],
  );

  const handleNew = useCallback(() => {
    spreadsheet.reset();
    schema.resetSchema();
    setSuggestions([]);
    setSelectedFieldName(null);
  }, [spreadsheet, schema]);

  const handleToggleDiscriminator = useCallback(() => {
    setMode((m) => (m === 'discriminator' ? 'select' : 'discriminator'));
  }, []);

  // New schema (⌘N / Ctrl+N), advertised in the File menu.
  useEffect(() => {
    const handleNewShortcut = (event: KeyboardEvent) => {
      if (embedded || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'n') return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
      event.preventDefault();
      handleNew();
    };

    document.addEventListener('keydown', handleNewShortcut);
    return () => document.removeEventListener('keydown', handleNewShortcut);
  }, [handleNew]);

  const handleAddDiscriminatorRef = useCallback((ref: string, value?: string | null) => {
    schema.setDiscriminator(ref);
    if (value && value.trim()) {
      schema.setVersionDiscriminatorValue(value.trim());
    }
    setMode('select');
    spreadsheet.clearSelection();
  }, [schema, spreadsheet]);

  const handleSetSelection = useCallback(
    (nextSelection: { start: CellAddress; end: CellAddress }) => {
      spreadsheet.setSelection(nextSelection);
    },
    [spreadsheet],
  );

  const handleSelectField = useCallback((fieldName: string) => {
    setSelectedFieldName(fieldName);
  }, []);

  const openFieldEditor = useCallback((field: StencilField) => {
    const selection = getFieldSelection(field, spreadsheet.workbook, spreadsheet.sheetNames[0] ?? '');
    setSelectedFieldName(field.name);
    if (selection) {
      setDialogSelection({
        sheetName: selection.sheet ?? (spreadsheet.sheetNames[0] ?? spreadsheet.activeSheet),
        selection: {
          start: selection.start,
          end: selection.end,
        },
      });
    } else {
      setDialogSelection({
        sheetName: spreadsheet.activeSheet,
        selection: { start: { col: 0, row: 0 }, end: { col: 0, row: 0 } },
      });
    }
    setEditingField(field);
    setEditingExistingFieldName(field.name);
    setFieldDialogTitle('Edit Field');
    setShowFieldDialog(true);
  }, [spreadsheet.activeSheet, spreadsheet.sheetNames, spreadsheet.workbook]);

  const handleEditFieldFromSheet = useCallback((fieldName: string) => {
    const field = schema.activeVersion?.fields.find((entry) => entry.name === fieldName);
    if (!field) return;
    openFieldEditor(field);
  }, [openFieldEditor, schema.activeVersion?.fields]);

  const handleOpenFileInEditor = useCallback(
    async ({ sourcePath, file }: { sourcePath: string; file?: File }) => {
      try {
        if (file) {
          const buffer = await file.arrayBuffer();
          await spreadsheet.loadFile(buffer);
          setFileError(null);
          setActiveTab('editor');
          setSuggestions([]);
          setActiveSuggestionId(null);
          setDialogSelection(null);
          return;
        }

        if (!isLikelyTauriRuntime()) {
          return;
        }

        const bytes = await invoke<number[]>('read_file_bytes', { filePath: sourcePath });
        const buffer = new Uint8Array(bytes).buffer;
        await spreadsheet.loadFile(buffer);
        setFileError(null);
        setActiveTab('editor');
        setSuggestions([]);
        setActiveSuggestionId(null);
        setSuggestionPreview(null);
        setDialogSelection(null);
      } catch (error) {
        setFileError(describeWorkbookLoadError(file?.name ?? sourcePath.split('/').pop(), error));
      }
    },
    [spreadsheet],
  );

  const handleScanSuggestions = useCallback(() => {
    if (!spreadsheet.workbook) return;
    const nextSuggestions = scanWorkbookForSuggestions(spreadsheet.workbook, {
      existingFields: schema.activeVersion?.fields ?? [],
      existingDiscriminatorCells: schema.schema.discriminator.cells ?? [],
    });
    setSuggestions(nextSuggestions);
    setActiveSuggestionId(nextSuggestions[0]?.id ?? null);
    setSuggestionPreview(null);
    setConfigTab('suggest');
  }, [schema.activeVersion?.fields, schema.schema.discriminator.cells, spreadsheet.workbook]);

  const applySuggestion = useCallback((suggestion: SchemaSuggestion) => {
    if (suggestion.kind === 'discriminator') {
      schema.setDiscriminator(suggestion.cellRef);
      schema.setVersionDiscriminatorValue(suggestion.discriminatorValue);
      setSuggestions((current) => current.filter((entry) => entry.id !== suggestion.id));
      setActiveSuggestionId((current) => current === suggestion.id ? null : current);
      setSuggestionPreview((current) => current?.suggestionId === suggestion.id ? null : current);
      return;
    }

    if (suggestion.kind === 'remap') {
      schema.updateField(suggestion.fieldName, suggestion.field);
      setSuggestions((current) => current.filter((entry) => entry.id !== suggestion.id));
      setActiveSuggestionId((current) => current === suggestion.id ? null : current);
      setSuggestionPreview((current) => current?.suggestionId === suggestion.id ? null : current);
      spreadsheet.clearSelection();
      return;
    }

    let acceptedField = maybePromoteSuggestedTableHeader(
      suggestion.field,
      spreadsheet.workbook,
      spreadsheet.sheetNames[0] ?? '',
    );
    const previewSelection = suggestionPreview?.suggestionId === suggestion.id
      ? suggestionPreview
      : null;
    if (previewSelection) {
      acceptedField = applySelectionToField(
        { ...acceptedField, columns: acceptedField.type === 'table' ? undefined : acceptedField.columns },
        normalizeRange(previewSelection.selection.start, previewSelection.selection.end),
        {
          sheetName: previewSelection.sheetName,
          defaultSheet: spreadsheet.sheetNames[0] ?? '',
        },
      );
    }

    acceptedField = withGuessedTypes(acceptedField, spreadsheet.workbook, spreadsheet.sheetNames[0] ?? '');

    const existingFields = schema.activeVersion?.fields ?? [];
    const existing = existingFields.find((field) => field.name === acceptedField.name);
    if (existing) {
      schema.replaceField(existing.name, acceptedField);
    } else {
      schema.addField(acceptedField);
    }
    setSelectedFieldName(acceptedField.name);
    setSuggestions((current) => dropSuggestionsCoveredBy(
      current.filter((entry) => entry.id !== suggestion.id),
      [...existingFields.filter((field) => field.name !== acceptedField.name), acceptedField],
      spreadsheet.sheetNames[0] ?? '',
    ));
    setActiveSuggestionId((current) => current === suggestion.id ? null : current);
    setSuggestionPreview((current) => current?.suggestionId === suggestion.id ? null : current);
    spreadsheet.clearSelection();
  }, [schema, spreadsheet, suggestionPreview]);

  const handleAcceptAllSuggestions = useCallback(() => {
    for (const suggestion of suggestions) {
      if (suggestion.kind === 'discriminator') {
        schema.setDiscriminator(suggestion.cellRef);
        schema.setVersionDiscriminatorValue(suggestion.discriminatorValue);
        continue;
      }

      if (suggestion.kind === 'remap') {
        const existing = schema.activeVersion?.fields.find((f) => f.name === suggestion.fieldName);
        if (existing) {
          if (existing.cell) {
            schema.updateField(suggestion.fieldName, { cell: suggestion.newRef });
          } else if (existing.range) {
            schema.updateField(suggestion.fieldName, { range: suggestion.newRef });
          }
        }
        continue;
      }

      const existing = schema.activeVersion?.fields.find((field) => field.name === suggestion.field.name);
      if (existing) {
        schema.updateField(existing.name, suggestion.field);
      } else {
        schema.addField(withGuessedTypes(suggestion.field, spreadsheet.workbook, spreadsheet.sheetNames[0] ?? ''));
      }
    }

    setSuggestions([]);
    setActiveSuggestionId(null);
    setSuggestionPreview(null);
  }, [schema, spreadsheet, suggestions]);

  const handleDismissSuggestion = useCallback((suggestionId: string) => {
    setSuggestions((current) => current.filter((entry) => entry.id !== suggestionId));
    setActiveSuggestionId((current) => current === suggestionId ? null : current);
    setSuggestionPreview((current) => current?.suggestionId === suggestionId ? null : current);
  }, []);

  const handleFocusSuggestion = useCallback((suggestion: SchemaSuggestion) => {
    let rawRef: string | undefined;
    let selectionField: { name: string; cell?: string; range?: string };

    if (suggestion.kind === 'discriminator') {
      rawRef = suggestion.cellRef;
      selectionField = { name: suggestion.id, cell: suggestion.cellRef };
    } else if (suggestion.kind === 'remap') {
      rawRef = suggestion.newRef;
      selectionField = { name: suggestion.fieldName, ...(suggestion.newRef.includes(':') ? { range: suggestion.newRef } : { cell: suggestion.newRef }) };
    } else {
      rawRef = suggestion.field.cell ?? suggestion.field.range;
      selectionField = { name: suggestion.field.name, cell: suggestion.field.cell, range: suggestion.field.range };
    }
    if (!rawRef) return;

    const selection = getFieldSelection(selectionField, spreadsheet.workbook, spreadsheet.sheetNames[0] ?? '');
    if (!selection) return;

    if (selection.sheet && selection.sheet !== spreadsheet.activeSheet) {
      spreadsheet.switchSheet(selection.sheet);
    }

    spreadsheet.setSelection({ start: selection.start, end: selection.end });
    setRevealToken((token) => token + 1);
    setActiveSuggestionId(suggestion.id);
    setSuggestionPreview((current) => current?.suggestionId === suggestion.id ? current : null);
    setActiveTab('editor');
  }, [spreadsheet]);

  const handleAddVersion = useCallback(
    (discriminatorValue: string, copyFromIndex?: number, newFileBuffer?: ArrayBuffer) => {
      const sourceVersion =
        copyFromIndex != null ? schema.schema.versions[copyFromIndex] : undefined;
      const sourceDiscValue = sourceVersion?.discriminatorValue;
      const copiedFields = sourceVersion?.fields.map((f) => ({ ...f }));
      const newVersionId = schema.addVersion(discriminatorValue, copyFromIndex);

      if (newFileBuffer) {
        currentFileBuffer.current = newFileBuffer;
        saveVersionFile(newVersionId, discriminatorValue, newFileBuffer).catch(() => { /* ignore */ });
        spreadsheet.loadFromBuffer(newFileBuffer, true);
      }

      // Check for remap suggestions using the copied fields directly
      // (React state hasn't re-rendered yet so we can't read from activeVersion)
      if (newFileBuffer && sourceDiscValue && copiedFields) {
        setPendingVersionAdd({
          sourceDiscValue,
          copiedFields,
          previousWorkbook: spreadsheet.workbook,
        });
        return;
      }

      if (sourceDiscValue && copiedFields && spreadsheet.workbook) {
        const remaps = schema.suggestRemappings(
          sourceDiscValue,
          spreadsheet.workbook,
          copiedFields,
        );
        if (remaps.length > 0) {
          injectRemapSuggestions(remaps, copiedFields);
        }
      }
    },
    [injectRemapSuggestions, schema, spreadsheet],
  );

  const handleGuessDiscriminator = useCallback(
    async (file: File): Promise<string | null> => {
      const cells = schema.schema.discriminator.cells;
      if (!cells || cells.length === 0) return null;

      try {
        const buffer = await file.arrayBuffer();
        const { parseWorkbook, getCellValue, getSheetNames } = await import('./lib/excel');
        const wb = await parseWorkbook(buffer);
        const sheetNames = getSheetNames(wb);
        const defaultSheet = sheetNames[0] ?? '';

        const values: string[] = [];
        for (const cellRef of cells) {
          const sheetSep = cellRef.indexOf('!');
          const sheetName = sheetSep >= 0 ? cellRef.slice(0, sheetSep) : defaultSheet;
          const addr = sheetSep >= 0 ? cellRef.slice(sheetSep + 1) : cellRef;
          const val = getCellValue(wb, sheetName, addr);
          if (val != null) values.push(String(val).trim());
        }

        return values.filter(Boolean).join(' ') || null;
      } catch {
        return null;
      }
    },
    [schema.schema.discriminator.cells],
  );

  const handleDuplicateField = useCallback((field: StencilField) => {
    schema.duplicateField(field.name);
  }, [schema]);

  const handleEditFieldFromPanel = useCallback((field: StencilField) => {
    openFieldEditor(field);
  }, [openFieldEditor]);

  const handleConfirmRenameField = useCallback((nextName: string) => {
    if (!renamingField) return;
    renameField(renamingField, nextName);
    setRenamingField(null);
  }, [renameField, renamingField]);

  const handleCancelNameDialog = useCallback(() => {
    setRenamingField(null);
  }, []);

  const activeVersion = schema.activeVersion;

  const commandPaletteItems: CommandPaletteItem[] = [
    {
      id: 'global:new',
      label: 'New schema',
      group: 'Global',
      keywords: ['create reset schema'],
      onSelect: handleNew,
    },
    {
      id: 'global:editor-tab',
      label: 'Open schema editor',
      group: 'Global',
      keywords: ['tab editor schema'],
      onSelect: () => setActiveTab('editor'),
    },
    {
      id: 'global:extract-tab',
      label: 'Open batch extract',
      group: 'Global',
      keywords: ['tab extract batch'],
      onSelect: () => setActiveTab('extract'),
    },
    {
      id: 'global:undo',
      label: 'Undo last schema change',
      group: 'Global',
      keywords: ['undo revert history'],
      onSelect: schema.undo,
    },
    {
      id: 'global:redo',
      label: 'Redo schema change',
      group: 'Global',
      keywords: ['redo repeat history'],
      onSelect: schema.redo,
    },
    {
      id: 'global:scan',
      label: 'Scan workbook for suggestions',
      group: 'Global',
      keywords: ['suggestions scan detect'],
      onSelect: handleScanSuggestions,
    },
    {
      id: 'global:discriminator',
      label: mode === 'discriminator' ? 'Exit discriminator mode' : 'Enter discriminator mode',
      group: 'Global',
      keywords: ['discriminator version'],
      onSelect: handleToggleDiscriminator,
    },
  ];

  if (suggestions.length > 0) {
    commandPaletteItems.push({
      id: 'global:accept-all',
      label: 'Accept all suggestions',
      group: 'Global',
      keywords: ['suggestions accept all'],
      onSelect: handleAcceptAllSuggestions,
    });
  }

  for (const version of schema.schema.versions) {
    const index = schema.schema.versions.findIndex((entry) => entry === version);
    commandPaletteItems.push({
      id: `version:${version.id ?? version.discriminatorValue}:${index}`,
      label: `Switch to version ${version.discriminatorValue}`,
      group: 'Versions',
      hint: index === schema.activeVersionIndex ? 'Current' : undefined,
      keywords: ['version switch discriminator'],
      onSelect: () => handleSwitchVersion(index),
    });
  }

  for (const sheetName of spreadsheet.sheetNames) {
    commandPaletteItems.push({
      id: `sheet:${sheetName}`,
      label: `Go to sheet ${sheetName}`,
      group: 'Sheets',
      hint: sheetName === spreadsheet.activeSheet ? 'Current' : undefined,
      keywords: ['sheet tab workbook'],
      onSelect: () => {
        setActiveTab('editor');
        spreadsheet.switchSheet(sheetName);
      },
    });
  }

  for (const field of activeVersion?.fields ?? []) {
    commandPaletteItems.push({
      id: `field:focus:${field.name}`,
      label: `Focus field ${field.name}`,
      group: 'Fields',
      hint: field.type === 'table' ? 'Table' : (field.type ?? 'str'),
      keywords: [field.name, field.cell ?? field.range ?? '', 'field focus jump'],
      onSelect: () => {
        setActiveTab('editor');
        handleHighlightField(field);
      },
    });
    commandPaletteItems.push({
      id: `field:edit:${field.name}`,
      label: `Edit field ${field.name}`,
      group: 'Fields',
      keywords: [field.name, 'field edit'],
      onSelect: () => {
        setActiveTab('editor');
        handleEditFieldFromPanel(field);
      },
    });
  }

  for (const suggestion of suggestions) {
    const label = suggestion.kind === 'discriminator'
      ? `Focus suggestion ${suggestion.discriminatorValue}`
      : suggestion.kind === 'remap'
        ? `Focus remap ${suggestion.fieldName}`
        : `Focus suggestion ${suggestion.field.name}`;
    const acceptLabel = suggestion.kind === 'discriminator'
      ? `Accept discriminator ${suggestion.discriminatorValue}`
      : suggestion.kind === 'remap'
        ? `Accept remap ${suggestion.fieldName}`
        : `Accept suggestion ${suggestion.field.name}`;
    commandPaletteItems.push({
      id: `suggestion:focus:${suggestion.id}`,
      label,
      group: 'Suggestions',
      keywords: ['suggestion focus jump', suggestion.id],
      onSelect: () => {
        setActiveTab('editor');
        handleFocusSuggestion(suggestion);
      },
    });
    commandPaletteItems.push({
      id: `suggestion:accept:${suggestion.id}`,
      label: acceptLabel,
      group: 'Suggestions',
      keywords: ['suggestion accept apply', suggestion.id],
      onSelect: () => {
        setActiveTab('editor');
        applySuggestion(suggestion);
      },
    });
  }

  const { undo: undoSchemaChange, redo: redoSchemaChange } = schema;

  // Status bar: what is selected, which field it belongs to, what is wrong.
  const selectionLabel = spreadsheet.selection
    ? formatRange(spreadsheet.selection.start, spreadsheet.selection.end)
    : null;

  const fieldAtSelection = useMemo(() => {
    const selection = spreadsheet.selection;
    if (!selection) return null;
    const defaultSheet = spreadsheet.sheetNames[0] ?? 'Sheet1';
    const cell = selection.start;
    return (
      (activeVersion?.fields ?? []).find((field) => {
        const ref = field.cell ?? field.range;
        if (!ref) return false;
        try {
          const parsed = parseFieldRef(ref, defaultSheet);
          if (!parsed) return false;
          return (
            cell.row >= parsed.startRow &&
            cell.row <= parsed.endRow &&
            cell.col >= parsed.startCol &&
            cell.col <= parsed.endCol
          );
        } catch {
          return false;
        }
      }) ?? null
    );
  }, [spreadsheet.selection, spreadsheet.sheetNames, activeVersion]);

  const problemCount = useMemo(
    () =>
      findSchemaProblems(
        activeVersion?.fields ?? [],
        schema.schema.versions,
        activeVersion?.discriminatorValue,
        spreadsheet.sheetNames[0] ?? 'Sheet1',
      ).length,
    [activeVersion, schema.schema.versions, spreadsheet.sheetNames],
  );

  // Undo/redo shortcuts. Text inputs keep the browser's own undo behaviour, and
  // the field dialog is left alone so a half-finished edit is not reverted.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!event.metaKey && !event.ctrlKey) return;

      const key = event.key.toLowerCase();
      if (key !== 'z' && key !== 'y') return;

      const target = event.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
      if (showFieldDialog) return;

      event.preventDefault();
      if (key === 'y' || event.shiftKey) {
        redoSchemaChange();
        return;
      }
      undoSchemaChange();
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [undoSchemaChange, redoSchemaChange, showFieldDialog]);

  if (embedded && !openedByHost) {
    return (
      <div className="flex min-h-screen flex-col bg-surface text-sm text-text-secondary">
        {fileError
          ? <FileErrorBanner message={fileError} onDismiss={() => setFileError(null)} />
          : <p role="status" className="m-auto">Opening the workbook...</p>}
      </div>
    );
  }

  if ((!spreadsheet.workbook || !spreadsheet.sheetData) && activeTab === 'editor') {
    return (
      <div className="min-h-screen bg-bg flex flex-col">
        <header className="border-b border-cell-border bg-bg px-6 py-5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="min-w-0">
              <h1 className="text-xl font-bold text-text tracking-tight">
                Stencil Editor
              </h1>
              <p className="mt-1 text-sm text-text-muted">
                Define Excel extraction schemas visually.
              </p>
            </div>
            <div className="inline-flex h-8 rounded-lg border border-border bg-surface/65">
          <Button
            onClick={() => setActiveTab('editor')}
            variant="secondary"
            size="sm"
            className="h-8 rounded-r-none rounded-l-[calc(var(--radius)-1px)] border-0 px-3 text-xs shadow-none"
          >
            Schema Editor
          </Button>
          <Button
            onClick={() => setActiveTab('extract')}
            variant="ghost"
            size="sm"
            className="h-8 rounded-l-none rounded-r-[calc(var(--radius)-1px)] border-0 px-3 text-xs text-text-secondary hover:text-text"
          >
            Batch Extract
          </Button>
            </div>
          </div>
        </header>
        {fileError && (
          <FileErrorBanner message={fileError} onDismiss={() => setFileError(null)} />
        )}
        <FileUpload onFileLoaded={handleFileLoaded} />
        <LargeFileDialog
          sizeBytes={pendingLargeBuffer?.byteLength ?? null}
          onConfirm={() => {
            const buffer = pendingLargeBuffer;
            setPendingLargeBuffer(null);
            if (buffer) void loadWorkbookBuffer(buffer);
          }}
          onCancel={() => setPendingLargeBuffer(null)}
        />
      </div>
    );
  }

  return (
    <div className={`flex h-screen flex-col bg-bg ${embedded ? '' : 'p-3'}`}>
      {/* Top bar */}
      <CommandPalette
        open={commandPaletteOpen}
        onOpenChange={setCommandPaletteOpen}
        items={embedded
          ? commandPaletteItems.filter(({ id }) => !['global:new', 'global:editor-tab', 'global:extract-tab'].includes(id))
          : commandPaletteItems}
      />
      <LargeFileDialog
        sizeBytes={pendingLargeBuffer?.byteLength ?? null}
        onConfirm={() => {
          const buffer = pendingLargeBuffer;
          setPendingLargeBuffer(null);
          if (buffer) void loadWorkbookBuffer(buffer);
        }}
        onCancel={() => setPendingLargeBuffer(null)}
      />
      {fileError && (
        <FileErrorBanner message={fileError} onDismiss={() => setFileError(null)} />
      )}
      <div
        className={`flex min-h-0 flex-1 flex-col overflow-hidden bg-surface ${
          embedded
            ? ''
            : 'rounded-xl border border-border-strong shadow-[0_12px_35px_rgb(0_0_0/7%)] dark:shadow-[0_14px_36px_rgb(0_0_0/28%)]'
        }`}
      >
      <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border bg-surface px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          {!embedded && <><span className="hidden text-sm font-bold tracking-tight text-text lg:inline">
            Stencil
          </span>
          <div className="inline-flex h-8 rounded-lg border border-border bg-surface/65">
            <Button
              onClick={() => setActiveTab('editor')}
              variant={activeTab === 'editor' ? 'secondary' : 'ghost'}
              size="sm"
              className={`h-8 rounded-r-none rounded-l-[calc(var(--radius)-1px)] border-0 px-3 text-xs ${
                activeTab === 'editor' ? 'text-text shadow-none' : 'text-text-secondary hover:text-text'
              }`}
            >
              Schema
            </Button>
            <Button
              onClick={() => setActiveTab('extract')}
              variant={activeTab === 'extract' ? 'secondary' : 'ghost'}
              size="sm"
              className={`h-8 rounded-l-none rounded-r-[calc(var(--radius)-1px)] border-0 px-3 text-xs ${
                activeTab === 'extract' ? 'text-text shadow-none' : 'text-text-secondary hover:text-text'
              }`}
            >
              Batch
            </Button>
          </div></>}
          <SchemaTitle
            schema={schema.schema}
            onRename={schema.setName}
            onDescribe={schema.setDescription}
            named={embedded}
          />
          {activeTab === 'editor' && <div className="mx-0.5 hidden h-5 w-px bg-border sm:block" />}
        </div>

        {activeTab === 'editor' && (
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <div className="min-w-0 overflow-x-auto">
              <VersionManager
                versions={schema.schema.versions}
                activeIndex={schema.activeVersionIndex}
                onSwitchVersion={handleSwitchVersion}
                onAddVersion={handleAddVersion}
                onRemoveVersion={schema.removeVersion}
                onUpdateDiscriminatorValue={schema.setVersionDiscriminatorValue}
                onGuessDiscriminator={handleGuessDiscriminator}
              />
            </div>
            <div className="mx-0.5 hidden h-5 w-px bg-border sm:block" />
            <DiscriminatorPicker
              isActive={mode === 'discriminator'}
              currentCell={schema.schema.discriminator.cell}
              cells={schema.schema.discriminator.cells}
              workbook={spreadsheet.workbook}
              sheetNames={spreadsheet.sheetNames}
              activeSheet={spreadsheet.activeSheet}
              onToggle={handleToggleDiscriminator}
              onAddRef={handleAddDiscriminatorRef}
              onRemoveCell={schema.removeDiscriminator}
              onClearAll={schema.clearDiscriminators}
            />
          </div>
        )}

        <div className="ml-auto flex flex-wrap items-center gap-2">
          {activeTab === 'editor' && (
            <>
              <Button
                onClick={handleScanSuggestions}
                disabled={!spreadsheet.workbook}
                size="sm"
                className="h-8 gap-1.5 px-3 text-xs"
                title={
                  spreadsheet.workbook
                    ? 'Scan the workbook for likely fields, tables and discriminator cells'
                    : 'Load a workbook first'
                }
              >
                <svg className="size-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09z" />
                </svg>
                Suggest
              </Button>
              <Button
                onClick={schema.undo}
                variant="outline"
                size="sm"
                disabled={!schema.canUndo}
                className="h-8 bg-elevated px-2.5 text-xs text-text-secondary hover:text-text"
                title="Undo (Ctrl+Z)"
              >
                Undo
              </Button>
              <Button
                onClick={schema.redo}
                variant="outline"
                size="sm"
                disabled={!schema.canRedo}
                className="h-8 bg-elevated px-2.5 text-xs text-text-secondary hover:text-text"
                title="Redo (Ctrl+Shift+Z)"
              >
                Redo
              </Button>
              <div className="mx-0.5 hidden h-5 w-px bg-border sm:block" />
            </>
          )}
          {!embedded && <><FileMenu
            schema={schema.schema}
            onNew={handleNew}
            onOpenWorkbook={handleFileLoaded}
            onImportSchema={handleImport}
          />
          <Button
            onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
            variant="outline"
            size="sm"
            className="h-8 bg-elevated px-2.5 text-sm"
            title={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}
          >
            {theme === 'dark' ? '☀️' : '🌙'}
          </Button></>}
        </div>
      </header>

      {activeTab === 'editor' && (
        <>
          {/* Main content */}
          {spreadsheet.workbook && spreadsheet.sheetData ? (
            <div className="flex-1 flex overflow-hidden">
              {/* Spreadsheet */}
              <div className="flex-1 overflow-hidden">
      <SpreadsheetView
                  sheetData={spreadsheet.sheetData}
                  sheetNames={spreadsheet.sheetNames}
                  activeSheet={spreadsheet.activeSheet}
                  selection={spreadsheet.selection}
                  revealToken={revealToken}
                  focusToken={focusToken}
                  showHiddenColumns={showHiddenColumns}
                  fields={activeVersion?.fields ?? []}
                  activeFieldName={selectedFieldName}
                  discriminatorCells={schema.schema.discriminator.cells}
                  suggestions={suggestions}
                  activeSuggestionId={activeSuggestionId}
                  suggestionPreviewSelection={
                    suggestionPreview?.suggestionId === activeSuggestionId
                      ? suggestionPreview.selection
                      : null
                  }
                  onSetSelection={handleSetSelection}
                  onEndSelection={handleSelectionEnd}
                  onClearSelection={spreadsheet.clearSelection}
                  onSelectField={handleSelectField}
                  onEditField={handleEditFieldFromSheet}
                  onDeleteField={schema.removeField}
                />
              </div>

              {/* Right panel */}
              {!rightSidebarCollapsed && (
                <div
                  className="w-px shrink-0 cursor-col-resize bg-border hover:bg-accent/60 transition-colors"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    const startX = e.clientX;
                    const startW = configWidth;
                    const onMouseMove = (ev: MouseEvent) => {
                      setConfigWidth(Math.max(200, Math.min(600, startW - (ev.clientX - startX))));
                    };
                    const onMouseUp = () => {
                      document.removeEventListener('mousemove', onMouseMove);
                      document.removeEventListener('mouseup', onMouseUp);
                    };
                    document.addEventListener('mousemove', onMouseMove);
                    document.addEventListener('mouseup', onMouseUp);
                  }}
                />
              )}
              <div
                className={`flex shrink-0 flex-col overflow-hidden bg-surface ${
                  rightSidebarCollapsed ? 'border-l border-border' : ''
                }`}
                style={{ width: rightSidebarCollapsed ? 40 : configWidth }}
              >
                <div className={`flex items-center ${rightSidebarCollapsed ? 'justify-center' : 'justify-between px-3 pt-2.5 pb-1'} shrink-0`}>
                  {!rightSidebarCollapsed && <span className="text-xs font-semibold text-text">Schema</span>}
                  <Button
                    onClick={() => setRightSidebarCollapsed(!rightSidebarCollapsed)}
                    variant="ghost"
                    size="icon-sm"
                    className="text-text-secondary hover:text-text"
                    title={rightSidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
                  >
                    <svg
                      className={`h-4 w-4 transition-transform ${rightSidebarCollapsed ? 'rotate-180' : ''}`}
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      strokeWidth={2}
                      aria-hidden="true"
                    >
                      <path strokeLinecap="round" strokeLinejoin="round" d="M13 5l7 7-7 7M5 5l7 7-7 7" />
                    </svg>
                  </Button>
                </div>
                {!rightSidebarCollapsed && (
                  <ConfigSidebar
                    activeTab={configTab}
                    onTabChange={setConfigTab}
                    schema={schema}
                    spreadsheet={spreadsheet}
                    activeVersion={activeVersion}
                    suggestions={suggestions}
                    activeSuggestionId={activeSuggestionId}
                    onScan={handleScanSuggestions}
                    onAcceptSuggestion={applySuggestion}
                    onAcceptAllSuggestions={handleAcceptAllSuggestions}
                    onDismissSuggestion={handleDismissSuggestion}
                    onFocusSuggestion={handleFocusSuggestion}
                    onHighlightField={handleHighlightField}
                    onEditField={handleEditFieldFromPanel}
                    onDuplicateField={handleDuplicateField}
                  />
                )}
              </div>
            </div>
          ) : (
            <FileUpload onFileLoaded={handleFileLoaded} />
          )}
        </>
      )}

      {activeTab === 'editor' && spreadsheet.workbook && spreadsheet.sheetData && (
        <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-border bg-surface px-1 text-[11px] text-text-muted">
          <div className="flex items-center">
            {spreadsheet.sheetNames.map((name) => (
              <button
                key={name}
                onClick={() => spreadsheet.switchSheet(name)}
                className={`border-r border-border px-4 py-2 text-xs font-medium transition-colors ${
                  name === spreadsheet.activeSheet
                    ? 'bg-elevated text-text'
                    : 'text-text-secondary hover:bg-elevated/50 hover:text-text'
                }`}
              >
                {name}
              </button>
            ))}
          </div>

          <div className="flex min-w-0 items-center gap-2 px-2">
            {selectionLabel && (
              <span className="font-mono text-text-secondary">{selectionLabel}</span>
            )}
            {fieldAtSelection && (
              <span className="truncate">
                {fieldAtSelection.name}
                <span className="ml-1.5 text-text-faint">
                  {fieldAtSelection.computed ? 'fx' : fieldAtSelection.type ?? (fieldAtSelection.range ? 'list' : 'str')}
                </span>
              </span>
            )}
            {!selectionLabel && !fieldAtSelection && <span>No selection</span>}
          </div>

          <div className="ml-auto flex items-center gap-3 px-2">
            {problemCount > 0 && (
              <button
                onClick={() => setConfigTab('problems')}
                className="text-amber-700 hover:text-amber-800 dark:text-amber-200 dark:hover:text-amber-100"
                title="Open the problems tab"
              >
                {problemCount} problem{problemCount === 1 ? '' : 's'}
              </button>
            )}
            <button
              onClick={() => setShowHiddenColumns((current) => !current)}
              className="hover:text-text"
            >
              {showHiddenColumns ? 'Hide Hidden Cols' : 'Show Hidden Cols'}
            </button>
          </div>
        </div>
      )}

      {activeTab === 'extract' && (
        <div className="min-h-0 flex-1 overflow-hidden">
          <BatchExtractTab schema={schema.schema} onOpenFileInEditor={handleOpenFileInEditor} />
        </div>
      )}
      </div>

      {/* Field dialog */}
      {(() => {
        const effectiveDialogSelection = dialogSelection ?? (spreadsheet.selection ? {
          sheetName: spreadsheet.activeSheet,
          selection: spreadsheet.selection,
        } : null);
        if (activeTab !== 'editor' || !showFieldDialog || !effectiveDialogSelection) {
          return null;
        }

        const dialogSheetData = effectiveDialogSelection.sheetName === spreadsheet.activeSheet
          ? spreadsheet.sheetData
          : (spreadsheet.workbook ? getSheetData(spreadsheet.workbook, effectiveDialogSelection.sheetName) : null);

        const otherVersionFieldNames = Array.from(new Set(
          schema.schema.versions
            .filter((_, i) => i !== schema.activeVersionIndex)
            .flatMap((v) => v.fields.map((f) => f.name)),
        ));

        return (
          <FieldDialog
            open={showFieldDialog}
            selection={effectiveDialogSelection.selection}
            activeSheet={effectiveDialogSelection.sheetName}
            defaultSheet={spreadsheet.sheetNames[0] ?? ''}
            sheetData={dialogSheetData}
            initialField={editingField}
            title={fieldDialogTitle ?? undefined}
            otherVersionFieldNames={otherVersionFieldNames}
            currentVersionFieldNames={(schema.activeVersion?.fields ?? []).map((f) => f.name)}
            onSave={handleSaveField}
            onCancel={handleCancelDialog}
          />
        );
      })()}

      {renamingField && (
        <FieldNameDialog
          open={Boolean(renamingField)}
          title="Rename Field"
          initialValue={renamingField.name}
          confirmLabel="Save Name"
          onConfirm={handleConfirmRenameField}
          onCancel={handleCancelNameDialog}
        />
      )}

      {/* Mode indicator */}
      {activeTab === 'editor' && mode === 'discriminator' && (
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 px-4 py-2 bg-amber-500/90 text-black rounded-lg text-sm font-medium shadow-lg">
          Click a cell to add as discriminator
        </div>
      )}
    </div>
  );
}
