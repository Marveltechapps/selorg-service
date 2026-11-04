/**
 * Staging-only P0 integrity:
 * 1) Concurrent HTTP order create with same Idempotency-Key
 * 2) Concurrent last-unit inventory via real order create
 * 3) Duplicate wallet settlement (webhook claim)
 * 4) Payment-success / fulfillment-release recovery (claim-first)
 *
 * Target: API 127.0.0.1:3334 / DB selorg_test_02 / Redis 6380.
 * Uses pre-issued JWTs. No OTP/SMS. No production hosts. Payment sandbox docs only.
 */
import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';

const ROOT = path.resolve(__dirname, '../..');
const API_BASE = process.env.API_BASE || 'http://127.0.0.1:3334';
const MARKER = `p0http-${Date.now()}`;
const REPORT_OUT = path.resolve(ROOT, 'performance-testing/reports/p0-http-integrity-staging.json');

const ADYAR_STORE_ID = '6aae5e3b88e1233ef7d75121';
const PRODUCT_ID = '6aaab63e315af688f00488d7'; // Tomato Powder – in Adyar inventory
const ADYAR_LAT = 12.8961;
const ADYAR_LNG = 80.2249;

type Customer = { userId: string; accessToken: string; mobile?: string };
type Report = Record<string, unknown>;

