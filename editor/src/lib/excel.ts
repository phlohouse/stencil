import ExcelJS from 'exceljs';
import type { HeaderFooterKind, HeaderFooterPage, HeaderFooterSection } from './types';

export type CellValue = string | number | boolean | null;

export interface CellStyle {
  bold?: boolean;
  italic?: boolean;
  fontSize?: number;
  fontColor?: string;
  bgColor?: string;
  borderTop?: string;
  borderBottom?: string;
  borderLeft?: string;
  borderRight?: string;
  hAlign?: string;
  /** Excel number format, shown in the sheet's format box. */
  numFmt?: string;
  /** Excel's "Center Across Selection": text is centred over the following blank cells. */
  centerAcross?: boolean;
}

export interface MergeInfo {
  isAnchor: boolean;
  top: number;
  left: number;
  bottom: number;
  right: number;
}

export interface CellInfo {
  value: CellValue;
  style?: CellStyle;
  merge?: MergeInfo;
}

export interface SheetData {
  name: string;
  data: CellValue[][];
  cells: CellInfo[][];
  rows: number;
  cols: number;
  hiddenCols: boolean[];
  /** Column widths in CSS pixels, derived from the workbook. */
  colWidths: number[];
}

export type Workbook = ExcelJS.Workbook;

export async function parseWorkbook(buffer: ArrayBuffer): Promise<ExcelJS.Workbook> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  return wb;
}

export function getSheetNames(workbook: ExcelJS.Workbook): string[] {
  return workbook.worksheets.map((ws) => ws.name);
}

export function getSheetData(workbook: ExcelJS.Workbook, sheetName: string): SheetData {
  const ws = workbook.getWorksheet(sheetName);
  if (!ws) throw new Error(`Sheet "${sheetName}" not found`);

  const rows = ws.rowCount;
  const cols = ws.columnCount;
  const hiddenCols = Array.from({ length: cols }, (_, index) => Boolean(ws.getColumn(index + 1).hidden));
  const colWidths = Array.from({ length: cols }, (_, index) => columnWidthToPixels(ws.getColumn(index + 1).width));

  const data: CellValue[][] = [];
  const cells: CellInfo[][] = [];

  for (let r = 1; r <= rows; r++) {
    const row: CellValue[] = [];
    const cellRow: CellInfo[] = [];
    const wsRow = ws.getRow(r);

    for (let c = 1; c <= cols; c++) {
      const cell = wsRow.getCell(c);
      const value = formatValue(cell);
      row.push(value);
      cellRow.push({ value, style: extractStyle(cell) });
    }

    data.push(row);
    cells.push(cellRow);
  }

  fillMergedCells(ws, data, cells);
  synthesizeCenterAcrossMerges(cells);

  return { name: sheetName, data, cells, rows, cols, hiddenCols, colWidths };
}

/**
 * Excel column widths are expressed in characters of the default font. Convert
 * to CSS pixels with a little breathing room, clamped so the grid stays readable.
 */
function columnWidthToPixels(width: number | undefined): number {
  if (typeof width !== 'number' || !Number.isFinite(width) || width <= 0) {
    return 0;
  }
  return Math.round(width * 7.5 + 18);
}

export function getCellValue(
  workbook: ExcelJS.Workbook,
  sheetName: string,
  address: string,
): CellValue {
  const ws = workbook.getWorksheet(sheetName);
  if (!ws) return null;
  const cell = ws.getCell(address);
  return formatValue(cell);
}

export function buildHeaderFooterRef(
  sheetName: string,
  defaultSheetName: string,
  kind: HeaderFooterKind,
  page: HeaderFooterPage,
  section: HeaderFooterSection,
): string {
  const scope = page === 'odd' ? `${kind}:${section}` : `${kind}:${page}:${section}`;
  return sheetName && sheetName !== defaultSheetName ? `${sheetName}!${scope}` : scope;
}

export function getHeaderFooterValue(
  workbook: ExcelJS.Workbook,
  sheetName: string,
  kind: HeaderFooterKind,
  page: HeaderFooterPage,
  section: HeaderFooterSection,
): string | null {
  const ws = workbook.getWorksheet(sheetName);
  if (!ws) return null;

  const key = `${page === 'odd' ? 'odd' : page}${kind === 'header' ? 'Header' : 'Footer'}` as
    | 'oddHeader'
    | 'oddFooter'
    | 'firstHeader'
    | 'firstFooter'
    | 'evenHeader'
    | 'evenFooter';
  const rawValue = ws.headerFooter?.[key];
  if (!rawValue) return null;

  const sections = parseHeaderFooterSections(rawValue);
  const value = sections[section].trim();
  return value || null;
}

