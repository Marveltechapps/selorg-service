/**
 * API → module policy for every dashboard endpoint. `rbacGuard` evaluates the first entry whose
 * pattern matches the path (relative to `/api/v1`). This is the one place API access is decided:
 * the action comes from the HTTP method or the path verb, and the caller needs that action on at
 * least one of the listed modules. `read` widens GET access for pages that only look data up.
 */
import type { RbacAction } from './rbac';

export type ReadAccess = string[] | 'any';

export interface RoutePolicy {
  pattern: RegExp;
  /** Modules that own the endpoint. A function receives the regex match (e.g. `ops-routes/:route`). */
  modules?: string[] | ((match: RegExpExecArray) => string[]);
  /** Extra modules (or any signed-in dashboard user) allowed to read. */
  read?: ReadAccess;
  /** Forces one action regardless of method/verb. */
  action?: RbacAction;
  /** Any authenticated dashboard user, whatever the method (own identity, own preferences). */
  anyAuthenticated?: boolean;
  /** Not enforced here — the route authenticates itself (login, device and rider APIs). */
  skip?: boolean;
}

const DELIVERY = ['riders', 'deliveries', 'bd-overview', 'bd-queue', 'bulk-orders', 'bd-batches', 'bulk-dispatch', 'bd-stops', 'bd-route', 'bd-track', 'bd-ops', 'bd-exceptions', 'vehicles', 'zones'];
const WAREHOUSE = ['wh-create', 'wh-products', 'wh', 'wh-inv', 'inbound', 'inbound-asn', 'wh-approvals', 'transfers', 'wh-transfer', 'wh-transfer-approve', 'wh-audit', 'wh-users', 'vendors'];
const DARKSTORE = ['ds-overview', 'ds-orders', 'stores', 'ds-users', 'ds-products', 'store-inv', 'ds-request', 'racks', 'ds-receive', 'ds-audit'];
const REPORTS = ['rpt-overall', 'rpt-sales', 'rpt-ops', 'rpt-people', 'rpt-customer', 'reports'];
const STALLS = ['stall-overview', 'stall-areas', 'stalls', 'stall-staff', 'stall-conv', 'stall-orders', 'stall-ads', 'stall-samples', 'stall-incentives', 'stall-earnings'];
const SUPPORT_QUEUES = ['support', 'rider-support', 'picker-support'];
const ORDER_READERS = ['customers', 'support', 'returns', 'payments', 'picking', 'bags', 'riders', 'deliveries', 'ds-orders', 'exceptions', 'rider-support', 'picker-support'];
const PICKER_PEOPLE = ['picker-dir', 'picker-approvals'];
const PICKER_READERS = ['orders', 'picking', 'roster', 'ds-orders', 'picker-support', 'picker-earn', 'shifts', 'riders', 'rpt-people'];
const RIDER_PEOPLE = ['rider-dir', 'riders'];
const RIDER_READERS = ['orders', 'deliveries', 'rider-support', 'roster', 'bd-ops', 'ds-orders', 'rider-approvals', 'rider-earn', 'bulk-orders', 'bd-queue', 'bd-batches', 'rpt-people'];
const PRODUCT_READERS = ['ds-products', 'wh-products', 'promotions', 'mastersheet', 'barcodes', 'store-inv', 'wh-inv', 'orders', 'cms-home', 'categories', 'bulk-orders', 'stall-samples', 'stall-ads'];

