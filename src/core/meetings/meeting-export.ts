import ExcelJS from 'exceljs';
import { cellText, safeLink } from '../reports/excel-report.service';

/**
 * Meetings export (CSV or Excel). Built only from stored meeting rows; never
 * contains a token or a calendar credential. Cells that could be read as a
 * spreadsheet formula are neutralised in CSV (leading ' ) and written as plain
 * strings in Excel.
 */

const LINK_COLUMNS = new Set(['LinkedIn profile', 'Meeting link', 'Calendar event']);

function csvCell(value: string | number): string {
  let s = typeof value === 'number' ? String(value) : cellText(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function meetingsCsv(rows: Record<string, string | number>[], headers: string[]): string {
  const lines = [headers.map(csvCell).join(',')];
  for (const r of rows) lines.push(headers.map((h) => csvCell(r[h] ?? '')).join(','));
  // BOM so Excel opens UTF-8 names correctly.
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

export async function meetingsXlsx(rows: Record<string, string | number>[], headers: string[]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'LinkProspect Agent';
  const ws = wb.addWorksheet('Meetings');
  ws.columns = headers.map((h) => ({ header: h, key: h, width: Math.min(60, Math.max(12, h.length + 4)) }));
  ws.getRow(1).font = { bold: true };
  for (const r of rows) {
    const values: Record<string, unknown> = {};
    for (const h of headers) {
      const v = r[h] ?? '';
      values[h] = typeof v === 'number' ? v : LINK_COLUMNS.has(h) ? safeLink(v) : cellText(v);
    }
    ws.addRow(values);
  }
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export const MEETING_EXPORT_HEADERS = [
  'Meeting ID',
  'Prospect',
  'Company',
  'LinkedIn profile',
  'Status',
  'Proposed slots',
  'Confirmed time',
  'Timezone',
  'Duration (min)',
  'Meeting link',
  'Calendar event',
  'Invitation',
  'Attendee email',
  'LinkedIn confirmation',
  'Rescheduled',
  'Next action',
  'Last activity (UTC)',
  'Created (UTC)'
];
