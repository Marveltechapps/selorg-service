# Backend Service — Pending Fixes for Team

**Date:** 2026-09-18  
**For:** Dev team sprint starting 2026-09-19

---

## How to read this file

- **P0** — Blocks apps. Fix first.
- **P1** — Major features broken.
- **P2** — Features degraded.
- All fixes are backend (`selorg-service`) unless noted.

---

## P0 — Security (Fix Before Any Deployment)

### 1. Picker JWT accepted by admin middleware ⚠️ CRITICAL
**File:** `src/modules/picker/picker.auth.service.ts` + `src/middleware/auth.middleware.ts`  
**Problem:** Both picker and admin tokens use `process.env.JWT_SECRET`. Any picker can reach all admin routes (dispatch, fleet, HR, approve pickers, process withdrawals).  
**Fix:** Add `aud: 'picker'` claim when signing picker tokens:
```ts
jwt.sign({ userId, sid, aud: 'picker' }, process.env.JWT_SECRET, { expiresIn: '7d' })
```
In `authenticateAdmin`, reject tokens where `decoded.aud === 'picker'`.

---

### 2. Rider shift routes have no authentication ⚠️ CRITICAL
**File:** `src/modules/rider/rider.routes.ts` lines 70–75  
**Problem:** These 6 routes have no middleware — anyone can enumerate and mutate any rider's shifts.  
**Fix:** Add `authenticatePicker` (or a new `authenticateRider`) to each:
```ts
router.get('/shifts/available/list', authenticatePicker, ctrl.listAvailableShiftsForRider);
router.get('/shifts/my', authenticatePicker, ctrl.getMyShiftsForRider);
router.post('/shifts/select', authenticatePicker, ctrl.selectShiftForRider);
// ... etc
```
Derive `riderId` from `req.pickerId` (from the token), not from the body or query.

---

### 3. Delivery OTP always passes ⚠️ CRITICAL
**File:** `src/modules/picker/picker.controller.ts` → `completeSharedOrder`  
**Problem:** Returns `{ orderId, completed: true }` unconditionally. Any OTP passes.  
**Fix:** Port the real logic from `order.controller.verifyOtp`:
```ts
const order = await Order.findById(orderId);
if (!order) return res.status(404).json(...);
if (order.riderId !== req.pickerId) return res.status(403).json(...);
if (order.otpAttempts >= 5) return res.status(429).json({ code: 'OTP_LOCKED' });
if (order.deliveryOtp !== req.body.otp) {
  await Order.updateOne({ _id: orderId }, { $inc: { otpAttempts: 1 } });
  return res.status(400).json({ code: 'WRONG_OTP' });
}
await Order.updateOne({ _id: orderId }, {
  status: 'delivered', deliveredAt: new Date(),
  paymentStatus: order.paymentStatus === 'cod_pending' ? 'paid' : order.paymentStatus
});
```

---

### 4. No ownership check on shared-order endpoints (IDOR) ⚠️ CRITICAL
**File:** `src/modules/picker/picker.controller.ts` → `getSharedOrder`, `updateSharedOrderStatus`, `completeSharedOrder`  
**Fix:** Add to each handler before any action:
```ts
const order = await Order.findById(req.params.orderId);
if (!order) return res.status(404).json(...);
if (String(order.riderId) !== String(req.pickerId)) return res.status(403).json({ code: 'NOT_ASSIGNED' });
```

---

### 5. Profile leaks sessionToken and locationOtp ⚠️ CRITICAL
**File:** `src/modules/picker/picker.controller.ts` → `getProfile`  
**Fix:** Add an explicit projection:
```ts
const user = await PickerUser.findById(userId)
  .select('name phone email status memberSince currentLocationId employment.role')
  .lean();
```
Never return `sessionToken`, `locationOtp`, `locationOtpForLocationId`.

---

