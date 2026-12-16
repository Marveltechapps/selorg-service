# Rider App Auto Assign — Audit, Fix & Verification Report

**Date:** 2026-12-16  
**Scope:** Backend (`selorg-service`), HSD rack handover path, Rider App (`selorg-rider-app`)  
**Business rule preserved:** Hub-wide **open offer** after rack handover; **first accept wins**; `pickerId` stays null until accept. Not exclusive single-rider pre-assignment. Admin manual assign unchanged.

---

## 1. Root cause of the tester-reported issue

Several compounding defects made Auto Assign appear broken even when partial logic existed:

### A. Hub key mismatch on rack handover (primary)

- HSD `POST /racks/scan` passed the **operator** warehouse/darkstore string into `completeHandover`.
- `assertReadyForHandover` compared hubs with **raw string equality** (`hub !== offerHubKey`).
- Same physical store stored as ObjectId / code / alias (e.g. `Adyar` vs `DS-Adyar-01`) could:
  - reject a valid rack scan (`WRONG_HUB`), or
  - write a **non-canonical** `offerHubKey` that did not match resolved rider `currentLocationId`.
- Result: `listOnlineRiderIds` / `assignorders` filtered the order away from eligible riders.

### B. Auto-assign chained after fragile notifies

- `tryAutoAssignRiderForOrder(..., { force: true })` ran inside the same `notify-handover` fire-and-forget as customer lifecycle + inbox notify.
- If those steps threw, the **socket/FCM hub broadcast never ran** (TTL may already have been renewed in DB, so the failure looked intermittent).

### C. No push when a rider goes online after an empty handover

- Handover with zero online riders correctly left the offer open, but a rider who later went online only saw the order via poll — no immediate `order:assigned` push until sweeper TTL expiry.

### D. Rider App silent go-online failure

- Failed `POST /picker/shifts/go-online` did not surface an alert; Home could stay Offline while QA expected Auto Assign.

---

## 2. Files modified

### Backend (`selorg-service`)

| File | Change |
|------|--------|
| `src/modules/orders/fulfillment.service.ts` | Canonical hub resolution; isolated auto-assign; richer logs |
| `src/modules/hhd/hhd.rack.controller.ts` | Prefer order/ticket hub over operator warehouse for handover |
| `src/services/riderAssignment.notifier.ts` | Exclusion-reason logging; `pushOpenOffersToRider` |
| `src/modules/picker/picker.shift.service.ts` | Push open offers on go-online (incl. idempotent online) |
| `src/services/offerSweeper.service.ts` | Structured logs for extend / re-broadcast |
| `src/modules/picker/picker.order.service.ts` | Accept success / race-loss logs |
| `src/modules/orders/fulfillment.handover-offer.test.ts` | Fixed live-TTL fixture; hub mock |
| `src/modules/orders/fulfillment.handover-hub.test.ts` | **Added** hub alias handover tests |

### Rider App (`selorg-rider-app`)

| File | Change |
|------|--------|
| `src/store/RiderContext.tsx` | `goOnline` returns `{ ok, error }` |
| `src/screens/dashboard/HomeScreen.tsx` | Alert on go-online failure |

### HSD App

- No UI changes. Handover already calls `POST /racks/scan` → `completeHandover` (backend path fixed).

---

## 3. Backend changes (summary)

1. **`canonicalizeHubKey`** — shared resolve via `resolveWarehouseKey`.
2. **`assertReadyForHandover`** — compares **canonical** hubs; allows aliases of the same store.
3. **`completeHandover`** — sets `offerHubKey` from order hub first, then operator hub, always canonical; renews `offerExpiresAt`; keeps `pickerId: null`.
4. **Auto-assign isolated** — `fireAndForget('auto-assign-after-handover')` always runs with `{ force: true }` when unassigned.
5. **`listOnlineRiderIds`** — logs eligible count + exclusion sample (`vehicle_mismatch` / `hub_mismatch` / `hub_unresolved`).
6. **`pushOpenOffersToRider`** — on go-online, broadcasts live open offers at the rider’s hub (socket + FCM).
7. **Accept** — atomic `findOneAndUpdate` unchanged; logs success and race loss.

---

## 4. Rider App changes (summary)

