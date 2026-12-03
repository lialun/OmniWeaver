import ExcelJS from 'exceljs';
import { activeLanguage } from './i18n';
import { safeUrl, type Field, type Value } from './topic-reader';

function cell(value: unknown, field: Field): ExcelJS.CellValue {
  if (value == null) return null;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string' && field.format === 'link') {
    const url = safeUrl(value);
    if (url) return { text: value, hyperlink: url.href };
  }
  if (typeof value === 'string' && field.format === 'date') {
    const date = new Date(value);
    if (Number.isFinite(date.getTime()))
      return new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  }
  return (
    typeof value === 'string'
      ? value
      : Array.isArray(value)
        ? value.join(' ')
        : JSON.stringify(value)
  ).slice(0, 32767);
}

function formatHeading(row: ExcelJS.Row) {
  row.height = 24;
  row.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF08634F' },
    };
    cell.alignment = { vertical: 'middle', wrapText: true };
  });
}

export async function exportWorkbook(
  name: string,
  fields: Field[],
  records: Value[],
  info: { label: string; value: unknown }[],
  sheetName?: string,
) {
  const en = activeLanguage() === 'en';
  const book = new ExcelJS.Workbook();
  const list = book.addWorksheet(sheetName ?? (en ? 'Records' : '记录清单'), {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  list.columns = fields.map((field) => ({
    header: field.label,
    width: ['prose', 'markdown'].includes(field.format ?? '')
      ? 54
      : field.format === 'link'
        ? 36
        : 19,
    style: {
      alignment: { vertical: 'top', wrapText: true },
      ...(field.format === 'date' && { numFmt: 'yyyy-mm-dd hh:mm' }),
    },
  }));
  formatHeading(list.getRow(1));
  list.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: fields.length },
  };
  for (const record of records)
    list.addRow(fields.map((field) => cell(record[field.key], field)));
  if (info.length) {
    const notes = book.addWorksheet(en ? 'Source notes' : '说明');
    notes.getColumn(1).width = 34;
    notes.getColumn(2).width = 105;
    notes.getColumn(2).alignment = { vertical: 'top', wrapText: true };
    for (const entry of info)
      notes.addRow([entry.label, cell(entry.value, { key: '', label: '' })]);
    notes.addRow([]);
    notes.addRow([en ? 'Exported records' : '本次导出条数', records.length]);
    const exportTime = new Date().toLocaleString(en ? 'en-US' : 'zh-CN', {
      hourCycle: 'h23',
    });
    notes.addRow([en ? 'Exported at' : '本次导出时间', exportTime]);
  }
  const buffer = await book.xlsx.writeBuffer();
  const blob = new Blob([new Uint8Array(buffer as ArrayBuffer)], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name.replace(/[\\/:*?"<>|]/g, '_') + '.xlsx';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
