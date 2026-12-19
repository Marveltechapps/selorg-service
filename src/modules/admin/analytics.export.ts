import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';
import type { Range } from './analytics.service';
import * as analytics from './analytics.service';
import { AppError } from '../../utils/AppError';
import { getBrand } from '../../config/brand';

export type ExportFormat = 'xlsx' | 'csv' | 'pdf' | 'json';
export type ExportReportId =
  | 'overall'
  | 'sales'
  | 'operations'
  | 'customers'
  | 'people'
  | 'overview'
  | 'financial-summary'
  | 'orders-by-hour'
  | 'supply-chain'
  | 'inventory'
  | 'riders'
  | 'payments';

type ColumnKind = 'text' | 'number' | 'currency' | 'percent' | 'date';

interface ExportColumn {
  key: string;
  header: string;
  kind: ColumnKind;
}

export interface ExportSheet {
  name: string;
  columns: ExportColumn[];
  rows: Record<string, unknown>[];
}

export interface ExportBundle {
  id: ExportReportId;
  title: string;
  range: Range;
  rangeLabel: string;
  generatedAt: Date;
  filters: { label: string; value: string }[];
  sheets: ExportSheet[];
}

const RANGE_LABEL: Record<Range, string> = {
  '24h': 'Last 24 hours',
  '7d': 'Last 7 days',
  '30d': 'Last 30 days',
  '90d': 'Last 90 days',
};

const REPORT_TITLE: Record<ExportReportId, string> = {
  overall: 'Overall Report',
  sales: 'Sales Report',
  operations: 'Operations Report',
  customers: 'Customer Report',
  people: 'Employee Report',
  overview: 'Orders overview',
  'financial-summary': 'Collected revenue',
  'orders-by-hour': 'Orders by hour',
  'supply-chain': 'Warehouse to dark store transfers',
  inventory: 'Inventory health',
  riders: 'Rider performance',
  payments: 'Payment method mix',
};

function col(key: string, header: string, kind: ColumnKind = 'text'): ExportColumn {
  return { key, header, kind };
}

function sheet(name: string, columns: ExportColumn[], rows: object[]): ExportSheet {
  return { name: name.slice(0, 31), columns, rows: rows as Record<string, unknown>[] };
}

function kv(name: string, record: Record<string, unknown>, kinds: Record<string, ColumnKind> = {}): ExportSheet {
  return sheet(
    name,
    [col('metric', 'Metric'), col('value', 'Value')],
    Object.entries(record).map(([key, value]) => ({
      metric: key,
      value,
      kind: kinds[key] || 'text',
    })),
  );
}

function rangeOf(range?: string): Range {
  if (range === '7d' || range === '30d' || range === '90d' || range === '24h') return range;
  return '30d';
}

/** Reports built from aggregates that are not store-aware yet. */
const NETWORK_ONLY_REPORTS: ReadonlySet<ExportReportId> = new Set<ExportReportId>(['people', 'supply-chain', 'inventory', 'riders']);

export async function buildAnalyticsExport(
  report: ExportReportId,
  rangeInput?: string,
  scope: analytics.StoreScope = {},
): Promise<ExportBundle> {
  const scoped = scope.storeId !== undefined;
  if (scoped && NETWORK_ONLY_REPORTS.has(report)) {
    throw AppError.forbidden('This report covers every location and is only available to network-wide roles.', 'SCOPE_VIOLATION');
  }
  const range = rangeOf(rangeInput);
  const filters = [
    { label: 'Date range', value: report === 'inventory' ? 'Current snapshot' : RANGE_LABEL[range] },
    { label: 'Location', value: scoped ? 'Your assigned stores' : 'All locations' },
  ];
  if (report === 'operations' || report === 'people') {
    filters.push({ label: 'Peak hours window', value: 'Last 7 days' });
  }
  const sheets = await sheetsFor(report, range, scope);
  return {
    id: report,
    title: REPORT_TITLE[report],
    range,
    rangeLabel: RANGE_LABEL[range],
    generatedAt: new Date(),
    filters,
    sheets,
  };
}

