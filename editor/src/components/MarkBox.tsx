/** The small box beside a part of the sheet, where someone names it and says how to read it. */
import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { slugify } from '../lib/field-naming';
import { nameProblem, TYPE_WORDS } from '../lib/marks';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select';

function Row({ label, htmlFor, children }: { label: string; htmlFor?: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[72px_minmax(0,1fr)] items-center gap-2">
      <label htmlFor={htmlFor} className="text-text-secondary">{label}</label>
      {children}
    </div>
  );
}

export interface Reading {
  type: string;
  /** What the cell gives when it is read this way, or null when it can't be. */
  reads: string | null;
  label?: string;
}

/** Every way to read a cell, with what each gives, so that nobody has to know what a type is. */
function Readings({ value, choices, onChange }: {
  value: string;
  choices: Reading[];
  onChange: (type: string) => void;
}) {
  return (
    <div role="radiogroup" aria-label="Read it as" className="rounded-lg border border-border p-1">
      {choices.map(({ type, reads, label }) => (
        <button
          key={type}
          type="button"
          role="radio"
          aria-checked={type === value}
          disabled={reads === null && type !== value}
          onClick={() => onChange(type)}
          className={`flex h-7 w-full items-center gap-2 rounded-md px-2 text-left ${
            type === value ? 'bg-muted text-text' : 'text-text hover:bg-muted/60'
          } disabled:cursor-not-allowed disabled:bg-transparent disabled:text-text-faint`}
        >
          <svg className={`size-3.5 shrink-0 ${type === value ? '' : 'invisible'}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
          </svg>
          <span className="shrink-0">{label ?? TYPE_WORDS[type] ?? 'Pairs'}</span>
          <span className={`ml-auto truncate pl-3 ${type === value ? 'text-text-secondary' : 'text-text-muted'}`}>
            {reads === null ? 'doesn’t fit' : reads}
          </span>
        </button>
      ))}
    </div>
  );
}

interface MarkBoxProps {
  /** What the box is for, for someone who can't see where it is. */
  label: string;
  /** What to ask about a mark that may be wrong. */
  question?: string;
  name: string;
  /** Names that something else already has. */
  taken: string[];
  onRename: (name: string) => void;
  readings?: { value: string; choices: Reading[]; onChange: (type: string) => void };
  /** Where the rows of a table or a list end. */
  rows?: { value: string; choices: Array<{ value: string; label: string }>; onChange: (value: string) => void };
  /** What the cells become, for new ones that can be several things. */
  kind?: { value: string; choices: Array<{ value: string; label: string }>; onChange: (value: string) => void };
  hint?: string;
  leave: { label: string; onClick: () => void };
  /** Both get the name as it is now, which can be newer than the one that was passed in. */
  onMore?: (name: string) => void;
  done: string;
  onDone: (name: string) => void;
}

export function MarkBox({
  label, question, name, taken, onRename, readings, rows, kind, hint, leave, onMore, done, onDone,
}: MarkBoxProps) {
  const id = useId();
  const [draft, setDraft] = useState(name);
  const [problem, setProblem] = useState<string | null>(null);
  // Undo, or another way to change the name, shows here too.
  const [shown, setShown] = useState(name);
  if (shown !== name) {
    setShown(name);
    setDraft(name);
  }

  /** Keeps the name that was typed, or says what is wrong with it. */
  const commit = (): string | null => {
    const next = slugify(draft);
    const wrong = nameProblem(next, taken);
    setProblem(wrong);
    if (wrong) return null;
    setDraft(next);
    if (next !== name) onRename(next);
    return next;
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const now = commit();
    if (now) onDone(now);
  };

  return (
    <form aria-label={label} onSubmit={submit} className="flex flex-col gap-2.5">
      {question && <p className="leading-snug text-text">{question}</p>}
      <Row label="Name" htmlFor={id}>
        <Input
          id={id}
          value={draft}
          onChange={(event) => { setDraft(event.target.value); setProblem(null); }}
          onBlur={commit}
          aria-invalid={problem !== null}
          aria-describedby={problem ? `${id}-problem` : undefined}
          autoComplete="off"
          spellCheck={false}
          className="h-8 bg-surface font-mono text-[13px] md:text-[13px]"
        />
      </Row>
      {problem && <p id={`${id}-problem`} role="alert" className="-mt-1 pl-20 text-xs text-destructive">{problem}</p>}
      {[kind && { ...kind, title: 'Read it as' }, rows && { ...rows, title: 'Rows' }].map((pick) => pick && (
        <Row key={pick.title} label={pick.title}>
          <Select value={pick.value} onValueChange={pick.onChange}>
            <SelectTrigger size="sm" aria-label={pick.title} className="w-full bg-surface text-[13px]"><SelectValue /></SelectTrigger>
            <SelectContent>
              {pick.choices.map((choice) => <SelectItem key={choice.value} value={choice.value}>{choice.label}</SelectItem>)}
            </SelectContent>
          </Select>
        </Row>
      ))}
      {readings && <Readings {...readings} />}
      {hint && <p className="text-xs leading-snug text-text-muted">{hint}</p>}
      <div className="-mb-0.5 flex items-center gap-1">
        <Button type="button" variant="ghost" size="sm" className="-ml-2 px-2 text-[13px] text-text-secondary" onClick={leave.onClick}>
          {leave.label}
        </Button>
        {onMore && (
          <Button type="button" variant="ghost" size="sm" className="px-2 text-[13px] text-text-secondary" onClick={() => { const now = commit(); if (now) onMore(now); }}>
            More options
          </Button>
        )}
        <Button type="submit" size="sm" className="ml-auto text-[13px]">{done}</Button>
      </div>
    </form>
  );
}
