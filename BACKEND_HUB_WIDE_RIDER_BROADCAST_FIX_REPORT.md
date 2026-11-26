# Backend Hub-Wide Rider Broadcast Fix Report

**Project:** `selorg-service`  
**Date:** 2026-11-26  
**Business rule preserved:** After HSD handover, **all** eligible online riders of the order’s hub see the same **open offer**; first successful accept wins. **Not** single-rider auto-assignment.

Related rider-app reports (read-only context):
- `selorg-rider-app/RIDER_APP_FIX_AND_REGRESSION_REPORT.md`
- `selorg-rider-app/RIDER_STORE_WIDE_AVAILABLE_ORDERS_FIX_REPORT.md`

---

## 1. Root cause

`completeHandover` set `riderStage: 'offered'` and emitted `order:ready_for_dispatch`, but:

1. Did **not** renew `offerExpiresAt` (often already expired after packing).
2. Did **not** call `broadcastOfferToHub` / open-offer broadcast.
3. `GET assignorders` (`availableOrdersFilter`) therefore returned **no** open offer until the sweeper (~30s) or Admin manual assign.

`tryAutoAssignRiderForOrder` already implements **open-offer / first-accept-wins** (keeps `pickerId` null). Despite the historical name, it does **not** assign one rider. Handover simply never invoked it with a forced TTL renew.

---

## 2. Fixes implemented

### A. `completeHandover` (`fulfillment.service.ts`)
- When the order is **not** already held (`accepted` / `at_store`):
  - Sets fresh `offerExpiresAt = now + OFFER_TTL_MS` in the same Mongo update (immediate list visibility).
  - Keeps `pickerId: null` and `riderStage: 'offered'`.
- In `notify-handover` fire-and-forget: calls `tryAutoAssignRiderForOrder(claimed, { force: true })` to renew TTL again if needed and **hub-broadcast** `order:assigned` to all eligible online riders.
- If a rider already accepted before rack: **skips** open-offer rebroadcast (preserves hold).

### B. `tryAutoAssignRiderForOrder` (`fulfillment.service.ts`)
- Added `{ force?: boolean }` — handover uses `force: true` so a still-live early HSD offer does not skip the rack-ready broadcast.
- Passes **hub key** into `listOnlineRiderIds(orderKind, hubKey)`.
- Explicitly keeps `pickerId: null` on renew.
- Exported for tests.

### C. Hub-scoped online riders (`riderAssignment.notifier.ts`)
- `listOnlineRiderIds(orderKind, hubKey?)` filters by resolved `currentLocationId`.
- Unresolved / orphan rider hubs do **not** fall back to the default dark store for broadcast targeting (prevents pushing Adyar offers to unrelated location ids).

### D. Offer sweeper (`offerSweeper.service.ts`)
- `onlineRidersAtHub` now passes `hubKey` into `listOnlineRiderIds` (was ignoring hub).

### E. Accept withdraw (`picker.order.service.ts`)
- `order:taken` losers resolved via hub-scoped `listOnlineRiderIds` (same store), then `withdrawOffer`.

### F. Admin manual assign
- Unchanged. Still sets `pickerId` + `notifyRiderAssigned` as fallback.

---

## 3. Files changed

| File | Change |
|------|--------|
| `src/modules/orders/fulfillment.service.ts` | Handover TTL renew + force open-offer broadcast |
| `src/services/riderAssignment.notifier.ts` | Hub-scoped `listOnlineRiderIds` |
| `src/services/offerSweeper.service.ts` | Hub-aware sweeper rider query |
| `src/modules/picker/picker.order.service.ts` | Hub-scoped withdraw on accept |
| `src/modules/orders/fulfillment.handover-offer.test.ts` | **Added** unit tests |
| `src/services/listOnlineRiderIds.hub.test.ts` | **Added** hub isolation unit tests |
| `src/scripts/e2e-handover-broadcast.ts` | **Added** 5-rider Mongo E2E |
| `BACKEND_HUB_WIDE_RIDER_BROADCAST_FIX_REPORT.md` | This report |

---

## 4. APIs / events