async function sheetsFor(report: ExportReportId, range: Range, scope: analytics.StoreScope): Promise<ExportSheet[]> {
  if (report === 'overall') {
    const [realtime, financial, revenue] = await Promise.all([
      analytics.getRealtimeMetrics(range, scope),
      analytics.getFinancialSummary(range, scope),
      analytics.getRevenueBreakdown(range, scope),
    ]);
    return [
      kv('Summary', { ...realtime, ...financial }, {
        totalRevenue: 'currency',
        averageOrderValue: 'currency',
        totalDiscount: 'currency',
        totalDeliveryFee: 'currency',
        revenueGrowth: 'percent',
        ordersGrowth: 'percent',
        usersGrowth: 'percent',
        conversionRate: 'percent',
      }),
      sheet('Revenue by category', [
        col('category', 'Category'),
        col('value', 'Revenue', 'currency'),
        col('percentage', 'Share %', 'percent'),
      ], revenue),
    ];
  }

  if (report === 'sales') {
    const [realtime, products, categories, growth] = await Promise.all([
      analytics.getRealtimeMetrics(range, scope),
      analytics.getProductPerformance(range, scope),
      analytics.getCategoryAnalytics(range, scope),
      analytics.getGrowthTrends(range, scope),
    ]);
    return [
      kv('Summary', realtime, {
        totalRevenue: 'currency',
        averageOrderValue: 'currency',
        revenueGrowth: 'percent',
        ordersGrowth: 'percent',
        usersGrowth: 'percent',
        conversionRate: 'percent',
      }),
      sheet('Products', [
        col('name', 'Product'),
        col('sku', 'SKU'),
        col('category', 'Category'),
        col('unitsSold', 'Units sold', 'number'),
        col('totalRevenue', 'Revenue', 'currency'),
        col('averagePrice', 'Avg price', 'currency'),
        col('stockLevel', 'Stock', 'number'),
      ], products),
      sheet('Categories', [
        col('category', 'Category'),
        col('orders', 'Orders', 'number'),
        col('revenue', 'Revenue', 'currency'),
        col('averageOrderValue', 'Avg order value', 'currency'),
        col('percentageOfTotal', 'Share %', 'percent'),
        col('growthRate', 'Growth %', 'percent'),
      ], categories),
      sheet('Growth', [
        col('period', 'Period'),
        col('orders', 'Orders', 'number'),
        col('revenue', 'Revenue', 'currency'),
        col('ordersGrowth', 'Orders growth %', 'percent'),
        col('revenueGrowth', 'Revenue growth %', 'percent'),
      ], growth),
    ];
  }

  if (report === 'operations' || report === 'orders-by-hour') {
    const [ops, hours, regional] = await Promise.all([
      analytics.getOperationalMetrics(range, scope),
      analytics.getPeakHours('7d', scope),
      analytics.getRegionalPerformance(range, scope),
    ]);
    const hourSheet = sheet('Peak hours', [
      col('hour', 'Hour'),
      col('orders', 'Orders', 'number'),
      col('revenue', 'Revenue', 'currency'),
    ], hours);
    if (report === 'orders-by-hour') return [hourSheet];
    return [
      kv('Summary', ops, {
        orderFulfillmentRate: 'percent',
        cancellationRate: 'percent',
        onTimeDeliveryRate: 'percent',
        refundRate: 'percent',
        averageDeliveryTime: 'number',
        averageRating: 'number',
      }),
      hourSheet,
      sheet('By city', [
        col('city', 'City'),
        col('orders', 'Orders', 'number'),
        col('revenue', 'Revenue', 'currency'),
        col('activeUsers', 'Customers', 'number'),
      ], regional),
    ];
  }

  if (report === 'customers') {
    const [customers, payments, regional] = await Promise.all([
      analytics.getCustomerMetrics(range, scope),
      analytics.getPaymentMethods(range, scope),
      analytics.getRegionalPerformance(range, scope),
    ]);
    return [
      kv('Summary', customers, {
        averageLifetimeValue: 'currency',
        customerRetentionRate: 'percent',
        churnRate: 'percent',
      }),
      sheet('Payment methods', [
        col('method', 'Method'),
        col('transactions', 'Transactions', 'number'),
        col('revenue', 'Revenue', 'currency'),
        col('percentage', 'Share %', 'percent'),
      ], payments),
      sheet('By city', [
        col('city', 'City'),
        col('orders', 'Orders', 'number'),
        col('revenue', 'Revenue', 'currency'),
        col('activeUsers', 'Customers', 'number'),
      ], regional),
    ];
  }

  if (report === 'people') {
    const [pickers, riders, ops, hours] = await Promise.all([
      analytics.getPickerAnalytics(range),
      analytics.getRiderPerformance(range),
      analytics.getOperationalMetrics(range, scope),
      analytics.getPeakHours('7d', scope),
    ]);
    const staffColumns = [
      col('name', 'Employee'),
      col('code', 'Code'),
      col('role', 'Role'),
      col('store', 'Store'),
      col('shifts', 'Shifts', 'number'),
      col('hours', 'Hours', 'number'),
      col('orders', 'Orders', 'number'),
      col('items', 'Items', 'number'),
      col('accuracy', 'Accuracy %', 'percent'),
      col('onTimeRate', 'On-time %', 'percent'),
      col('avgMinutes', 'Avg minutes', 'number'),
      col('status', 'Status'),
    ];
    return [
      kv('Summary', ops, {
        orderFulfillmentRate: 'percent',
        cancellationRate: 'percent',
        onTimeDeliveryRate: 'percent',
      }),
      sheet('Pickers', staffColumns, pickers),
      sheet('Riders', staffColumns, riders),
      sheet('Peak hours', [
        col('hour', 'Hour'),
        col('orders', 'Orders', 'number'),
        col('revenue', 'Revenue', 'currency'),
      ], hours),
    ];
  }

  if (report === 'supply-chain') {
    const transfers = await analytics.getTransferSummary(range);
    return [sheet('Transfers by dark store', [
      col('darkStore', 'Dark store'),
      col('transfers', 'Transfers', 'number'),
      col('completed', 'Completed', 'number'),
      col('requestedUnits', 'Units requested', 'number'),
      col('receivedUnits', 'Units received', 'number'),
      col('discrepancyRate', 'Discrepancy %', 'percent'),
      col('avgLeadHours', 'Avg lead time (h)', 'number'),
    ], transfers)];
  }

  if (report === 'inventory') {
    const stock = await analytics.getInventoryHealth();
    stock.sort((a, b) => (a.status === b.status ? a.stockLevel - b.stockLevel : a.status === 'low' ? -1 : 1));
    return [sheet('Stock levels', [
      col('sku', 'SKU'),
      col('name', 'Product'),
      col('stockLevel', 'Stock', 'number'),
      col('lowStockThreshold', 'Low-stock threshold', 'number'),
      col('status', 'Status'),
    ], stock)];
  }

  if (report === 'riders') {
    const riders = await analytics.getRiderPerformance(range);
    return [sheet('Riders', [
      col('name', 'Rider'),
      col('code', 'Code'),
      col('store', 'Store'),
      col('shifts', 'Shifts', 'number'),
      col('hours', 'Hours', 'number'),
      col('orders', 'Deliveries', 'number'),
      col('onTimeRate', 'On-time %', 'percent'),
      col('avgMinutes', 'Avg minutes', 'number'),
      col('status', 'Status'),
    ], riders)];
  }

  if (report === 'payments') {
    const payments = await analytics.getPaymentMethods(range, scope);
    return [sheet('Payment methods', [
      col('method', 'Method'),
      col('transactions', 'Transactions', 'number'),
      col('revenue', 'Collected revenue', 'currency'),
      col('percentage', 'Share %', 'percent'),
    ], payments)];
  }

  if (report === 'financial-summary') {
    const financial = await analytics.getFinancialSummary(range, scope);
    return [kv('Collected revenue', financial, {
      totalRevenue: 'currency',
      totalDiscount: 'currency',
      totalDeliveryFee: 'currency',
      averageOrderValue: 'currency',
    })];
  }

  const series = await analytics.getTimeSeriesData(range, scope);
  return [sheet('Orders by day', [
    col('timestamp', 'Timestamp', 'date'),
    col('orders', 'Orders', 'number'),
    col('revenue', 'Revenue', 'currency'),
    col('users', 'Customers', 'number'),
  ], series)];
}

