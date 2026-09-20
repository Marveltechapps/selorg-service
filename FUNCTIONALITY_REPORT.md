# Selorg Backend Service — Full Functionality Report

**Date:** 2026-09-18  
**Scope:** `selorg-service` — Express + TypeScript + Mongoose backend serving customer app, picker app, rider app, HSD app, and admin dashboard

---

## Executive Summary

The backend is a well-structured Express/Mongoose service with a complete route table, Redis caching, WebSocket support, event bus, and Swagger docs. However, the **picker module** — which serves both the picker workforce app and the rider app — is mostly a skeleton of stub handlers. Of approximately 89 picker-facing routes, only ~22 have real business logic. The remaining ~67 return hardcoded literal responses and touch no database.

The customer-facing module, admin module, and rider/dispatch module are substantially more complete. The picker module is the primary gap.

---

## 1. Architecture Overview

| Component | Technology | Status |
|---|---|---|
| Runtime | Node.js, Express, TypeScript | Healthy |
| Database | MongoDB via Mongoose | Connected |
| Cache | Redis | Connected |
| Real-time | Socket.io | Connected |
| Auth | JWT (separate secrets per app type) | Partial — picker & admin share same secret |
| OTP | Configurable SMS / WhatsApp gateway | Real for phone; email delivery not implemented |
| File Storage | Multer middleware (local) | Only wired for HHD and admin modules |
| Push Notifications | No FCM/APNs integration anywhere | Not implemented |
| API Docs | Swagger at `/api-docs` | Present |

---

## 2. Module-by-Module Status

### 2a. Customer Module (`/api/v1/customer/*`)

**Overall: MOSTLY COMPLETE**

| Area | Status |
|---|---|
| Auth (OTP send/verify, refresh, logout) | Real and functional |
| Profile CRUD | Real and functional |
| Address CRUD | Real and functional |
| Product catalog, search, categories | Real and functional |
| Cart management | Real and functional |
| Order placement and lifecycle | Real and functional |
| Payment (Razorpay/Paynimo) | Real and functional |
| Order tracking | Real and functional |
| Coupons and promotions | Real and functional |
| Notifications | Real and functional |
| Support tickets | Real and functional |
| Home sections (CMS) | Real and functional |
| FAQ | Real and functional |
| Legal (terms/privacy) | Real and functional |
| App config | Real and functional |

**Gaps:** No end-to-end push notification delivery. Cart reservation / inventory lock needs review.

---

### 2b. Picker Module (`/api/v1/picker/*`)

**Overall: ~25% REAL, ~75% STUBS**

#### Real implementations

| Endpoint | Real Logic |
|---|---|
| `POST /auth/send-otp`, `/resend-otp`, `/verify-otp` | Full OTP flow with session token |
| `POST /auth/send-otp-email`, `/verify-otp-email` | Real (but no email delivery transport) |
| `GET /user/profile` + `PUT` | Real — but leaks `sessionToken` in response |
| `GET /shifts/available` | Real DB query — wrong response shape |
| `POST /shifts/select` | Real — missing capacity/duplicate guards |
| `POST /shifts/start` + `/end` (with shiftId param) | Real — bug on no-param route |
| `POST /shifts/break/start` + `/end` | Real |
| `POST /attendance/punch-in` + `/punch-out` | Real — wrong body field names |
| `GET /attendance` | Real — wrong response shape (paginated wrapper) |
| `GET /wallet` | Real — `PickerWallet` document |
| `GET /wallet/transactions` | Real — paginated — wrong shape for frontend |
| `POST /wallet/withdraw` | Real — missing `accountId` acceptance, no idempotency |
| `GET /bank/accounts` | Real |
| `POST /bank/accounts` | Real — field name mismatch breaks all callers |
| `GET /training/videos` | Real — wrong shape |
| `PUT /training/progress` | Real — but frontend calls a different path |
| `GET /documents` | Real — wrong shape |
| `GET /notifications` | Real — paginated — wrong shape for frontend |
| `PUT /notifications/:id/read` | Real |
| `GET /work-locations` | Real — wrong shape |
| `GET /performance` | Real aggregate — missing rider-specific fields |

