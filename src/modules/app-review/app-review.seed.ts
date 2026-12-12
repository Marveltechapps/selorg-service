/**
 * Idempotent App Store / Play Store review accounts and four orders.
 * Login and process restarts call `ensureAppReviewDemo` and do not duplicate rows.
 * `resetAppReviewOrders` restores the same four orders for another review pass.
 */
import mongoose from 'mongoose';
import { CustomerUser } from '../auth/auth.model';
import { DarkStore, StagingRack } from '../store/dark-store.model';
import { Product } from '../products/products.model';
import { Order } from '../orders/order.model';
import { DEFAULT_HUB_KEY } from '../orders/fulfillment.service';
import {
  HHDBag,
  HHDItem,
  HHDOrder,
  HHDUser,
} from '../hhd/hhd.models';
import { BAG_STATUS, ITEM_STATUS, ORDER_PRIORITY, ORDER_STATUS, USER_ROLE, ZONE } from '../hhd/hhd.constants';
import {
  PickerShift,
  PickerShiftAssignment,
  PickerUser,
} from '../picker/picker.models';
import { claimPublicId, workforcePublicPrefix } from '../../utils/publicUserId';
import { logger } from '../../utils/logger';
import { hubDayStart } from '../picker/picker.format';
import {
  APP_REVIEW_HHD_PHONE,
  APP_REVIEW_ORDER_NUMBERS,
  APP_REVIEW_PHONES,
  phoneForWorkforceRole,
  type AppReviewOrderNumber,
} from './app-review.identity';
import { rememberAppReviewActors } from './app-review.runtime';

const CUSTOMER_EMAIL = 'app-review-demo@invalid.selorg.local';
const SHIFT_CODE = 'app-review-picker-shift';
const OFFER_MS = 365 * 24 * 60 * 60 * 1000;

export type AppReviewEnsureResult = {
  phones: { hhd: string; picker: string; rider: string };
  hubKey: string;
  pickerId: string;
  riderId: string;
  hhdUserId: string;
  customerId: string;
  orderNumbers: string[];
  createdOrders: string[];
};

type CatalogProduct = {
  _id: mongoose.Types.ObjectId;
  name?: string;
  sku?: string;
  upcEan?: string;
  price?: number;
  mrp?: number;
  imageUrl?: string;
  size?: string;
};

type SeedShape = {
  orderNumber: AppReviewOrderNumber;
  hhdStatus: string;
  customerStatus: 'confirmed' | 'getting-packed';
  preparationStage: string;
  bagId: string | null;
  rack: string | null;
  itemStatus: string;
  scannedQuantity: number;
  priority: string;
  customerName: string;
  line1: string;
  pincode: string;
};

const SHAPES: SeedShape[] = [
  {
    orderNumber: 'REV-DEMO-0001',
    hhdStatus: ORDER_STATUS.PENDING,
    customerStatus: 'confirmed',
    preparationStage: 'awaiting_picker',
    bagId: null,
    rack: null,
    itemStatus: ITEM_STATUS.PENDING,
    scannedQuantity: 0,
    priority: ORDER_PRIORITY.HIGH,
    customerName: 'Meera Krishnan',
    line1: '14 2nd Main Road, Gandhi Nagar, Adyar',
    pincode: '600020',
  },
  {
    orderNumber: 'REV-DEMO-0002',
    hhdStatus: ORDER_STATUS.PICKING,
    customerStatus: 'getting-packed',
    preparationStage: 'picking',
    bagId: 'BAG-25-M-REVDEMO2',
    rack: null,
    itemStatus: ITEM_STATUS.PENDING,
    scannedQuantity: 0,
    priority: ORDER_PRIORITY.MEDIUM,
    customerName: 'Arun Subramanian',
    line1: '88 Lattice Bridge Road, Adyar',
    pincode: '600020',
  },
  {
    orderNumber: 'REV-DEMO-0003',
    hhdStatus: ORDER_STATUS.RACK_ASSIGNED,
    customerStatus: 'getting-packed',
    preparationStage: 'ready_for_pickup',
    bagId: 'BAG-25-M-REVDEMO3',
    rack: 'Rack-A1-Slot3',
    itemStatus: ITEM_STATUS.SCANNED,
    scannedQuantity: 1,
    priority: ORDER_PRIORITY.HIGH,
    customerName: 'Divya Raman',
    line1: '6 Besant Avenue, Adyar',
    pincode: '600020',
  },
  {
    orderNumber: 'REV-DEMO-0004',
    hhdStatus: ORDER_STATUS.BAG_SCANNED,
    customerStatus: 'getting-packed',
    preparationStage: 'packed',
    bagId: 'BAG-25-L-REVDEMO4',
    rack: 'Rack-B2-Slot1',
    itemStatus: ITEM_STATUS.SCANNED,
    scannedQuantity: 2,
    priority: ORDER_PRIORITY.URGENT,
    customerName: 'Karthik Iyer',
    line1: '21 Kalakshetra Road, Thiruvanmiyur',
    pincode: '600041',
  },
];

