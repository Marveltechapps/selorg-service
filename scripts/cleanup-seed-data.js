// Seed / duplicate data cleanup.
// Usage (from selorg-service): node scripts/cleanup-seed-data.js [serviceRoot] [--apply]
// Without --apply it only prints what it would do.
// With --apply it writes an AES-256-GCM backup outside the repository, verifies the
// decrypted document count, then performs the changes.
// Required to connect: MONGODB_URI.
// Required for --apply: SELORG_BACKUP_DIR (outside this repo) and SELORG_BACKUP_KEY.
const path = require('path');
const args = process.argv.slice(2).filter((arg) => arg !== '--apply');
if (args.some((arg) => /\.json$/i.test(arg) || /data-cleanup/i.test(arg) || /(^|[\\/])backups([\\/]|$)/i.test(arg))) {
  console.error('Plaintext backup paths are not accepted. Set SELORG_BACKUP_DIR to a directory outside the repository.');
  process.exit(1);
}
const svc = path.resolve(args[0] || '.');
const APPLY = process.argv.includes('--apply');
require(path.join(svc, 'node_modules/dotenv')).config({ path: path.join(svc, '.env') });
const { MongoClient, BSON } = require(path.join(svc, 'node_modules/mongodb'));
const EJSON = BSON.EJSON;

const both = (ids) => ids.flatMap((id) => [id, String(id)]);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