### 6. Manager OTP verification always passes ⚠️ CRITICAL
**File:** `src/modules/picker/picker.controller.ts` → `requestManagerOtp` + `verifyManagerOtp`  
**Fix `requestManagerOtp`:** Generate a 4-digit OTP, store on `PickerUser.locationOtp` with a 10-minute expiry. Send via `sms.service.sendOtpSms()`.  
**Fix `verifyManagerOtp`:**
```ts
const user = await PickerUser.findById(req.pickerId);
if (!user.locationOtp || user.locationOtpExpiry < new Date()) return 400 'OTP_EXPIRED';
if (user.locationOtp !== req.body.otp) return 400 'WRONG_OTP';
await PickerUser.updateOne({ _id: req.pickerId }, { $unset: { locationOtp: 1, locationOtpExpiry: 1 } });
```

---

### 7. OTP returned in response + hardcoded test phone bypass ⚠️ HIGH
**File:** `src/modules/picker/picker.auth.service.ts`  
**Fix:**
- Set `OTP_DEV_MODE=false` and `NODE_ENV=production` in all deployed `.env` files
- Remove `TEST_PHONES = { '9698790921': '8790' }` or gate it behind a strict check: `if (process.env.NODE_ENV !== 'production' && process.env.TEST_PHONES_ENABLED === 'true')`
- Fail startup when `JWT_SECRET` is unset: `if (!process.env.JWT_SECRET) throw new Error('JWT_SECRET is required')`

---

### 8. PENDING pickers can punch-in, withdraw, and select shifts ⚠️ HIGH
**File:** `src/modules/picker/picker.auth.middleware.ts` → `authenticatePicker`  
**Problem:** Only rejects `SUSPENDED` status. `PENDING` and `REJECTED` pickers pass.  
**Fix:**
```ts
if (user.status !== 'ACTIVE' && user.status !== 'SUSPENDED') {
  return res.status(403).json({ code: 'ACCOUNT_NOT_ACTIVE', status: user.status });
}
```
Use `authenticatePickerAllowSuspended` for routes like `/onboarding/state` that non-active users need.

---

## P0 — App Blockers

### 9. `GET /onboarding/state` always returns `'pending'`
**File:** `src/modules/picker/picker.controller.ts` → `getOnboardingState`  
**Fix:** Read real status from DB:
```ts
const user = await PickerUser.findById(req.pickerId).lean();
const statusMap = { ACTIVE: 'ACTIVE', PENDING: 'ONBOARDING', REJECTED: 'REJECTED', SUSPENDED: 'SUSPENDED', BLOCKED: 'BLOCKED' };
res.json(ResponseFormatter.success({
  state: statusMap[user.status] ?? 'ONBOARDING',
  onboardingCompleted: user.onboardingCompleted ?? false,
  rejectedReason: user.rejectedReason ?? null
}));
```

---

### 10. `POST /shifts/start` always returns 404
**File:** `src/modules/picker/picker.service.ts` → `startShift`  
**Problem:** `new ObjectId(undefined)` generates a random ID. Lookup always misses.  
**Fix:**
```ts
const shiftId = params.shiftId || req.body.shiftId;
const assignment = shiftId
  ? await PickerShiftAssignment.findOne({ shiftId, userId })
  : await PickerShiftAssignment.findOne({ userId, date: todayDate(), status: 'ASSIGNED' });
if (!assignment) return notFound('Shift assignment not found');
// Create attendance record
await PickerAttendance.create({ userId, shiftId: assignment.shiftId, date: todayDate(), status: 'ON_DUTY', punchInTime: new Date() });
```

---

### 11. Fix 7 crash-on-success responses
**File:** `src/modules/picker/picker.controller.ts`

**a) `getAttendanceSummary`** — return full nested view model:
```ts
res.json(ResponseFormatter.success({
  present: { window: '9:00 AM – 6:00 PM', punchedInOnTime: true, hoursToday: '8h 12m', pct: 91 },
  detailsRows: [{ label: 'Punch In', value: '9:02 AM' }],
  ot: { totalHrs: '2h', rate: '1.5x', totalEarnings: '₹120', weeks: [] },
  history: { month: 'September 2026', dow: ['M','T','W','T','F','S','S'], cells: [], presentDays: 14, halfDays: 1 },
  stats: { presentDays: 14, halfDays: 1, otHours: 2 }
}));
```

