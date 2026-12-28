import { describe, expect, it } from 'vitest';
import { parseYaml, schemaToYaml } from './yaml-export';
import type { StencilSchema } from './types';

const schema: StencilSchema = {
  name: 'lab_report',
  description: 'Monthly lab report',
  discriminator: { cell: 'A1', cells: ['A1'] },
  versions: [
    {
      id: 'v2',
      discriminatorValue: 'v2.0',
      validation: {},
      fields: [
        { name: 'patient_name', cell: 'B3' },
        { name: 'readings', range: 'D5:D', type: 'list[float]', openEnded: true },
        {
          name: 'results_table',
          range: 'A20:D',
          type: 'table',
          openEnded: true,
          blankRows: 2,
          columns: { A: 'analyte', B: 'value', C: 'unit', D: 'flag' },
        },
      ],
    },
  ],
};

describe('schemaToYaml', () => {
  it('emits blank_rows only for open-ended ranges that need it', () => {
    const yaml = schemaToYaml(schema);
    expect(yaml).toContain('blank_rows: 2');
    // The plain open-ended list keeps the default tolerance out of the file.
    const readingsBlock = yaml.slice(yaml.indexOf('readings:'), yaml.indexOf('results_table:'));
    expect(readingsBlock).not.toContain('blank_rows');
  });

  it('does not emit blank_rows for bounded ranges', () => {
    const bounded = schemaToYaml({
      ...schema,
      versions: [{
        ...schema.versions[0],
        fields: [{ name: 'readings', range: 'D5:D20', type: 'list[float]', blankRows: 3 }],
      }],
    });
    expect(bounded).not.toContain('blank_rows');
  });
});

describe('parseYaml', () => {
  it('infers openEnded from the reference syntax', () => {
    const parsed = parseYaml(schemaToYaml(schema));
    const fields = parsed.versions[0].fields;
    expect(fields.find((f) => f.name === 'readings')?.openEnded).toBe(true);
    expect(fields.find((f) => f.name === 'patient_name')?.openEnded).toBeUndefined();
  });

  it('reads blank_rows back', () => {
    const parsed = parseYaml(schemaToYaml(schema));
    const table = parsed.versions[0].fields.find((f) => f.name === 'results_table');
    expect(table?.blankRows).toBe(2);
    expect(table?.columns).toEqual({ A: 'analyte', B: 'value', C: 'unit', D: 'flag' });
  });

  it('round-trips a schema without losing field metadata', () => {
    const parsed = parseYaml(schemaToYaml(schema));
    const again = schemaToYaml({ ...parsed, versions: parsed.versions });
    expect(again).toBe(schemaToYaml(schema));
  });
});


describe('version inheritance on import', () => {
  it('resolves forward references, chains and whole-field overrides', () => {
    const parsed = parseYaml(`name: inherited
versions:
  child:
    extends: middle
    fields:
      moved: {cell: D4}
  middle:
    extends: 1
    fields:
      extra: {range: A1:A3, type: 'list[str]'}
  1:
    fields:
      original: {cell: B2}
      moved: {range: C2:C5, type: 'list[str]'}
    validation:
      moved: {required: true}
      original: {required: true}
`);
    const child = parsed.versions.find((version) => version.discriminatorValue === 'child')!;
    expect(child.validation).toEqual({ original: { required: true } });
    expect(child.fields).toEqual([
      { name: 'original', cell: 'B2' },
      { name: 'moved', cell: 'D4' },
      { name: 'extra', range: 'A1:A3', type: 'list[str]' },
    ]);
  });

  it('rejects unknown parents and cycles', () => {
    expect(() => parseYaml('versions: {a: {extends: missing}}')).toThrow('Unknown parent');
    expect(() => parseYaml('versions: {a: {extends: b}, b: {extends: a}}')).toThrow('Circular');
  });
});


it('preserves grid lists when a schema is imported and exported', () => {
  const input = `name: grids
discriminator:
  cells: [A1]
versions:
  '1':
    fields:
      study_ids:
        range: B2:F3
        type: list[str]
        orientation: grid
`;
  const schema = parseYaml(input);
  expect(schema.versions[0].fields[0].listOrientation).toBe('grid');
  const output = schemaToYaml(schema);
  expect(output).toContain('orientation: grid');
  expect(parseYaml(output).versions[0].fields[0]).toMatchObject({name: 'study_ids', range: 'B2:F3', listOrientation: 'grid'});
});

describe('column types', () => {
  it('survive a round trip, and untyped columns stay plain names', () => {
    const [version] = schema.versions;
    const fields = version.fields.map((field) => (
      field.columns ? { ...field, columnTypes: { B: 'float' } } : field
    ));
    const yaml = schemaToYaml({ ...schema, versions: [{ ...version, fields }] });
    expect(yaml).toMatch(/A: analyte\n\s+B:\n\s+name: value\n\s+type: float/);
    const parsed = parseYaml(yaml).versions[0].fields[2];
    expect(parsed.columns).toEqual(fields[2].columns);
    expect(parsed.columnTypes).toEqual({ B: 'float' });
  });
});
