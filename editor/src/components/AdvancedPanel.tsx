/** What most people never need: how a form is known, its other kinds, its rules and its YAML. */
import type { ReactNode } from 'react';
import type { StencilField, StencilSchema, StencilVersion } from '../lib/types';
import type { Workbook } from '../lib/excel';
import { MissingFieldsPanel } from './MissingFieldsPanel';
import { ProblemsPanel } from './ProblemsPanel';
import { ValidationPanel } from './ValidationPanel';
import { YamlPreview } from './YamlPreview';
import { Button } from './ui/button';
import { Input } from './ui/input';
import type { useSchema } from '../hooks/useSchema';

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2 border-b border-border px-4 py-3">
      <h3 className="text-[13px] font-semibold text-text">{title}</h3>
      {children}
    </section>
  );
}

interface AdvancedPanelProps {
  schema: StencilSchema;
  version: StencilVersion | undefined;
  workbook: Workbook | null;
  defaultSheet: string;
  edit: Pick<ReturnType<typeof useSchema>, 'setDescription' | 'setValidation' | 'removeValidation'>;
  known: ReactNode;
  kinds: ReactNode;
  onShow: (field: StencilField) => void;
  /** Add a value that is worked out from the others. */
  onWorkOut: () => void;
  onClose: () => void;
}

export function AdvancedPanel({ schema, version, workbook, defaultSheet, edit, known, kinds, onShow, onWorkOut, onClose }: AdvancedPanelProps) {
  const fields = version?.fields ?? [];
  const workedOut = fields.filter((field) => field.computed);
  return (
    <aside aria-label="Advanced" className="flex w-[340px] shrink-0 flex-col border-l border-border bg-surface text-[13px] text-text">
      <div className="flex h-9 shrink-0 items-center border-b border-border pl-4 pr-1.5">
        <h2 className="text-sm font-semibold">Advanced</h2>
        <Button variant="ghost" size="icon-sm" className="ml-auto text-text-secondary" aria-label="Close Advanced" title="Close" onClick={onClose}>
          <svg className="size-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.75} aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <Part title="How this form is recognised">{known}</Part>
        <Part title="Kinds of this form">
          {kinds}
          {schema.versions.length > 1 && (
            <MissingFieldsPanel activeFields={fields} versions={schema.versions} activeVersionDiscriminatorValue={version?.discriminatorValue} defaultSheet={defaultSheet} />
          )}
        </Part>
        <ProblemsPanel activeFields={fields} versions={schema.versions} activeVersionDiscriminatorValue={version?.discriminatorValue} defaultSheet={defaultSheet} onHighlightField={onShow} />
        <Part title="Values worked out from others">
          {workedOut.map((field) => (
            <button key={field.name} type="button" className="flex w-full items-baseline gap-2 rounded-md border border-border px-2.5 py-1.5 text-left hover:bg-muted" onClick={() => onShow(field)}>
              <span className="font-mono text-xs">{field.name}</span>
              <span className="min-w-0 truncate font-mono text-xs text-text-muted">{field.computed}</span>
            </button>
          ))}
          <Button variant="outline" size="xs" onClick={onWorkOut}>Add one</Button>
        </Part>
        {version && (
          <Part title="Rules">
            <ValidationPanel fields={version.fields} validation={version.validation} workbook={workbook} defaultSheet={defaultSheet} onSetValidation={edit.setValidation} onRemoveValidation={edit.removeValidation} />
          </Part>
        )}
        <Part title="Description">
          <Input
            value={schema.description}
            onChange={(event) => edit.setDescription(event.target.value)}
            aria-label="Description"
            placeholder="What these workbooks are"
            className="h-8 bg-surface text-[13px] md:text-[13px]"
          />
        </Part>
        <YamlPreview schema={schema} />
      </div>
    </aside>
  );
}
