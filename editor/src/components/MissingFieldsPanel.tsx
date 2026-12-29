import { useMemo } from 'react';
import type { StencilField, StencilVersion } from '../lib/types';

interface MissingFieldsPanelProps {
  activeFields: StencilField[];
  versions: StencilVersion[];
  activeVersionDiscriminatorValue?: string;
  defaultSheet?: string;
}

interface MissingFieldEntry {
  field: StencilField;
  sheetName: string;
  versionLabels: string[];
}

const COMPUTED_SECTION = 'Computed';

function getFieldSheetName(field: StencilField, defaultSheet: string): string {
  const ref = field.cell ?? field.range;
  if (!ref) return COMPUTED_SECTION;

  const bangIndex = ref.indexOf('!');
  if (bangIndex < 0) return defaultSheet;

  const sheetName = ref.slice(0, bangIndex).trim();
  return sheetName || defaultSheet;
}

function compareMissingFields(a: MissingFieldEntry, b: MissingFieldEntry): number {
  if (a.sheetName !== b.sheetName) {
    if (a.sheetName === COMPUTED_SECTION) return 1;
    if (b.sheetName === COMPUTED_SECTION) return -1;
    return a.sheetName.localeCompare(b.sheetName, undefined, { sensitivity: 'base' });
  }

  return a.field.name.localeCompare(b.field.name, undefined, { sensitivity: 'base' });
}

export function MissingFieldsPanel({
  activeFields,
  versions,
  activeVersionDiscriminatorValue,
  defaultSheet = 'Sheet1',
}: MissingFieldsPanelProps) {

  const groupedMissingFields = useMemo(() => {
    const currentFieldNames = new Set(activeFields.map((field) => field.name));
    const missingFieldMap = new Map<string, MissingFieldEntry>();

    for (const version of versions) {
      if (version.discriminatorValue === activeVersionDiscriminatorValue) continue;

      const versionLabel = version.discriminatorValue || 'No name';
      for (const field of version.fields) {
        if (currentFieldNames.has(field.name)) continue;

        const existing = missingFieldMap.get(field.name);
        if (existing) {
          if (!existing.versionLabels.includes(versionLabel)) {
            existing.versionLabels.push(versionLabel);
          }
          continue;
        }

        missingFieldMap.set(field.name, {
          field,
          sheetName: getFieldSheetName(field, defaultSheet),
          versionLabels: [versionLabel],
        });
      }
    }

    const groups = new Map<string, MissingFieldEntry[]>();
    for (const entry of Array.from(missingFieldMap.values()).sort(compareMissingFields)) {
      const group = groups.get(entry.sheetName);
      if (group) {
        group.push(entry);
      } else {
        groups.set(entry.sheetName, [entry]);
      }
    }

    return Array.from(groups.entries()).map(([sheetName, entries]) => ({
      sheetName,
      entries,
    }));
  }, [activeFields, activeVersionDiscriminatorValue, defaultSheet, versions]);

  if (groupedMissingFields.length === 0) return null;
  return (
    <div className="space-y-1">
      <p className="text-text-secondary">Other kinds also read these. Mark them here too if this kind has them:</p>
      {groupedMissingFields.flatMap((group) => group.entries).map(({ field, versionLabels }) => (
        <div key={field.name} className="flex items-baseline gap-2 text-xs">
          <span className="font-mono">{field.name}</span>
          <span className="min-w-0 truncate text-text-muted">{versionLabels.join(', ')}</span>
        </div>
      ))}
    </div>
  );
}
