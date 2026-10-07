import type { Request } from 'express';
import type { SearchQuery } from './admin.validation';
import { Order } from '../orders/order.model';
import { CustomerUser } from '../auth/auth.model';
import { PickerUser } from '../picker/picker.models';
import { Product } from '../products/products.model';
import { hasGrant } from '../../config/rbac';
import { applyStoreScope } from './admin-orders.controller';
import { darkStoreStaffFilter } from './staff-scope';

export const SEARCH_TYPES = ['orders', 'customers', 'riders', 'pickers', 'products'] as const;
export type SearchType = (typeof SEARCH_TYPES)[number];

export interface SearchHit {
  id: string;
  title: string;
  subtitle: string;
  /** Dashboard path that opens this record. */
  path: string;
}

export interface SearchGroup {
  type: SearchType;
  label: string;
  hits: SearchHit[];
}

/** Module that must grant `view` before a result type is searched at all. */
const MODULE_FOR: Record<SearchType, string> = {
  orders: 'orders',
  customers: 'customers',
  riders: 'rider-dir',
  pickers: 'picker-dir',
  products: 'catalog',
};

const LABEL: Record<SearchType, string> = {
  orders: 'Orders',
  customers: 'Customers',
  riders: 'Riders',
  pickers: 'Pickers',
  products: 'Products',
};

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function anyOf(fields: string[], rx: RegExp): Record<string, unknown> {
  return { $or: fields.map((field) => ({ [field]: rx })) };
}

function and(...parts: Array<Record<string, unknown> | null>): Record<string, unknown> {
  const list = parts.filter((p): p is Record<string, unknown> => !!p && Object.keys(p).length > 0);
  return list.length === 1 ? list[0]! : { $and: list };
}

async function searchOrders(req: Request, q: string, rx: RegExp, limit: number): Promise<SearchHit[]> {
  const scope: Record<string, unknown> = {};
  await applyStoreScope(req, scope);
  const fields = 'orderNumber customerName status totalBill createdAt';
  const [exactRows, rows] = await Promise.all([
    Order.find(and({ orderNumber: new RegExp(`^#?${escapeRegex(q.replace(/^#/, ''))}$`, 'i') }, scope)).limit(1).select(fields).lean(),
    Order.find(and(anyOf(['orderNumber', 'customerName', 'customerPhone', 'bagCode'], rx), scope))
      .sort({ createdAt: -1 })
      .limit(limit)
      .select(fields)
      .lean(),
  ]);
  const seen = new Set<string>();
  const merged = [...exactRows, ...rows].filter((o) => !seen.has(String(o._id)) && seen.add(String(o._id))).slice(0, limit);
  return merged.map((o) => {
    const row = o as unknown as { _id: unknown; orderNumber?: string; customerName?: string; status?: string; totalBill?: number };
    const ref = row.orderNumber || String(row._id);
    return {
      id: String(row._id),
      title: `#${ref}`,
      subtitle: [row.customerName, row.status].filter(Boolean).join(' · '),
      path: `/orders/${encodeURIComponent(ref)}`,
    };
  });
}

async function searchCustomers(rx: RegExp, limit: number): Promise<SearchHit[]> {
  const rows = await CustomerUser.find(anyOf(['name', 'phoneNumber', 'email', 'uniqueId'], rx))
    .sort({ createdAt: -1 })
    .limit(limit)
    .select('name phoneNumber email uniqueId')
    .lean();
  return rows.map((c) => {
    const row = c as unknown as { _id: unknown; name?: string; phoneNumber?: string; email?: string; uniqueId?: string };
    return {
      id: String(row._id),
      title: row.name || row.phoneNumber || row.email || 'Customer',
      subtitle: [row.uniqueId, row.phoneNumber, row.email].filter(Boolean).join(' · '),
      path: `/customers/${String(row._id)}`,
    };
  });
}

async function searchStaff(req: Request, kind: 'riders' | 'pickers', rx: RegExp, limit: number): Promise<SearchHit[]> {
  const role = kind === 'riders' ? { workforceRole: 'rider' } : { workforceRole: { $ne: 'rider' } };
  const scope = await darkStoreStaffFilter(req, ['currentLocationId']);
  const rows = await PickerUser.find(and(role, anyOf(['name', 'phone', 'email', 'uniqueId', 'employment.employeeId'], rx), scope))
    .sort({ createdAt: -1 })
    .limit(limit)
    .select('name phone uniqueId status')
    .lean();
  return rows.map((p) => {
    const row = p as unknown as { _id: unknown; name?: string; phone?: string; uniqueId?: string; status?: string };
    return {
      id: String(row._id),
      title: row.name || row.phone || (kind === 'riders' ? 'Rider' : 'Picker'),
      subtitle: [row.uniqueId, row.phone, row.status].filter(Boolean).join(' · '),
      path: `/${kind === 'riders' ? 'rider-dir' : 'picker-dir'}/${String(row._id)}`,
    };
  });
}

async function searchProducts(q: string, rx: RegExp, limit: number): Promise<SearchHit[]> {
  const exact = new RegExp(`^${escapeRegex(q)}$`, 'i');
  const [exactRows, rows] = await Promise.all([
    Product.find(and({ deletedAt: null }, anyOf(['sku', 'upcEan'], exact))).limit(limit).select('name sku brand').lean(),
    Product.find(and({ deletedAt: null }, anyOf(['name', 'sku', 'brand', 'upcEan'], rx)))
      .sort({ updatedAt: -1 })
      .limit(limit)
      .select('name sku brand')
      .lean(),
  ]);
  const seen = new Set<string>();
  const merged = [...exactRows, ...rows].filter((p) => !seen.has(String(p._id)) && seen.add(String(p._id))).slice(0, limit);
  return merged.map((p) => {
    const row = p as unknown as { _id: unknown; name?: string; sku?: string; brand?: string };
    return {
      id: String(row._id),
      title: row.name || row.sku || 'Product',
      subtitle: [row.sku, row.brand].filter(Boolean).join(' · '),
      path: `/catalog?q=${encodeURIComponent(row.sku || row.name || '')}&product=${String(row._id)}`,
    };
  });
}

/**
 * Searches each record type the caller may view, within their location scope. Types the caller
 * has no `view` grant for are skipped entirely rather than returned empty.
 */
export async function globalSearch(req: Request, input: SearchQuery): Promise<{ query: string; groups: SearchGroup[] }> {
  const permissions = req.user?.permissions ?? [];
  const rx = new RegExp(escapeRegex(input.q), 'i');
  const allowed = SEARCH_TYPES.filter((type) => hasGrant(permissions, MODULE_FOR[type], 'view'));
  const run: Record<SearchType, () => Promise<SearchHit[]>> = {
    orders: () => searchOrders(req, input.q, rx, input.limit),
    customers: () => searchCustomers(rx, input.limit),
    riders: () => searchStaff(req, 'riders', rx, input.limit),
    pickers: () => searchStaff(req, 'pickers', rx, input.limit),
    products: () => searchProducts(input.q, rx, input.limit),
  };
  const results = await Promise.all(allowed.map(async (type) => ({ type, label: LABEL[type], hits: await run[type]() })));
  return { query: input.q, groups: results.filter((g) => g.hits.length > 0) };
}