function cellText(value: unknown): string {
  if (value == null) return '';
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

export function renderCsv(bundle: ExportBundle): string {
  const lines: string[] = [];
  const push = (cells: unknown[]) => lines.push(cells.map(csvCell).join(','));
  push(['Report', bundle.title]);
  push(['Generated at', bundle.generatedAt.toISOString()]);
  for (const filter of bundle.filters) push([filter.label, filter.value]);
  lines.push('');
  for (const table of bundle.sheets) {
    push([table.name]);
    push(table.columns.map((column) => column.header));
    if (table.rows.length === 0) {
      push(['No rows for this period']);
    } else if (table.name === 'Summary' || table.columns[0]?.key === 'metric') {
      for (const row of table.rows) push([row.metric, row.value]);
    } else {
      for (const row of table.rows) push(table.columns.map((column) => row[column.key]));
    }
    lines.push('');
  }
  return `\uFEFF${lines.join('\r\n')}`;
}

function csvCell(value: unknown): string {
  if (value == null) return '';
  const text = value instanceof Date ? value.toISOString() : typeof value === 'number' ? String(value) : String(value);
  if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function columnKind(column: ExportColumn, row: Record<string, unknown>): ColumnKind {
  if (column.key === 'value' && typeof row.kind === 'string') return row.kind as ColumnKind;
  return column.kind;
}

function excelValue(kind: ColumnKind, raw: unknown): string | number | Date | null {
  if (raw == null || raw === '') return null;
  if (kind === 'date') {
    const date = raw instanceof Date ? raw : new Date(String(raw));
    return Number.isNaN(date.getTime()) ? String(raw) : date;
  }
  if (kind === 'number' || kind === 'currency' || kind === 'percent') {
    const num = typeof raw === 'number' ? raw : Number(raw);
    return Number.isFinite(num) ? num : null;
  }
  return cellText(raw);
}

const NUM_FMT: Partial<Record<ColumnKind, string>> = {
  currency: '"₹"#,##0.00',
  percent: '0.0"%"',
  number: '#,##0.00',
  date: 'yyyy-mm-dd hh:mm',
};

export async function renderXlsx(bundle: ExportBundle): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = getBrand().displayName;
  workbook.created = bundle.generatedAt;

  const cover = workbook.addWorksheet('Cover');
  cover.addRow(['Report', bundle.title]);
  cover.addRow(['Generated at', bundle.generatedAt]);
  for (const filter of bundle.filters) cover.addRow([filter.label, filter.value]);
  cover.addRow([]);
  cover.addRow(['Dataset', 'Rows']);
  for (const table of bundle.sheets) cover.addRow([table.name, table.rows.length]);
  cover.getColumn(1).width = 22;
  cover.getColumn(2).width = 36;
  cover.getRow(2).getCell(2).numFmt = 'yyyy-mm-dd hh:mm';

  for (const table of bundle.sheets) {
    const ws = workbook.addWorksheet(table.name);
    const header = ws.addRow(table.columns.map((column) => column.header));
    header.font = { bold: true };
    header.alignment = { vertical: 'middle' };
    const dataRows = table.rows.length === 0 ? [] : table.rows;
    for (const row of dataRows) {
      const added = ws.addRow(table.columns.map((column) => excelValue(columnKind(column, row), row[column.key])));
      table.columns.forEach((column, index) => {
        const fmt = NUM_FMT[columnKind(column, row)];
        if (fmt) added.getCell(index + 1).numFmt = fmt;
      });
    }
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    ws.autoFilter = {
      from: { row: 1, column: 1 },
      to: { row: Math.max(1, dataRows.length + 1), column: table.columns.length },
    };
    table.columns.forEach((column, index) => {
      const widest = Math.max(
        column.header.length,
        ...dataRows.map((row) => cellText(row[column.key]).length),
      );
      ws.getColumn(index + 1).width = Math.min(42, Math.max(12, widest + 2));
    });
  }

  const out = await workbook.xlsx.writeBuffer();
  return Buffer.from(out);
}

export function renderPdf(bundle: ExportBundle): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 36, bufferPages: true });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('error', reject);
    doc.on('end', () => resolve(Buffer.concat(chunks)));

    const left = 36;
    const width = doc.page.width - 72;
    doc.fontSize(18).text(bundle.title, left, 36);
    doc.fontSize(9).fillColor('#444').text(`Generated ${bundle.generatedAt.toISOString()}`, left, 62);
    doc.text(bundle.filters.map((filter) => `${filter.label}: ${filter.value}`).join('   ·   '), left, 76);
    let y = 100;

    for (const table of bundle.sheets) {
      y = drawSection(doc, table, y, left, width);
    }

    const pages = doc.bufferedPageRange();
    for (let i = 0; i < pages.count; i += 1) {
      doc.switchToPage(i);
      doc.fontSize(8).fillColor('#666').text(
        `Page ${i + 1} of ${pages.count}`,
        left,
        doc.page.height - 28,
        { width, align: 'right', lineBreak: false },
      );
    }
    doc.end();
  });
}