#### Confirmed stubs (return hardcoded responses, touch no DB)

| Endpoint | Stub Returns | Severity |
|---|---|---|
| `GET /onboarding/state` | `{ state: 'pending' }` | **P0 — blocks entire app** |
| `GET /shifts/readiness` | `{ ready: false }` | P0 — geofence gate non-functional |
| `GET /attendance/summary` | `{ present: 0 }` | **P0 — screen crashes** |
| `GET /performance/summary` | `{ summary: {} }` | **P0 — screen crashes** |
| `GET /devices/assigned` | `{ device: null }` | **P0 — screen crashes** |
| `GET /faq` | `{ faqs: [] }` | **P0 — screen crashes** |
| `GET /wallet/balance` | `{ balance: 0 }` | P0 — wallet blank |
| `GET /home/summary` | Does not exist | P0 — Home screen hardcoded |
| `GET /shared-orders/assignorders` | `{ orders: [], total: 0 }` | P0 — no orders ever shown |
| `GET /shared-orders/:orderId` | `{ orderId }` only | P0 — bag items missing |
| `PUT /shared-orders/:orderId/status` | Echoes request | P0 — delivery never persisted |
| `POST /shared-orders/:orderId/complete` | `{ completed: true }` always | **P0 — fraud vector** |
| `GET /shared-orders/completed` | `{ orders: [], total: 0 }` | P1 — history empty |
| `GET /wallet/earnings-breakdown` | `{ breakdown: [] }` | P1 — earnings blank |
| `GET /wallet/history` | `{ history: [] }` | P1 — daily breakdown blank |
| `POST /manager/request-otp` | `{ sent: true }` | **P0 — security stub** |
| `POST /manager/verify-otp` | `{ verified: true }` always | **P0 — security stub** |
| `POST /bank/verify` | `{ verified: true }` always | **P0 — security stub** |
| `POST /verify/face` | `{ verified: false }` | P0 — onboarding blocked |
| `POST /devices/collection-complete` | `{ acknowledged: true }` | P1 — device never assigned |
| `PUT /training/watch-progress` | `{ tracked: true }` | P1 — real handler exists at different path |
| `POST /training/complete/:videoId` | `{ completed: true }` | P1 — not persisted |
| `PUT /notifications/read-all` | Message only | P2 — nothing marked read |
| `POST /push-token` | `{ registered: true }` | P1 — tokens not stored |
| `POST /support/tickets` | Echoes body | P1 — not persisted |
| `GET /support/tickets` | `{ tickets: [] }` | P2 — always empty |
| `PUT /user/upi` | Echoes upi | P2 — not saved |
| `POST /issues` | `{ reported: true }` | P1 — not persisted |
| `POST /account/delete-request` | `{ requested: true }` | P2 — not written |
| `POST /dark-store-login` | `{ registered: true }` | P1 — hub never recorded |
| `POST /locations/track` | `{ tracked: true }` | P1 — location not stored |

#### Missing routes (404)

| Route | Needed By |
|---|---|
| `GET /home/summary` | Picker app Home screen |
| `GET /bulk/batch` | Rider app Bulk overview |
| `POST /bulk/bag/load` | Rider app Bulk loading |
| `POST /bulk/start` | Rider app Bulk dispatch |
| `POST /bulk/stops/:id/arrive` | Rider app Bulk navigation |
| `POST /bulk/stops/:id/deliver` | Rider app Bulk delivery |
| `POST /bulk/stops/:id/fail` | Rider app Bulk exception |
| `GET /bulk/batches` | Rider app History |
| `GET /cash/summary` | Rider app Float Cash |
| `GET /cash/transactions` | Rider app Float Cash |
| `POST /cash/deposits` | Rider app Deposit sheet |
| `GET /dashboard/today` | Rider app Home stats |
| `GET /incentives/today` | Rider app Home incentive |

---

### 2c. Rider / Dispatch Module (`/api/v1/rider/*`)

**Overall: MOSTLY COMPLETE (admin-facing), BROKEN (rider-app-facing)**

