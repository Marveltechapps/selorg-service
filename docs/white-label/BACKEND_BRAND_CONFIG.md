# Backend brand configuration (white-label)

`selorg-service` is one codebase that runs as **independent deployments per brand**:

| | Selorg | Sodakku |
|---|---|---|
| `APP_BRAND` | `selorg` (also the default when unset) | `sodakku` |
| Env template | `.env.example` | `.env.sodakku.example` |
| MongoDB | Selorg cluster / database | Sodakku cluster / database |
| Redis | Selorg Redis (keys unprefixed, as before) | Sodakku Redis (keys prefixed `sodakku:`) |
| S3 / CDN | Selorg buckets (historical fallbacks kept) | Sodakku buckets (no fallbacks; all required) |
| Secrets, payment, SMS, email, Firebase | Selorg accounts | Sodakku accounts |

The brand is chosen **only** by the deployment's `APP_BRAND` environment variable. No request
header, query parameter, body field, cookie or token claim can select or change a brand, so a
client can never reach another brand's database or infrastructure.

## 1. Brand registry: `src/config/brand.ts`

A typed `BrandProfile` per brand holds brand-owned, **non-secret** values:

| Field | Used for |
|---|---|
| `displayName`, `appNames.*`, `walletLabel` | Customer/rider/HHD/HSD app names, wallet labels, notification copy |
| `domains.primary / customerWebUrl / apiBaseUrl / adminOrigins` | CORS defaults and auto-allowed origins, payment redirect fallbacks and open-redirect allowlist, Swagger |
| `contact.*` | Support email and phone, workforce support, default sender and reply-to, VAPID contact, placeholder emails |
| `legal.entityName / registeredAddress` | Invoice seller block |
| `storeListings.*`, `upiMerchantName` | App-config defaults |
| `operations.*`, `messaging.*`, `fileNamePrefix` | Darkstore and warehouse fallback names, default SMS OTP template, web-push title, export file names |
| `bucketFallbacks` | S3 bucket names used only when the bucket env var is unset (`null` = required) |
| `infrastructure.localMongoUri / redisKeyPrefix / socketIoChannel / markers` | Local dev DB, Redis namespace, Socket.IO channel, cross-brand detection markers |
| `emailPalette` | Colour substitutions for brand email HTML |
| `pendingApprovals` | Content still awaiting approval (production refuses while non-empty) |

Helpers: `getBrand()`, `brandBucketFallback(role)`, `brandText(text)` (re-brands Selorg-authored
prose; **identity for Selorg**), `brandEmailHtml(html)`, `brandCustomerWebHostPattern()`,
`brandHttpsOriginPattern()`, `brandWorldlineReturnUrl()`.

### Selorg compatibility
Every Selorg value equals the literal it replaced. `src/config/__fixtures__/selorg-brand-baseline.json`
was captured from the code before the white-label work (tag `sodakku-wl-baseline`).
`brand.selorg-baseline.test.ts` asserts byte-identical Selorg output with `APP_BRAND` unset and with
`APP_BRAND=selorg`. It covers the email templates, legal policies, payment redirects, CORS, wallet
labels and Swagger.

These identifiers are **intentionally unchanged** for every brand (data or API contracts):
`selorg_wallet` (stored payment-method id), `x-selorg-client` (request header), `selorg_admin_token`
(cookie), `selorg:jobs:leader` (lock key; prefixed per brand by Redis), `selorg-service` (log and
health service name), `X-Selorg-*` response headers, the `selorg-payment:` hash seed, and the
`@selorg.internal` placeholder emails.

### Supplying approved Sodakku values
Edit the `SODAKKU` profile in `src/config/brand.ts`. Replace every `SODAKKU_PLACEHOLDER` and
`sodakku-placeholder.invalid` value, set `emailPalette`, and empty `pendingApprovals` once the
legal policy text, colours and assets are approved. If Sodakku needs its own policy wording rather
than the mechanical rebrand, add Sodakku-specific policy defaults. Until then, a production Sodakku
process refuses to start and lists exactly which fields are pending.

## 2. What is brand-scoped