(async () => {
  const { requireMongoUri } = await import('./lib/mongo-uri.mjs');
  let uri;
  try {
    uri = requireMongoUri();
  } catch (err) {
    console.error(err instanceof Error ? err.message : 'MONGODB_URI is required. Refusing to connect.');
    process.exit(1);
  }
  const client = new MongoClient(uri);
  try {
    await client.connect();
  } catch {
    console.error('Database connection failed. Check MONGODB_URI and that the database is reachable.');
    try { await client.close(); } catch { /* ignore close errors */ }
    process.exit(1);
  }
  const db = client.db();
  const col = (n) => db.collection(n);
  const ids = async (n, q) => (await col(n).find(q).project({ _id: 1 }).toArray()).map((d) => d._id);
  const del = {}; // collection -> Set(idString)
  const addDel = (n, list, why) => { (del[n] ??= { ids: new Map(), why: new Set() }); list.forEach((i) => del[n].ids.set(String(i), i)); del[n].why.add(why); };
  const updates = []; // { col, _id, update, why }

  // ---------- 1. seed / test records ----------
  addDel('rider_applications', await ids('rider_applications', { $or: [{ email: /@example\.com$/i }, { fullName: { $in: ['Duplicate Entry', 'Anonymous Applicant'] } }, { name: { $in: ['Duplicate Entry', 'Anonymous Applicant'] } }] }), 'sample rider applications');
  const autoPickers = await ids('picker_users', { name: 'Automation Picker' });
  addDel('picker_users', autoPickers, 'automation picker accounts');
  const pk = both(autoPickers);
  for (const [n, f] of [['operational_alerts', 'pickerId'], ['picker_action_logs', null], ['picker_bank_accounts', null], ['picker_wallets', null]]) {
    const q = f ? { [f]: { $in: pk } } : { $or: ['userId', 'pickerId', 'pickerUserId', 'riderId'].map((k) => ({ [k]: { $in: pk } })) };
    addDel(n, await ids(n, q), 'belongs to automation picker');
  }
  const hhdSeed = await ids('hhd_users', { $or: [{ name: 'HSD Automation Operator' }, { email: /@selorg\.test$/i }] });
  addDel('hhd_users', hhdSeed, 'HSD automation / seed logins');
  addDel('hhd_refresh_tokens', await ids('hhd_refresh_tokens', { $or: ['userId', 'hhdUserId', 'user'].map((k) => ({ [k]: { $in: both(hhdSeed) } })) }), 'token of removed HSD login');
  const testProducts = await ids('customer_products', { sku: { $in: ['S999TEST', 'QATEST1006'] } });
  addDel('customer_products', testProducts, 'QA test products');
  addDel('store_inventory', await ids('store_inventory', { productId: { $in: both(testProducts) } }), 'stock of QA test product');
  addDel('warehouse_inventory', await ids('warehouse_inventory', { productId: { $in: both(testProducts) } }), 'stock of QA test product');
  addDel('useremailverifications', await ids('useremailverifications', { email: /@selorg\.(test|local)$/i }), 'test email verifications');
  const qaTickets = await ids('adminsupporttickets', { subject: /^QA test ticket/i, customerEmail: /@selorg\.internal$/i });
  addDel('adminsupporttickets', qaTickets, 'QA test ticket');
  addDel('adminsupportticketnotes', await ids('adminsupportticketnotes', { ticketId: { $in: both(qaTickets) } }), 'notes of QA test ticket');

  // ---------- 2. duplicates ----------
  const groups = await col('customer_products').aggregate([
    { $group: { _id: { $toLower: '$name' }, n: { $sum: 1 }, rows: { $push: { _id: '$_id', isActive: '$isActive', createdAt: '$createdAt', sku: '$sku' } } } },
    { $match: { n: { $gt: 1 } } },
  ]).toArray();
  const keepers = [];
  const dupProducts = [];
  for (const g of groups) {
    const rows = g.rows.sort((a, b) => (Number(!!b.isActive) - Number(!!a.isActive)) || (new Date(a.createdAt) - new Date(b.createdAt)));
    keepers.push(`${g._id}: keep ${rows[0].sku}, drop ${rows.slice(1).map((r) => r.sku).join(',')}`);
    dupProducts.push(...rows.slice(1).map((r) => r._id));
  }
  addDel('customer_products', dupProducts, 'duplicate catalogue SKU');
  const shiftGroups = await col('picker_shifts').aggregate([
    { $group: { _id: { n: '$name', d: '$date', w: '$warehouseKey', st: '$startTime', e: '$endTime' }, n: { $sum: 1 }, rows: { $push: { _id: '$_id', createdAt: '$createdAt' } } } },
    { $match: { n: { $gt: 1 } } },
  ]).toArray();
  addDel('picker_shifts', shiftGroups.flatMap((g) => g.rows.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt)).slice(1).map((r) => r._id)), 'duplicate shift row');

  // ---------- 3. demo dashboard logins ----------
  const demoUsers = await ids('users', { email: /@selorg\.(com|test)$/i });
  addDel('users', demoUsers, 'demo / RBAC test dashboard logins');
  const demoDir = await ids('adminusers', { email: /@selorg\.test$/i });
  addDel('adminusers', demoDir, 'RBAC test directory entries');
  const demoAll = both([...demoUsers, ...demoDir]);
  for (const d of await col('container_stalls').find({ managerUserId: { $in: demoAll } }).toArray()) updates.push({ col: 'container_stalls', _id: d._id, update: { $unset: { managerUserId: '' } }, why: `stall ${d.code}: manager was an RBAC test login` });
  for (const d of await col('warehouse_staff_mappings').find({ userId: { $in: demoAll } }).toArray()) updates.push({ col: 'warehouse_staff_mappings', _id: d._id, update: { $unset: { userId: '' } }, why: `staff ${d.name}: login link was an RBAC test login` });

  // ---------- 4. seed store AUTO-CHN-CENTRAL-01 ----------
  const ds = await col('dark_stores').findOne({ code: 'AUTO-CHN-CENTRAL-01' });
  const orderNumbers = [];
  if (ds) {
    const sid = [ds._id, String(ds._id), 'AUTO-CHN-CENTRAL-01', 'auto-chn-central-01'];
    addDel('dark_stores', [ds._id], 'seed store');
    const orders = await col('customer_orders').find({ storeId: { $in: sid } }).project({ _id: 1, orderNumber: 1 }).toArray();
    orders.forEach((o) => orderNumbers.push(o.orderNumber));
    addDel('customer_orders', orders.map((o) => o._id), 'order at seed store');
    const oidList = both(orders.map((o) => o._id));
    const onRe = new RegExp(`^(${orderNumbers.map(esc).join('|')})$`, 'i');
    addDel('staging_racks', await ids('staging_racks', { darkStoreId: { $in: sid } }), 'rack at seed store');
    addDel('store_inventory', await ids('store_inventory', { storeId: { $in: sid } }), 'stock at seed store');
    addDel('picker_work_locations', await ids('picker_work_locations', { $or: [{ darkStoreId: { $in: sid } }, { code: { $in: sid } }, { name: ds.name }] }), 'work location of seed store');
    addDel('picker_shifts', await ids('picker_shifts', { $or: [{ storeId: { $in: sid } }, { darkStoreId: { $in: sid } }, { locationId: { $in: sid } }, { warehouseKey: { $in: sid } }] }), 'shift at seed store');
    addDel('darkstore_staff', await ids('darkstore_staff', { darkStoreId: { $in: sid } }), 'staff entry of seed store');
    addDel('hhd_orders', await ids('hhd_orders', { $or: [{ storeId: { $in: sid } }, { orderId: onRe }, { orderNumber: onRe }] }), 'HSD order of seed store');
    addDel('hhd_assignment_logs', await ids('hhd_assignment_logs', { $or: [{ storeId: { $in: sid } }, { orderId: onRe }] }), 'HSD log of seed store order');
    addDel('hhd_items', await ids('hhd_items', { orderId: onRe }), 'HSD item of seed store order');
    addDel('customer_order_idempotency', await ids('customer_order_idempotency', { $or: [{ orderId: { $in: oidList } }, { storeId: { $in: sid } }] }), 'idempotency key of removed order');
    for (const n of ['customer_notifications', 'admin_notification_history']) {
      const docs = await col(n).find({}).project({ _id: 1, data: 1, metadata: 1, orderId: 1, body: 1, message: 1, title: 1 }).toArray();
      const re = new RegExp([...orderNumbers, ...orders.map((o) => String(o._id))].map(esc).join('|'), 'i');
      addDel(n, docs.filter((d) => re.test(JSON.stringify({ ...d, _id: undefined }))).map((d) => d._id), 'notification about removed order');
    }
    for (const d of await col('picker_users').find({ currentLocationId: { $in: sid } }).toArray()) updates.push({ col: 'picker_users', _id: d._id, update: { $unset: { currentLocationId: '' } }, why: `${d.name || d._id}: location was the seed store` });
  }

  // ops route state: drop rows that mention anything removed
  const gone = new Set();
  for (const [n, e] of Object.entries(del)) if (['customer_orders', 'picker_users'].includes(n)) e.ids.forEach((_, k) => gone.add(k.toLowerCase()));
  orderNumbers.forEach((o) => gone.add(o.toLowerCase()));
  if (gone.size) {
    const re = new RegExp([...gone].map(esc).join('|'), 'i');
    for (const d of await col('admin_ops_routes').find().toArray()) {
      let changed = 0;
      const rows = Object.fromEntries(Object.entries(d.rows || {}).map(([tab, list]) => {
        const kept = (list || []).filter((r) => !re.test(JSON.stringify(r)));
        changed += (list || []).length - kept.length;
        return [tab, kept];
      }));
      if (changed) updates.push({ col: 'admin_ops_routes', _id: d._id, update: { $set: { rows } }, why: `${d.route}: ${changed} rows about removed records` });
    }
  }

  // ---------- safety: a duplicate product must not be referenced anywhere ----------
  const dupRe = new RegExp(dupProducts.map(String).join('|'), 'i');
  for (const { name } of await db.listCollections().toArray()) {
    if (name === 'customer_products' || name === 'auditlogs' || !dupProducts.length) continue;
    const hit = await col(name).find().toArray().then((all) => all.find((d) => dupRe.test(JSON.stringify(d))));
    if (hit) throw new Error(`duplicate product referenced in ${name} (${hit._id}); aborting`);
  }

  // ---------- report ----------
  let total = 0;
  console.log('DELETE');
  for (const [n, e] of Object.entries(del)) { if (!e.ids.size) continue; total += e.ids.size; console.log(`  ${n.padEnd(30)} ${String(e.ids.size).padStart(5)}  ${[...e.why].join('; ')}`); }
  console.log(`  total ${total}`);
  console.log('UPDATE');
  updates.forEach((u) => console.log(`  ${u.col.padEnd(30)} ${u._id}  ${u.why}`));
  console.log('KEPT ON PURPOSE: auditlogs, wallettransactions, coupon_redemptions, wd_transfer_requests/logs, platform_configs (history and money ledgers)');
  console.log('DUP KEEPERS'); keepers.forEach((k) => console.log('  ' + k));

  if (!APPLY) { console.log('\nDry run. Re-run with --apply.'); await client.close(); return; }

  // ---------- encrypted off-repo backup, verified, then apply ----------
  const { writeVerifiedEncryptedBackup } = await import('./lib/backup-crypto.mjs');
  const backup = { createdAt: new Date().toISOString(), database: db.databaseName, deleted: {}, modified: {} };
  for (const [n, e] of Object.entries(del)) if (e.ids.size) backup.deleted[n] = await col(n).find({ _id: { $in: [...e.ids.values()] } }).toArray();
  for (const u of updates) (backup.modified[u.col] ??= []).push(await col(u.col).findOne({ _id: u._id }));
  const plaintext = EJSON.stringify(backup, { relaxed: false });
  let backedUp = 0;
  writeVerifiedEncryptedBackup({
    repoRoot: svc,
    directory: process.env.SELORG_BACKUP_DIR,
    passphrase: process.env.SELORG_BACKUP_KEY,
    plaintext,
    verify(restored) {
      const parsed = EJSON.parse(restored);
      backedUp = Object.values(parsed.deleted || {}).reduce((sum, list) => sum + list.length, 0);
      if (backedUp !== total) throw new Error(`backup has ${backedUp} docs, expected ${total}; aborting before any write`);
    },
  });
  console.log(`\nEncrypted backup written outside the repository (${backedUp} deleted docs, ${updates.length} modified docs)`);
  for (const u of updates) await col(u.col).updateOne({ _id: u._id }, u.update);
  for (const [n, e] of Object.entries(del)) if (e.ids.size) {
    const r = await col(n).deleteMany({ _id: { $in: [...e.ids.values()] } });
    console.log(`  deleted ${String(r.deletedCount).padStart(5)} from ${n}`);
  }
  await client.close();
})().catch((e) => {
  const message = e instanceof Error ? e.message : 'cleanup failed';
  console.error(String(message).replace(/mongodb(\+srv)?:\/\/\S+/gi, '[redacted-uri]'));
  process.exit(1);
});
