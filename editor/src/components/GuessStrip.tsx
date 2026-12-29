/** One line above the sheet: what is marked, and what someone should still look at. */
import { countWords } from '../lib/marks';
import type { StencilField } from '../lib/types';
import { Button } from './ui/button';

interface GuessStripProps {
  /** Who marked the values. */
  app: string;
  fields: StencilField[];
  /** How many marks someone should look at. */
  unsure: number;
  /** The place of the one that is open, counted from 1. */
  at: number | null;
  /** What to say after looking for more without finding any. */
  note: string | null;
  onStep: (by: 1 | -1) => void;
  onLook: () => void;
}

function Arrow({ up, onClick, label }: { up?: boolean; onClick: () => void; label: string }) {
  return (
    <Button type="button" variant="ghost" size="icon-sm" aria-label={label} title={label} onClick={onClick} className="text-text-secondary">
      <svg className="size-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.75} aria-hidden="true">
        <path strokeLinecap="round" strokeLinejoin="round" d={up ? 'M12 19V5m-6 6l6-6 6 6' : 'M12 5v14m6-6l-6 6-6-6'} />
      </svg>
    </Button>
  );
}

export function GuessStrip({ app, fields, unsure, at, note, onStep, onLook }: GuessStripProps) {
  return (
    <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border bg-surface px-3 text-[13px] text-text">
      <p role="status" className="min-w-0 truncate">
        {fields.length === 0
          ? 'Nothing is marked yet. Drag over the cells to read, or let it find them.'
          : unsure > 0
            ? <>{app} marked {countWords(fields)}. <strong className="font-semibold">It isn’t sure about {unsure} of them.</strong></>
            : <>{countWords(fields)} marked. Click a name to change it, or drag over more cells to read them.</>}
        {note && <span className="text-text-muted"> {note}</span>}
      </p>
      <div className="ml-auto flex shrink-0 items-center gap-0.5">
        {unsure > 0 && at === null && (
          <Button type="button" variant="outline" size="xs" className="text-xs" onClick={() => onStep(1)}>Check them</Button>
        )}
        {unsure > 0 && at !== null && (
          <>
            <span className="pr-1 text-xs text-text-secondary">{at} of {unsure}</span>
            <Arrow up label="The one before" onClick={() => onStep(-1)} />
            <Arrow label="The next one" onClick={() => onStep(1)} />
          </>
        )}
        {unsure === 0 && (
          <Button type="button" variant="ghost" size="xs" className="text-xs text-text-secondary" onClick={onLook}>
            {fields.length === 0 ? 'Find the values' : 'Look for more'}
          </Button>
        )}
      </div>
    </div>
  );
}