function formatValue(cell: ExcelJS.Cell): CellValue {
  const val = cell.value;
  if (val === null || val === undefined) return null;

  if (typeof val === 'object' && 'error' in val) {
    return val.error;
  }

  // Rich text
  if (typeof val === 'object' && 'richText' in val) {
    return (val as ExcelJS.CellRichTextValue).richText.map((r) => r.text).join('');
  }

  // Formula result
  if (typeof val === 'object' && 'result' in val) {
    const result = (val as ExcelJS.CellFormulaValue).result;
    if (result === null || result === undefined) return null;
    if (typeof result === 'object' && 'error' in result) return String(result.error);
    return formatPrimitive(result, cell);
  }

  if (typeof val === 'object' && ('formula' in val || 'sharedFormula' in val)) {
    const formula = cell.formula;
    return formula ? `=${formula}` : null;
  }

  // Hyperlink
  if (typeof val === 'object' && 'hyperlink' in val) {
    const hyperlinkValue = val as ExcelJS.CellHyperlinkValue;
    return hyperlinkValue.text || hyperlinkValue.hyperlink || null;
  }

  // Date
  if (val instanceof Date) {
    return dateText(val, cell.numFmt);
  }

  if (typeof val === 'object') {
    return cell.text && cell.text !== '[object Object]' ? cell.text : null;
  }

  return formatPrimitive(val, cell);
}

function parseHeaderFooterSections(value: string): Record<HeaderFooterSection, string> {
  const sections: Record<HeaderFooterSection, string> = {
    left: '',
    center: '',
    right: '',
  };
  let current: HeaderFooterSection = 'center';

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    const next = value[index + 1];

    if (char === '&' && next === '&') {
      sections[current] += '&';
      index += 1;
      continue;
    }

    if (char === '&' && (next === 'L' || next === 'C' || next === 'R')) {
      current = next === 'L' ? 'left' : next === 'C' ? 'center' : 'right';
      index += 1;
      continue;
    }

    sections[current] += char;
  }

  return {
    left: stripHeaderFooterFormatting(sections.left),
    center: stripHeaderFooterFormatting(sections.center),
    right: stripHeaderFooterFormatting(sections.right),
  };
}

function stripHeaderFooterFormatting(value: string): string {
  return value
    .replace(/&"[^"]*"/g, '')
    .replace(/&K[0-9A-F]{6}/gi, '')
    .replace(/&\d+/g, '')
    .replace(/&[BIESUXY]/g, '')
    .replace(/&[PTNDAFZG]/g, '')
    .trim();
}

function formatPrimitive(val: unknown, cell: ExcelJS.Cell): CellValue {
  if (val instanceof Date) return dateText(val, cell.numFmt);
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') {
    // Use numFmt if available for display
    const fmt = cell.numFmt;
    if (fmt && isDateFormat(fmt)) {
      return dateText(new Date(EXCEL_EPOCH + val * 86400000), fmt);
    }
    return val;
  }
  if (typeof val === 'string') return val;
  return null;
}