let inflight: Promise<AppReviewEnsureResult> | null = null;

export async function ensureAppReviewWorkforceIndexes(): Promise<void> {
  const col = PickerUser.collection;
  // Partial indexes cannot express "field is missing". Live rows are marked false
  // so the unique phone index covers them and the review phone can exist twice.
  await col.updateMany(
    { isAppReviewDemo: { $exists: false } },
    { $set: { isAppReviewDemo: false } },
  );
  await col.createIndex(
    { phone: 1 },
    {
      unique: true,
      partialFilterExpression: { isAppReviewDemo: false },
      name: 'phone_unique_live',
      background: true,
    },
  );
  await col.createIndex(
    { phone: 1, workforceRole: 1 },
    {
      unique: true,
      partialFilterExpression: { isAppReviewDemo: true },
      name: 'phone_role_unique_app_review',
      background: true,
    },
  );
  const indexes = await col.indexes();
  const legacy = indexes.find((idx) => idx.name === 'phone_1');
  if (legacy?.unique && !legacy.partialFilterExpression) {
    await col.dropIndex('phone_1');
  }
}

async function resolveHubKey(): Promise<string> {
  const adyar = await DarkStore.findOne({ code: DEFAULT_HUB_KEY, isActive: { $ne: false } }).select('code').lean();
  if (adyar?.code) return String(adyar.code);
  const anyStore = await DarkStore.findOne({ isActive: { $ne: false }, code: { $nin: [null, ''] } })
    .select('code')
    .lean();
  if (anyStore?.code) return String(anyStore.code);
  return DEFAULT_HUB_KEY;
}

async function reviewRackBarcodes(hubKey: string): Promise<string[]> {
  const code = hubKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rows = await StagingRack.find({
    darkStoreCode: { $regex: `^${code}$`, $options: 'i' },
    status: 'active',
    barcode: { $nin: [null, ''] },
  })
    .select('barcode')
    .limit(2)
    .lean();
  return rows.map((row) => String(row.barcode || '').trim()).filter(Boolean);
}

async function loadProducts(): Promise<CatalogProduct[]> {
  const rows = (await Product.find({ name: { $nin: [null, ''] } })
    .select('_id name sku upcEan price mrp imageUrl size')
    .limit(8)
    .lean()) as CatalogProduct[];
  if (!rows.length) {
    throw new Error('App review seed needs at least one catalog product');
  }
  return rows;
}

function barcodeOf(product: CatalogProduct): string {
  const upc = String(product.upcEan || '').trim();
  if (upc) return upc;
  const sku = String(product.sku || '').trim();
  if (sku) return sku;
  return `REV-${String(product._id).slice(-8)}`;
}

async function upsertCustomer(): Promise<mongoose.Types.ObjectId> {
  const existing = await CustomerUser.findOne({ email: CUSTOMER_EMAIL }).select('_id').lean();
  if (existing?._id) return existing._id as mongoose.Types.ObjectId;
  const created = await CustomerUser.create({
    email: CUSTOMER_EMAIL,
    name: 'App Review Customer',
    status: 'blocked',
    phoneVerified: false,
    onboardingCompleted: false,
    notificationPreferences: {
      push: false,
      inApp: false,
      sms: false,
      whatsapp: false,
      email: false,
      dnd: true,
    },
    meta: { appReviewDemo: true },
  });
  return created._id as mongoose.Types.ObjectId;
}

