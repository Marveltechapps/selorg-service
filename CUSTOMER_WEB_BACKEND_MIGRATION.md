# Customer Web App backend migration

Date: 28 Sep 2026

Source backend: `Selorg Ai/selorg-service Ai`  
Target backend: `Selorg Final/selorg-service`  
Customer Web App: `Selorg Final/Selorg-webapp`  
Database used by the running target: `selorg_test_02` (live MongoDB, not fixtures)

The Customer Web App talks only to `/api/v1/customer/*` plus Socket.IO path `/customer-socket.io`. The target already mounted that surface. This migration ports the behavioral gaps the web app depends on. Picker, rider, HHD, darkstore, staging-rack, and admin scope code on the target was left in place.

## What was already on the target

These customer modules and routes already existed and were not replaced: auth OTP login, profile, addresses (including label upsert), locations, store assign, home, categories, products, search, cart, coupons, orders, Worldline payments, wallet, notifications, refunds, support tickets, delivery estimate/fee/slots, legal, FAQ, onboarding, collections, CMS pages, bootstrap, app-config, invoice, and `/customer-socket.io`.

## What was migrated into the target

| Area | Change |
| --- | --- |
| Account deletion | `POST /api/v1/customer/auth/account/delete/send-otp` and `.../confirm`. OTP purpose `delete_account`. Blocks deletion while an order is open or the wallet still has a balance. |
| Login identity | Phone lookup matches `9876543210`, `91…`, and `+91…` so an existing customer is not duplicated. |
| Admin boundary | Customer-shaped JWTs are rejected on admin auth. Target location `scope` handling was kept. |
| Checkout integrity | `order-pricing-guard` and `order-placement-lock`. Create-order and Worldline session reject client prices (HTTP 429). Server stores `pricingLock` on `customer_orders`. Worldline complete/return refuses an amount that does not match the locked payable. Zero catalog prices are rejected. Receiver name/phone are stored on the order. |
| Duplicate placement | In-flight placements are limited (local slot + `order_placement_locks`). |
| Home and catalog | Home section and collection products attach live sellable stock. Banner create/update/delete registers or removes the banner on the home section. Search and PDP hide `inactive`/`draft`. Search also matches description, highlights, and meta. |
| Wallet | Credits use an atomic `$inc` and roll back on a duplicate ledger row. |
| Refunds | Lookup accepts either order id or order number. |
| Coupons | Admin status `active` / `paused` / `expired` stays in sync with `isActive`. |
| Realtime | Customer sockets join an order room only when the order belongs to that user. `notification:created` is emitted when an inbox row is written. Rider GPS is emitted as `rider:location` when the picker app posts a location ping. |

## Intentionally not copied

| Source-only item | Why it stayed out |
| --- | --- |
| `delivery-stalls`, `/api/v1/stall-app`, bulk delivery admin | Ops dashboards, not the Customer Web App. |
| `ipBlock` in place of the API rate limiter | Target keeps its existing rate limit. |
| Removing `location-registry`, staging racks, HHD admin, offer sweeper, rider-assignment notifier, delivery chat, scope middleware | Those are target features used by other apps. |
| Source address service (drops label upsert) | Target already updates an address when the same label is saved again. |
| Wholesale replace of `orders.service.ts` / `fulfillment.service.ts` / `order-lifecycle.ts` | Target order placement already sets `offerHubKey` and releases fulfillment for COD/wallet. Replacing it would drop rider dispatch. |
| Admin order note / reassign / contact / refund routes | Not called by the web app. |
| CORS rewrite that rejects a missing `Origin` less loosely | Local and LAN web app origins are already allowed. |

No mock routes, hardcoded catalog payloads, or dummy customers were added.

## Frontend

`Selorg-webapp` already resolves the API to `http://127.0.0.1:3333` when `NEXT_PUBLIC_API_BASE_URL` is unset (`src/services/api.ts`). The target server is listening on `0.0.0.0:3333`. No service path was changed, so the web app did not need a client rewrite. There is no remaining call to the `selorg-service Ai` process.

Socket path remains `/customer-socket.io`.

## Models