export function isDateFormat(fmt: string): boolean {
  // An elapsed time, such as [h]:mm, is an amount and not a moment.
  if (/\[(h+|m+|s+)\]/i.test(fmt)) return false;
  // Words such as "mg/dL", colours and locales such as [$-809] say nothing about the value.
  return /[dmy]/i.test(fmt.replace(/"[^"]*"|\\.|\[[^\]]*\]/g, ''));
}

// The day before Excel's 1 January 1900, which allows for its leap day that never was.
const EXCEL_EPOCH = Date.UTC(1899, 11, 30);

/**
 * A date as `2026-12-01`, with its time when it has one, whatever the browser's own language is:
 * 01/12/2026 is two different days. A workbook holds no time zone, so its clock is read as UTC.
 */
function dateText(date: Date, format: string | undefined): string {
  const rounded = new Date(Math.round(date.getTime() / 1000) * 1000);
  if (Number.isNaN(rounded.getTime())) return '';
  const [day, clock] = rounded.toISOString().split(/[T.]/);
  const time = clock.endsWith(':00') ? clock.slice(0, 5) : clock;
  if (/h/i.test(format ?? '') && !/[dy]/i.test(format ?? '')) return time;
  return time === '00:00' ? day : `${day} ${time}`;
}

function resolveColor(color: Partial<ExcelJS.Color> | undefined): string | undefined {
  if (!color) return undefined;
  if (color.argb) {
    const hex = color.argb.length === 8 ? color.argb.slice(2) : color.argb;
    if (hex === '000000' || hex === 'FFFFFF') return undefined;
    return `#${hex}`;
  }
  return undefined;
}

const BORDER_STYLE_MAP: Record<string, string> = {
  thin: '1px solid',
  medium: '2px solid',
  thick: '3px solid',
  dotted: '1px dotted',
  dashed: '1px dashed',
  double: '3px double',
  hair: '1px solid',
  mediumDashed: '2px dashed',
  dashDot: '1px dashed',
  mediumDashDot: '2px dashed',
  dashDotDot: '1px dotted',
  mediumDashDotDot: '2px dotted',
  slantDashDot: '2px dashed',
};

function resolveBorder(border: Partial<ExcelJS.Border> | undefined): string | undefined {
  if (!border?.style) return undefined;
  const width = BORDER_STYLE_MAP[border.style] ?? '1px solid';
  const color = resolveColor(border.color) ?? '#888';
  return `${width} ${color}`;
}

function extractStyle(cell: ExcelJS.Cell): CellStyle | undefined {
  const style: CellStyle = {};
  let hasStyle = false;

  const font = cell.font;
  if (font?.bold) { style.bold = true; hasStyle = true; }
  if (font?.italic) { style.italic = true; hasStyle = true; }
  if (font?.size) { style.fontSize = font.size; hasStyle = true; }
  const fontColor = resolveColor(font?.color);
  if (fontColor) { style.fontColor = fontColor; hasStyle = true; }

  const fill = cell.fill;
  if (fill?.type === 'pattern' && fill.fgColor) {
    const bg = resolveColor(fill.fgColor);
    if (bg) { style.bgColor = bg; hasStyle = true; }
  }

  const border = cell.border;
  if (border) {
    const bt = resolveBorder(border.top);
    const bb = resolveBorder(border.bottom);
    const bl = resolveBorder(border.left);
    const br = resolveBorder(border.right);
    if (bt) { style.borderTop = bt; hasStyle = true; }
    if (bb) { style.borderBottom = bb; hasStyle = true; }
    if (bl) { style.borderLeft = bl; hasStyle = true; }
    if (br) { style.borderRight = br; hasStyle = true; }
  }

  if (cell.numFmt) { style.numFmt = cell.numFmt; hasStyle = true; }

  const alignment = cell.alignment;
  if (alignment?.horizontal) {
    if (alignment.horizontal === 'centerContinuous') {
      // Excel's "Center Across Selection" is not a merge, but it looks like one.
      style.centerAcross = true;
      style.hAlign = 'center';
    } else {
      style.hAlign = alignment.horizontal;
    }
    hasStyle = true;
  }

  return hasStyle ? style : undefined;
}

/**
 * Excel renders "Center Across Selection" like a merged cell: the text is centred
 * over the following blank cells. The workbook stores no merge for it, so model it
 * as one to keep the grid and the field mapping consistent with what Excel shows.
 */
function synthesizeCenterAcrossMerges(cells: CellInfo[][]): void {
  for (let row = 0; row < cells.length; row += 1) {
    const rowCells = cells[row];
    if (!rowCells) continue;

    for (let col = 0; col < rowCells.length; col += 1) {
      const info = rowCells[col];
      if (!info?.style?.centerAcross || info.merge) continue;

      let end = col;
      for (let next = col + 1; next < rowCells.length; next += 1) {
        const nextInfo = rowCells[next];
        if (!nextInfo || nextInfo.merge || nextInfo.style?.centerAcross) break;
        const value = nextInfo.value;
        if (value !== null && value !== undefined && value !== '') break;
        end = next;
      }

      if (end === col) continue;

      for (let span = col; span <= end; span += 1) {
        rowCells[span] = {
          ...rowCells[span],
          merge: {
            isAnchor: span === col,
            top: row,
            left: col,
            bottom: row,
            right: end,
          },
        };
      }
    }
  }
}

function fillMergedCells(
  worksheet: ExcelJS.Worksheet,
  data: CellValue[][],
  cells: CellInfo[][],
): void {
  const merges = Object.values((worksheet as ExcelJS.Worksheet & {
    _merges?: Record<string, { model: { top: number; left: number; bottom: number; right: number } }>;
  })._merges ?? {});

  for (const merge of merges) {
    const model = merge?.model;
    if (!model) continue;

    const top = model.top - 1;
    const left = model.left - 1;
    const bottom = model.bottom - 1;
    const right = model.right - 1;

    const anchorValue = data[top]?.[left] ?? null;
    const anchorStyle = cells[top]?.[left]?.style;

    if (cells[top]?.[left]) {
      cells[top][left] = {
        value: anchorValue,
        style: anchorStyle,
        merge: {
          isAnchor: true,
          top,
          left,
          bottom,
          right,
        },
      };
    }

    for (let row = top; row <= bottom; row++) {
      for (let col = left; col <= right; col++) {
        if (row === top && col === left) continue;
        if (data[row]) {
          data[row][col] = anchorValue;
        }
        if (cells[row]?.[col]) {
          cells[row][col] = {
            value: anchorValue,
            style: anchorStyle,
            merge: {
              isAnchor: false,
              top,
              left,
              bottom,
              right,
            },
          };
        }
      }
    }
  }
}