/** Delivery & container-stall resource mounts (delivery-stalls/ops-catalog.ts) → page module. */
const OPS_RESOURCES: [RegExp, string][] = [
  [/^\/admin\/deliveries(\/|$)/, 'deliveries'],
  [/^\/admin\/bulk-delivery\/overview(\/|$)/, 'bd-overview'],
  [/^\/admin\/bulk-delivery\/queue(\/|$)/, 'bd-queue'],
  [/^\/admin\/bulk-delivery\/batches\/[^/]+\/stops(\/|$)/, 'bd-stops'],
  [/^\/admin\/bulk-delivery\/batches\/[^/]+\/route(\/|$)/, 'bd-route'],
  [/^\/admin\/bulk-delivery\/batches(\/|$)/, 'bd-batches'],
  [/^\/admin\/bulk-delivery\/trips(\/|$)/, 'bd-track'],
  [/^\/admin\/bulk-delivery\/operators(\/|$)/, 'bd-ops'],
  [/^\/admin\/bulk-delivery\/exceptions(\/|$)/, 'bd-exceptions'],
  [/^\/admin\/fleet\/vehicles(\/|$)/, 'vehicles'],
  [/^\/admin\/bulk-orders\/load-plans(\/|$)/, 'bulk-dispatch'],
  [/^\/admin\/bulk-orders\/consignments(\/|$)/, 'bulk-orders'],
  [/^\/admin\/stalls\/overview(\/|$)/, 'stall-overview'],
  [/^\/admin\/stall-areas(\/|$)/, 'stall-areas'],
  [/^\/admin\/stalls(\/|$)/, 'stalls'],
  [/^\/admin\/stall-employees(\/|$)/, 'stall-staff'],
  [/^\/admin\/(stall-conversions|conversions|interactions)(\/|$)/, 'stall-conv'],
  [/^\/admin\/stall-orders(\/|$)/, 'stall-orders'],
  [/^\/admin\/stall-ads(\/|$)/, 'stall-ads'],
  [/^\/admin\/stall-sample-allocations(\/|$)/, 'stall-samples'],
  [/^\/admin\/stall-incentive-rules(\/|$)/, 'stall-incentives'],
  [/^\/admin\/stall-earnings(\/|$)/, 'stall-earnings'],
];