| Area | Status |
|---|---|
| Fleet management (vehicles, maintenance) | Real and functional |
| Dispatch (assign, batch-assign, auto-assign, clusters) | Real and functional |
| Live rider positions | Real and functional |
| HR (documents, training, compliance, contracts) | Real and functional |
| Shifts (admin CRUD) | Real and functional |
| Rider-app-facing shifts (select/start/end) | **No auth middleware — open to anyone** |
| Order assignment for riders | Real (admin-only) |
| Rider directory | Real (`Rider` model — different from `PickerUser`) |

**Critical:** Rider-app-facing shift routes (`/rider/shifts/available/list`, `/shifts/my`, `/shifts/select`, `/shifts/cancel`, `/shifts/start`, `/shifts/end`) have **no authentication middleware**. Anyone can read and mutate any rider's shifts.

---

### 2d. Admin Module (`/api/v1/admin/*`)

**Overall: SUBSTANTIALLY COMPLETE**

| Area | Status |
|---|---|
| Admin auth (login, OTP, lockout) | Real and functional |
| Admin user management | Real and functional |
| Order management | Real and functional |
| Picker operations (approve/reject, status, assignment) | Real and functional |
| Picker action logs | Real and functional |
| Picker config | Real and functional |
| Attendance (live, monthly, export) | Real and functional |
| Devices (assign, unassign) | Real and functional |
| Withdrawals (list, process) | Real and functional |
| Agencies | Real and functional |
| Store shift slots | Real and functional |
| Analytics | Real and functional |
| CMS (home sections, banners) | Real and functional |
| Catalog (products, categories) | Real and functional |
| Compliance, fraud, integrations | Real and functional |
| Store / warehouse management | Real and functional |
| Activity logs | Real and functional |
| Notifications / campaigns | Real and functional |

---

### 2e. HSD (Hand Scanner Device) Module

**Overall: COMPLETE**  
Bag scanning, order picking, rack management — all have real implementations. This is the most complete module in the service.

---

## 3. Security Issues

| # | Issue | Severity | Location |
|---|---|---|---|
| 1 | Picker and admin JWTs use the same `JWT_SECRET` — picker token accepted by `authenticateAdmin` | **Critical** | `picker.auth.service.ts` + `auth.middleware.ts` |
| 2 | Rider-app shift routes have no auth middleware | **Critical** | `rider.routes.ts` lines 70–75 |
| 3 | `completeSharedOrder` returns `completed: true` for any OTP | **Critical** | `picker.controller.ts` |
| 4 | No ownership check on shared-order endpoints (IDOR) | **Critical** | `picker.controller.ts` |
| 5 | `verifyManagerOtp` returns `{ verified: true }` for any input | **Critical** | `picker.controller.ts` |
| 6 | `verifyBankAccount` returns `{ verified: true }` for any account | **Critical** | `picker.controller.ts` |
| 7 | `getProfile` returns raw document including `sessionToken` and `locationOtp` | **Critical** | `picker.controller.ts` |
| 8 | OTP returned in response body when `OTP_DEV_MODE=true` (default non-prod) | High | `picker.auth.service.ts` |
| 9 | `TEST_PHONES = { '9698790921': '8790' }` hardcoded bypass in all envs | High | `picker.auth.service.ts` |
| 10 | No server-side logout — JWT stays valid 7 days after client logout | High | `POST /auth/logout` stub |
| 11 | JWT secret falls back to literal `'picker-app-secret-change-in-production'` | High | `config/env.ts` |
| 12 | No status gate — `PENDING` pickers can punch-in, withdraw, and select shifts | High | `picker.auth.middleware.ts` |
| 13 | No OTP rate limit per identifier — unlimited resends possible | Medium | `picker.auth.service.ts` |
| 14 | No idempotency on order accept — two pickers can claim the same order | Medium | `picker.controller.ts` |
| 15 | Email accounts get a synthetic MD5 phone number | Low | `picker.auth.service.ts` |

---

## 4. Database / Schema Gaps