**b) `getPerformanceSummary`** — return cards array:
```ts
res.json(ResponseFormatter.success({
  cards: [
    { label: 'Accuracy', value: '94%', pct: 94, tone: 'green' },
    { label: 'Speed', value: '48 items/hr', pct: 72, tone: 'amber' }
  ],
  todaysEarnings: '₹480', hub: '—', weekBars: []
}));
```

**c) `getTransactions` (Payouts)** — return array at top level, pagination in envelope:
```ts
const txns = await PickerTransaction.find({ userId }).lean();
res.json(ResponseFormatter.paginated(txns.map(t => ({
  month: formatMonth(t.createdAt), date: formatDate(t.createdAt),
  mode: t.type, amt: `₹${t.amount}`
})), total, page, limit));
```

**d) `getNotifications`** — return array at top level with derived display fields.

**e) `getAttendance` (Work History)** — honour `month` query param, return `{ month, summary, rows[] }`.

**f) `getAssignedDevice`** — return `{ device: {...}, rows: KeyValue[] }` not `{ userId, device: null }`.

**g) `listFAQ`** — delegate to the existing `faq.service` with `category: 'picker'`:
```ts
const faqs = await faqService.list({ category: 'picker', isActive: true });
res.json(ResponseFormatter.success(faqs.map(f => ({ q: f.question, a: f.answer }))));
```

---

### 12. Build `GET /home/summary` aggregate endpoint
**File:** `src/modules/picker/picker.controller.ts` + `picker.routes.ts`  
**Problem:** Does not exist. Picker/Rider Home screen cannot load.  
**Fix:** Add `GET /home/summary` — aggregate in one DB round trip:
```ts
const [user, wallet, attendance, shiftAssignment, performance] = await Promise.all([
  PickerUser.findById(userId).lean(),
  PickerWallet.findOne({ userId }).lean(),
  PickerAttendance.findOne({ userId, date: today }).lean(),
  PickerShiftAssignment.findOne({ userId, date: today, status: { $in: ['ASSIGNED','STARTED'] } }).populate('shiftId').lean(),
  PickerPerformance.findOne({ userId }).lean()
]);
res.json(ResponseFormatter.success({
  picker: { name: user.name, id: `PKR-${user._id.toString().slice(-4)}`, initials, role: user.employment?.role ?? 'Picker' },
  hub: { name: hubName, address: hubAddress, accuracy: `${performance?.accuracy ?? 0}%`, onSite: isOnSite },
  shift: { active: attendance?.status === 'ON_DUTY', window: shiftWindow },
  balance: { available: `₹${wallet?.availableBalance ?? 0}`, pending: `₹${wallet?.pendingBalance ?? 0} pending` },
  orders: { count: 0, pending: 0, progress: 0, syncedLabel: 'Orders synced from HHD' },
  metrics: { todaysEarnings: `₹${todaysEarnings}`, incentivesToday: '₹0' },
  performance: { rank: '—', accuracy: performance?.accuracy ?? 0, speedLabel: '0 items/hr', speedPct: 0 },
  device: { collected: !!user.activeDeviceId, copy: 'Enter the manager OTP to receive your HHD' },
  unreadNotifications: unreadCount
}));
```

---

### 13. Fix `POST /bank/accounts` contract
**File:** `src/modules/picker/picker.models.ts` + `picker.controller.ts`  
**Problem:** Schema requires `accountHolderName`, `accountNumber`, `ifscCode`. All 3 frontend callers send different field names (e.g. `holder`, `acc`, `ifsc`). All calls return 500.  
**Fix:** Accept both field name variants in the controller before passing to Mongoose:
```ts
const holderName = req.body.accountHolderName || req.body.holderName || req.body.holder;
const accountNumber = req.body.accountNumber || req.body.acc;
const ifscCode = req.body.ifscCode || req.body.ifsc;
if (!holderName || !accountNumber || !ifscCode) return res.status(422).json(...);
```

---

### 14. Build bulk delivery backend (entire vertical missing)
**File:** `src/modules/picker/picker.models.ts` + `picker.routes.ts` + `picker.controller.ts`

