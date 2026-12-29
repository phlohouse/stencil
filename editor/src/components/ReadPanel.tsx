/** What the marks read from the open workbook, as the tables that come out of it. */
import { getSheetData, type CellValue, type Workbook } from '../lib/excel';
import { firstValueRow, type Region } from '../lib/mark-edit';
import { letterToColIndex } from '../lib/addressing';
import { TYPE_WORDS, typeWords } from '../lib/marks';
import type { StencilField } from '../lib/types';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from './ui/context-menu';

interface ReadPanelProps {
  fields: StencilField[];
  workbook: Workbook | null;
  place: (field: StencilField) => Region | null;
  selected: { name: string; column: string | null } | null;
  onShow: (name: string, column?: string) => void;
  onMove: (name: string, by: number) => void;
  onCopy: (name: string) => void;
}

function Line({ name, type, value, lit, onClick }: {
  name: string;
  type: string;
  value: CellValue;
  lit: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={lit}
      className={`grid h-[26px] w-full grid-cols-[minmax(0,1fr)_92px_minmax(0,1fr)] items-center gap-2 border-b border-border px-3 text-left ${lit ? 'bg-field-soft' : 'hover:bg-muted/60'}`}
    >
      <span className="truncate font-mono text-xs text-text">{name}</span>
      <span className="truncate text-text-muted">{type}</span>
      <span className="truncate text-right text-text">{value === null ? '' : String(value)}</span>
    </button>
  );
}

export function ReadPanel({ fields, workbook, place, selected, onShow, onMove, onCopy }: ReadPanelProps) {
  const values = fields.filter((field) => field.type !== 'table');
  const tables = fields.filter((field) => field.type === 'table');
  const read = (field: StencilField) => {
    const region = place(field);
    if (!region || !workbook?.getWorksheet(region.sheet)) return null;
    return { region, sheet: getSheetData(workbook, region.sheet) };
  };
  return (
    <aside aria-label="What is read" className="w-[320px] shrink-0 overflow-y-auto border-l border-border bg-surface text-[13px]">
      {fields.length === 0 && <p className="p-4 text-text-muted">Marked values show here.</p>}
      {values.length > 0 && <h3 className="flex h-9 items-center border-b border-border px-3 font-semibold text-text">Values</h3>}
      {values.map((field, index) => {
        const found = read(field);
        return (
          <ContextMenu key={field.name}>
            <ContextMenuTrigger asChild>
              <div>
                <Line
                  name={field.name}
                  type={typeWords(field)}
                  value={found ? found.sheet.data[found.region.start.row]?.[found.region.start.col] ?? null : null}
                  lit={selected?.name === field.name}
                  onClick={() => onShow(field.name)}
                />
              </div>
            </ContextMenuTrigger>
            <ContextMenuContent className="w-40">
              <ContextMenuItem disabled={index === 0} onSelect={() => onMove(field.name, -1)}>Move up</ContextMenuItem>
              <ContextMenuItem disabled={index === values.length - 1} onSelect={() => onMove(field.name, 1)}>Move down</ContextMenuItem>
              <ContextMenuItem onSelect={() => onCopy(field.name)}>Make a copy</ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
        );
      })}
      {tables.map((field) => {
        const found = read(field);
        const first = found ? firstValueRow(field, found.region, found.sheet) : 0;
        const across = field.tableOrientation !== 'vertical';
        const seen = new Set<string>();
        return (
          <section key={field.name} className="mt-2 border-t border-border">
            <button type="button" className="flex h-9 w-full items-center border-b border-border px-3 text-left hover:bg-muted/60" onClick={() => onShow(field.name)}>
              <span className="truncate font-mono font-semibold text-text">{field.name}</span>
              {found && across && <span className="ml-auto text-xs text-text-muted">{Math.max(0, found.region.end.row - first + 1)} rows</span>}
            </button>
            {Object.entries(field.columns ?? {}).filter(([, name]) => !seen.has(name) && seen.add(name)).map(([key, name]) => {
              const value = found
                ? (across ? found.sheet.data[first]?.[letterToColIndex(key)] : found.sheet.data[Number(key) - 1]?.[found.region.start.col + 1]) ?? null
                : null;
              const type = field.columnTypes?.[key] ?? (typeof value === 'string' ? 'str' : '');
              return (
                <Line
                  key={key}
                  name={name}
                  type={TYPE_WORDS[type] ?? 'As it is'}
                  value={value}
                  lit={selected?.name === field.name && selected.column === key}
                  onClick={() => onShow(field.name, across ? key : undefined)}
                />
              );
            })}
          </section>
        );
      })}
    </aside>
  );
}
