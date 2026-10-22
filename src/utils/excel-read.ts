import ExcelJS from 'exceljs';

function cellText(value: ExcelJS.CellValue | undefined): unknown {
  if (value == null) return '';
  if (value instanceof Date) return value;
  if (typeof value !== 'object') return value;
  if ('richText' in value && Array.isArray(value.richText)) {
    return value.richText.map((part) => part.text).join('');
  }
  if ('result' in value && value.result != null && typeof value.result !== 'object') return value.result;
  if ('text' in value && typeof value.text === 'string') return value.text;
  if ('hyperlink' in value && typeof value.hyperlink === 'string') return value.hyperlink;
  return '';
}

/** Read an .xlsx workbook. Legacy .xls is not supported — callers should ask for .xlsx. */
export async function readXlsxWorkbook(buffer: Buffer): Promise<ExcelJS.Workbook> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as ExcelJS.Buffer);
  return workbook;
}

export function worksheetToAoa(worksheet: ExcelJS.Worksheet): unknown[][] {
  const rows: unknown[][] = [];
  worksheet.eachRow({ includeEmpty: true }, (row) => {
    const values = Array.isArray(row.values) ? (row.values as ExcelJS.CellValue[]).slice(1) : [];
    rows.push(values.map((value) => cellText(value)));
  });
  return rows;
}

export async function readSheetObjects(buffer: Buffer, preferredSheet?: string): Promise<Record<string, unknown>[]> {
  const workbook = await readXlsxWorkbook(buffer);
  const names = workbook.worksheets.map((sheet) => sheet.name);
  const name = preferredSheet && names.includes(preferredSheet) ? preferredSheet : names[0];
  const worksheet = name ? workbook.getWorksheet(name) : undefined;
  if (!worksheet) return [];
  const aoa = worksheetToAoa(worksheet);
  if (aoa.length === 0) return [];
  const headers = (aoa[0] || []).map((header) => String(header ?? '').trim());
  const records: Record<string, unknown>[] = [];
  for (const row of aoa.slice(1)) {
    if ((row || []).every((cell) => cell == null || String(cell).trim() === '')) continue;
    const record: Record<string, unknown> = {};
    headers.forEach((header, index) => {
      if (header) record[header] = row[index] ?? '';
    });
    records.push(record);
  }
  return records;
}