**Step 1 — Add to `picker.models.ts`:**
```ts
const BulkStopSchema = new Schema({
  stopId: { type: String, required: true },
  orderId: { type: Schema.Types.ObjectId, ref: 'Order' },
  seq: Number, customerName: String, address: String, bagCode: String,
  distanceKm: Number, etaMinutes: Number, itemCount: Number,
  status: { type: String, enum: ['pending','delivered','failed'], default: 'pending' },
  failureReason: String, deliveredAt: Date, podPhotoId: String
});
const PickerBulkBatchSchema = new Schema({
  pickerId: { type: Schema.Types.ObjectId, ref: 'PickerUser' },
  storeId: String, vehicleType: String,
  status: { type: String, enum: ['assigned','loading','ready','dispatched','in_transit','completed'], default: 'assigned' },
  stops: [BulkStopSchema],
  totalDistanceKm: Number, durationMinutes: Number, earnings: Number,
  createdAt: { type: Date, default: Date.now }
});
export const PickerBulkBatch = model('PickerBulkBatch', PickerBulkBatchSchema);
```

**Step 2 — Add routes to `picker.routes.ts`:**
```ts
router.get('/bulk/batch', ...active, ctrl.getBulkBatch);
router.post('/bulk/bag/load', ...active, ctrl.loadBulkBag);
router.post('/bulk/start', ...active, ctrl.startBulkBatch);
router.post('/bulk/stops/:stopId/arrive', ...active, ctrl.arriveBulkStop);
router.post('/bulk/stops/:stopId/proof-photo', ...active, pickerPhotoUpload, ctrl.uploadBulkStopPhoto);
router.post('/bulk/stops/:stopId/deliver', ...active, ctrl.deliverBulkStop);
router.post('/bulk/stops/:stopId/fail', ...active, ctrl.failBulkStop);
router.get('/bulk/batches/:batchId', ...active, ctrl.getBulkBatchDetail);
router.get('/bulk/batches', ...active, ctrl.listBulkBatches);
```

---

### 15. Build float cash / COD backend (entire vertical missing)
**File:** `src/modules/picker/picker.models.ts` + `picker.routes.ts`

**Step 1 — Add to `picker.models.ts`:**
```ts
const PickerCashLedgerSchema = new Schema({
  pickerId: { type: Schema.Types.ObjectId, ref: 'PickerUser', required: true },
  type: { type: String, enum: ['cod_collected','deposit','adjustment'], required: true },
  amount: { type: Number, required: true },
  orderId: { type: Schema.Types.ObjectId, ref: 'Order' },
  method: { type: String, enum: ['upi','bank','card'] },
  ref: { type: String, unique: true }, // server-issued
  createdAt: { type: Date, default: Date.now }
});
export const PickerCashLedger = model('PickerCashLedger', PickerCashLedgerSchema);
```

**Step 2 — Routes and handlers:**
- `GET /cash/summary` → aggregate `cashInHand` from ledger + return `{ cashInHand, limit: 2000, shiftEndDeadline }`
- `GET /cash/transactions` → `PickerCashLedger.find({ pickerId }).sort({ createdAt: -1 })`
- `POST /cash/deposits` → validate amount ≤ cashInHand ≤ 2000, create ledger entry, generate server-issued `ref = 'DP' + Date.now() + randomSuffix`

---

## P1 — Major Features Broken

### 16. Add missing schema fields to `PickerUser`
**File:** `src/modules/picker/picker.models.ts`  
**Add:**
```ts
dob: Date,
address: String, city: String, pincode: String, altPhone: String,
emergencyContact: { name: String, phone: String, relation: { type: String, enum: ['Spouse','Parent','Sibling','Friend'] } },
vehicleType: { type: String, enum: ['bike','scooter','ev','cycle','auto','van'] },
vehicleRegistrationNumber: String,
deliveryMode: { type: String, enum: ['standard','bulk'], default: 'standard' },
onboardingCompleted: { type: Boolean, default: false },
onboardingSteps: { type: Schema.Types.Mixed, default: {} },
submittedAt: Date,
gender: { type: String, enum: ['male','female','other'] }, // was ['male','female']
```
Also extend the `updateProfile` allow-list to include all new fields.

---