async function parkedPhoneFor(userId: unknown): Promise<string> {
  const base = String(userId).replace(/\D/g, '').padEnd(8, '0').slice(-8);
  for (let n = 0; n < 20; n += 1) {
    const phone = `89${String(Number(base) + n).padStart(8, '0').slice(-8)}`;
    const taken = await PickerUser.exists({ phone });
    if (!taken) return phone;
  }
  throw new Error('Could not park the previous login for the HSD review phone');
}

/** Drop a review number from customer login. The user row, orders, and payments stay. */
async function releaseCustomerLogin(phone: string): Promise<void> {
  const holders = await CustomerUser.find({
    phoneNumber: { $in: [phone, `91${phone}`, `+91${phone}`] },
    email: { $ne: CUSTOMER_EMAIL },
  }).select('_id phoneNumber');
  for (const holder of holders) {
    await CustomerUser.updateOne(
      { _id: holder._id },
      {
        $unset: { phoneNumber: '' },
        $set: {
          phoneVerified: false,
          'meta.releasedReviewPhone': phone,
          'meta.releasedReviewPhoneAt': new Date().toISOString(),
        },
      },
    );
    logger.info('[app-review] removed a review phone from a customer login', {
      userId: String(holder._id),
    });
  }
}

/** Free the HSD number from workforce login without deleting the user or their history. */
async function releaseWorkforcePhone(phone: string): Promise<void> {
  const holders = await PickerUser.find({ phone, isAppReviewDemo: { $ne: true } });
  for (const holder of holders) {
    holder.phone = await parkedPhoneFor(holder._id);
    await holder.save({ validateModifiedOnly: true });
    logger.info('[app-review] moved a live workforce login off a review phone', {
      userId: String(holder._id),
      uniqueId: holder.uniqueId || null,
    });
  }
}

async function upsertWorkforce(
  role: 'picker' | 'rider',
  name: string,
  hubKey: string,
  extra: Record<string, unknown>,
): Promise<mongoose.Types.ObjectId> {
  const phone = phoneForWorkforceRole(role);
  await releaseWorkforcePhone(phone);
  await releaseCustomerLogin(phone);
  const existing = await PickerUser.findOne({ isAppReviewDemo: true, workforceRole: role });
  if (existing) {
    existing.phone = phone;
    existing.status = 'ACTIVE';
    existing.name = name;
    existing.currentLocationId = hubKey;
    existing.isAppReviewDemo = true;
    existing.workforceRole = role;
    const { isOnline: _online, onlineSince: _since, ...stableExtra } = extra;
    if (role === 'picker') {
      existing.isOnline = true;
      existing.onBreak = false;
      if (!existing.onlineSince) existing.onlineSince = new Date();
    }
    Object.assign(existing, stableExtra);
    await existing.save({ validateModifiedOnly: true });
    if (!existing.uniqueId) {
      await claimPublicId(PickerUser, existing._id, workforcePublicPrefix(role));
    }
    return existing._id as mongoose.Types.ObjectId;
  }

  const created = await PickerUser.create({
    phone,
    isAppReviewDemo: true,
    workforceRole: role,
    status: 'ACTIVE',
    name,
    loginMethod: 'mobile',
    currentLocationId: hubKey,
    deliveryMode: 'standard',
    onboarding: { currentStep: 8, completedSteps: [1, 2, 3, 4, 5, 6, 7, 8], submittedForReviewAt: new Date() },
    trainingCompleted: true,
    approvedAt: new Date(),
    ...extra,
  });
  await claimPublicId(PickerUser, created._id, workforcePublicPrefix(role));
  return created._id as mongoose.Types.ObjectId;
}

