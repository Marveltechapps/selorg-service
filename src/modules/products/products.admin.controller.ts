import type { Request, Response, NextFunction } from 'express';
import multer from 'multer';
import { Product } from './products.model';
import { AppError } from '../../utils/AppError';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
export const uploadMiddleware = upload.single('file');

export async function listProducts(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string, 10) || 50));
    const skip = (page - 1) * limit;
    const filter: Record<string, unknown> = {};
    if (req.query.status) filter.status = req.query.status;
    if (req.query.categoryId) filter.categoryId = req.query.categoryId;
    if (req.query.q) {
      const regex = new RegExp(String(req.query.q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ name: regex }, { sku: regex }, { brand: regex }];
    }
    const [products, total] = await Promise.all([
      Product.find(filter).select('-udf -styleAttributes -storeLinks').sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      Product.countDocuments(filter),
    ]);
    res.status(200).json({ success: true, data: products, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } });
  } catch (err) {
    next(err);
  }
}

export async function getProduct(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const product = await Product.findById(req.params.id).lean();
    if (!product) throw AppError.notFound('Product not found');
    res.status(200).json({ success: true, data: product });
  } catch (err) {
    next(err);
  }
}

export async function createProduct(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { sku, name } = req.body as { sku?: string; name?: string };
    if (!sku || !name) throw AppError.badRequest('sku and name are required');
    const exists = await Product.findOne({ sku }).lean();
    if (exists) throw AppError.badRequest(`Product with SKU "${sku}" already exists`);
    const product = await Product.create({ ...req.body, status: req.body.status ?? 'draft' });
    res.status(201).json({ success: true, data: product });
  } catch (err) {
    next(err);
  }
}

export async function updateProduct(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const product = await Product.findByIdAndUpdate(req.params.id, { $set: req.body }, { new: true, runValidators: true }).lean();
    if (!product) throw AppError.notFound('Product not found');
    res.status(200).json({ success: true, data: product });
  } catch (err) {
    next(err);
  }
}

export async function deleteProduct(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const product = await Product.findByIdAndUpdate(req.params.id, { $set: { status: 'inactive', isActive: false } }, { new: true }).lean();
    if (!product) throw AppError.notFound('Product not found');
    res.status(200).json({ success: true, data: { message: 'Product deactivated' } });
  } catch (err) {
    next(err);
  }
}

export async function bulkUpload(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!req.file) throw AppError.badRequest('No file uploaded');
    const ext = req.file.originalname.split('.').pop()?.toLowerCase();
    if (!['xlsx', 'xls', 'csv'].includes(ext ?? '')) throw AppError.badRequest('Only .xlsx, .xls, and .csv files are supported');

    let rows: Record<string, unknown>[] = [];

    if (ext === 'csv') {
      const text = req.file.buffer.toString('utf-8');
      const lines = text.split(/\r?\n/).filter(Boolean);
      const headers = lines[0]!.split(',').map((h) => h.trim().replace(/^"|"$/g, ''));
      rows = lines.slice(1).map((line) => {
        const values = line.split(',').map((v) => v.trim().replace(/^"|"$/g, ''));
        return Object.fromEntries(headers.map((h, i) => [h, values[i] ?? '']));
      });
    } else {
      const XLSX = await import('xlsx');
      const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
      const ws = wb.Sheets[wb.SheetNames[0]!]!;
      rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(ws, { defval: '' });
    }

    if (rows.length === 0) throw AppError.badRequest('File contains no data rows');
    if (rows.length > 2000) throw AppError.badRequest('Maximum 2000 rows per upload');

    const results = { created: 0, updated: 0, errors: [] as { row: number; sku: string; error: string }[] };

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      const sku = String(row.sku ?? row.SKU ?? '').trim();
      if (!sku) {
        results.errors.push({ row: i + 2, sku: '', error: 'Missing SKU' });
        continue;
      }
      try {
        const payload = normalizeRow(row);
        const existing = await Product.findOne({ sku });
        if (existing) {
          await Product.updateOne({ sku }, { $set: payload });
          results.updated++;
        } else {
          await Product.create({ ...payload, sku, status: payload.status ?? 'draft' });
          results.created++;
        }
      } catch (err) {
        results.errors.push({ row: i + 2, sku, error: (err as Error).message });
      }
    }

    res.status(200).json({ success: true, data: results });
  } catch (err) {
    next(err);
  }
}

function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const num = (v: unknown) => (v !== '' && v !== undefined ? Number(v) : undefined);
  const str = (v: unknown) => (v !== undefined && v !== '' ? String(v).trim() : undefined);
  return Object.fromEntries(
    Object.entries({
      sku: str(row.sku ?? row.SKU),
      name: str(row.name ?? row.Name),
      brand: str(row.brand ?? row.Brand),
      price: num(row.price ?? row.Price),
      mrp: num(row.mrp ?? row.MRP),
      baseCost: num(row.baseCost ?? row.base_cost),
      stock: num(row.stock ?? row.Stock),
      uom: str(row.uom ?? row.UOM),
      hsnCode: str(row.hsnCode ?? row.hsn_code ?? row.HSN),
      taxPercent: num(row.taxPercent ?? row.tax_percent),
      gstRate: num(row.gstRate ?? row.gst_rate),
      status: str(row.status ?? row.Status),
      categoryId: str(row.categoryId ?? row.category_id),
      subcategoryId: str(row.subcategoryId ?? row.subcategory_id),
    }).filter(([, v]) => v !== undefined),
  );
}