export const ROUTE_POLICIES: readonly RoutePolicy[] = [
  // Identity & self-service
  { pattern: /^\/admin\/auth(\/|$)/, skip: true },
  { pattern: /^\/admin\/rbac\/catalog$/, anyAuthenticated: true },
  { pattern: /^\/admin\/rbac(\/|$)/, modules: ['roles'] },
  { pattern: /^\/admin\/platform-config\/admin\.notification-prefs$/, anyAuthenticated: true },
  { pattern: /^\/admin\/platform-config\/workspace\.([a-z0-9-]+)$/, modules: (m) => [m[1]!] },

  // System
  { pattern: /^\/admin\/users\/me$/, anyAuthenticated: true },
  { pattern: /^\/admin\/users\/managers$/, modules: ['users'], read: ['wh-users', 'ds-users', 'stall-managers'] },
  { pattern: /^\/admin\/users$/, modules: ['users'], read: ['wh-users'] },
  { pattern: /^\/admin\/users(\/|$)/, modules: ['users'] },
  { pattern: /^\/admin\/(roles|permissions)(\/|$)/, modules: ['roles'] },
  { pattern: /^\/admin\/integrations(\/|$)/, modules: ['integrations'] },
  { pattern: /^\/admin\/(platform-config|app-settings|system|cache|applications|compliance|fraud)(\/|$)/, modules: ['settings'] },
  { pattern: /^\/admin\/(sessions|access-logs|audit)(\/|$)/, modules: ['audit'] },
  { pattern: /^\/admin\/notifications(\/|$)/, modules: ['notifications'] },

  // Analytics (all reads; export is its own action)
  { pattern: /^\/admin\/analytics\/export(\/|$)/, modules: REPORTS, action: 'export' },
  { pattern: /^\/admin\/analytics\/live-exceptions\/[^/]+\/(acknowledge|resolve|escalate)$/, modules: ['exceptions'], action: 'edit' },
  { pattern: /^\/admin\/analytics\/live-exceptions(\/|$)/, modules: ['exceptions'], read: ['dashboard'] },
  { pattern: /^\/admin\/analytics\/scanner-live(\/|$)/, modules: ['scanner'], read: ['dashboard'], action: 'view' },
  { pattern: /^\/admin\/analytics\/revenue(\/|$)/, modules: [...REPORTS, 'dashboard', 'promotions'], action: 'view' },
  { pattern: /^\/admin\/analytics(\/|$)/, modules: [...REPORTS, 'dashboard'], action: 'view' },

  // Customers & support
  { pattern: /^\/admin\/customers\/[^/]+\/(wallet\/credit|reset-password|set-password)$/, modules: ['customers'], action: 'edit' },
  { pattern: /^\/admin\/customers(\/|$)/, modules: ['customers'], read: ['support', 'returns', 'payments'] },
  // Tickets are shared by the customer, rider and picker queues; the controller enforces the ticket's own queue.
  { pattern: /^\/admin\/support\/tickets\/[^/]+\/(notes|close|escalate|redelivery)$/, modules: SUPPORT_QUEUES, action: 'edit' },
  { pattern: /^\/admin\/support\/(tickets|agents)(\/|$)/, modules: SUPPORT_QUEUES, read: ['customers'] },
  { pattern: /^\/admin\/support(\/|$)/, modules: ['support'], read: ['customers'] },
  { pattern: /^\/admin\/support-chat(\/|$)/, modules: ['rider-support', 'picker-support', 'support'] },

  // Orders
  { pattern: /^\/admin\/orders\/[^/]+\/(notes|update-status)$/, modules: ['orders', 'ds-orders'], action: 'edit' },
  { pattern: /^\/customer\/orders\/[^/]+\/update-status$/, modules: ['orders', 'ds-orders'], action: 'edit' },
  { pattern: /^\/admin\/orders(\/|$)/, modules: ['orders', 'ds-orders'], read: ORDER_READERS },

  // Finance
  { pattern: /^\/admin\/finance\/refunds\/[^/]+\/(initiate|mark-completed|complete)$/, modules: ['returns', 'payments'], action: 'refund' },
  { pattern: /^\/admin\/finance\/refunds(\/|$)/, modules: ['returns', 'payments'], read: ['customers', 'support'] },
  { pattern: /^\/admin\/finance\/(approvals|picker-withdrawals|picker-earnings|picker-transactions|picker-attendance)(\/|$)/, modules: ['rider-earn', 'picker-earn'] },
  { pattern: /^\/admin\/finance\/vendor-payments(\/|$)/, modules: ['rider-earn', 'picker-earn', 'payments'] },
  { pattern: /^\/admin\/finance\/rider-cash(\/|$)/, modules: ['payments', 'rider-earn'], read: ['riders'] },
  { pattern: /^\/admin\/finance\/[^/]+\/export$/, modules: ['payments'], action: 'export' },
  { pattern: /^\/admin\/finance\/customer-payments\/[^/]+\/reconcile-cod$/, modules: ['payments'], action: 'approve' },
  { pattern: /^\/admin\/finance(\/|$)/, modules: ['payments'] },

  // Workforce
  { pattern: /^\/admin\/(picker\/)?pickers\/[^/]+\/(approve|reject)$/, modules: ['picker-approvals'] },
  { pattern: /^\/admin\/(picker\/)?pickers\/[^/]+\/(request-info|resubmit)$/, modules: ['picker-approvals'], action: 'edit' },
  { pattern: /^\/admin\/(picker\/)?pickers\/[^/]+\/(documents|bank|upi|face-verification|request-info|resubmit)(\/|$)/, modules: ['picker-approvals'], read: ['picker-dir'] },
  { pattern: /^\/admin\/(picker\/)?pickers\/[^/]+\/(assignment|push|link-hhd|status)$/, modules: PICKER_PEOPLE, action: 'edit' },
  { pattern: /^\/admin\/(picker\/)?pickers(\/|$)/, modules: PICKER_PEOPLE, read: PICKER_READERS },
  { pattern: /^\/admin\/picker\/approvals(\/|$)/, modules: ['picker-approvals'] },
  { pattern: /^\/admin\/picker\/earnings(\/|$)/, modules: ['picker-earn'], read: ['riders', 'rider-earn'] },
  { pattern: /^\/admin\/picker\/(withdrawals|payout-verifications)(\/|$)/, modules: ['picker-earn', 'rider-earn'] },
  { pattern: /^\/admin\/picker\/(ot-requests|shift-change-requests)\/[^/]+\/decision$/, modules: ['roster'], action: 'approve' },
  { pattern: /^\/admin\/picker\/(roster|shifts|ot-requests|shift-change-requests|stores|attendance|devices)(\/|$)/, modules: ['roster', 'shifts'], read: ['picker-dir'] },
  { pattern: /^\/admin\/picker\/agencies(\/|$)/, modules: PICKER_PEOPLE },
  { pattern: /^\/admin\/picker(\/|$)/, modules: PICKER_PEOPLE },
  { pattern: /^\/admin\/(training-videos|picker-config|picker-action-logs)(\/|$)/, modules: PICKER_PEOPLE, read: ['picker-support'] },
  { pattern: /^\/admin\/riders\/earnings(\/|$)/, modules: ['rider-earn'], read: ['riders'] },
  { pattern: /^\/admin\/riders(\/|$)/, modules: RIDER_PEOPLE, read: RIDER_READERS },
  { pattern: /^\/admin\/rider-applications\/[^/]+\/request-info$/, modules: ['rider-approvals'], action: 'edit' },
  { pattern: /^\/admin\/rider-applications(\/|$)/, modules: ['rider-approvals'], read: ['rider-dir'] },
  { pattern: /^\/admin\/config\/earning-rules\/[^/]+\/(approve|schedule)$/, modules: ['earn-rules'], action: 'approve' },
  { pattern: /^\/admin\/config\/earning-rules\/[^/]+\/(submit|resolve|expire)$/, modules: ['earn-rules'], action: 'edit' },
  { pattern: /^\/admin\/config\/earning-rules(\/|$)/, modules: ['earn-rules'], read: ['rider-earn', 'picker-earn'] },
  { pattern: /^\/admin\/config\/shift-templates\/[^/]+\/activate$/, modules: ['shifts'], action: 'publish' },
  { pattern: /^\/admin\/config\/shift-templates\/[^/]+\/duplicate$/, modules: ['shifts'], action: 'create' },
  { pattern: /^\/admin\/config\/shift-templates(\/|$)/, modules: ['shifts'], read: ['roster'] },

  // Locations & master data (reference lists are readable by every dashboard user)
  { pattern: /^\/admin\/(cities|zones)(\/|$)/, modules: ['zones'], read: 'any' },
  { pattern: /^\/admin\/vehicle-types(\/|$)/, modules: ['vehicles'], read: 'any' },
  { pattern: /^\/admin\/sku-units(\/|$)/, modules: ['catalog'], read: 'any' },
  { pattern: /^\/admin\/stores(\/|$)/, modules: ['stores'], read: 'any' },
  { pattern: /^\/admin\/(warehouses|warehouses-legacy)(\/|$)/, modules: ['wh-create'], read: 'any' },
  { pattern: /^\/admin\/warehouse-users(\/|$)/, modules: ['wh-users'] },
  { pattern: /^\/admin\/darkstore-users(\/|$)/, modules: ['ds-users'] },
  { pattern: /^\/admin\/staff(\/|$)/, modules: ['ds-users', 'stores'] },
  { pattern: /^\/admin\/store-warehouse\/inventories(\/|$)/, modules: ['store-inv', 'ds-products'], read: ['ds-request'] },
  { pattern: /^\/admin\/store-warehouse\/warehouse-inventory(\/|$)/, modules: ['wh-inv', 'wh-products'], read: ['ds-request', 'transfers', 'wh-approvals', 'wh-transfer'] },
  { pattern: /^\/admin\/store-warehouse(\/|$)/, modules: ['wh-create', 'stores'] },

  // Delivery & container stalls
  { pattern: /^\/admin\/stall-network\/stalls\/[^/]+\/(status|deactivate)$/, modules: ['stalls'], action: 'edit' },
  { pattern: /^\/admin\/stall-network\/employees\/[^/]+\/(assign|unassign)$/, modules: ['stall-staff'], action: 'edit' },
  { pattern: /^\/admin\/stall-network\/ads\/[^/]+\/publish$/, modules: ['stall-ads'], action: 'publish' },
  { pattern: /^\/admin\/stall-network\/ads\/[^/]+\/end$/, modules: ['stall-ads'], action: 'edit' },
  { pattern: /^\/admin\/stall-network\/ads(\/|$)/, modules: ['stall-ads'] },
  { pattern: /^\/admin\/stall-network\/conversions(\/|$)/, modules: ['stall-conv'] },
  { pattern: /^\/admin\/stall-network\/areas(\/|$)/, modules: ['stall-areas'], read: ['stalls', 'stall-staff', 'stall-overview', 'stall-conv', 'stall-ads'] },
  { pattern: /^\/admin\/stall-network\/stalls(\/|$)/, modules: ['stalls'], read: ['stall-staff', 'stall-areas', 'stall-overview', 'stall-conv', 'stall-ads'] },
  { pattern: /^\/admin\/stall-network\/employees(\/|$)/, modules: ['stall-staff'], read: ['stall-overview'] },
  { pattern: /^\/admin\/ops-routes\/([a-z0-9-]+)\/records\/[^/]+$/, modules: (m) => [m[1]!] },
  { pattern: /^\/admin\/ops-routes\/([a-z0-9-]+)\/(actions|records|records\/[^/]+\/advance)$/, modules: (m) => [m[1]!], action: 'edit' },
  { pattern: /^\/admin\/ops-routes\/([a-z0-9-]+)(\/kpis)?$/, modules: (m) => [m[1]!], action: 'view' },
  { pattern: /^\/admin\/routing\/calculate$/, modules: ['bd-route', 'bd-batches', 'bulk-dispatch'], action: 'view' },
  { pattern: /^\/admin\/stall-orders\/attribute$/, modules: ['stall-orders'], action: 'edit' },
  { pattern: /^\/admin\/stall-incentive-rules\/preview$/, modules: ['stall-incentives'], action: 'view' },
  { pattern: /^\/admin\/stall-earnings\/release$/, modules: ['stall-earnings'], action: 'approve' },
  ...OPS_RESOURCES.map(([pattern, moduleId]): RoutePolicy => ({ pattern, modules: [moduleId] })),
  { pattern: /^\/admin\/bulk-orders\/[^/]+\/(status|payment-status)$/, modules: ['bulk-orders'], action: 'edit' },
  { pattern: /^\/admin\/bulk-orders(\/|$)/, modules: ['bulk-orders'], read: ['bd-queue', 'bulk-dispatch', 'bd-batches'] },
  { pattern: /^\/admin\/container-stalls\/records(\/|$)/, modules: ['stall-records'] },
  { pattern: /^\/admin\/container-stalls(\/|$)/, modules: ['stall-managers'], read: ['stall-records'] },

  // Dark stores & HHD
  { pattern: /^\/admin\/darkstores\/[^/]+\/orders(\/|$)/, modules: ['ds-orders', 'orders'] },
  { pattern: /^\/admin\/darkstores(\/|$)/, modules: ['ds-overview', 'stores'], read: ['ds-orders', 'orders', 'picking', 'bags', 'store-inv', 'racks'] },
  { pattern: /^\/admin\/staging-racks(\/|$)/, modules: ['racks'], read: ['bags', 'picking'] },
  { pattern: /^\/admin\/store-audits\/[^/]+\/submit$/, modules: ['ds-audit'], action: 'approve' },
  { pattern: /^\/admin\/store-audits\/[^/]+\/(cancel|counts)$/, modules: ['ds-audit'], action: 'edit' },
  { pattern: /^\/admin\/store-audits(\/|$)/, modules: ['ds-audit'], read: ['store-inv'] },
  { pattern: /^\/admin\/stock-transfers\/[^/]+\/approve$/, modules: ['wh-transfer-approve'], action: 'approve' },
  { pattern: /^\/admin\/stock-transfers\/[^/]+\/reject$/, modules: ['wh-transfer-approve'], action: 'reject' },
  { pattern: /^\/admin\/stock-transfers\/[^/]+\/cancel$/, modules: ['wh-transfer'], action: 'cancel' },
  { pattern: /^\/admin\/stock-transfers\/[^/]+\/(dispatch|receive)$/, modules: ['wh-transfer'], action: 'edit' },
  { pattern: /^\/admin\/stock-transfers(\/|$)/, modules: ['wh-transfer'], read: ['wh-transfer-approve', 'wh-inv'] },
  { pattern: /^\/admin\/warehouse-audits\/[^/]+\/submit$/, modules: ['wh-audit'], action: 'approve' },
  { pattern: /^\/admin\/warehouse-audits\/[^/]+\/(cancel|counts)$/, modules: ['wh-audit'], action: 'edit' },
  { pattern: /^\/admin\/warehouse-audits(\/|$)/, modules: ['wh-audit'], read: ['wh-inv'] },
  { pattern: /^\/admin\/goods-receipts\/[^/]+\/complete$/, modules: ['inbound'], action: 'approve' },
  { pattern: /^\/admin\/goods-receipts\/[^/]+\/reject$/, modules: ['inbound'], action: 'reject' },
  { pattern: /^\/admin\/goods-receipts\/[^/]+\/(start|lines)$/, modules: ['inbound'], action: 'edit' },
  { pattern: /^\/admin\/goods-receipts(\/|$)/, modules: ['inbound'], read: ['inbound-asn', 'wh-inv'] },
  { pattern: /^\/admin\/hhd(\/|$)/, modules: ['bags', 'picking', 'racks'], read: ['scanner'] },

  // Catalog
  { pattern: /^\/admin\/products\/barcodes(\/|$)/, modules: ['barcodes'], read: ['catalog'] },
  { pattern: /^\/admin\/products\/bulk-upload(\/|$)/, modules: ['catalog'], action: 'import' },
  { pattern: /^\/admin\/products\/upload-image$/, modules: ['catalog'], action: 'edit' },
  { pattern: /^\/admin\/products(\/|$)/, modules: ['catalog'], read: PRODUCT_READERS },
  { pattern: /^\/admin\/mastersheet\/(prepare|process)(\/|$)/, modules: ['mastersheet'], action: 'import' },
  { pattern: /^\/admin\/mastersheet(\/|$)/, modules: ['mastersheet'] },
  { pattern: /^\/admin\/vendor\/vendors\/[^/]+\/approve$/, modules: ['vendors'], action: 'approve' },
  { pattern: /^\/admin\/vendor\/vendors\/[^/]+\/status$/, modules: ['vendors'], action: 'edit' },
  { pattern: /^\/admin\/vendor(\/|$)/, modules: ['vendors'], read: ['wh', 'inbound', 'inbound-asn'] },

  // Warehouse ops API. Fulfilling a store's goods request: accept = approve; pack and dispatch
  // allocate stock and a vehicle to it = assign.
  { pattern: /^\/warehouse\/darkstore-requests\/[^/]+\/accept$/, modules: ['wh-approvals'], action: 'approve' },
  { pattern: /^\/warehouse\/darkstore-requests\/[^/]+\/reject$/, modules: ['wh-approvals'], action: 'reject' },
  { pattern: /^\/warehouse\/darkstore-requests\/[^/]+\/(pack|dispatch)$/, modules: ['wh-approvals'], action: 'assign' },
  { pattern: /^\/warehouse\/darkstore-requests(\/|$)/, modules: ['wh-approvals'], read: ['ds-request'] },
  { pattern: /^\/warehouse\/(inbound|qc)(\/|$)/, modules: ['inbound', 'inbound-asn'] },
  { pattern: /^\/warehouse\/transfers(\/|$)/, modules: ['transfers', 'wh-transfer', 'wh-transfer-approve'] },
  { pattern: /^\/warehouse(\/|$)/, modules: WAREHOUSE },

  // Dark store ops API
  // Confirming a delivered shipment moves stock into the store: that is Inbound to Store's approve.
  { pattern: /^\/darkstore\/transfer-requests\/[^/]+\/receive$/, modules: ['ds-receive'], action: 'approve' },
  { pattern: /^\/darkstore\/transfer-requests(\/|$)/, modules: ['ds-request'], read: ['wh-approvals', 'ds-receive'] },
  { pattern: /^\/darkstore\/inbound(\/|$)/, modules: ['ds-receive', 'inbound'] },
  { pattern: /^\/darkstore\/inventory(\/|$)/, modules: ['store-inv', 'ds-products'] },
  { pattern: /^\/darkstore\/utilities\/audit-logs(\/|$)/, modules: ['scanner', 'ds-audit'], action: 'view' },
  { pattern: /^\/darkstore(\/|$)/, modules: DARKSTORE },

  // Rider ops API. Public legal pages, the rider app's chat and a rider's own shift selection
  // authenticate themselves and are left alone.
  { pattern: /^\/rider\/(health|legal|support-chat)(\/|$)/, skip: true },
  { pattern: /^\/rider\/shifts\/(available|my|select|cancel|start|end)(\/|$)/, skip: true },
  { pattern: /^\/rider\/(dispatch\/(assign|batch-assign|batch-assign-by-store|auto-assign)|orders\/[^/]+\/assign)$/, modules: ['riders', 'deliveries', 'orders'], action: 'assign' },
  { pattern: /^\/rider\/(hr|compliance|contracts|training|kit)(\/|$)/, modules: ['rider-dir', 'rider-approvals', 'riders'], read: ['rider-support'] },
  { pattern: /^\/rider\/shifts(\/|$)/, modules: ['shifts', 'roster', 'riders'] },
  { pattern: /^\/rider\/fleet(\/|$)/, modules: ['vehicles', 'riders'], read: DELIVERY },
  { pattern: /^\/rider\/orders(\/|$)/, modules: DELIVERY, read: ['orders', 'ds-orders'] },
  { pattern: /^\/rider(\/|$)/, modules: DELIVERY, read: ['rider-dir'] },

  // Stall manager self-service
  { pattern: /^\/(stall-manager|stall-app)(\/|$)/, modules: ['stall-home', 'stall-my-records'] },

  // Storefront content administration
  { pattern: /^\/customer\/admin\/categories(\/|$)/, modules: ['categories'], read: ['catalog', 'promotions', 'cms-home', 'mastersheet'] },
  { pattern: /^\/customer\/admin\/cms(\/|$)/, modules: ['cms-home', 'cms-media'] },
  { pattern: /^\/customer\/admin\/coupons(\/|$)/, modules: ['promotions'] },
  { pattern: /^\/customer\/admin\/(home|collections|pages)(\/|$)/, modules: ['cms-home'] },
  { pattern: /^\/customer\/admin\/banners(\/|$)/, modules: ['promotions', 'cms-home'] },
  { pattern: /^\/customer\/admin\/merch(\/|$)/, modules: ['catalog', 'promotions'] },
  { pattern: /^\/customer\/admin\/faq(\/|$)/, modules: ['support'] },
  { pattern: /^\/customer\/admin\/notifications(\/|$)/, modules: ['notifications'] },
  { pattern: /^\/customer\/admin(\/|$)/, modules: ['settings'] },

  // Legacy dashboard APIs no current client calls. They used to accept any dashboard token (or a
  // plain `admin` role string), so they are pinned to the modules that own the data.
  { pattern: /^\/merch(\/|$)/, modules: ['catalog', 'promotions'] },
  { pattern: /^\/production\/health(-status)?$/, skip: true },
  { pattern: /^\/production(\/|$)/, modules: ['wh', 'wh-inv'] },
  { pattern: /^\/logistics\/(webhooks\/porter|health)$/, skip: true },
  { pattern: /^\/logistics\/admin(\/|$)/, modules: ['integrations'] },
  { pattern: /^\/logistics(\/|$)/, modules: ['deliveries'] },
  { pattern: /^\/(shared|diag)(\/|$)/, modules: ['settings'] },

  // Anything else under /admin is Super Admin territory until it is mapped above.
  { pattern: /^\/admin(\/|$)/, modules: ['settings'] },
];