async function upsertHhd(hubKey: string, pickerId: mongoose.Types.ObjectId): Promise<mongoose.Types.ObjectId> {
  await releaseWorkforcePhone(APP_REVIEW_HHD_PHONE);
  await releaseCustomerLogin(APP_REVIEW_HHD_PHONE);
  let user = await HHDUser.findOne({ mobile: APP_REVIEW_HHD_PHONE });
  if (!user) {
    user = await HHDUser.create({
      mobile: APP_REVIEW_HHD_PHONE,
      name: 'App Review HSD',
      role: USER_ROLE.PICKER,
      isActive: true,
      isAppReviewDemo: true,
      warehouse: hubKey,
      darkstore: hubKey,
      hubKey,
    });
  } else {
    user.name = user.name || 'App Review HSD';
    user.isActive = true;
    user.warehouse = hubKey;
    user.darkstore = hubKey;
    user.hubKey = hubKey;
    (user as { isAppReviewDemo?: boolean }).isAppReviewDemo = true;
    await user.save();
  }
  await PickerUser.updateOne({ _id: pickerId }, { $set: { hhdUserId: user._id } });
  return user._id as mongoose.Types.ObjectId;
}

async function ensureShift(pickerId: mongoose.Types.ObjectId, hubKey: string): Promise<void> {
  const now = new Date();
  const endAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
  let shift = await PickerShift.findOne({ id: SHIFT_CODE });
  if (!shift) {
    shift = await PickerShift.create({
      id: SHIFT_CODE,
      name: 'App Review Shift',
      warehouseKey: hubKey,
      site: hubKey,
      startTime: '00:00',
      endTime: '23:59',
      time: '00:00 - 23:59',
      date: hubDayStart(now),
      capacity: 1,
      breakDuration: 30,
      status: 'ACTIVE',
      startAt: now,
      endAt,
      workforceRole: 'picker',
      hasIncentive: false,
    });
  } else {
    shift.warehouseKey = hubKey;
    shift.status = 'ACTIVE';
    shift.startAt = shift.startAt || now;
    shift.endAt = endAt;
    shift.date = hubDayStart(now);
    await shift.save();
  }

  const assignment = await PickerShiftAssignment.findOne({
    userId: pickerId,
    shiftId: shift._id,
    status: { $in: ['ASSIGNED', 'STARTED', 'COMPLETED'] },
  });
  if (!assignment) {
    await PickerShiftAssignment.create({
      userId: pickerId,
      shiftId: shift._id,
      date: hubDayStart(now),
      warehouseKey: hubKey,
      status: 'STARTED',
      startedAt: now,
    });
    return;
  }
  assignment.status = 'STARTED';
  assignment.warehouseKey = hubKey;
  assignment.date = hubDayStart(now);
  assignment.startedAt = assignment.startedAt || now;
  assignment.completedAt = undefined;
  await assignment.save();
}

function orderItems(products: CatalogProduct[], orderNumber: string) {
  const index = APP_REVIEW_ORDER_NUMBERS.indexOf(orderNumber as AppReviewOrderNumber);
  const first = products[index % products.length];
  const second = products[(index + 1) % products.length];
  const chosen = first._id.equals(second._id) ? [first] : [first, second];
  return chosen.map((product, line) => {
    const price = Math.max(1, Math.round(Number(product.price || product.mrp || 49)));
    const quantity = line === 0 ? 1 : 2;
    return {
      productId: product._id,
      productName: product.name || 'Review item',
      variantSize: product.size || '',
      quantity,
      price,
      originalPrice: Math.max(price, Math.round(Number(product.mrp || price))),
      image: product.imageUrl || '',
      itemStatus: 'pending' as const,
    };
  });
}

function money(items: Array<{ price: number; quantity: number }>) {
  const itemTotal = items.reduce((sum, item) => sum + item.price * item.quantity, 0);
  const deliveryFee = 25;
  return { itemTotal, deliveryFee, totalBill: itemTotal + deliveryFee };
}