### 17. Fix punch-in/out body field names
**File:** `src/modules/picker/picker.service.ts` → `punchIn`, `punchOut`  
**Problem:** Reads `req.body.location` (object). Frontend sends `{ latitude, longitude }` (flat).  
**Fix:**
```ts
const lat = req.body.latitude ?? req.body.location?.latitude;
const lng = req.body.longitude ?? req.body.location?.longitude;
```

---

### 18. Wire training completion to real handler
**File:** `src/modules/picker/picker.routes.ts`  
**Problem:** `PUT /training/watch-progress` is a stub. The real handler is at `PUT /training/progress`.  
**Fix (one line):**
```ts
// Change:
router.put('/training/watch-progress', ...authed, ctrl.trackWatchProgress); // stub
// To:
router.put('/training/watch-progress', ...authed, ctrl.updateTrainingProgress); // real
```
Also implement `POST /training/complete/:videoId` to call `pickerService.updateTrainingProgress` with `100%`.

---

### 19. Fix view model shape for 4 endpoints
**File:** `src/modules/picker/picker.controller.ts`

**a) `listWorkLocations`** — project `{ id, title, sub }` from `PickerWorkLocation`:
```ts
const locs = await PickerWorkLocation.find({ isActive: true }).lean();
return locs.map(l => ({ id: l._id, title: l.name, sub: l.address }));
```

**b) `listAvailableShifts`** — project `{ id, title, sub }` + compute remaining slots:
```ts
const shifts = await PickerShift.find({ status: 'SCHEDULED', startDate: { $gte: new Date() } }).lean();
// For each shift, count assignments to get remaining capacity
return shifts.map(s => ({ id: s._id, title: `${s.name} · ${s.startTime} – ${s.endTime}`, sub: `${remaining} slots open` }));
```

**c) `listTrainingVideos`** — project `{ name, dur, videoId, url }`:
```ts
const mins = Math.round(s.durationSeconds / 60);
return { name: s.title, dur: `${mins} min`, videoId: s.videoId, url: s.url };
```

**d) `listDocuments`** — project `{ id, name, num, verified, pending }`:
```ts
return docs.map(d => ({
  id: d._id, name: d.type, num: d.documentNumber ? maskNumber(d.documentNumber) : '—',
  verified: d.status === 'approved', pending: d.status === 'pending'
}));
```

---

### 20. Implement `POST /picker/onboarding/submit`
**File:** `src/modules/picker/picker.routes.ts` + `picker.controller.ts`  
**Fix:**
```ts
// Route
router.post('/onboarding/submit', ...authed, ctrl.submitOnboarding);

// Controller
const user = await PickerUser.findById(req.pickerId);
// Validate all steps are present...
await PickerUser.updateOne({ _id: req.pickerId }, {
  status: 'PENDING', submittedAt: new Date(), onboardingCompleted: true
});
const appId = `APP-${user.vehicleRegistrationNumber || user._id.toString().slice(-6).toUpperCase()}`;
res.json(ResponseFormatter.success({ ok: true, appId }));
```

---

### 21. Implement `POST /picker/auth/logout`
**File:** `src/modules/picker/picker.controller.ts` → `logout`  
**Problem:** Stub — does not clear `sessionToken`.  
**Fix:**
```ts
await PickerUser.updateOne({ _id: req.pickerId }, { $unset: { sessionToken: 1 } });
res.json(ResponseFormatter.success({ ok: true }));
```

---

### 22. Implement real bank verification
**File:** `src/modules/picker/picker.controller.ts` → `verifyBankAccount`  
**Problem:** Returns `{ verified: true }` for any account.  
**Fix:** If no penny-drop API is available, return `{ verified: false, message: 'Pending manual verification' }` instead of asserting `true`. Add `PickerBankAccount.verificationStatus = 'pending'` so admin can review.

---

### 23. Store push tokens
**File:** `src/modules/picker/picker.controller.ts` → `registerPushToken`  
**Problem:** Returns `{ registered: true }`, tokens never stored.  
**Fix:**
```ts
await PickerUser.updateOne(
  { _id: req.pickerId },
  { $addToSet: { pushTokens: { token: req.body.token, platform: req.body.platform, updatedAt: new Date() } } }
);
```

---

