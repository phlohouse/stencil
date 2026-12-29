import { useMemo } from 'react';
import { findSchemaProblems } from '../lib/problems';
import type { StencilField, StencilVersion } from '../lib/types';
import { Button } from './ui/button';

interface ProblemsPanelProps {
  activeFields: StencilField[];
  versions: StencilVersion[];
  activeVersionDiscriminatorValue?: string;
  defaultSheet: string;
  onHighlightField: (field: StencilField) => void;
}

/** What would stop these marks from being read. Shows nothing when there is nothing wrong. */
export function ProblemsPanel({
  activeFields, versions, activeVersionDiscriminatorValue, defaultSheet, onHighlightField,
}: ProblemsPanelProps) {
  const problems = useMemo(
    () => findSchemaProblems(activeFields, versions, activeVersionDiscriminatorValue, defaultSheet),
    [activeFields, versions, activeVersionDiscriminatorValue, defaultSheet],
  );
  if (problems.length === 0) return null;
  return (
    <section className="space-y-2 border-b border-border px-4 py-3">
      <h3 className="text-[13px] font-semibold text-text">Problems</h3>
      {problems.map((problem) => {
        const field = activeFields.find((entry) => entry.name === problem.fieldNames[0]);
        return (
          <div key={`${problem.kind}:${problem.message}`} className="rounded-md border border-doubt/50 bg-doubt-soft px-2.5 py-1.5">
            <p>{problem.message}</p>
            {field && (
              <Button variant="link" size="xs" className="h-5 px-0 text-xs" onClick={() => onHighlightField(field)}>
                Show {field.name}
              </Button>
            )}
          </div>
        );
      })}
    </section>
  );
}