| # | Missing | Affects |
|---|---|---|
| 1 | `dob`, `address`, `city`, `pincode`, `altPhone`, `emergencyContact` on `PickerUser` | Picker app personal info silently discarded |
| 2 | `vehicleType`, `vehicleRegistrationNumber`, `deliveryMode` on `PickerUser` | Rider onboarding step 2 lost |
| 3 | Document number field on `PickerDocument` | KYC numbers have nowhere to persist |
| 4 | Onboarding step completion map on `PickerUser` | Wizard progress lost on reinstall |
| 5 | `BLOCKED` status on `PickerUser.status` enum | Status gate can never show blocked state |
| 6 | `gender` enum missing `'other'`; casing mismatch (`male` vs `Male`) | Gender field silently rejected |
| 7 | `PickerBulkBatch` collection with ordered stops and per-stop status | Entire bulk delivery vertical impossible |
| 8 | Bag model (`bagCode` has no schema representation) | Bulk bag scanning impossible |
| 9 | `PickerCashLedger` collection | Entire float cash / COD vertical impossible |
| 10 | Push token model | Push notifications impossible |
| 11 | Device issue / incident model | Device issue reports not persisted |
| 12 | `riderPayout` and `proofPhotoId` on `Order` | Per-order payout and POD have no storage |
| 13 | Rider↔Order relation (`Order.riderId` unindexed string, no FK to `PickerUser`) | "My orders" query unindexed and ambiguous |
| 14 | Location history time-series collection | Live tracking replay impossible |
| 15 | Payout schedule model | "Next payout" date has no source |

---

## 5. Validation Gaps

- Picker module uses **no `validate()` middleware**. All other modules use `validate(schema, 'body'|'query')`.
- Schema validation failures surface as HTTP **500** instead of 422.
- `ResponseFormatter.validationError` exists but is unused in the picker module.
- Missing server-side validation: Aadhaar (12 digits), PAN (`ABCDE1234F`), IFSC format, account number length, pincode (6 digits), withdrawal minimum ₹100 (server accepts ₹1), gender casing.

---

## 6. What Works End-to-End

| Flow | Status |
|---|---|
| Customer app — full shopping, payment, order tracking | Working |
| Customer app — OTP auth | Working |
| Admin dashboard — login, orders, catalog, CMS | Working |
| Admin dashboard — dispatch, fleet, live GPS | Working |
| HSD scanning, bag management, rack operations | Working |
| Picker / Rider — OTP send and verify | Working |
| Picker — profile get/update (partial) | Working |
| Picker — shift selection (without guards) | Working |
| Picker — attendance punch-in/out (wrong field names) | Partially working |
| Picker — wallet transactions (wrong response shape) | Partially working |
| Picker — training videos | Working |

---

## 7. Priority Fix Order

### Phase 0 — Security (do first, independent of features)
1. Separate picker JWT secret from admin secret
2. Add auth to rider shift routes
3. Implement real OTP check in `completeSharedOrder`
4. Add ownership checks to shared-order endpoints
5. Remove OTP from response body; disable `TEST_PHONES` in all envs
6. Stop `getProfile` from returning `sessionToken`

### Phase 1 — Unblock picker + rider app (P0)
7. Fix `GET /onboarding/state`
8. Fix `POST /shifts/start` shiftId bug + create attendance on shift start
9. Fix 7 crash-on-success responses (array vs object shape)
10. Build `GET /home/summary` aggregate
11. Fix `POST /bank/accounts` field name contract
12. Implement `POST /verify/face`
13. Implement real manager OTP flow

### Phase 2 — Build missing verticals (P0)
14. Create `PickerBulkBatch` + bag model → implement all 8 bulk routes
15. Create `PickerCashLedger` → implement 3 cash routes
16. Add schema fields: `dob`, `address`, `vehicleType`, `vehicleRegistrationNumber`

### Phase 3 — Fix data shapes (P1)
17. Project view models: `/work-locations`, `/shifts/available`, `/training/videos`, `/documents`, `/notifications`, `/wallet/transactions`
18. Implement real earnings aggregation
19. Add validate() middleware across all picker routes
20. Wire training completion to real handler