### 24. Persist support tickets
**File:** `src/modules/picker/picker.controller.ts` → `createSupportTicket`  
**Problem:** Echoes body, nothing persisted.  
**Fix:** Reuse the existing `SupportTicket` model from `src/modules/support/`:
```ts
const ticket = await SupportTicket.create({
  requesterType: 'picker', requesterId: req.pickerId,
  subject: req.body.subject, description: req.body.description,
  category: req.body.category, status: 'open', priority: 'medium'
});
res.json(ResponseFormatter.success({ ok: true, id: ticket._id }));
```

---

## P2 — Features Degraded

### 25. Add `validate()` middleware to picker routes
**File:** `src/modules/picker/picker.routes.ts`  
**Problem:** No validation middleware on any picker route. Validation failures return 500.  
**Fix:** Add `validate(schema)` from `src/middleware/validate.middleware.ts` to key routes:
```ts
router.put('/user/profile', ...authed, validate(v.updateProfileSchema), ctrl.updateProfile);
router.post('/bank/accounts', ...authed, validate(v.addBankAccountSchema), ctrl.addBankAccount);
router.post('/onboarding/submit', ...authed, validate(v.submitOnboardingSchema), ctrl.submitOnboarding);
router.post('/wallet/withdraw', ...authed, validate(v.withdrawSchema), ctrl.requestWithdrawal);
```
Use `ResponseFormatter.validationError` for 422 responses.

---

### 26. Enforce ₹100 minimum withdrawal server-side
**File:** `src/modules/picker/picker.service.ts` → `requestWithdrawal`  
**Problem:** Accepts `amount > 0` (schema `min: 1`). Frontend sets ₹100 minimum.  
**Fix:** Add server-side check: `if (amount < 100) return 422 'MINIMUM_WITHDRAWAL_100'`.

---

### 27. Mark all notifications as read
**File:** `src/modules/picker/picker.controller.ts` → `markAllNotificationsRead`  
**Problem:** Stub — returns message, writes nothing.  
**Fix:**
```ts
await PickerNotification.updateMany({ userId: req.pickerId, read: false }, { $set: { read: true } });
res.json(ResponseFormatter.success({ ok: true }));
```

---

### 28. Persist UPI details
**File:** `src/modules/picker/picker.controller.ts` → `setUpi`  
**Problem:** Echoes `{ upi: req.body.upi }`, nothing written.  
**Fix:**
```ts
await PickerUser.updateOne({ _id: req.pickerId }, { upiId: req.body.upiId, upiName: req.body.upiName, upiPayoutVerificationStatus: 'pending' });
```

---

### 29. Persist account deletion request
**File:** `src/modules/picker/picker.controller.ts` → `requestAccountDeletion`  
**Fix:**
```ts
await PickerUser.updateOne({ _id: req.pickerId }, { deletionRequestedAt: new Date(), deletionReason: req.body.reason });
```

---

### 30. Fix `PickerAttendance.status` enum design
**File:** `src/modules/picker/picker.models.ts`  
**Problem:** Mixes day classifications (`present | half-day | absent`) with live states (`ON_DUTY | COMPLETED | ON_BREAK`) in one field.  
**Fix:** Add a separate `liveStatus` field:
```ts
status: { type: String, enum: ['present','half-day','absent'], default: 'absent' },
liveStatus: { type: String, enum: ['ON_DUTY','COMPLETED','ON_BREAK','OFF'] }
```

---

## Suggested Team Split

| Developer | Owns |
|---|---|
| BE Dev 1 | Fix #1, #2, #3, #4, #5 (P0 security — JWT, IDOR, OTP, ownership) |
| BE Dev 2 | Fix #6, #7, #8 (security stubs — manager OTP, profile leak, status gate) |
| BE Dev 3 | Fix #9, #10, #11 (onboarding state, shift start, 7 crash fixes) |
| BE Dev 4 | Fix #12, #13 (home summary endpoint, bank accounts contract) |
| BE Dev 5 | Fix #14 (bulk delivery — models + 8 routes) |
| BE Dev 6 | Fix #15 (float cash — model + 3 routes) |
| BE Dev 7 | Fix #16, #17, #18, #19, #20 (schema fields, view models, training, onboarding submit) |

---

*Full functionality report → see `FUNCTIONALITY_REPORT.md`*