| Area | Behaviour |
|---|---|
| CORS (`config/cors.ts`) | Production defaults = brand admin origins; always-allowed HTTPS origins = brand domain. Sodakku never auto-allows `*.selorg.com`. |
| Payments (`payments/paymentRedirectUrls.ts`) | Web and API return fallbacks and the checkout-origin allowlist come from the brand. A client-sent Selorg origin is rejected on Sodakku. |
| S3 | All bucket fallbacks go through `brandBucketFallback`. Sodakku throws `Set AWS_S3_BUCKET_...` instead of using any default. |
| Redis (`database/redis.ts`) | Brand `keyPrefix` (Selorg: none). SCAN callers prefix patterns and strip results. Socket.IO adapter channel per brand. |
| MongoDB | Local fallback URI per brand. Production always uses `MONGO_URI`; a brand marker binds the DB (section 3). |
| Email (`services/email.service.ts`) | Default sender, reply-to and app name per brand. `dispatch()` re-brands every outgoing email for non-Selorg brands. |
| SMS / WhatsApp / push | Default OTP template, web-push title and VAPID contact per brand. Sender ids and templates come from env (validated). |
| Legal / invoice / app-config | Invoice seller, policy defaults, store URLs, support contacts, UPI merchant name. |
| JWT / OTP | Secrets are env-only. Sodakku production requires dedicated `CUSTOMER_JWT_SECRET` and `PICKER_JWT_SECRET` that differ from `JWT_SECRET`. |

## 3. Isolation guards: `src/config/brand-isolation.ts`

1. **Environment** (inside `validateEnvironment()`; fatal in production, warnings elsewhere)
   - Unknown `APP_BRAND` is always fatal. Unset `APP_BRAND` in production only warns (Selorg default), so
     existing Selorg deployments keep starting. **Recommended:** set `APP_BRAND=selorg` on Selorg production.
   - None of `BRAND_SCOPED_ENV_VARS` may contain another brand's marker. This covers Mongo, Redis, buckets,
     CDN, public URLs, CORS, Worldline URLs, Firebase project, senders, SMS sender and template, and app
     names. The check runs in both directions.
   - Sodakku: no placeholders, no pending approvals, and every variable in `NON_DEFAULT_BRAND_REQUIRED_ENV`
     set.
   - Optional `FOREIGN_SECRET_FINGERPRINTS`: SHA-256 digests of the other brand's secrets. Generate them with
     `npx tsx src/scripts/brand-secret-fingerprints.ts` on the other brand's host. A matching secret is
     fatal; the secret itself is never stored.
2. **MongoDB marker** (`platform_brand_marker` collection, after connect)
   - A DB marked for another brand is fatal for any brand.
   - Selorg: read-only, never writes. A marker read error only warns.
   - Sodakku in strict mode (production, or `BRAND_ISOLATION_STRICT=true`): an unmarked DB is fatal. To
     claim the new, empty Sodakku DB, start once with `BRAND_DB_BOOTSTRAP=true`, then remove the flag. The
     claim is refused if `customer_users` or `customer_orders` already hold documents.
3. **Redis** (after warm-up): a Redis holding another brand's job-leader lock is fatal for Sodakku in
   strict mode. Selorg only logs it, so a Sodakku mistake cannot stop Selorg.

## 4. Environment variables

- **Selorg:** `.env.example` (unchanged apart from the new `APP_BRAND`, `FOREIGN_SECRET_FINGERPRINTS` and
  `BRAND_ISOLATION_STRICT` entries).
- **Sodakku:** `.env.sodakku.example` lists every variable that must point at Sodakku-owned resources.
  Brand-neutral tuning variables are documented in `.env.example`.

New variables:

| Variable | Brands | Purpose |
|---|---|---|
| `APP_BRAND` | both | `selorg` or `sodakku`; deployment brand |
| `FOREIGN_SECRET_FINGERPRINTS` | both (optional) | SHA-256 of the other brand's secrets |
| `BRAND_ISOLATION_STRICT` | both (optional) | Enforce DB marker and Redis checks outside `NODE_ENV=production` |
| `BRAND_DB_BOOTSTRAP` | Sodakku, first start only | Claim the new empty Sodakku database |

## 5. First Sodakku deployment (outline)
1. Provision Sodakku-only MongoDB, Redis, S3 buckets with an IAM user, a Firebase project, a Worldline
   merchant, SMS/DLT and email accounts.
2. Fill the deployment secret store from `.env.sodakku.example`, generating new secrets. Add the Selorg
   fingerprints.
3. Replace the placeholders in the Sodakku brand profile with approved values (code change, reviewed).
4. Start once with `BRAND_DB_BOOTSTRAP=true` and confirm the log line "database claimed for brand
   sodakku". Remove the flag and restart.
5. Run the Sodakku isolation tests and the staging QA plan before production.

## 6. Tests
- `src/config/brand.test.ts`: registry, parsing, patterns, `brandText`.
- `src/config/brand.selorg-baseline.test.ts`: Selorg byte-identical regression guard.
- `src/config/brand.sodakku-isolation.test.ts`: Sodakku never uses Selorg CORS, redirects, buckets or copy.
- `src/config/brand-isolation.test.ts`: env, Mongo marker and Redis guards; the env template.
- `src/database/redis-brand.test.ts`: Redis prefixing.