function loadEnv(file: string) {
  if (!fs.existsSync(file)) throw new Error(`missing env ${file}`);
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i < 1) continue;
    const key = line.slice(0, i).trim();
    let value = line.slice(i + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function assertStagingSafety() {
  if (/api\.selorg\.com|www\.selorg\.com/.test(API_BASE)) {
    throw new Error('REFUSED: production API');
  }
  if (!API_BASE.includes('127.0.0.1:3334') && !API_BASE.includes('localhost:3334')) {
    throw new Error('REFUSED: API must be staging 127.0.0.1:3334');
  }
  const uri = process.env.MONGO_URI || '';
  if (!uri.includes('selorg_test_02')) throw new Error('REFUSED: MONGO not selorg_test_02');
  if (String(process.env.REDIS_PORT || '') !== '6380') throw new Error('REFUSED: REDIS_PORT not 6380');
  if (String(process.env.ALLOW_REAL_PAYMENTS || '').toLowerCase() === 'true') {
    throw new Error('REFUSED: ALLOW_REAL_PAYMENTS must not be true');
  }
}

async function api(token: string, method: string, p: string, body?: unknown, extraHeaders?: Record<string, string>) {
  const res = await fetch(`${API_BASE}${p}`, {
    method,
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(extraHeaders || {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

function orderIdFrom(json: Record<string, unknown> | null): string | null {
  const data = (json?.data || null) as Record<string, unknown> | null;
  if (!data) return null;
  const id = data.id || data._id || data.orderId;
  return id ? String(id) : null;
}

async function ensureAddress(token: string): Promise<string> {
  const listed = await api(token, 'GET', '/api/v1/customer/addresses');
  const rows = Array.isArray(listed.json?.data) ? (listed.json!.data as Array<Record<string, unknown>>) : [];
  const near = rows.find((a) => {
    const lat = Number(a.latitude);
    const lng = Number(a.longitude);
    return Math.abs(lat - ADYAR_LAT) < 0.05 && Math.abs(lng - ADYAR_LNG) < 0.05;
  });
  if (near?._id) return String(near._id);

  const created = await api(token, 'POST', '/api/v1/customer/addresses', {
    label: `${MARKER}|address`,
    line1: `${MARKER} P0 Integrity Adyar Address`,
    city: 'Chennai',
    state: 'TN',
    pincode: '600020',
    latitude: ADYAR_LAT,
    longitude: ADYAR_LNG,
    isDefault: true,
  });
  if (created.status >= 300 || !created.json?.data) {
    throw new Error(`address create failed ${created.status} ${created.text.slice(0, 200)}`);
  }
  const data = created.json.data as Record<string, unknown>;
  return String(data._id || data.id);
}

async function cancelOrder(token: string, orderId: string) {
  await api(token, 'POST', `/api/v1/customer/orders/${orderId}/cancel`, { reason: `${MARKER} cleanup` }).catch(() => undefined);
}

async function runIdempotencyHttp(customers: Customer[], productId: string): Promise<Report> {
  const c = customers[0];
  const addressId = await ensureAddress(c.accessToken);
  const key = `${MARKER}-idem-${Date.now()}`;
  const body = {
    items: [{ productId, quantity: 1 }],
    addressId,
    paymentMethodType: 'cash',
  };

  const results = await Promise.all(
    Array.from({ length: 12 }, () =>
      api(c.accessToken, 'POST', '/api/v1/customer/orders', body, { 'Idempotency-Key': key }),
    ),
  );

  const statuses = results.map((r) => r.status);
  let orderIds = results.map((r) => orderIdFrom(r.json)).filter(Boolean) as string[];

  // Retry in-progress conflicts once the winner should have completed.
  await new Promise((r) => setTimeout(r, 1500));
  for (let i = 0; i < results.length; i += 1) {
    if (results[i].status === 409) {
      const retry = await api(c.accessToken, 'POST', '/api/v1/customer/orders', body, { 'Idempotency-Key': key });
      results[i] = retry;
      const oid = orderIdFrom(retry.json);
      if (oid) orderIds.push(oid);
    }
  }
  orderIds = [...new Set(orderIds)];

  const idem = await mongoose.connection.db!.collection('customer_order_idempotency').find({ key }).toArray();
  const uniqueOrders = orderIds.length;
  const pass = uniqueOrders === 1 && idem.length === 1 && Number(idem[0].statusCode) === 201;

  if (orderIds[0]) await cancelOrder(c.accessToken, orderIds[0]);

  return {
    name: 'http_idempotency',
    attempts: 12,
    statuses,
    uniqueOrderIds: uniqueOrders,
    orderIds,
    idempotencyDocs: idem.length,
    idempotencyStatusCode: idem[0]?.statusCode ?? null,
    pass,
  };
}

async function runInventoryOrderFlow(customers: Customer[], productId: string): Promise<Report> {
  const invCol = mongoose.connection.db!.collection('store_inventory');
  const storeId = new mongoose.Types.ObjectId(ADYAR_STORE_ID);
  const pid = new mongoose.Types.ObjectId(productId);
  const existing = await invCol.findOne({ storeId, productId: pid });
  if (!existing) throw new Error('missing Adyar inventory row for test product');

  const original = {
    quantity: existing.quantity,
    reservedQty: existing.reservedQty,
    isAvailable: existing.isAvailable,
  };

  await invCol.updateOne(
    { _id: existing._id },
    { $set: { quantity: 1, reservedQty: 0, isAvailable: true, _p0HttpMarker: MARKER } },
  );

  const racers = customers.slice(0, Math.min(8, customers.length));
  const prepared = [];
  for (const c of racers) {
    const addressId = await ensureAddress(c.accessToken);
    prepared.push({
      customer: c,
      addressId,
      key: `${MARKER}-inv-${c.userId}-${Date.now()}`,
    });
  }

  const results = await Promise.all(
    prepared.map((p) =>
      api(
        p.customer.accessToken,
        'POST',
        '/api/v1/customer/orders',
        {
          items: [{ productId, quantity: 1 }],
          addressId: p.addressId,
          paymentMethodType: 'cash',
        },
        { 'Idempotency-Key': p.key },
      ),
    ),
  );

  const wins = results.filter((r) => r.status >= 200 && r.status < 300);
  const winIds = wins.map((r) => orderIdFrom(r.json)).filter(Boolean) as string[];
  const row = await invCol.findOne({ _id: existing._id });
  const reserved = Number(row?.reservedQty || 0);
  const pass = wins.length === 1 && winIds.length === 1 && reserved === 1;

  for (let i = 0; i < prepared.length; i += 1) {
    const oid = orderIdFrom(results[i].json);
    if (oid) await cancelOrder(prepared[i].customer.accessToken, oid);
  }

  await invCol.updateOne(
    { _id: existing._id },
    {
      $set: {
        quantity: original.quantity,
        reservedQty: Math.max(0, Number(original.reservedQty) || 0),
        isAvailable: original.isAvailable !== false,
      },
      $unset: { _p0HttpMarker: 1 },
    },
  );

  return {
    name: 'http_last_unit_inventory',
    racers: racers.length,
    successCount: wins.length,
    successOrderIds: winIds,
    statuses: results.map((r) => r.status),
    finalReservedQty: reserved,
    finalQuantity: row?.quantity ?? null,
    pass,
  };
}

async function runDuplicateWalletWebhook(userId: string): Promise<Report> {
  const { maybeCreditWalletForSuccessfulPayment } = await import('../src/modules/payments/worldline.service');
  const payments = mongoose.connection.db!.collection('worldline_payments');
  // Mongoose default plurals for CustomerWallet / WalletTransaction
  const walletTx = mongoose.connection.db!.collection('wallettransactions');
  const wallets = mongoose.connection.db!.collection('customerwallets');

  const paymentId = new mongoose.Types.ObjectId();
  const orderId = new mongoose.Types.ObjectId();
  const txnId = `${MARKER}-txn-${paymentId.toHexString().slice(-8)}`;
  const amountInr = 11;

  await payments.insertOne({
    _id: paymentId,
    userId: new mongoose.Types.ObjectId(userId),
    orderId,
    idempotencyKey: `${MARKER}-wl-${txnId}`,
    merchantId: 'P0_STAGING',
    schemeCode: 'FIRST',
    platform: 'web',
    deviceId: 'WEBSH1',
    txnId,
    attemptNo: 1,
    amountInr,
    currency: 'INR',
    standaloneCheckout: true,
    externalOrderRef: `${MARKER}-wallet`,
    purpose: 'wallet_topup',
    walletCredited: false,
    walletCreditedAt: null,
    status: 'success',
    statusCode: '0300',
    statusMessage: 'P0 staging sandbox success',
    verificationSource: 'gateway_return',
    verificationError: 'none',
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  const beforeWallet = await wallets.findOne({ customerId: new mongoose.Types.ObjectId(userId) });
  const beforeBal = Number(beforeWallet?.balance || 0);

  const paymentDoc = await payments.findOne({ _id: paymentId });
  const settled = await Promise.all(
    Array.from({ length: 10 }, () => maybeCreditWalletForSuccessfulPayment(paymentDoc as never)),
  );

  const afterPayment = await payments.findOne({ _id: paymentId });
  const credits = await walletTx
    .find({ customerId: new mongoose.Types.ObjectId(userId), source: 'payment_topup', referenceId: txnId })
    .toArray();
  const afterWallet = await wallets.findOne({ customerId: new mongoose.Types.ObjectId(userId) });
  const afterBal = Number(afterWallet?.balance || 0);
  const creditedOnce = credits.length === 1;
  const deltaOk = Math.abs(afterBal - beforeBal - amountInr) < 0.011;
  const already = settled.filter((s) => s && typeof s === 'object' && 'alreadyCredited' in s && (s as { alreadyCredited?: boolean }).alreadyCredited).length;
  const pass = !!afterPayment?.walletCredited && creditedOnce && deltaOk && already >= 1;

  // cleanup test artifacts (keep wallet balance honest by reversing the single credit)
  if (credits[0]) {
    await walletTx.deleteOne({ _id: credits[0]._id });
    if (afterWallet) {
      await wallets.updateOne({ _id: afterWallet._id }, { $set: { balance: beforeBal } });
    }
  }
  await payments.deleteOne({ _id: paymentId });

  return {
    name: 'duplicate_wallet_webhook',
    parallelAttempts: 10,
    walletCredited: !!afterPayment?.walletCredited,
    creditTransactions: credits.length,
    alreadyCreditedReplies: already,
    balanceDelta: afterBal - beforeBal,
    collections: { wallets: 'customerwallets', txs: 'wallettransactions' },
    pass,
  };
}

async function runPaymentOrderRecovery(userId: string): Promise<Report> {
  const { releaseOrderFulfillment } = await import('../src/modules/orders/orders.service');
  const orders = mongoose.connection.db!.collection('customer_orders');
  const orderId = new mongoose.Types.ObjectId();
  const orderNumber = `P0-${MARKER.slice(-8)}`;

  await orders.insertOne({
    _id: orderId,
    userId: new mongoose.Types.ObjectId(userId),
    orderNumber,
    items: [
      {
        productId: PRODUCT_ID,
        productName: 'P0 Recovery Item',
        variantId: '',
        quantity: 1,
        price: 1,
        originalPrice: 1,
        gstRate: 0,
        taxAmount: 0,
        image: '',
      },
    ],
    status: 'pending',
    timeline: [{ status: 'pending', timestamp: new Date(), note: `${MARKER} recovery`, actor: 'system' }],
    storeId: new mongoose.Types.ObjectId(ADYAR_STORE_ID),
    offerHubKey: 'DS-Adyar-01',
    paymentMethodId: 'sandbox',
    paymentMethod: { methodType: 'digital', last4: '', instrument: 'sandbox', displayLabel: 'Sandbox' },
    paymentStatus: 'paid',
    itemTotal: 1,
    totalTax: 0,
    handlingCharge: 0,
    deliveryFee: 0,
    deliveryTip: 0,
    discount: 0,
    walletDeduction: 0,
    onlineAmountDue: 0,
    totalBill: 1,
    fulfillmentReleased: false,
    _p0HttpMarker: MARKER,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  // Simulate payment already settled but first fulfillment attempt racing.
  const outcomes = await Promise.all(Array.from({ length: 8 }, () => releaseOrderFulfillment(String(orderId))));
  const ok = outcomes.filter((o) => o && o.ok).length;
  const skipped = outcomes.filter((o) => o && o.skipped).length;
  const fresh = await orders.findOne({ _id: orderId });
  const pass = ok === 1 && skipped === 7 && fresh?.fulfillmentReleased === true;

  await orders.deleteOne({ _id: orderId, _p0HttpMarker: MARKER });
  // best-effort HHD cleanup if created
  await mongoose.connection.db!.collection('hhdorders').deleteMany({ orderId: orderNumber }).catch(() => undefined);
  await mongoose.connection.db!.collection('hhditems').deleteMany({ orderId: orderNumber }).catch(() => undefined);

  return {
    name: 'payment_success_fulfillment_recovery',
    releaseOk: ok,
    releaseSkipped: skipped,
    fulfillmentReleased: fresh?.fulfillmentReleased === true,
    outcomes: outcomes.map((o) => ({ ok: !!o?.ok, skipped: !!o?.skipped, reason: o?.reason || null, error: o?.error || null })),
    pass,
  };
}

async function cleanupAddresses(userIds: string[]) {
  await mongoose.connection.db!.collection('customer_addresses').deleteMany({
    userId: { $in: userIds.map((id) => new mongoose.Types.ObjectId(id)) },
    label: { $regex: `^${MARKER}` },
  });
}

async function main() {
  loadEnv(path.resolve(__dirname, '../.env.staging.runtime'));
  assertStagingSafety();

  const health = await fetch(`${API_BASE}/health`);
  if (!health.ok) throw new Error(`health failed ${health.status}`);
  const dbHealth = await (await fetch(`${API_BASE}/health/db`)).json();
  if (!(dbHealth as { data?: { database?: string } })?.data?.database) {
    throw new Error('db health missing');
  }

  const poolPath = path.resolve(ROOT, 'load-testing/fixtures/phase10/account-pool.json');
  const pool = JSON.parse(fs.readFileSync(poolPath, 'utf8')) as { customers: Customer[]; database?: string };
  if (pool.database && pool.database !== 'selorg_test_02') throw new Error('account pool not staging');
  const customers = (pool.customers || []).filter((c) => c.accessToken && c.userId).slice(0, 12);
  if (customers.length < 8) throw new Error('need >=8 staging JWTs');

  await mongoose.connect(process.env.MONGO_URI || '', { maxPoolSize: 20, minPoolSize: 0 });
  if (mongoose.connection.name !== 'selorg_test_02') throw new Error('wrong db');

  // Clear staging rate-limit keys so integrity bursts are not false-limited.
  try {
    const Redis = (await import('ioredis')).default;
    const redis = new Redis({ host: '127.0.0.1', port: 6380, enableOfflineQueue: true, maxRetriesPerRequest: 1 });
    const keys = await redis.keys('rl:*');
    if (keys.length) await redis.del(...keys);
    await redis.quit();
  } catch {
    // non-fatal
  }

  const report: Report = {
    marker: MARKER,
    api: API_BASE,
    database: mongoose.connection.name,
    startedAt: new Date().toISOString(),
  };

  try {
    report.idempotency = await runIdempotencyHttp(customers, PRODUCT_ID);
    report.inventory = await runInventoryOrderFlow(customers, PRODUCT_ID);
    report.webhook = await runDuplicateWalletWebhook(customers[0].userId);
    report.paymentRecovery = await runPaymentOrderRecovery(customers[1].userId);
  } finally {
    await cleanupAddresses(customers.map((c) => c.userId));
  }

  const parts = [report.idempotency, report.inventory, report.webhook, report.paymentRecovery] as Report[];
  report.pass = parts.every((p) => p && p.pass === true);
  report.finishedAt = new Date().toISOString();

  fs.mkdirSync(path.dirname(REPORT_OUT), { recursive: true });
  fs.writeFileSync(REPORT_OUT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));

  await mongoose.disconnect();
  process.exit(report.pass ? 0 : 2);
}

main().catch(async (err) => {
  console.error(err);
  try {
    await mongoose.disconnect();
  } catch {
    /* ignore */
  }
  process.exit(1);
});