/** Verbs in the last path segments that name the action more precisely than the method. */
const VERB_ACTIONS: [RegExp, RbacAction][] = [
  [/\/(approve|bulk-approve|decision)$/, 'approve'],
  [/\/reject$/, 'reject'],
  [/\/((auto-|re|un)?assign(-picker|-rider)?|roster\/(assign|swap|remove|remind))$/, 'assign'],
  [/\/cancel$/, 'cancel'],
  [/\/refund$/, 'refund'],
  [/\/(export|attendance\/export)$/, 'export'],
  [/\/(import|bulk-upload)$/, 'import'],
  [/\/publish$/, 'publish'],
];

export function actionFor(method: string, path: string, policy: RoutePolicy): RbacAction {
  if (policy.action) return policy.action;
  const m = method.toUpperCase();
  for (const [re, action] of VERB_ACTIONS) {
    if (re.test(path) && (m !== 'GET' || action === 'export')) return action;
  }
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return 'view';
  if (m === 'DELETE') return 'delete';
  if (m === 'POST') return 'create';
  return 'edit';
}

export function matchPolicy(path: string): { policy: RoutePolicy; match: RegExpExecArray } | null {
  for (const policy of ROUTE_POLICIES) {
    const match = policy.pattern.exec(path);
    if (match) return { policy, match };
  }
  return null;
}
