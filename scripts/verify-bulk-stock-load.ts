/**
 * Verifies bulk stock load against the configured MongoDB.
 * Creates throwaway products, writes real store_inventory rows, reads them back
 * through the customer sellable-stock path, then deletes only those rows.
 *
 * Run from selorg-service: npx tsx scripts/verify-bulk-stock-load.ts
 */
import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

type Check = { name: string; pass: boolean; detail: string };
const checks: Check[] = [];

function check(name: string, pass: boolean, detail: string) {
  checks.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name} — ${detail}`);
}

async function main() {
  const mongoose = await import('mongoose');
  const { connectDB } = await import('../src/database/mongoose');
  const { Product } = await import('../src/modules/products/products.model');
  const { DarkStore } = await import('../src/modules/store/dark-store.model');
  const { StoreInventory } = await import('../src/modules/products/store-inventory.model');
  const { Category } = await import('../src/modules/categories/categories.model');
  const { applyBulkStockLoad, previewBulkStockLoad } = await import('../src/modules/admin/bulk-stock-load.service');
  const { BulkStockJob, StoreStockAdjustment, BulkStockLock } = await import('../src/modules/admin/bulk-stock-load.model');
  const { attachLiveSellableStock, assertStoreSellable, clearSellableStockCache, getStoreSellableQtyMap } = await import('../src/modules/products/products.stock');
  const { randomUUID } = await import('crypto');

  await connectDB();
  const stamp = Date.now();
  const skuA = `ZZ-BULK-VERIFY-${stamp}-A`;
  const skuB = `ZZ-BULK-VERIFY-${stamp}-B`;
  const adminId = new mongoose.Types.ObjectId().toString();
  const actor = { adminId, storeCandidates: null as null };
  const createdIds: mongoose.Types.ObjectId[] = [];
  let primaryStore = '';

  const input = (over: Record<string, unknown>) => ({
    mode: 'set' as const,
    quantity: 100,
    allStores: false,
    storeIds: primaryStore ? [primaryStore] : [],
    allProducts: false,
    productIds: createdIds[0] ? [String(createdIds[0])] : [],
    allCategories: true,
    categoryIds: [] as string[],
    status: 'all' as const,
    q: '',
    saleableOnly: false,
    idempotencyKey: `verify-bulk-${randomUUID()}`,
    ...over,
  });

  try {
    const stores = await DarkStore.find({ isActive: true }).select('name code isActive').lean();
    const inactive = await DarkStore.findOne({ isActive: false }).select('_id').lean();
    if (!stores.length) throw new Error('No active dark store exists, so stock loading cannot be verified.');
    primaryStore = String(stores[0]._id);
    const category = await Category.findOne({ isActive: true }).select('_id name').lean();

    const productA = await Product.create({
      name: `Bulk verify ${stamp}`,
      sku: skuA,
      price: 25,
      mrp: 30,
      status: 'active',
      isActive: true,
      isSaleable: true,
      classification: 'Style',
      stock: 0,
      stockQuantity: 0,
      deletedAt: null,
      categoryId: category?._id,
    });
    const productB = await Product.create({
      name: `Bulk verify other ${stamp}`,
      sku: skuB,
      price: 15,
      status: 'active',
      isActive: true,
      isSaleable: true,
      classification: 'Style',
      stock: 0,
      stockQuantity: 0,
      deletedAt: null,
    });
    createdIds.push(productA._id as mongoose.Types.ObjectId, productB._id as mongoose.Types.ObjectId);

    async function onHand(storeId = primaryStore, productId = String(createdIds[0])) {
      const row = await StoreInventory.findOne({ storeId, productId }).lean();
      return row;
    }

    for (const qty of [100, 200, 500, 1000, 37]) {
      const job = await applyBulkStockLoad(input({ mode: 'set', quantity: qty }), actor, { wait: true });
      const row = await onHand();
      check(
        `set ${qty}`,
        job.status === 'completed' && row?.quantity === qty && (row.reservedQty || 0) === 0 && job.failed === 0,
        `status=${job.status} db=${row?.quantity} reserved=${row?.reservedQty || 0} failed=${job.failed}`,
      );
    }

    const beforeReplay = (await onHand())?.quantity;
    const replayKey = `verify-bulk-replay-${stamp}`;
    const firstAdd = await applyBulkStockLoad(input({ mode: 'add', quantity: 100, idempotencyKey: replayKey }), actor, { wait: true });
    const secondAdd = await applyBulkStockLoad(input({ mode: 'add', quantity: 100, idempotencyKey: replayKey }), actor, { wait: true });
    const afterReplay = await onHand();
    check(
      'duplicate submission does not add twice',
      firstAdd.jobId === secondAdd.jobId && afterReplay?.quantity === Number(beforeReplay) + 100,
      `before=${beforeReplay} after=${afterReplay?.quantity} jobs=${firstAdd.jobId === secondAdd.jobId}`,
    );

    await StoreInventory.updateOne({ storeId: primaryStore, productId: createdIds[0] }, { $set: { quantity: 50, reservedQty: 40 } });
    const blocked = await applyBulkStockLoad(input({ mode: 'set', quantity: 10 }), actor, { wait: true });
    const blockedRow = await onHand();
    check(
      'set below reserved stock is skipped',
      blocked.failed === 1 && blocked.succeeded === 0 && blockedRow?.quantity === 50 && blockedRow.reservedQty === 40,
      `failed=${blocked.failed} qty=${blockedRow?.quantity} reserved=${blockedRow?.reservedQty} reason=${blocked.failures?.[0]?.reason || ''}`,
    );

    const raised = await applyBulkStockLoad(input({ mode: 'set', quantity: 80 }), actor, { wait: true });
    const raisedRow = await onHand();
    check(
      'set keeps reserved stock',
      raised.status === 'completed' && raisedRow?.quantity === 80 && raisedRow.reservedQty === 40,
      `qty=${raisedRow?.quantity} reserved=${raisedRow?.reservedQty}`,
    );

    const added = await applyBulkStockLoad(input({ mode: 'add', quantity: 100 }), actor, { wait: true });
    const addedRow = await onHand();
    check(
      'add keeps reserved stock',
      added.status === 'completed' && addedRow?.quantity === 180 && addedRow.reservedQty === 40,
      `qty=${addedRow?.quantity} reserved=${addedRow?.reservedQty}`,
    );

    clearSellableStockCache();
    const [live] = await attachLiveSellableStock(
      [{ _id: createdIds[0], stockQuantity: 0, stock: 0, isActive: true, isSaleable: true, status: 'active' }],
      { storeId: primaryStore, inventoryOnly: true },
    );
    const orderCheck = assertStoreSellable({ isActive: true, isSaleable: true, status: 'active' }, 1, 0, 'set', live.availableStock);
    const soldOut = assertStoreSellable({ isActive: true, isSaleable: true, status: 'active' }, 1, 0, 'set', 0);
    check(
      'customer sellable stock matches the database',
      live.availableStock === 140 && live.stock === 140 && live.stockQuantity === 140 && orderCheck.inStock === true && Boolean(soldOut.error),
      `available=${live.availableStock} stock=${live.stock} order=${orderCheck.inStock} zeroBlocked=${Boolean(soldOut.error)}`,
    );

    const history = await StoreStockAdjustment.findOne({ productId: createdIds[0], storeId: primaryStore, mode: 'add', updatedQuantity: 180 }).lean();
    check(
      'adjustment history records admin, previous and updated quantity',
      Boolean(history) && history?.adminId === adminId && history?.previousQuantity === 80 && history?.reservedQty === 40,
      `admin=${history?.adminId || 'missing'} previous=${history?.previousQuantity} updated=${history?.updatedQuantity} reserved=${history?.reservedQty}`,
    );

    const dupCount = await StoreInventory.countDocuments({ storeId: primaryStore, productId: createdIds[0] });
    check('one inventory row per product and store', dupCount === 1, `rows=${dupCount}`);

    if (category?._id) {
      const matched = await previewBulkStockLoad(
        input({
          allProducts: true,
          productIds: [],
          allCategories: false,
          categoryIds: [String(category._id)],
          q: skuA,
          idempotencyKey: undefined,
        }) as never,
        actor,
      );
      let otherRejected = false;
      try {
        await previewBulkStockLoad(
          input({
            allProducts: true,
            productIds: [],
            allCategories: false,
            categoryIds: [new mongoose.Types.ObjectId().toString()],
            q: skuA,
            idempotencyKey: undefined,
          }) as never,
          actor,
        );
      } catch {
        otherRejected = true;
      }
      check(
        'category filter limits the load',
        matched.productCount === 1 && matched.storeCount === 1 && otherRejected,
        `matched=${matched.productCount} otherRejected=${otherRejected}`,
      );
    } else {
      check('category filter limits the load', false, 'No active category in the database');
    }

    await StoreInventory.updateOne({ storeId: primaryStore, productId: createdIds[0] }, { $set: { reservedQty: 0 } });
    const selected = await applyBulkStockLoad(
      input({ mode: 'set', quantity: 15, productIds: [String(createdIds[0])] }),
      actor,
      { wait: true },
    );
    const otherRow = await onHand(primaryStore, String(createdIds[1]));
    const selectedRow = await onHand();
    check(
      'selected product does not change another product',
      selected.status === 'completed' && selectedRow?.quantity === 15 && !otherRow,
      `selected=${selectedRow?.quantity} other=${otherRow?.quantity ?? 'none'}`,
    );

    const baseline = 15;
    const parallelKeyA = `verify-bulk-parallel-a-${stamp}`;
    const parallelKeyB = `verify-bulk-parallel-b-${stamp}`;
    const parallel = await Promise.allSettled([
      applyBulkStockLoad(input({ mode: 'add', quantity: 100, idempotencyKey: parallelKeyA }), actor, { wait: true }),
      applyBulkStockLoad(input({ mode: 'add', quantity: 100, idempotencyKey: parallelKeyB }), actor, { wait: true }),
    ]);
    const rejected = parallel.filter((item) => item.status === 'rejected');
    const conflict = rejected.some((item) => (item.reason as { code?: string })?.code === 'BULK_STOCK_IN_PROGRESS');
    const afterParallel = await onHand();
    check(
      'concurrent loads do not double-apply',
      parallel.filter((item) => item.status === 'fulfilled').length === 1 && conflict && afterParallel?.quantity === baseline + 100,
      `fulfilled=${parallel.filter((item) => item.status === 'fulfilled').length} conflict=${conflict} qty=${afterParallel?.quantity}`,
    );

    clearSellableStockCache();
    await getStoreSellableQtyMap([createdIds[0]], primaryStore);
    await StoreInventory.updateOne({ storeId: primaryStore, productId: createdIds[0] }, { $set: { quantity: 9, reservedQty: 0 } });
    const stale = (await getStoreSellableQtyMap([createdIds[0]], primaryStore)).get(String(createdIds[0]));
    clearSellableStockCache();
    const fresh = (await getStoreSellableQtyMap([createdIds[0]], primaryStore)).get(String(createdIds[0]));
    check('cache clear returns the latest sellable quantity', stale === baseline + 100 && fresh === 9, `stale=${stale} fresh=${fresh}`);

    const network = await applyBulkStockLoad(
      input({
        mode: 'set',
        quantity: 25,
        allStores: true,
        storeIds: [],
        allProducts: false,
        productIds: [String(createdIds[0])],
        q: skuA,
      }),
      actor,
      { wait: true },
    );
    const networkRows = await StoreInventory.find({ productId: createdIds[0] }).select('storeId quantity reservedQty').lean();
    const activeIds = new Set(stores.map((store) => String(store._id)));
    const covered = networkRows.filter((row) => activeIds.has(String(row.storeId)) && row.quantity === 25);
    const inactiveHit = inactive ? networkRows.some((row) => String(row.storeId) === String(inactive._id)) : false;
    const distinctStores = new Set(networkRows.map((row) => String(row.storeId))).size;
    check(
      'all active dark stores get their own row',
      network.status === 'completed' && covered.length === stores.length && distinctStores === networkRows.length && !inactiveHit,
      `stores=${stores.length} covered=${covered.length} rows=${networkRows.length} distinct=${distinctStores} inactiveHit=${inactiveHit}`,
    );

    const [networkLive] = await attachLiveSellableStock(
      [{ _id: createdIds[0], stockQuantity: 0, stock: 0, isActive: true, isSaleable: true, status: 'active' }],
      { storeId: primaryStore, inventoryOnly: true },
    );
    check(
      'customer read after all-store load',
      networkLive.availableStock === 25 && networkLive.stockQuantity === 25,
      `available=${networkLive.availableStock}`,
    );
  } finally {
    if (createdIds.length) {
      await StoreInventory.deleteMany({ productId: { $in: createdIds } });
      await StoreStockAdjustment.deleteMany({ productId: { $in: createdIds } });
      await BulkStockJob.deleteMany({ idempotencyKey: /^verify-bulk-/ });
      await Product.deleteMany({ _id: { $in: createdIds } });
    }
    await BulkStockLock.updateOne({ _id: 'global', owner: '' }, { $set: { expiresAt: new Date(0) } });
    await mongoose.disconnect();
  }

  const failed = checks.filter((item) => !item.pass);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
