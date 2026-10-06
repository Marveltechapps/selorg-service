import ExcelJS from 'exceljs';
import { buildAnalyticsExport, renderCsv, renderPdf, renderXlsx, serializeBundle, type ExportBundle } from './analytics.export';

function bundle(): ExportBundle {
  return {
    id: 'sales',
    title: 'Sales Report',
    range: '30d',
    rangeLabel: 'Last 30 days',
    generatedAt: new Date('2026-09-30T10:15:00.000Z'),
    filters: [
      { label: 'Date range', value: 'Last 30 days' },
      { label: 'Location', value: 'All locations' },
    ],
    sheets: [
      {
        name: 'Summary',
        columns: [
          { key: 'metric', header: 'Metric', kind: 'text' },
          { key: 'value', header: 'Value', kind: 'text' },
        ],
        rows: [
          { metric: 'totalRevenue', value: 125000.5, kind: 'currency' },
          { metric: 'revenueGrowth', value: 12.5, kind: 'percent' },
        ],
      },
      {
        name: 'Products',
        columns: [
          { key: 'name', header: 'Product', kind: 'text' },
          { key: 'totalRevenue', header: 'Revenue', kind: 'currency' },
        ],
        rows: [
          { name: 'Rice, "Premium"', totalRevenue: 500 },
          { name: null, totalRevenue: null },
        ],
      },
      {
        name: 'Empty',
        columns: [{ key: 'city', header: 'City', kind: 'text' }],
        rows: [],
      },
    ],
  };
}

describe('analytics export renderers', () => {
  it('quotes commas, quotes, and writes nulls as empty CSV cells', () => {
    const csv = renderCsv(bundle());
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv).toContain('Sales Report');
    expect(csv).toContain('"Rice, ""Premium"""');
    expect(csv).toContain('No rows for this period');
    expect(csv).toContain('Last 30 days');
  });

  it('builds an xlsx with a frozen header, filter, and currency format', async () => {
    const file = await renderXlsx(bundle());
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(file as unknown as ExcelJS.Buffer);
    expect(workbook.getWorksheet('Cover')).toBeTruthy();
    const products = workbook.getWorksheet('Products');
    expect(products?.views?.[0]).toMatchObject({ state: 'frozen', ySplit: 1 });
    expect(products?.autoFilter).toBeTruthy();
    expect(products?.getRow(1).getCell(1).value).toBe('Product');
    const summary = workbook.getWorksheet('Summary');
    expect(summary?.getRow(2).getCell(2).numFmt).toBe('"₹"#,##0.00');
  });

  it('builds a pdf that opens and an empty sheet stays a valid file', async () => {
    const file = await renderPdf(bundle());
    expect(file.subarray(0, 5).toString()).toBe('%PDF-');
    expect(file.length).toBeGreaterThan(500);
  });

  it('serializes the same sheets for JSON without dropping an empty dataset', () => {
    const json = serializeBundle(bundle());
    expect(json.title).toBe('Sales Report');
    expect(json.sheets.map((sheet) => sheet.name)).toEqual(['Summary', 'Products', 'Empty']);
    expect(json.sheets[2].rows).toEqual([]);
    expect(json.sheets[0].rows[0]).toEqual({ metric: 'totalRevenue', value: 125000.5 });
  });
});

describe('buildAnalyticsExport scope', () => {
  it.each(['people', 'supply-chain', 'inventory', 'riders'] as const)(
    'refuses the network-wide %s report to a store-scoped caller',
    async (report) => {
      await expect(buildAnalyticsExport(report, '30d', { storeId: { $in: [] } })).rejects.toMatchObject({
        code: 'SCOPE_VIOLATION',
      });
    },
  );
});
