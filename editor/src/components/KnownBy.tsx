/** How a workbook is told to be this form: by what some cells, or its page header or footer, say. */
import { useState } from 'react';
import { buildHeaderFooterRef, getCellValue, getHeaderFooterValue, type Workbook } from '../lib/excel';
import type { HeaderFooterKind, HeaderFooterPage, HeaderFooterSection } from '../lib/types';
import { Button } from './ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select';

const KINDS: Record<HeaderFooterKind, string> = { header: 'Page header', footer: 'Page footer' };
const PAGES: Record<HeaderFooterPage, string> = { odd: 'every page', first: 'the first page', even: 'even pages' };
const SECTIONS: Record<HeaderFooterSection, string> = { left: 'on the left', center: 'in the middle', right: 'on the right' };

interface PageText {
  ref: string;
  value: string;
  where: string;
}

/** Every text in the page headers and footers, so that nobody has to try them one by one. */
function pageTexts(workbook: Workbook, sheetNames: string[]): PageText[] {
  const found: PageText[] = [];
  for (const sheet of sheetNames) {
    for (const kind of Object.keys(KINDS) as HeaderFooterKind[]) {
      for (const page of Object.keys(PAGES) as HeaderFooterPage[]) {
        for (const section of Object.keys(SECTIONS) as HeaderFooterSection[]) {
          const value = getHeaderFooterValue(workbook, sheet, kind, page, section);
          if (!value) continue;
          found.push({
            ref: buildHeaderFooterRef(sheet, sheetNames[0], kind, page, section),
            value,
            where: `${KINDS[kind]} of ${sheet}, ${PAGES[page]}, ${SECTIONS[section]}`,
          });
        }
      }
    }
  }
  return found;
}

interface KnownByProps {
  cells: string[];
  workbook: Workbook | null;
  sheetNames: string[];
  picking: boolean;
  onPick: () => void;
  onAdd: (ref: string, value: string) => void;
  onRemove: (ref: string) => void;
}

export function KnownBy({ cells, workbook, sheetNames, picking, onPick, onAdd, onRemove }: KnownByProps) {
  const [adding, setAdding] = useState(false);
  const texts = workbook ? pageTexts(workbook, sheetNames) : [];
  const says = (ref: string): string | null => {
    if (!workbook) return null;
    const text = texts.find((entry) => entry.ref === ref);
    if (text) return text.value;
    const at = ref.lastIndexOf('!');
    try {
      const value = getCellValue(workbook, at < 0 ? sheetNames[0] : ref.slice(0, at), at < 0 ? ref : ref.slice(at + 1));
      return value === null ? null : String(value);
    } catch {
      return null;
    }
  };

  return (
    <div className="space-y-2">
      <p className="text-text-secondary">
        {cells.length === 0
          ? 'Nothing tells this form from others yet, so any workbook counts as one.'
          : cells.length === 1
            ? 'A workbook is this form when it says the same here:'
            : 'A workbook is this form when one of these says the same:'}
      </p>
      {cells.map((ref) => (
        <div key={ref} className="flex h-8 items-center gap-2 rounded-md border border-border pl-2.5 pr-1">
          <span className="shrink-0 font-mono text-xs text-text-secondary">{ref}</span>
          <span className="min-w-0 truncate">{says(ref) ?? <span className="text-text-muted">empty in this workbook</span>}</span>
          <Button variant="ghost" size="icon-xs" className="ml-auto text-text-muted" aria-label={`Don’t use ${ref}`} title="Don’t use it" onClick={() => onRemove(ref)}>
            <svg className="size-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </Button>
        </div>
      ))}
      <div className="flex flex-wrap gap-2">
        <Button variant={picking ? 'secondary' : 'outline'} size="xs" onClick={onPick}>
          {picking ? 'Click the cell in the sheet' : cells.length === 0 ? 'Pick a cell' : 'Pick another cell'}
        </Button>
        {texts.length > 0 && (
          <Button variant="ghost" size="xs" className="text-text-secondary" aria-expanded={adding} onClick={() => setAdding(!adding)}>
            Use a page header or footer
          </Button>
        )}
      </div>
      {adding && texts.length > 0 && (
        <Select value="" onValueChange={(ref) => {
          onAdd(ref, texts.find((entry) => entry.ref === ref)?.value ?? '');
          setAdding(false);
        }}>
          <SelectTrigger size="sm" aria-label="Page header or footer" className="w-full bg-surface text-[13px]">
            <SelectValue placeholder="Pick a text" />
          </SelectTrigger>
          <SelectContent>
            {texts.map(({ ref, value, where }) => (
              <SelectItem key={ref} value={ref}>{value} <span className="text-text-muted">{where}</span></SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
    </div>
  );
}