| Model | Collection / notes | Action |
| --- | --- | --- |
| Customer user + OTP session | existing auth collections | OTP `purpose` enum gained `delete_account`. Compatible with existing rows (`login` default). |
| Customer address | existing | Unchanged. Target label-upsert kept. |
| Order | `customer_orders` | Added optional `customerName`, `customerPhone`, `pricingLock`. Existing orders stay valid. |
| Order placement lock | `order_placement_locks` | New. Short-lived slot counter only. Not a second order collection. |
| Product, category, home section, banner, coupon, wallet, notification, refund, cart | existing | No new collections. Stock and search filters read the same product documents. |

## API matrix

Prefix for every row is `/api/v1/customer` unless noted. Current and target paths are the same. Frontend path updates were not required.

| Customer Web feature | API | Method | Current backend | Target backend | Frontend updated | DB / model | Status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Send OTP | `/auth/send-otp` | POST | auth.service | same + phone variants | already on target | OTP session, CustomerUser | UPDATED |
| Verify OTP | `/auth/verify-otp` | POST | auth.service | same + phone lookup | already on target | CustomerUser | UPDATED |
| Resend OTP | `/auth/resend-otp` | POST | auth.routes | same | already on target | OTP session | ALREADY EXISTS |
| Logout | `/auth/logout` | POST | auth.routes | same | already on target | token blocklist | ALREADY EXISTS |
| Link phone | `/auth/link-phone/send-otp`, `/verify-otp` | POST | auth.routes | same | already on target | CustomerUser | ALREADY EXISTS |
| Delete account | `/auth/account/delete/send-otp`, `/confirm` | POST | auth.service | ported | already on target | CustomerUser, addresses, cart, wallet, notifications | MIGRATED |
| Profile | `/user/profile` | GET, PUT | user module | same | already on target | CustomerUser | ALREADY EXISTS |
| Addresses | `/addresses`, `/addresses/:id`, `/addresses/:id/default` | GET, POST, PUT, DELETE, POST | addresses module | same (label upsert kept) | already on target | CustomerAddress | ALREADY EXISTS |
| Location suggestions / reverse / place / approximate | `/locations/*` | GET | locations + geocoding | same + location registry kept | already on target | Google geocoding, location registry | ALREADY EXISTS |
| Store assign + inventory | `/store/assign`, `/store/:id/inventory` | POST, GET | store module | same | already on target | DarkStore, StoreInventory | ALREADY EXISTS |
| Home | `/home` | GET | home module | same | already on target | Home sections, banners | ALREADY EXISTS |
| Home product rails | `/sections/:key/products` | GET | home.controller | live stock attached | already on target | HomeSection, Product | UPDATED |
| Banners on home | via `/home` (admin banner writes register the slot) | — | banners.service | register/unregister ported | already on target | Banner, HomeSectionDefinition | MIGRATED |
| Categories | `/categories` | GET | categories | same | already on target | Category | ALREADY EXISTS |
| Category products + subcategories | `/categories/:slug/products` | GET | categories | same | already on target | Category, Product | ALREADY EXISTS |
| Search | `/products/search` | GET | products | hides inactive/draft, wider text match | already on target | Product | UPDATED |
| Search suggestions / trending | `/products/search/suggestions`, `/trending` | GET | products | suggestions hide inactive/draft | already on target | Product | UPDATED |
| Product detail | `/products/:id` | GET | products | inactive/draft hidden | already on target | Product | UPDATED |
| Collections | `/collections/:slug` | GET | collections | live stock attached | already on target | Collection, Product | UPDATED |
| Cart | `/cart`, `/cart/items`, `/cart/clear`, `/cart/merge` | GET, POST, PUT, DELETE | cart | same | already on target | Cart | ALREADY EXISTS |
| Coupons list + validate | `/coupons`, `/coupons/validate` | GET, POST | coupons | status/isActive sync on admin update | already on target | PricingCoupon | UPDATED |
| Create order | `/orders` | POST | orders.service | placement lock, price guard, receiver fields, pricingLock | already on target | customer_orders, order_placement_locks | MIGRATED |
| Order list / active / detail | `/orders`, `/orders/active`, `/orders/:id` | GET | orders | same | already on target | customer_orders | ALREADY EXISTS |
| Cancel / reorder / rate / tracking / invoice | `/orders/:id/*` | POST, GET | orders + invoice | same | already on target | customer_orders | ALREADY EXISTS |
| Worldline session / complete / status / abort | `/payments/worldline/*` | POST, GET | worldline.service | amount must match pricing lock | already on target | WorldlinePayment, customer_orders | UPDATED |
| Wallet balance / transactions / top-up session | `/wallet/*` | GET, POST | wallet | atomic credit | already on target | CustomerWallet, WalletTransaction | UPDATED |
| Notifications | `/notifications`, preferences, read, unread, delete | GET, PUT, DELETE | notifications | live `notification:created` | already on target | Notification | UPDATED |
| Refunds | `/refunds`, `/refunds/request`, `/refunds/:id` | GET, POST | refunds | order id or order number | already on target | Refund request | UPDATED |
| Support tickets | `/support/tickets` | GET, POST | support | same | already on target | Support ticket | ALREADY EXISTS |
| Delivery ETA / fee / slots | `/delivery/estimate`, `/fee`, `/slots` | GET | delivery | same | already on target | delivery config | ALREADY EXISTS |
| Legal / FAQ / onboarding / CMS page | `/legal/*`, `/faq`, `/onboarding/*`, `/pages/:slug` | GET, POST | content modules | same | already on target | Legal, FAQ, Onboarding, Page | ALREADY EXISTS |
| Bootstrap + app config | `/bootstrap`, `/app-config` | GET | bootstrap, app-config | same | already on target | App config | ALREADY EXISTS |
| Order + notification socket | `/customer-socket.io` | WS | orderRealtime | ownership check, inbox event, rider GPS | already on target | customer_orders, Notification | UPDATED |
| Wishlist | — | — | none | none | n/a | none | NOT REQUIRED |
| Product reviews | — | — | web app has no review API | order rating only (`/orders/:id/rate`) | n/a | order rating fields | NOT REQUIRED |
| Stall / bulk delivery admin | `/api/v1/stall-app`, delivery-admin | — | source only | not copied | n/a | n/a | NOT REQUIRED |