function drawSection(doc: PDFKit.PDFDocument, table: ExportSheet, startY: number, left: number, width: number): number {
  let y = startY;
  const bottom = doc.page.height - 42;
  if (y > bottom - 40) {
    doc.addPage();
    y = 36;
  }
  doc.fontSize(12).fillColor('#111').text(table.name, left, y, { width });
  y += 18;
  if (table.rows.length === 0) {
    doc.fontSize(9).fillColor('#666').text('No rows for this period.', left, y, { width });
    return y + 22;
  }

  const colW = width / table.columns.length;
  const drawHeader = () => {
    doc.fontSize(8).fillColor('#111');
    table.columns.forEach((column, index) => {
      doc.text(column.header, left + index * colW, y, { width: colW - 4, lineBreak: false });
    });
    y += 14;
    doc.moveTo(left, y).lineTo(left + width, y).strokeColor('#ccc').stroke();
    y += 4;
  };
  drawHeader();

  for (const row of table.rows) {
    if (y > bottom) {
      doc.addPage();
      y = 36;
      drawHeader();
    }
    doc.fontSize(8).fillColor('#222');
    table.columns.forEach((column, index) => {
      const text = formatPdf({ ...column, kind: columnKind(column, row) }, row[column.key]);
      doc.text(text, left + index * colW, y, { width: colW - 4, height: 12, ellipsis: true, lineBreak: false });
    });
    y += 14;
  }
  return y + 12;
}

function formatPdf(column: ExportColumn, value: unknown): string {
  if (value == null || value === '') return '—';
  if (column.kind === 'currency' && typeof value === 'number') return `₹${value.toLocaleString('en-IN')}`;
  if (column.kind === 'percent' && typeof value === 'number') return `${value}%`;
  if (column.kind === 'date') return cellText(value).replace('T', ' ').slice(0, 16);
  return cellText(value);
}

export function serializeBundle(bundle: ExportBundle) {
  return {
    title: bundle.title,
    range: bundle.range,
    rangeLabel: bundle.rangeLabel,
    generatedAt: bundle.generatedAt.toISOString(),
    filters: bundle.filters,
    sheets: bundle.sheets.map((table) => ({
      name: table.name,
      columns: table.columns.map((column) => column.header),
      rows: table.rows.map((row) => {
        const shaped: Record<string, unknown> = {};
        for (const column of table.columns) shaped[column.key] = row[column.key] ?? null;
        return shaped;
      }),
    })),
  };
}
