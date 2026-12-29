/** The kinds of one form: a new layout gets marks of its own, and the old one keeps working. */
import { useState } from 'react';
import { nextVersionKey } from '../lib/field-order';
import type { StencilVersion } from '../lib/types';
import { VersionDiffPanel } from './VersionDiffPanel';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select';

const BLANK = 'none';

interface FormKindsProps {
  versions: StencilVersion[];
  activeIndex: number;
  onSwitch: (index: number) => void;
  onAdd: (says: string, copyFrom?: number, workbook?: ArrayBuffer) => void;
  onRemove: (index: number) => void;
  onRename: (says: string) => void;
  /** What a workbook, or the open one, says in the cells that tell the kinds apart. */
  onAsk: (file: File | null) => Promise<string | null>;
}

export function FormKinds({ versions, activeIndex, onSwitch, onAdd, onRemove, onRename, onAsk }: FormKindsProps) {
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<number | null>(null);
  const [says, setSays] = useState('');
  const [copy, setCopy] = useState(String(activeIndex));
  const [file, setFile] = useState<File | null>(null);

  const close = () => {
    setAdding(false);
    setSays('');
    setFile(null);
  };
  /** Fills in what a workbook says, unless there is such a kind already. */
  const ask = async (from: File | null) => {
    const value = await onAsk(from);
    if (value && !versions.some((version) => version.discriminatorValue === value)) setSays(value);
  };
  const add = async () => {
    const free = nextVersionKey(versions.map((version) => version.discriminatorValue), says);
    onAdd(free, copy === BLANK ? undefined : Number(copy), file ? await file.arrayBuffer() : undefined);
    close();
  };

  return (
    <div className="space-y-2">
      <p className="text-text-secondary">When the form gets a new layout, add it as another kind. Workbooks of the old kind keep loading.</p>
      {versions.map((version, index) => (
        <div key={version.id ?? index} className={`rounded-md border px-2.5 py-1.5 ${index === activeIndex ? 'border-border-strong bg-elevated' : 'border-border'}`}>
          <div className="flex items-center gap-2">
            {index === activeIndex ? (
              <Input
                value={version.discriminatorValue}
                onChange={(event) => onRename(event.target.value)}
                aria-label="What this kind says"
                className="h-7 bg-surface text-[13px] md:text-[13px]"
              />
            ) : (
              <button type="button" className="min-w-0 flex-1 truncate py-1 text-left hover:underline" onClick={() => onSwitch(index)}>
                {version.discriminatorValue || 'No name'}
              </button>
            )}
            <span className="shrink-0 text-xs text-text-muted">{version.fields.length} marks</span>
            {versions.length > 1 && (
              <Button variant="ghost" size="xs" className="text-text-secondary" onClick={() => setRemoving(index)}>Remove</Button>
            )}
          </div>
          {removing === index && (
            <div role="alert" className="mt-1.5 flex items-center gap-2 border-t border-border pt-1.5 text-xs">
              <span>Its marks go too.</span>
              <Button variant="destructive" size="xs" className="ml-auto" onClick={() => { onRemove(index); setRemoving(null); }}>Remove it</Button>
              <Button variant="ghost" size="xs" onClick={() => setRemoving(null)}>Keep it</Button>
            </div>
          )}
        </div>
      ))}
      {!adding && <Button variant="outline" size="xs" onClick={() => { setCopy(String(activeIndex)); setAdding(true); void ask(null); }}>Add a kind</Button>}
      {adding && (
        <form
          className="space-y-2 rounded-md border border-border p-2.5"
          onSubmit={(event) => { event.preventDefault(); void add(); }}
        >
          <label className="block space-y-1">
            <span className="text-xs text-text-secondary">A workbook with the new layout, when it isn’t the open one</span>
            <input
              type="file"
              accept=".xlsx,.xlsm"
              className="block w-full text-xs text-text-secondary file:mr-2 file:rounded-md file:border file:border-border file:bg-elevated file:px-2 file:py-1 file:text-xs file:text-text"
              onChange={(event) => {
                const chosen = event.target.files?.[0] ?? null;
                setFile(chosen);
                if (chosen) void ask(chosen);
              }}
            />
          </label>
          <label className="block space-y-1">
            <span className="text-xs text-text-secondary">What it says in the cells that tell the kinds apart</span>
            <Input value={says} onChange={(event) => setSays(event.target.value)} className="h-8 bg-surface text-[13px] md:text-[13px]" />
          </label>
          <div className="space-y-1">
            <span className="text-xs text-text-secondary">Start from</span>
            <Select value={copy} onValueChange={setCopy}>
              <SelectTrigger size="sm" aria-label="Start from" className="w-full bg-surface text-[13px]"><SelectValue /></SelectTrigger>
              <SelectContent>
                {versions.map((version, index) => (
                  <SelectItem key={version.id ?? index} value={String(index)}>The marks of {version.discriminatorValue}</SelectItem>
                ))}
                <SelectItem value={BLANK}>No marks</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="flex justify-end gap-1.5">
            <Button type="button" variant="ghost" size="xs" onClick={close}>Cancel</Button>
            <Button type="submit" size="xs" disabled={!says.trim()}>Add it</Button>
          </div>
        </form>
      )}
      {versions.length > 1 && <VersionDiffPanel versions={versions} activeVersionIndex={activeIndex} />}
    </div>
  );
}
