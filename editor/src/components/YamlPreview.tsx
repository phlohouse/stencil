import { useMemo, useState } from 'react';
import { schemaToYaml } from '../lib/yaml-export';
import type { StencilSchema } from '../lib/types';
import { Button } from './ui/button';

function highlightYaml(yaml: string): React.ReactNode[] {
  return yaml.split('\n').map((line, i) => {
    const parts: React.ReactNode[] = [];

    // Comment lines
    const commentMatch = line.match(/^(\s*)(#.*)$/);
    if (commentMatch) {
      parts.push(commentMatch[1]);
      parts.push(<span key="c" className="text-text-faint">{commentMatch[2]}</span>);
      return <div key={i}>{parts}{'\n'}</div>;
    }

    // Key: value lines
    const kvMatch = line.match(/^(\s*)([\w.[\]]+)(:)(.*)$/);
    if (kvMatch) {
      const [, indent, key, colon, rest] = kvMatch;
      parts.push(indent);
      parts.push(<span key="k" className="text-blue-700 dark:text-blue-400">{key}</span>);
      parts.push(<span key="co" className="text-text-muted">{colon}</span>);

      if (rest) {
        const value = rest.trimStart();
        const spacing = rest.slice(0, rest.length - value.length);
        parts.push(spacing);
        parts.push(highlightValue(value, 'v'));
      }
      return <div key={i}>{parts}{'\n'}</div>;
    }

    // List item lines
    const listMatch = line.match(/^(\s*)(- )(.*)$/);
    if (listMatch) {
      const [, indent, dash, value] = listMatch;
      parts.push(indent);
      parts.push(<span key="d" className="text-text-muted">{dash}</span>);
      parts.push(highlightValue(value, 'lv'));
      return <div key={i}>{parts}{'\n'}</div>;
    }

    return <div key={i}>{line}{'\n'}</div>;
  });
}

function highlightValue(value: string, keyPrefix: string): React.ReactNode {
  // Quoted strings
  if (/^["'].*["']$/.test(value)) {
    return <span key={keyPrefix} className="text-emerald-700 dark:text-emerald-400">{value}</span>;
  }
  // Numbers
  if (/^-?\d+(\.\d+)?$/.test(value)) {
    return <span key={keyPrefix} className="text-amber-600 dark:text-amber-400">{value}</span>;
  }
  // Booleans / null
  if (/^(true|false|null)$/i.test(value)) {
    return <span key={keyPrefix} className="text-purple-600 dark:text-purple-400">{value}</span>;
  }
  // Type annotations (e.g., list[float], datetime)
  if (/^(str|int|float|bool|datetime|date|table|list\[.*\]|dict\[.*\])$/.test(value)) {
    return <span key={keyPrefix} className="text-cyan-600 dark:text-cyan-400">{value}</span>;
  }
  // Cell/range references (e.g., A1, B3:D50, Sheet2!A1:D)
  if (/^[A-Z]+\d*(:[A-Z]+\d*)?$/.test(value) || /^.+![A-Z]+\d/.test(value)) {
    return <span key={keyPrefix} className="text-yellow-600 dark:text-yellow-300">{value}</span>;
  }
  return <span key={keyPrefix} className="text-text-secondary">{value}</span>;
}

/** The stencil as the file it is kept in. */
export function YamlPreview({ schema }: { schema: StencilSchema }) {
  const [open, setOpen] = useState(false);
  const yaml = useMemo(() => schemaToYaml(schema), [schema]);
  const highlighted = useMemo(() => highlightYaml(yaml), [yaml]);
  return (
    <section className="px-4 py-3">
      <div className="flex h-6 items-center">
        <button type="button" aria-expanded={open} className="flex items-center gap-1.5 text-[13px] font-semibold text-text" onClick={() => setOpen(!open)}>
          YAML
          <svg className={`size-3.5 text-text-secondary transition-transform ${open ? 'rotate-90' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
          </svg>
        </button>
        {open && <Button variant="ghost" size="xs" className="ml-auto text-text-secondary" onClick={() => void navigator.clipboard.writeText(yaml)}>Copy</Button>}
      </div>
      {open && <pre className="mt-2 overflow-auto rounded-md border border-border bg-bg px-3 py-2 font-mono text-[11px] leading-relaxed">{highlighted}</pre>}
    </section>
  );
}