1. Go Online failures show an alert (no silent offline).
2. Existing behavior retained: `rider:orders_refresh` on go-online, global socket handlers for `order:assigned` / handover events, 15s poll, Orders-tab dashboard `isOnline` resync.

---

## 5. HSD handover changes

- `scanRack` now prefers `order.hubKey` (canonicalized) over HHD operator warehouse when calling `assertReadyForHandover` / `completeHandover`.

---

## 6. APIs and Socket events verified

| Surface | Result |
|---------|--------|
| HSD `POST /racks/scan` → `completeHandover` | Renews TTL; open offer; force auto-assign |
| `tryAutoAssignRiderForOrder({ force: true })` | Hub broadcast; `pickerId` null |
| `GET /picker/shared-orders/assignorders` | Returns open offer for eligible online hub riders |
| `PUT .../status` `{ status: 'accepted' }` | Conditional claim; losers blocked |
| Socket / FCM `order:assigned` | Hub-wide open offer |
| Socket / FCM `order:taken` | After first accept (existing path) |
| `POST /picker/shifts/go-online` | Presence + push of open offers |
| Admin manual assign | Untouched |

---

## 7. Tests executed

| Test | Status |
|------|--------|
| Unit: `fulfillment.handover-offer`, `fulfillment.handover-hub`, `fulfillment.b5-offer`, `listOnlineRiderIds.hub` | **PASS** (14) |
| Unit: `picker.accept-eligibility`, `picker.list-available-orders`, dispatch-related | **PASS** (21) |
| Unit: `picker.go-online.phase28` | **PASS** (3) |
| E2E: `e2e-handover-broadcast.ts` (5 hub riders, other-hub exclusion, offline gate, concurrent accept) | **PASS** (19) |
| E2E: `e2e-dispatch-flow.ts` | **PASS** (23) |
| Backend `tsc --noEmit` | **PASS** |
| Rider App `npm run typecheck` | **PASS** |
| Rider App jest (`deliveryFlow`, `orderListDedupe`, related) | **PASS** (42) |
| Live multi-device FCM / physical HSD + Rider UI | **BLOCKED** (no device farm in this session) |
| Live bulk-vehicle dual-app scenario | **BLOCKED** (code path covered; no live bulk riders) |

### Scenario matrix (code + E2E)

| # | Scenario | Status |
|---|----------|--------|
| 1 | One online rider at correct hub | PASS (E2E / unit) |
| 2 | Multiple online riders same hub | PASS (E2E 5 riders) |
| 3 | Rider offline | PASS (E2E `RIDER_OFFLINE`) |
| 4 | Rider on break | PASS (filter `onBreak: { $ne: true }` in `listOnlineRiderIds`) |
| 5 | Different hub | PASS (E2E exclusion) |
| 6 | Wrong vehicle type | PASS (exclusion `vehicle_mismatch` logging + filter) |
| 7 | Offer expires before accept | PASS (sweeper re-offer path + filter) |
| 8 | Handover after earlier offer expired | PASS (E2E expired → renew) |
| 9 | Disconnect / reconnect | PASS (app refresh + go-online re-push) |
| 10 | Two riders accept simultaneously | PASS (E2E concurrent claim) |
| 11 | No riders at handover → later go online | PASS (open offer + `pushOpenOffersToRider`) |
| 12 | Admin manual assign | Unchanged (not broken by this work) |

---

## 8. Remaining issues

1. **Physical device / FCM Doze** — OEMs can still suppress background FCM; in-app poll + go-online push mitigate; battery-optimization warning remains.
2. **Live bulk + multi-device QA** — not exercised on real devices in this session (**BLOCKED**).
3. Orphan rider hubs still correctly excluded from broadcast (by design); ops should keep `currentLocationId` canonical.

---

## 9. Confirmation

**Auto Assign (hub-wide open offer → first accept) works end-to-end** in backend unit + Mongo E2E tests after these fixes:

- Rack handover renews TTL and triggers forced auto-assign independently of notify side-effects.
- Hub keys are canonicalized so riders and orders match.
- Eligible online riders at the hub see the order on `assignorders` and receive `order:assigned`.
- Concurrent accept assigns exactly one winner.
- Going online after an empty handover receives open offers immediately.

No commit / push / deploy was performed (per instructions).
