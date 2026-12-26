#!/usr/bin/env node
/**
 * Dry-run the Sodakku master sheet adaptation against a workbook.
 * Does not connect to any database.
 *
 *   node scripts/sodakku-mastersheet-dry-run.mjs <file.xlsx>
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const ExcelJS = require('exceljs');

function cellText(value) {
  if (value == null) return '';
  if (value instanceof Date) return value;
  if (typeof value !== 'object') return value;
  if (Array.isArray(value.richText)) return value.richText.map((part) => part.text).join('');
  if (value.result != null && typeof value.result !== 'object') return value.result;
  if (typeof value.text === 'string') return value.text;
  if (typeof value.hyperlink === 'string') return value.hyperlink;
  return '';
}

const file = process.argv[2];
if (!file || !fs.existsSync(file)) {
  console.error('Usage: node scripts/sodakku-mastersheet-dry-run.mjs <file.xlsx>');
  process.exit(2);
}

const { adaptSodakkuMastersheet, findSodakkuSelorgReferences } = await import(
  pathToFileURL(path.resolve('src/modules/mastersheet/sodakku-mastersheet.ts')).href
).catch(async () => {
  // tsx/ts-node may be required for the TypeScript helper.
  throw new Error('Run this dry-run with: npx tsx scripts/sodakku-mastersheet-dry-run.mjs <file.xlsx>');
});

const wb = new ExcelJS.Workbook();
await wb.xlsx.readFile(file);
const sheets = new Map();
const headers = new Map();
for (const ws of wb.worksheets) {
  const aoa = [];
  ws.eachRow({ includeEmpty: true }, (row) => {
    const values = Array.isArray(row.values) ? row.values.slice(1) : [];
    aoa.push(values.map(cellText));
  });
  const headerIdx = Math.max(
    0,
    aoa.findIndex((row) => row.some((cell) => /banner id|sku code|category level|section type/i.test(String(cell ?? '')))),
  );
  const header = (aoa[headerIdx] ?? []).map((h) => String(h ?? '').trim()).filter(Boolean);
  const rows = [];
  for (let r = headerIdx + 1; r < aoa.length; r++) {
    const rowArr = aoa[r] ?? [];
    if (rowArr.every((c) => c == null || String(c).trim() === '')) continue;
    const obj = {};
    header.forEach((h, i) => {
      if (h) obj[h] = rowArr[i] ?? '';
    });
    rows.push(obj);
  }
  sheets.set(ws.name, rows);
  headers.set(ws.name, header);
}

console.log('sheets', [...sheets.keys()].join(', '));
console.log('selorg hits', findSodakkuSelorgReferences(sheets));
console.log(adaptSodakkuMastersheet(sheets, headers).join(' | ') || 'no adaptation');
console.log('subcategories', (sheets.get('Subcategories') || []).length);
console.log('home rows', (sheets.get('Home Page Content') || []).length);