async function insertReviewLines(
  shape: SeedShape,
  items: ReturnType<typeof orderItems>,
  hhdUserId: mongoose.Types.ObjectId,
  products: CatalogProduct[],
): Promise<void> {
  const now = new Date();
  await HHDItem.deleteMany({ orderId: shape.orderNumber });
  await HHDBag.deleteMany({ orderId: shape.orderNumber });
  const lines = items.map((item) => {
    const product = products.find((row) => String(row._id) === String(item.productId));
    const code = product ? barcodeOf(product) : String(item.productId);
    const scanned = shape.itemStatus === ITEM_STATUS.SCANNED;
    return {
      orderId: shape.orderNumber,
      itemCode: code,
      sku: product?.sku || '',
      barcode: code,
      imageUrl: item.image,
      name: item.productName,
      quantity: item.quantity,
      scannedQuantity: scanned ? item.quantity : 0,
      category: 'Grocery' as const,
      status: scanned ? ITEM_STATUS.SCANNED : ITEM_STATUS.PENDING,
      location: 'A1 · 01',
      packSize: item.variantSize,
      mrp: item.price,
    };
  });
  if (lines.length) await HHDItem.insertMany(lines);
  if (shape.bagId) {
    await HHDBag.deleteMany({ bagId: shape.bagId });
    await HHDBag.create({
      bagId: shape.bagId,
      orderId: shape.orderNumber,
      userId: hhdUserId,
      status: shape.hhdStatus === ORDER_STATUS.RACK_ASSIGNED ? BAG_STATUS.COMPLETED : BAG_STATUS.IN_USE,
      size: shape.bagId.includes('-L-') ? 'L' : 'M',
      sizeLabel: shape.bagId.includes('-L-') ? 'Large' : 'Medium',
      litres: 25,
      scannedAt: now,
    });
  }
}

async function writeOrderGraph(
  shape: SeedShape,
  ctx: {
    customerId: mongoose.Types.ObjectId;
    hhdUserId: mongoose.Types.ObjectId;
    hubKey: string;
    products: CatalogProduct[];
    replace: boolean;
  },
): Promise<'created' | 'kept'> {
  const items = orderItems(ctx.products, shape.orderNumber);
  const totals = money(items);
  const now = new Date();
  const offerExpiresAt = new Date(now.getTime() + OFFER_MS);
  const existing = await Order.collection.findOne(
    { orderNumber: shape.orderNumber },
    { projection: { _id: 1, status: 1, riderStage: 1 } },
  );
  const cancelled = existing?.status === 'cancelled' || existing?.riderStage === 'cancelled';
  const replace = ctx.replace || cancelled;
  if (existing && !replace) {
    const itemCount = await HHDItem.countDocuments({ orderId: shape.orderNumber });
    if (itemCount === 0) {
      await insertReviewLines(shape, items, ctx.hhdUserId, ctx.products);
    }
    await Order.collection.updateOne(
      { orderNumber: shape.orderNumber },
      { $set: { createdAt: now, offerExpiresAt } },
    );
    return 'kept';
  }

  const set = {
    userId: ctx.customerId,
    orderNumber: shape.orderNumber,
    items,
    status: shape.customerStatus,
    timeline: [
      {
        status: shape.customerStatus,
        timestamp: now,
        note: 'App review demo order',
        actor: 'app-review',
      },
    ],
    deliveryAddress: {
      line1: shape.line1,
      city: 'Chennai',
      state: 'Tamil Nadu',
      pincode: shape.pincode,
      latitude: 12.9985,
      longitude: 80.256,
    },
    customerName: shape.customerName,
    customerPhone: '9000000001',
    paymentMethod: {
      methodType: 'upi' as const,
      instrument: 'review',
      displayLabel: 'Prepaid · review',
      paymentMode: 'prepaid',
    },
    paymentStatus: 'paid' as const,
    itemTotal: totals.itemTotal,
    totalTax: 0,
    handlingCharge: 0,
    deliveryFee: totals.deliveryFee,
    deliveryTip: 0,
    discount: 0,
    walletDeduction: 0,
    onlineAmountDue: 0,
    totalBill: totals.totalBill,
    riderPayout: 0,
    riderEarningBreakdown: { base: 0, distance: 0, incentive: 0 },
    isPriority: shape.priority === ORDER_PRIORITY.URGENT,
    deliveryType: 'standard' as const,
    offerHubKey: ctx.hubKey,
    riderStage: 'offered' as const,
    pickerId: null,
    riderId: null,
    offerExpiresAt,
    preparationStage: shape.preparationStage,
    bagCode: shape.bagId,
    dispatchBay: shape.rack,
    isAppReviewDemo: true,
    createdAt: now,
    stockConsumedAt: now,
    bulkStockReserved: false,
    fulfillmentReleased: true,
    otpVerified: false,
    deliveryOtp: '0000',
    cancellationReason: null,
    cancellationSource: null,
    cancelledAt: null,
  };

  await Order.collection.updateOne(
    { orderNumber: shape.orderNumber },
    { $set: set },
    { upsert: true },
  );

  const ticketSet = {
    orderId: shape.orderNumber,
    userId: ctx.hhdUserId,
    hubKey: ctx.hubKey,
    zone: ZONE.A,
    priority: shape.priority,
    status: shape.hhdStatus,
    itemCount: items.reduce((sum, item) => sum + item.quantity, 0),
    lineCount: items.length,
    unitCount: items.reduce((sum, item) => sum + item.quantity, 0),
    targetTime: 10,
    bagId: shape.bagId,
    rackLocation: shape.rack,
    recommendedBagSize: 'M',
    targetRackCode: shape.rack,
    assignedAt: now,
    isAppReviewDemo: true,
  };
  await HHDOrder.findOneAndUpdate(
    { orderId: shape.orderNumber },
    { $set: ticketSet },
    { upsert: true, new: true },
  );

  if (!existing || replace) {
    await insertReviewLines(shape, items, ctx.hhdUserId, ctx.products);
  }
  return existing ? 'kept' : 'created';
}

