import { Vendor, PurchaseOrder, VendorGRN, VendorContract, VendorRating, VendorInvoice, VendorPayment, VendorQCCheck, Certificate, VendorInventoryItem, VendorAlert, Shipment, ProcurementApproval, VendorNotification, RTV, SystemLog } from './vendor.models';

import { AppError } from '../../utils/AppError';
import type { CreateVendorInput, UpdateVendorInput } from './vendor.validation';

function genId(prefix: string) { return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`; }
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ─── Vendors ──────────────────────────────────────────────────────────────────

export async function listVendors(filters: Record<string, string> = {}, hubKey?: string) {
  const query: any = { archived: { $ne: true } };
  if (hubKey) query.hubKey = hubKey;
  if (typeof filters.status === 'string') query.status = filters.status;
  if (typeof filters.stage === 'string') query.stage = filters.stage;
  if (typeof filters.search === 'string' && filters.search.trim()) {
    const re = { $regex: escapeRegex(filters.search.trim().slice(0, 100)), $options: 'i' };
    query.$or = [{ vendorName: re }, { name: re }, { vendorCode: re }, { category: re }];
  }
  const page = Math.max(1, parseInt(filters.page) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(filters.limit) || 50));
  const [vendors, total] = await Promise.all([Vendor.find(query).skip((page - 1) * limit).limit(limit).sort({ createdAt: -1 }).lean(), Vendor.countDocuments(query)]);
  return { vendors, total, page, limit };
}

export async function getVendorById(vendorId: string) {
  return Vendor.findById(vendorId).lean();
}

async function assertVendorUnique(input: { contact?: { email?: string }; taxInfo?: { gstin?: string } }, excludeId?: string) {
  const exclude = excludeId ? { _id: { $ne: excludeId } } : {};
  const email = input.contact?.email;
  if (email && (await Vendor.exists({ ...exclude, 'contact.email': email, archived: { $ne: true } }))) {
    throw AppError.conflict('A vendor with this email already exists');
  }
  const gstin = input.taxInfo?.gstin;
  if (gstin && (await Vendor.exists({ ...exclude, 'taxInfo.gstin': gstin }))) {
    throw AppError.conflict('A vendor with this GSTIN already exists');
  }
}

export async function createVendor(data: CreateVendorInput, hubKey?: string) {
  await assertVendorUnique(data);
  const vendorCode = genId('VND');
  return Vendor.create({
    ...data,
    vendorCode,
    code: vendorCode,
    name: data.vendorName,
    status: 'pending',
    hubKey,
  });
}

const flatten = (obj: Record<string, unknown>, prefix = ''): Record<string, unknown> =>
  Object.entries(obj).reduce<Record<string, unknown>>((acc, [k, v]) => {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) Object.assign(acc, flatten(v as Record<string, unknown>, key));
    else acc[key] = v;
    return acc;
  }, {});

/** Applies a validated patch and returns the before/after values of the fields that changed. */
export async function updateVendor(vendorId: string, updates: UpdateVendorInput) {
  const current = await Vendor.findById(vendorId).lean<Record<string, any>>();
  if (!current || current.archived) throw AppError.notFound('Vendor not found');
  await assertVendorUnique(updates, vendorId);

  const set = flatten(updates as Record<string, unknown>);
  if (updates.vendorName) set.name = updates.vendorName;
  const before = flatten({ vendorName: current.vendorName, category: current.category, contact: current.contact ?? {}, address: current.address ?? {}, taxInfo: current.taxInfo ?? {}, paymentTerms: current.paymentTerms, leadTimeDays: current.leadTimeDays });
  const changes = Object.entries(set)
    .filter(([k, v]) => k !== 'name' && (before[k] ?? '') !== (v ?? ''))
    .map(([field, to]) => ({ field, from: before[field] ?? null, to }));
  if (changes.length === 0) return { vendor: current, changes };

  const vendor = await Vendor.findByIdAndUpdate(vendorId, { $set: set }, { new: true, runValidators: true }).lean();
  return { vendor, changes };
}

export async function setVendorStatus(vendorId: string, status: 'active' | 'on_hold' | 'offboarded', reason?: string) {
  const current = await Vendor.findById(vendorId).lean<Record<string, any>>();
  if (!current || current.archived) throw AppError.notFound('Vendor not found');
  if (current.status === status) throw AppError.conflict(`Vendor is already ${status.replace('_', ' ')}`);
  if (current.status === 'offboarded') throw AppError.conflict('Offboarded vendors cannot be changed. Create a new vendor instead.');
  const vendor = await Vendor.findOneAndUpdate(
    { _id: vendorId, status: current.status },
    { $set: { status, statusReason: reason ?? '', ...(status === 'active' ? { stage: 'approved' } : {}) } },
    { new: true },
  ).lean();
  if (!vendor) throw AppError.conflict('Vendor was changed by someone else. Refresh and try again.');
  return { vendor, from: current.status as string };
}

export async function updateVendorStage(vendorId: string, stage: string, updatedBy: string) {
  return Vendor.findByIdAndUpdate(vendorId, { stage, [`metadata.stage_${stage}_at`]: new Date().toISOString() }, { new: true }).lean();
}

export async function archiveVendor(vendorId: string) {
  return Vendor.findByIdAndUpdate(vendorId, { archived: true }, { new: true }).lean();
}

// ─── Purchase Orders ──────────────────────────────────────────────────────────

export async function listPurchaseOrders(filters: Record<string, string> = {}, hubKey?: string) {
  const query: any = {};
  if (hubKey) query.hubKey = hubKey;
  if (filters.vendorId) query.vendorId = filters.vendorId;
  if (filters.status) query.status = filters.status;
  const page = parseInt(filters.page) || 1;
  const limit = parseInt(filters.limit) || 50;
  const [items, total] = await Promise.all([PurchaseOrder.find(query).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(), PurchaseOrder.countDocuments(query)]);
  return { items, total, page, limit };
}

export async function getPurchaseOrderById(poId: string) {
  return PurchaseOrder.findById(poId).lean();
}

export async function createPurchaseOrder(data: Record<string, unknown>, createdBy: string, hubKey?: string) {
  return PurchaseOrder.create({ ...data, createdBy, hubKey, status: 'draft' });
}

export async function updatePurchaseOrder(poId: string, updates: Record<string, unknown>) {
  return PurchaseOrder.findByIdAndUpdate(poId, updates, { new: true }).lean();
}

export async function approvePurchaseOrder(poId: string, approvedBy: string) {
  return PurchaseOrder.findByIdAndUpdate(poId, { status: 'approved' }, { new: true }).lean();
}

export async function rejectPurchaseOrder(poId: string, reason: string) {
  return PurchaseOrder.findByIdAndUpdate(poId, { status: 'rejected' }, { new: true }).lean();
}

// ─── Inbound / GRN ───────────────────────────────────────────────────────────

export async function listGRNs(hubKey?: string) {
  const query: any = {};
  if (hubKey) query.hub_key = hubKey;
  return VendorGRN.find(query).sort({ createdAt: -1 }).lean();
}

export async function getGRNById(grnId: string) {
  return VendorGRN.findOne({ grn_id: grnId }).lean();
}

export async function createGRN(data: Record<string, unknown>, hubKey?: string) {
  return VendorGRN.create({ grn_id: genId('VGRN'), ...data, hub_key: hubKey, status: 'pending' });
}

export async function updateGRN(grnId: string, updates: Record<string, unknown>) {
  return VendorGRN.findOneAndUpdate({ grn_id: grnId }, updates, { new: true }).lean();
}

// ─── QC ───────────────────────────────────────────────────────────────────────

export async function listQCChecks(hubKey?: string, vendorId?: string) {
  const query: any = {};
  if (hubKey) query.hubKey = hubKey;
  if (vendorId) query.vendorId = vendorId;
  return VendorQCCheck.find(query).sort({ createdAt: -1 }).lean();
}

export async function createQCCheck(data: Record<string, unknown>, hubKey?: string) {
  return VendorQCCheck.create({ checkId: genId('QC'), ...data, hubKey });
}

export async function updateQCCheck(checkId: string, updates: Record<string, unknown>) {
  return VendorQCCheck.findOneAndUpdate({ checkId }, updates, { new: true }).lean();
}

// ─── Certificates ─────────────────────────────────────────────────────────────

export async function listCertificates(vendorId: string, hubKey?: string) {
  const query: any = { vendorId };
  if (hubKey) query.hubKey = hubKey;
  return Certificate.find(query).lean();
}

export async function createCertificate(vendorId: string, data: Record<string, unknown>, hubKey?: string) {
  return Certificate.create({ vendorId, ...data, hubKey });
}

export async function updateCertificate(certId: string, updates: Record<string, unknown>) {
  return Certificate.findByIdAndUpdate(certId, updates, { new: true }).lean();
}

// ─── Inventory ────────────────────────────────────────────────────────────────

export async function listVendorInventory(vendorId: string, hubKey?: string) {
  const query: any = { vendorId };
  if (hubKey) query.hubKey = hubKey;
  return VendorInventoryItem.find(query).lean();
}

export async function updateVendorInventoryItem(vendorId: string, sku: string, updates: Record<string, unknown>) {
  return VendorInventoryItem.findOneAndUpdate({ vendorId, sku }, updates, { new: true, upsert: true }).lean();
}

// ─── Reports ──────────────────────────────────────────────────────────────────

export async function getVendorReports(hubKey?: string) {
  const query: any = {};
  if (hubKey) query.hubKey = hubKey;
  const [totalVendors, approved, pending, totalPOs] = await Promise.all([
    Vendor.countDocuments({ ...query, archived: false }),
    Vendor.countDocuments({ ...query, status: 'approved' }),
    Vendor.countDocuments({ ...query, status: 'pending' }),
    PurchaseOrder.countDocuments(query),
  ]);
  return { total_vendors: totalVendors, approved, pending, total_purchase_orders: totalPOs };
}

// ─── Invoices ─────────────────────────────────────────────────────────────────

export async function listVendorInvoices(filters: Record<string, string> = {}, hubKey?: string) {
  const query: any = {};
  if (hubKey) query.hubKey = hubKey;
  if (filters.vendorId) query.vendorId = filters.vendorId;
  if (filters.status) query.status = filters.status;
  const page = parseInt(filters.page) || 1;
  const limit = parseInt(filters.limit) || 50;
  const [items, total] = await Promise.all([VendorInvoice.find(query).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(), VendorInvoice.countDocuments(query)]);
  return { items, total, page, limit };
}

export async function getVendorInvoiceById(invoiceId: string) {
  return VendorInvoice.findById(invoiceId).lean();
}

export async function approveVendorInvoice(invoiceId: string, approvedBy: string) {
  return VendorInvoice.findByIdAndUpdate(invoiceId, { status: 'approved', approvedBy }, { new: true }).lean();
}

export async function rejectVendorInvoice(invoiceId: string, rejectedBy: string, reason: string) {
  return VendorInvoice.findByIdAndUpdate(invoiceId, { status: 'rejected', rejectedBy, rejectionReason: reason }, { new: true }).lean();
}

export async function markVendorInvoicePaid(invoiceId: string) {
  return VendorInvoice.findByIdAndUpdate(invoiceId, { status: 'paid', paidAt: new Date() }, { new: true }).lean();
}

// ─── Payments ─────────────────────────────────────────────────────────────────

export async function listVendorPayments(filters: Record<string, string> = {}, hubKey?: string) {
  const query: any = {};
  if (hubKey) query.hubKey = hubKey;
  if (filters.vendorId) query.vendorId = filters.vendorId;
  const page = parseInt(filters.page) || 1;
  const limit = parseInt(filters.limit) || 50;
  const [items, total] = await Promise.all([VendorPayment.find(query).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(), VendorPayment.countDocuments(query)]);
  return { items, total, page, limit };
}

export async function createVendorPayment(data: Record<string, unknown>, hubKey?: string) {
  return VendorPayment.create({ paymentId: genId('VPAY'), ...data, hubKey });
}

export async function cancelVendorPayment(paymentId: string) {
  return VendorPayment.findOneAndUpdate({ paymentId }, { status: 'cancelled' }, { new: true }).lean();
}

// ─── Notifications ────────────────────────────────────────────────────────────

export async function listVendorNotifications(vendorId: string) {
  return VendorNotification.find({ vendorId }).sort({ createdAt: -1 }).limit(50).lean();
}

export async function markVendorNotificationRead(notifId: string) {
  return VendorNotification.findByIdAndUpdate(notifId, { read: true }, { new: true }).lean();
}

// ─── Procurement Approvals ────────────────────────────────────────────────────

export async function listProcurementApprovals(hubKey?: string) {
  return ProcurementApproval.find(hubKey ? { hubKey } : {}).sort({ createdAt: -1 }).lean();
}

export async function approveProcurement(approvalId: string, approvedBy: string) {
  return ProcurementApproval.findOneAndUpdate({ approvalId }, { status: 'approved', approvedBy }, { new: true }).lean();
}

export async function rejectProcurement(approvalId: string, rejectedBy: string, reason: string) {
  return ProcurementApproval.findOneAndUpdate({ approvalId }, { status: 'rejected', rejectedBy, reason }, { new: true }).lean();
}

// ─── Summary ──────────────────────────────────────────────────────────────────

export async function getQCCheckById(qcId: string) {
  return VendorQCCheck.findById(qcId).lean();
}

export async function getVendorDashboardSummary(hubKey?: string) {
  const query: any = hubKey ? { hubKey } : {};
  const [activeVendors, pendingInvoices, pendingApprovals, openAlerts] = await Promise.all([
    Vendor.countDocuments({ ...query, status: 'approved', archived: false }),
    VendorInvoice.countDocuments({ ...query, status: 'pending' }),
    ProcurementApproval.countDocuments({ ...query, status: 'pending' }),
    VendorAlert.countDocuments({ ...query, status: 'open' }),
  ]);
  return { active_vendors: activeVendors, pending_invoices: pendingInvoices, pending_approvals: pendingApprovals, open_alerts: openAlerts };
}
