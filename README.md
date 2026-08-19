# selorg-service

Modular TypeScript rewrite of `selorg-backend-v1.2` (the legacy Express/Mongoose monolith).
Same MongoDB data model and business logic, restructured into a per-feature module layout
with Zod validation. This is a **long-running, module-by-module port** — the legacy backend
has ~20 sub-apps (customer-backend, admin, darkstore, picker, rider, rider_v2, warehouse,
finance, logistics, merch, production, vendor, staff, support, support-chat, hhd) and is not
being ported all at once.

## Structure

```
src/
  config/       env config (env.ts), permissions (RBAC), cors, otp/sms provider config, swagger
  database/     mongoose.ts (connection/pool), redis.ts (optional, in-memory fallback)
  middleware/   auth (admin JWT + customer JWT), cache, error (+ response envelope), validate (Zod)
  modules/
    <feature>/
      <feature>.routes.ts
      <feature>.controller.ts
      <feature>.service.ts
      <feature>.repository.ts
      <feature>.model.ts
      <feature>.validation.ts   (Zod schemas)
  services/     cross-cutting: sms, email, audit, s3, geocoding, webpush
  types/        express.d.ts (Request augmentation), common.ts (API response shapes)
  utils/        AppError, auth (JWT/OTP/token-blocklist), cache, logger, response,
                catalogHygiene, customerDisplay
  app.ts, server.ts
```

## Ported so far

- **Scaffold**: config, database (Mongoose + optional Redis), middleware, cross-cutting
  services, app/server bootstrap.
- **modules/**: `auth` (OTP login/resend/logout/phone-link), `legal` (docs + config +
  admin CRUD), `faq` (list/feedback + admin CRUD), `banners` (banner-by-id with nested
  product resolution), `onboarding` (pages/status + admin CRUD/reorder/upload), `user`
  (profile/avatar/password), `addresses` (CRUD + geocoding enrichment), `notifications`
  (inbox + preferences + push tokens — absorbed 3 legacy controllers mounted under one
  legacy route). All 10 verified end-to-end against a throwaway local MongoDB.
- **modules/products`, `modules/categories`**: **schema only** — Mongoose models ported
  faithfully, but service/controller/routes are deliberately deferred (see below).

## Not yet ported

- **Catalog business logic** (`products`/`categories` controllers, ~1300 lines of taxonomy/
  media-enrichment/dedup utilities in the legacy code) — deferred to its own focused session,
  see project memory for why.
- Everything downstream of catalog: cart, orders, payments, coupons, wallet, refunds, search,
  home/bootstrap/sections/collections/pages, support, delivery, locations, store.
- Every other legacy sub-app: admin, darkstore, picker, rider, warehouse, finance, logistics,
  merch, production, vendor, staff, support-chat, hhd.

## Notable deliberate differences from the legacy backend

- `req.user` is dashboard/admin auth; customer auth is `req.customer` (the legacy code
  overloaded `req.user` for both, which isn't type-safe in a unified codebase).
- SMS/email provider config is env-only — the legacy `src/config.json` file-based vendor
  config was dropped in favor of env vars (see `.env.example`).
- Validation is centralized via Zod schemas (`<feature>.validation.ts`) + `middleware/validate.middleware.ts`,
  replacing ad-hoc inline checks.
- WebSocket broadcast (Socket.IO admin notifications) and the admin System Logs ring-buffer
  transport were not ported yet — they're infrastructure pieces that belong with the admin
  module, not the auth module.

## Local development

```bash
cp .env.example .env   # fill in MONGO_URI, JWT_SECRET, CUSTOMER_JWT_SECRET at minimum
npm install
npm run dev             # ts-node-dev on src/server.ts
npm run typecheck
```