async function doEnsure(replaceOrders: boolean): Promise<AppReviewEnsureResult> {
  await ensureAppReviewWorkforceIndexes();
  const hubKey = await resolveHubKey();
  const products = await loadProducts();
  const customerId = await upsertCustomer();
  const pickerId = await upsertWorkforce('picker', 'App Review Picker', hubKey, {
    isOnline: true,
    onBreak: false,
    onlineSince: new Date(),
  });
  const riderId = await upsertWorkforce('rider', 'App Review Rider', hubKey, {
    vehicleType: 'bike',
    deliveryMode: 'standard',
    isOnline: false,
    onBreak: false,
  });
  const hhdUserId = await upsertHhd(hubKey, pickerId);
  await ensureShift(pickerId, hubKey);
  rememberAppReviewActors({
    pickerId: String(pickerId),
    riderId: String(riderId),
    hhdUserId: String(hhdUserId),
  });

  const rackBarcodes = await reviewRackBarcodes(hubKey);
  const createdOrders: string[] = [];
  let rackCursor = 0;
  for (const baseShape of SHAPES) {
    const shape = baseShape.rack && rackBarcodes.length
      ? { ...baseShape, rack: rackBarcodes[rackCursor++ % rackBarcodes.length] }
      : baseShape;
    const outcome = await writeOrderGraph(shape, {
      customerId,
      hhdUserId,
      hubKey,
      products,
      replace: replaceOrders,
    });
    if (outcome === 'created') createdOrders.push(shape.orderNumber);
  }

  logger.info('[app-review] demo accounts ready', {
    hubKey,
    pickerId: String(pickerId),
    riderId: String(riderId),
    hhdUserId: String(hhdUserId),
    createdOrders,
  });

  return {
    phones: { ...APP_REVIEW_PHONES },
    hubKey,
    pickerId: String(pickerId),
    riderId: String(riderId),
    hhdUserId: String(hhdUserId),
    customerId: String(customerId),
    orderNumbers: [...APP_REVIEW_ORDER_NUMBERS],
    createdOrders,
  };
}

/** Create missing review accounts and orders. Does not rewind orders that already exist. */
export function ensureAppReviewDemo(): Promise<AppReviewEnsureResult> {
  if (!inflight) {
    inflight = doEnsure(false).finally(() => {
      inflight = null;
    });
  }
  return inflight;
}

/** Restore the same four orders to their review starting points. */
export async function resetAppReviewOrders(): Promise<AppReviewEnsureResult> {
  if (inflight) await inflight;
  return doEnsure(true);
}