## Tests

Against the running target on port 3333 and database `selorg_test_02`:

| Check | Result |
| --- | --- |
| `GET /home`, `/categories`, `/bootstrap`, `/app-config`, `/products/search`, `/locations/approximate`, `/delivery/slots`, `/legal/config`, `/faq`, `/onboarding/pages`, `/coupons`, `/sections/hero/products` | 200, live catalog (not fixtures) |
| `POST /store/assign` for a Chennai coordinate | 200, serviceable |
| `GET /products/:id` (Cow Milk) | 200 |
| `GET /categories/fruits/products` | 200, products and 6 subcategories |
| `POST /auth/send-otp` for the configured test mobile | 200, `deliveryStatus: sent` |
| Wrong OTP | 400 |
| Correct OTP | 200, access token issued |
| Authenticated profile, addresses, cart, orders, active order, wallet, notifications, coupons, refunds | 200 |
| Create order with a client `price` field | 429 |
| Garbage bearer token | 401 `AUTH_TOKEN_INVALID` |
| Unauthenticated orders, cart, profile, delete-account | 401 |
| Jest `order-pricing-guard` and `order-placement-lock` | 6 tests passed |
| Browser `http://127.0.0.1:3000` | Home rendered live banners, coupons (FLAT30, FREEDEL, …), and product rails |
| Browser `/category/fruits` | Subcategories (Native Fruits, Banana Varieties, Premium Fruits, …) and priced products |

Not executed end to end in this pass: a Worldline capture (that charges a real card), creating/editing/deleting a saved address on the test account (routes responded; a write would mutate the shared test user), and a picker GPS ping while a browser order-tracking screen was open. The GPS emit is wired from `trackLocation` to `rider:location`.

## Remaining blockers

None of the Customer Web App API dependencies are missing from the target.

A live card payment still depends on Worldline merchant env (`WORLDLINE_*`) already configured on this server. The session, complete, abort, and status routes are present and now refuse a mismatched amount.

## Confirmation

Every API used by `Selorg-webapp/src/services` was traced to a target route. The only route the target lacked was account-deletion OTP, and that is now implemented. Catalog, auth, cart, coupons, wallet, notifications, and order reads were exercised against the real database. The web app is already aimed at this backend on port 3333.
