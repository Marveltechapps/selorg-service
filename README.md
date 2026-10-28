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
- **Entire customer-backend sub-app** (all of legacy's `src/customer-backend/`): auth, legal,
  faq, banners, onboarding, user, addresses, notifications, products, categories, cart,
  orders, payments, coupons, wallet, refunds, invoice, support — all wired into `app.ts`
  under `/api/v1/customer/*`, tsc-clean, smoke-tested against a throwaway local MongoDB.
  See [[project_selorg_service_migration]] memory for the full per-module changelog and
  deliberate deviations from legacy.
- **admin sub-app, partial** (mounted at `/api/v1/admin/*`): auth/RBAC core (login/logout +
  login lockout + audit trail, user directory CRUD + email-OTP-verified creation, roles CRUD
  + templates + import/export + permission-matrix editor, permissions CRUD + matrix view),
  plus master data (cities/zones/vehicle-types/sku-units CRUD) and store/warehouse config
  (stores/warehouses CRUD, stats), integrations manager (integration CRUD-lite + webhooks +
  API keys + request logs + stats, with 7 default integrations auto-seeded on first read),
  and activity-log viewers (sessions, access-logs, audit-logs — all thin views over the
  shared AuditLog collection). Staff CRUD and rider master-data are deliberately deferred to
  the future warehouse/rider sub-app phases (depend on models that don't exist yet). tsc-clean, smoke-tested.

## Mounted modules

The admin, customer, darkstore, picker, rider, warehouse, finance, logistics, merch,
production, vendor, and HHD routers are mounted from `src/app.ts`. Search, home,
support chat, and the customer payment routes are mounted there as well. Treat an
older "not yet ported" list as obsolete; confirm a route in `src/app.ts` before
assuming it is missing.

## Notable deliberate differences from the legacy backend

- `req.user` is dashboard/admin auth; customer auth is `req.customer` (the legacy code
  overloaded `req.user` for both, which isn't type-safe in a unified codebase).
- SMS/email provider config is env-only — the legacy `src/config.json` file-based vendor
  config was dropped in favor of env vars (see `.env.example`).
- Validation is centralized via Zod schemas (`<feature>.validation.ts`) + `middleware/validate.middleware.ts`,
  replacing ad-hoc inline checks.
- Socket.IO is mounted for admin notifications and for customer, rider, and HHD order events.

## Local development

```bash
cp .env.example .env   # fill in MONGO_URI, JWT_SECRET, CUSTOMER_JWT_SECRET at minimum
npm install
npm run dev             # tsx watch on src/server.ts
npm run typecheck
```