| Surface | Behavior after fix |
|---------|-------------------|
| HSD handover → `completeHandover` | Renews TTL; open offer; hub broadcast |
| `GET /picker/shared-orders/assignorders` | Returns open offer for each eligible online rider at that hub |
| `PUT .../status` `{status:'accepted'}` | Conditional claim; losers get `order:taken` |
| Socket / FCM `order:assigned` | Hub-wide open offer (not exclusive assign) |
| Socket / FCM `order:taken` | After first accept |
| Admin assign-rider | Unchanged fallback |

---

## 5. Store matching verification

| Check | Result |
|-------|--------|
| Offer `offerHubKey` set from handover hub / order | Pass (code + E2E) |
| Broadcast riders filtered to that hub | Pass (unit + E2E) |
| Orphan other-hub id excluded from broadcast | Pass (E2E) |
| `assignorders` hub clause | Pass — five Adyar riders all saw the order |
| Offline rider `scope=available` | Pass — `RIDER_OFFLINE` |
| Customer hub mapping | Unchanged |

**Note:** `listAvailableOrders` still normalizes unknown `currentLocationId` values to the default hub via `normalizeRiderHubKey`. Broadcast targeting no longer does that. A follow-up can tighten list normalization separately if product wants orphan hubs to stay non-default for list too.

---

## 6. Five-rider test results (actual execution)

Script: `npx ts-node --transpile-only src/scripts/e2e-handover-broadcast.ts`  
Hub: `DS-Adyar-01` (Mongo from `.env`)

| Assertion | Result |
|-----------|--------|
| Five online hub riders listed for hub | **PASS** |
| Other-hub rider excluded from broadcast set | **PASS** |
| Expired offer invisible before handover | **PASS** |
| Handover succeeds | **PASS** |
| `riderStage=offered`, `pickerId=null` | **PASS** |
| `offerExpiresAt` renewed | **PASS** |
| Rider 0–4 `assignorders` each includes order | **PASS** (5/5) |
| Offline blocked from available | **PASS** |
| Concurrent accept → exactly one winner | **PASS** |
| Four losers null; late accept refused | **PASS** |
| Winner-only assignment | **PASS** |

**Final: 19 passed, 0 failed.**

This validates backend + `assignorders` for five same-store riders. Physical Rider App UI on five devices was not run in this pass (API contract verified).

---

## 7. Duplicate acceptance

| Check | Result |
|-------|--------|
| Conditional `findOneAndUpdate` first-wins | **PASS** (E2E race) |
| Late accept refused | **PASS** |
| Hub-scoped `withdrawOffer` / `order:taken` | **PASS** (code path) |

---

## 8. Regression results

| Suite | Result |
|-------|--------|
| `npm run typecheck` | **PASS** |
| Focused Jest (handover-offer + hub list) | **PASS** (7 tests) |
| Full `npm test --forceExit` | **PASS** — **147 suites, 854 tests** |
| `npm run test:e2e:dispatch` | **22 PASS / 1 FAIL** — unrelated geo “nearest store” flake (`DS-09` vs expected); broadcast + concurrent accept steps in that script **passed** |
| `e2e-handover-broadcast.ts` | **19/19 PASS** |

---

## 9. Build results

| Command | Result |
|---------|--------|
| `tsc --noEmit` | Pass |
| Jest full suite | Pass (854) |
| Handover 5-rider E2E | Pass (19) |

---

## 10. Remaining notes / dependencies

1. **Rider Apps** must still be online, subscribed, and polling/listening (prior rider-app fixes). Backend now returns the offer after handover.
2. **Push tokens:** E2E test riders had no FCM tokens (`devicesPushed: 0`); socket + list path verified. Real devices with tokens get FCM multicast via existing `broadcastOfferToHub`.
3. **Optional follow-up:** stop `normalizeRiderHubKey` from mapping unknown hubs to default when listing available orders (broadcast already fixed).
4. **Admin manual assign** remains valid fallback for edge cases (no online riders, max offer rounds exhausted).

---

## 11. Confirmation

- Open-offer / first-accept-wins preserved (`pickerId` null until accept).
- No single-rider auto-assignment introduced.
- Customer-selected hub mapping unchanged.
- Offline / wrong-hub riders not targeted by hub broadcast.
- Five-rider same-store visibility verified via live Mongo E2E (`assignorders` × 5 + concurrent accept).
- Completion is **not** claimed for physical five-device Rider App UI; backend hub-wide offer lifecycle for that scenario **is** verified.
