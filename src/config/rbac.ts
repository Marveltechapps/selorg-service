/**
 * Dashboard RBAC registry — the single definition of modules, actions and the nine dashboard
 * roles. Role grants are persisted on `Role` documents (`systemKey` + `permissions`) and seeded
 * from `ROLE_DEFINITIONS`; this file only supplies the vocabulary and the defaults.
 *
 * A grant is the string `<moduleId>.<action>`. `<moduleId>.*` grants every action on a module
 * and `*` grants everything (Super Admin only). Module IDs match the dashboard's page IDs so the
 * sidebar, route guards, action buttons and API policy all speak the same language.
 */

export const RBAC_ACTIONS = [
  'view',
  'create',
  'edit',
  'delete',
  'approve',
  'reject',
  'export',
  'import',
  'assign',
  'cancel',
  'refund',
  'publish',
  'manage',
] as const;
export type RbacAction = (typeof RBAC_ACTIONS)[number];

export type RbacLocationType = 'warehouse' | 'darkstore';

export interface RbacModule {
  id: string;
  label: string;
  group: string;
  actions: RbacAction[];
  locationType?: RbacLocationType;
  /**
   * Not in the dashboard sidebar. Its grants still gate API routes (see rbac-routes.ts), so it
   * stays in the registry, but it is not listed on the Roles screen or counted as a module.
   */
  hidden?: boolean;
}

const CRUD: RbacAction[] = ['view', 'create', 'edit', 'delete', 'export'];
const VIEW: RbacAction[] = ['view', 'export'];

function mod(id: string, label: string, group: string, actions: RbacAction[], locationType?: RbacLocationType): RbacModule {
  return { id, label, group, actions, ...(locationType ? { locationType } : {}) };
}

function hidden(m: RbacModule): RbacModule {
  return { ...m, hidden: true };
}

export const RBAC_MODULES: readonly RbacModule[] = Object.freeze([
  mod('dashboard', 'Operations Dashboard', 'Command Centre', ['view']),

  mod('orders', 'Orders', 'Order Management', ['view', 'create', 'edit', 'assign', 'cancel', 'refund', 'export']),
  mod('picking', 'Picking', 'Order Management', ['view', 'edit', 'assign']),
  mod('bags', 'Packed & Racked', 'Order Management', ['view', 'edit']),

  mod('customers', 'Customers', 'Customers', ['view', 'create', 'edit', 'export']),
  mod('support', 'Support', 'Customers', ['view', 'create', 'edit', 'delete', 'assign', 'refund']),
  mod('returns', 'Returns & Refunds', 'Customers', ['view', 'create', 'approve', 'reject', 'refund', 'export']),
  mod('payments', 'Payments & Finance', 'Customers', ['view', 'create', 'edit', 'approve', 'refund', 'export']),

  mod('catalog', 'Products', 'Catalog & Content', ['view', 'create', 'edit', 'delete', 'import', 'export', 'publish']),
  mod('categories', 'Categories', 'Catalog & Content', ['view', 'create', 'edit', 'delete', 'publish']),
  mod('promotions', 'Promotions', 'Catalog & Content', ['view', 'create', 'edit', 'delete', 'approve', 'publish']),
  mod('cms-home', 'Home Page Builder', 'Catalog & Content', ['view', 'create', 'edit', 'delete', 'publish']),
  mod('cms-media', 'Media Library', 'Catalog & Content', ['view', 'create', 'edit', 'delete']),
  mod('mastersheet', 'Master Sheet', 'Catalog & Content', ['view', 'import', 'export']),

  mod('ds-overview', 'Dark Store Network', 'Dark Stores', ['view'], 'darkstore'),
  mod('ds-orders', 'Store Orders', 'Dark Stores', ['view', 'edit', 'assign', 'cancel'], 'darkstore'),
  mod('stores', 'Store Directory', 'Dark Stores', CRUD, 'darkstore'),
  mod('ds-users', 'Store Users', 'Dark Stores', CRUD, 'darkstore'),
  mod('ds-products', 'Store Products', 'Dark Stores', ['view', 'edit', 'export'], 'darkstore'),
  mod('store-inv', 'Store Inventory', 'Dark Stores', ['view', 'edit', 'export'], 'darkstore'),
  mod('ds-request', 'Goods Requests', 'Dark Stores', ['view', 'create', 'edit', 'cancel'], 'darkstore'),
  mod('racks', 'Staging Racks', 'Dark Stores', ['view', 'create', 'edit', 'delete'], 'darkstore'),
  mod('ds-receive', 'Inbound to Store', 'Dark Stores', ['view', 'edit', 'approve', 'reject'], 'darkstore'),
  mod('ds-audit', 'Store Stock Audit', 'Dark Stores', ['view', 'create', 'edit', 'approve'], 'darkstore'),

  mod('wh-create', 'Warehouses', 'Warehouse Management', CRUD, 'warehouse'),
  mod('wh-products', 'Warehouse Products', 'Warehouse Management', ['view', 'edit', 'export'], 'warehouse'),
  mod('wh', 'Central Warehouse', 'Warehouse Management', ['view', 'create', 'edit', 'delete'], 'warehouse'),
  mod('wh-inv', 'Warehouse Inventory', 'Warehouse Management', ['view', 'edit', 'export'], 'warehouse'),
  mod('inbound', 'Receiving', 'Warehouse Management', ['view', 'create', 'edit', 'approve', 'reject'], 'warehouse'),
  mod('inbound-asn', 'Expected Stock', 'Warehouse Management', ['view', 'create', 'edit'], 'warehouse'),
  mod('wh-approvals', 'Goods Requests', 'Warehouse Management', ['view', 'approve', 'reject', 'assign'], 'warehouse'),
  mod('transfers', 'Store Transfers', 'Warehouse Management', ['view', 'create', 'edit', 'approve', 'reject', 'assign', 'cancel'], 'warehouse'),
  mod('wh-transfer', 'Warehouse Transfers', 'Warehouse Management', ['view', 'create', 'edit', 'cancel'], 'warehouse'),
  mod('wh-transfer-approve', 'Transfer Approvals', 'Warehouse Management', ['view', 'approve', 'reject'], 'warehouse'),
  mod('wh-audit', 'Warehouse Audit', 'Warehouse Management', ['view', 'create', 'edit', 'approve'], 'warehouse'),
  mod('wh-users', 'Warehouse Users', 'Warehouse Management', CRUD, 'warehouse'),
  hidden(mod('vendors', 'Vendors', 'Warehouse Management', CRUD, 'warehouse')),

  mod('stall-overview', 'Network Overview', 'Container Stalls', ['view']),
  mod('stall-areas', 'Areas & Mapping', 'Container Stalls', CRUD),
  mod('stalls', 'Stall Directory', 'Container Stalls', CRUD),
  mod('stall-staff', 'Stall Employees', 'Container Stalls', CRUD),
  mod('stall-conv', 'Customer Conversions', 'Container Stalls', ['view', 'create', 'edit', 'approve', 'reject', 'export']),
  mod('stall-orders', 'Stall Orders', 'Container Stalls', ['view', 'edit', 'export']),
  mod('stall-ads', 'Advertisements', 'Container Stalls', ['view', 'create', 'edit', 'delete', 'approve', 'publish']),
  mod('stall-samples', 'Product Samples', 'Container Stalls', ['view', 'create', 'edit', 'delete', 'approve']),
  mod('stall-incentives', 'Incentive Rules', 'Container Stalls', ['view', 'create', 'edit', 'delete', 'approve']),
  mod('stall-earnings', 'Employee Earnings', 'Container Stalls', ['view', 'edit', 'approve', 'export']),

  mod('stall-managers', 'Stall Managers', 'Stall Managers', CRUD),
  mod('stall-records', 'Stall Records', 'Stall Managers', ['view', 'delete', 'approve', 'reject', 'export']),

  mod('stall-home', 'My Dashboard', 'My Stall', ['view']),
  mod('stall-my-records', 'My Records', 'My Stall', ['view', 'create', 'edit', 'delete']),

  mod('riders', 'Riders & Live', 'Delivery', ['view', 'assign']),
  mod('deliveries', 'Live Deliveries', 'Delivery', ['view', 'edit', 'assign', 'cancel']),
  mod('bd-overview', 'Bulk Delivery Board', 'Delivery', ['view']),
  mod('bd-queue', 'Bulk Order Queue', 'Delivery', ['view', 'edit', 'assign', 'cancel']),
  mod('bulk-orders', 'Bulk Orders', 'Delivery', ['view', 'create', 'edit', 'assign', 'cancel', 'export']),
  mod('bd-batches', 'Delivery Batches', 'Delivery', ['view', 'create', 'edit', 'delete', 'assign', 'approve']),
  mod('bulk-dispatch', 'Load Planning', 'Delivery', ['view', 'create', 'edit', 'delete', 'assign']),
  mod('bd-stops', 'Run Sheet & Stops', 'Delivery', ['view', 'create', 'edit', 'delete']),
  mod('bd-route', 'Route Planning', 'Delivery', ['view', 'create', 'edit', 'delete']),
  mod('bd-track', 'Live Vehicle Tracking', 'Delivery', ['view', 'edit']),
  mod('bd-ops', 'Vehicle Operators', 'Delivery', CRUD),
  mod('bd-exceptions', 'Delivery Exceptions', 'Delivery', ['view', 'create', 'edit', 'approve']),
  mod('vehicles', 'Delivery Fleet', 'Delivery', CRUD),
  mod('zones', 'Zones & Maps', 'Delivery', CRUD),

  mod('rider-approvals', 'Rider Approvals', 'Workforce', ['view', 'edit', 'approve', 'reject']),
  mod('picker-approvals', 'Picker Approvals', 'Workforce', ['view', 'edit', 'approve', 'reject']),
  mod('rider-dir', 'Rider Directory', 'Workforce', ['view', 'edit', 'assign', 'export']),
  mod('picker-dir', 'Picker Directory', 'Workforce', ['view', 'edit', 'assign', 'export']),
  mod('rider-earn', 'Rider Earnings', 'Workforce', ['view', 'create', 'edit', 'approve', 'reject', 'export']),
  mod('picker-earn', 'Picker Earnings', 'Workforce', ['view', 'create', 'edit', 'approve', 'reject', 'export']),
  mod('earn-rules', 'Earning Rules', 'Workforce', ['view', 'create', 'edit', 'delete', 'approve']),
  mod('shifts', 'Shift Templates', 'Workforce', ['view', 'create', 'edit', 'delete', 'publish']),
  mod('roster', 'Roster & Assignment', 'Workforce', ['view', 'create', 'edit', 'assign', 'approve', 'reject']),
  mod('rider-support', 'Rider Support', 'Workforce', ['view', 'edit', 'assign']),
  mod('picker-support', 'Picker Support', 'Workforce', ['view', 'edit', 'assign']),

  mod('exceptions', 'Exception Centre', 'Monitoring', ['view', 'edit', 'assign']),
  mod('scanner', 'Scanner Operations', 'Monitoring', VIEW),
  mod('barcodes', 'Product Barcodes', 'Monitoring', ['view', 'create', 'edit', 'export']),
  mod('notifications', 'Alerts', 'Monitoring', ['view', 'create', 'edit', 'delete']),
  mod('audit', 'Audit Logs', 'Monitoring', VIEW),

  mod('rpt-overall', 'Overall Report', 'Analytics', VIEW),
  mod('rpt-sales', 'Sales Report', 'Analytics', VIEW),
  mod('rpt-ops', 'Operations Report', 'Analytics', VIEW),
  mod('rpt-people', 'Employee Report', 'Analytics', VIEW),
  mod('rpt-customer', 'Customer Report', 'Analytics', VIEW),
  mod('reports', 'All Reports', 'Analytics', VIEW),

  mod('users', 'Users', 'System', CRUD),
  mod('roles', 'Roles & Permissions', 'System', ['view', 'create', 'edit', 'delete']),
  hidden(mod('settings', 'Settings', 'System', ['view', 'edit'])),
  hidden(mod('integrations', 'Integrations', 'System', ['view', 'edit'])),
]);

export const RBAC_MODULE_IDS: ReadonlySet<string> = new Set(RBAC_MODULES.map((m) => m.id));

/** Modules shown in the sidebar and on the Roles screen. */
export const LISTED_RBAC_MODULES: readonly RbacModule[] = Object.freeze(RBAC_MODULES.filter((m) => !m.hidden));

const HIDDEN_MODULE_IDS: ReadonlySet<string> = new Set(RBAC_MODULES.filter((m) => m.hidden).map((m) => m.id));

export function isHiddenModuleGrant(permission: string): boolean {
  const dot = permission.lastIndexOf('.');
  return dot > 0 && HIDDEN_MODULE_IDS.has(permission.slice(0, dot));
}

export const ROLE_KEYS = [
  'super_admin',
  'operations_admin',
  'warehouse_manager',
  'dark_store_manager',
  'rider_manager',
  'customer_support',
  'finance_admin',
  'catalog_manager',
  'stall_manager',
] as const;
export type RoleKey = (typeof ROLE_KEYS)[number];

export type RoleScopeKind = 'global' | 'warehouse' | 'darkstore' | 'stall';

type Grants = Record<string, RbacAction[] | '*'>;

export interface RoleDefinition {
  key: RoleKey;
  name: string;
  description: string;
  scope: RoleScopeKind;
  /** Value written to the dashboard login row (`users.role`). Legacy short forms are kept so
   * existing accounts and location-scope rules keep working. */
  loginRole: string;
  /** Every stored/legacy role string that means this role. */
  aliases: string[];
  grants: Grants | '*';
}

const ALL = '*' as const;

const OPS_REPORTS: Grants = {
  'rpt-overall': ['view', 'export'],
  'rpt-sales': ['view'],
  'rpt-ops': ['view', 'export'],
  'rpt-people': ['view', 'export'],
  'rpt-customer': ['view'],
  reports: ['view', 'export'],
};

const ROLE_DEFINITION_LIST: RoleDefinition[] = [
  {
    key: 'super_admin',
    name: 'Super Admin',
    description: 'Unrestricted access to every module, action, role and system setting.',
    scope: 'global',
    loginRole: 'super_admin',
    aliases: ['super_admin', 'superadmin', 'super admin'],
    grants: ALL,
  },
  {
    key: 'operations_admin',
    name: 'Operations Admin',
    description: 'Runs day-to-day operations across all locations. No finance, catalog, roles or system settings.',
    scope: 'global',
    loginRole: 'admin',
    aliases: ['admin', 'operations_admin', 'operations admin', 'ops_admin'],
    grants: {
      dashboard: ['view'],
      orders: ['view', 'create', 'edit', 'assign', 'cancel', 'export'],
      picking: ALL,
      bags: ALL,
      customers: ['view'],
      support: ['view', 'create', 'edit', 'assign'],
      returns: ['view'],
      'ds-overview': ALL,
      'ds-orders': ALL,
      stores: ALL,
      'ds-users': ALL,
      'ds-products': ALL,
      'store-inv': ALL,
      'ds-request': ALL,
      racks: ALL,
      'ds-receive': ALL,
      'ds-audit': ALL,
      'wh-create': ALL,
      'wh-products': ALL,
      wh: ALL,
      'wh-inv': ALL,
      inbound: ALL,
      'inbound-asn': ALL,
      'wh-approvals': ALL,
      transfers: ALL,
      'wh-transfer': ALL,
      'wh-transfer-approve': ALL,
      'wh-audit': ALL,
      'wh-users': ALL,
      vendors: ALL,
      'stall-overview': ALL,
      'stall-areas': ALL,
      stalls: ALL,
      'stall-staff': ALL,
      'stall-conv': ALL,
      'stall-orders': ALL,
      'stall-managers': ALL,
      'stall-records': ALL,
      riders: ALL,
      deliveries: ALL,
      'bd-overview': ALL,
      'bd-queue': ALL,
      'bulk-orders': ALL,
      'bd-batches': ALL,
      'bulk-dispatch': ALL,
      'bd-stops': ALL,
      'bd-route': ALL,
      'bd-track': ALL,
      'bd-ops': ALL,
      'bd-exceptions': ALL,
      vehicles: ALL,
      zones: ALL,
      'rider-approvals': ALL,
      'picker-approvals': ALL,
      'rider-dir': ALL,
      'picker-dir': ALL,
      shifts: ALL,
      roster: ALL,
      'rider-support': ALL,
      'picker-support': ALL,
      exceptions: ALL,
      scanner: ALL,
      barcodes: ['view'],
      notifications: ALL,
      audit: ['view'],
      ...OPS_REPORTS,
    },
  },
  {
    key: 'warehouse_manager',
    name: 'Warehouse Manager',
    description: 'Runs the assigned warehouse: receiving, inventory, transfers, approvals, audits and vendors.',
    scope: 'warehouse',
    loginRole: 'warehouse',
    aliases: ['warehouse', 'warehouse_ops', 'warehouse_manager', 'warehouse manager'],
    grants: {
      'wh-create': ['view'],
      'wh-products': ['view', 'edit', 'export'],
      wh: ['view', 'create', 'edit'],
      'wh-inv': ['view', 'edit', 'export'],
      inbound: ['view', 'create', 'edit', 'approve', 'reject'],
      'inbound-asn': ['view', 'create', 'edit'],
      'wh-approvals': ['view', 'approve', 'reject', 'assign'],
      transfers: ['view', 'create', 'edit', 'approve', 'reject', 'assign', 'cancel'],
      'wh-transfer': ['view', 'create', 'edit', 'cancel'],
      'wh-transfer-approve': ['view', 'approve', 'reject'],
      'wh-audit': ['view', 'create', 'edit', 'approve'],
      'wh-users': ['view', 'create', 'edit'],
      vendors: ['view', 'create', 'edit', 'export'],
    },
  },
  {
    key: 'dark_store_manager',
    name: 'Dark Store Manager',
    description: 'Runs the assigned dark store: orders, picking, packing, racks, store inventory and store staff.',
    scope: 'darkstore',
    loginRole: 'darkstore',
    aliases: ['darkstore', 'dark_store', 'store_manager', 'dark_store_manager', 'dark store manager', 'darkstore_manager'],
    grants: {
      dashboard: ['view'],
      orders: ['view', 'edit', 'assign', 'cancel'],
      picking: ['view', 'edit', 'assign'],
      bags: ['view', 'edit'],
      'ds-overview': ['view'],
      'ds-orders': ['view', 'edit', 'assign', 'cancel'],
      stores: ['view'],
      'ds-users': ['view', 'create', 'edit'],
      'ds-products': ['view', 'edit'],
      'store-inv': ['view', 'edit', 'export'],
      'ds-request': ['view', 'create', 'edit', 'cancel'],
      racks: ['view', 'create', 'edit'],
      'ds-receive': ['view', 'edit', 'approve', 'reject'],
      'ds-audit': ['view', 'create', 'edit'],
      'picker-approvals': ['view', 'edit', 'approve', 'reject'],
      'picker-dir': ['view', 'edit', 'assign'],
      'rider-dir': ['view'],
      roster: ['view', 'assign'],
      exceptions: ['view', 'edit'],
      scanner: ['view', 'export'],
      barcodes: ['view'],
      notifications: ['view'],
      'rpt-ops': ['view'],
    },
  },
  {
    key: 'rider_manager',
    name: 'Rider Manager',
    description: 'Runs delivery: riders, live dispatch, bulk delivery, fleet, zones, rider onboarding and rider COD.',
    scope: 'global',
    loginRole: 'rider',
    aliases: ['rider', 'rider_manager', 'rider manager', 'rider_ops', 'delivery_manager'],
    grants: {
      dashboard: ['view'],
      orders: ['view', 'assign'],
      riders: ALL,
      deliveries: ALL,
      'bd-overview': ALL,
      'bd-queue': ALL,
      'bulk-orders': ['view', 'create', 'edit', 'assign', 'cancel', 'export'],
      'bd-batches': ['view', 'create', 'edit', 'assign', 'approve'],
      'bulk-dispatch': ['view', 'create', 'edit', 'assign'],
      'bd-stops': ['view', 'create', 'edit'],
      'bd-route': ['view', 'create', 'edit'],
      'bd-track': ALL,
      'bd-ops': ['view', 'create', 'edit', 'export'],
      'bd-exceptions': ['view', 'create', 'edit', 'approve'],
      vehicles: ['view', 'create', 'edit', 'export'],
      zones: ['view', 'create', 'edit', 'export'],
      'rider-approvals': ['view', 'edit', 'approve', 'reject'],
      'rider-dir': ['view', 'edit', 'assign', 'export'],
      'rider-earn': ['view', 'export'],
      'earn-rules': ['view'],
      shifts: ['view', 'create', 'edit', 'publish'],
      roster: ['view', 'create', 'edit', 'assign'],
      'rider-support': ['view', 'edit', 'assign'],
      exceptions: ['view', 'edit'],
      notifications: ['view'],
      'rpt-ops': ['view'],
      'rpt-people': ['view'],
    },
  },
  {
    key: 'customer_support',
    name: 'Customer Support',
    description: 'Handles customers, support tickets, returns and order lookups. Orders are read-only.',
    scope: 'global',
    loginRole: 'customer_support',
    aliases: ['customer_support', 'customer support', 'support_agent', 'support', 'cx_agent'],
    grants: {
      customers: ['view', 'edit'],
      orders: ['view'],
      support: ['view', 'create', 'edit', 'assign', 'refund'],
      returns: ['view', 'create'],
      'rider-support': ['view', 'edit', 'assign'],
      'picker-support': ['view', 'edit', 'assign'],
      notifications: ['view'],
    },
  },
  {
    key: 'finance_admin',
    name: 'Finance Admin',
    description: 'Owns payments, refunds, payouts, earnings, earning rules, COD and stall incentives.',
    scope: 'global',
    loginRole: 'finance',
    aliases: ['finance', 'finance_admin', 'finance admin', 'accounts'],
    grants: {
      dashboard: ['view'],
      orders: ['view', 'refund', 'export'],
      customers: ['view'],
      payments: ALL,
      returns: ['view', 'approve', 'reject', 'refund', 'export'],
      'rider-earn': ALL,
      'picker-earn': ALL,
      'earn-rules': ['view', 'create', 'edit', 'delete', 'approve'],
      'stall-staff': ['view', 'edit'],
      'stall-incentives': ['view', 'create', 'edit', 'approve'],
      'stall-earnings': ['view', 'edit', 'approve', 'export'],
      'rpt-overall': ['view', 'export'],
      'rpt-sales': ['view', 'export'],
      reports: ['view', 'export'],
    },
  },
  {
    key: 'catalog_manager',
    name: 'Catalog Manager',
    description: 'Owns products, categories, promotions, home page content, media and the master sheet.',
    scope: 'global',
    loginRole: 'merch',
    aliases: ['merch', 'catalog_manager', 'catalog manager', 'category_manager', 'content_manager', 'marketing_manager'],
    grants: {
      catalog: ALL,
      categories: ALL,
      promotions: ALL,
      'cms-home': ALL,
      'cms-media': ALL,
      mastersheet: ALL,
      barcodes: ['view', 'create', 'edit', 'export'],
      'stall-areas': ['view', 'create', 'edit'],
      stalls: ['view', 'create', 'edit'],
      'stall-ads': ['view', 'create', 'edit', 'approve', 'publish'],
      'stall-samples': ['view', 'create', 'edit', 'approve'],
      'rpt-sales': ['view'],
    },
  },
  {
    key: 'stall_manager',
    name: 'Stall Manager',
    description: 'Manages one container stall: its dashboard and daily records.',
    scope: 'stall',
    loginRole: 'stall_manager',
    aliases: ['stall_manager', 'stall manager', 'container_stall_manager'],
    grants: {
      'stall-home': ['view'],
      'stall-my-records': ['view', 'create', 'edit', 'delete'],
    },
  },
];

export const ROLE_DEFINITIONS: readonly RoleDefinition[] = Object.freeze(ROLE_DEFINITION_LIST);

const BY_KEY = new Map<RoleKey, RoleDefinition>(ROLE_DEFINITIONS.map((d) => [d.key, d]));

function aliasKey(raw: string): string {
  return raw.toLowerCase().trim().replace(/[\s-]+/g, '_');
}

const BY_ALIAS = new Map<string, RoleKey>();
for (const def of ROLE_DEFINITIONS) {
  for (const alias of [def.key, def.name, ...def.aliases]) BY_ALIAS.set(aliasKey(alias), def.key);
}

/** Maps any stored, legacy or display role string to its canonical key, or null if unknown. */
export function canonicalRoleKey(raw?: string | null): RoleKey | null {
  if (!raw) return null;
  return BY_ALIAS.get(aliasKey(String(raw))) ?? null;
}

export function roleDefinition(key: RoleKey): RoleDefinition {
  return BY_KEY.get(key)!;
}

export function roleDefinitionFor(raw?: string | null): RoleDefinition | null {
  const key = canonicalRoleKey(raw);
  return key ? roleDefinition(key) : null;
}

/** Expands a grants map into the flat `<module>.<action>` list stored on the Role document. */
export function grantsToPermissions(grants: Grants | '*'): string[] {
  if (grants === '*') return ['*'];
  const out: string[] = [];
  for (const [moduleId, actions] of Object.entries(grants)) {
    if (actions === '*') {
      out.push(`${moduleId}.*`);
      continue;
    }
    for (const action of actions) out.push(`${moduleId}.${action}`);
  }
  return out;
}

export function defaultPermissionsFor(key: RoleKey): string[] {
  return grantsToPermissions(roleDefinition(key).grants);
}

/**
 * Earlier registry defaults. A stored role whose grants still equal one of these was never
 * customised, so it is moved to the current defaults on startup; edited roles are left alone.
 */
export const SUPERSEDED_DEFAULTS: Partial<Record<RoleKey, string[][]>> = {
  warehouse_manager: [
    [
      'dashboard.view',
      'wh-create.view',
      'wh-products.view', 'wh-products.edit', 'wh-products.export',
      'wh.view', 'wh.create', 'wh.edit',
      'wh-inv.view', 'wh-inv.edit', 'wh-inv.export',
      'inbound.view', 'inbound.create', 'inbound.edit', 'inbound.approve', 'inbound.reject',
      'inbound-asn.view', 'inbound-asn.create', 'inbound-asn.edit',
      'wh-approvals.view', 'wh-approvals.approve', 'wh-approvals.reject', 'wh-approvals.assign',
      'transfers.view', 'transfers.create', 'transfers.edit', 'transfers.approve', 'transfers.reject', 'transfers.assign', 'transfers.cancel',
      'wh-transfer.view', 'wh-transfer.create', 'wh-transfer.edit', 'wh-transfer.cancel',
      'wh-transfer-approve.view', 'wh-transfer-approve.approve', 'wh-transfer-approve.reject',
      'wh-audit.view', 'wh-audit.create', 'wh-audit.edit', 'wh-audit.approve',
      'wh-users.view', 'wh-users.create', 'wh-users.edit',
      'vendors.view', 'vendors.create', 'vendors.edit', 'vendors.export',
      'barcodes.view',
      'scanner.view',
      'notifications.view',
      'rpt-ops.view',
    ],
  ],
  stall_manager: [['stall-home.view', 'stall-my-records.view', 'stall-my-records.create', 'stall-my-records.edit']],
};

export function isSupersededDefault(key: RoleKey, permissions: readonly string[]): boolean {
  const stored = new Set(permissions);
  return (SUPERSEDED_DEFAULTS[key] ?? []).some(
    (legacy) => legacy.length === stored.size && legacy.every((p) => stored.has(p)),
  );
}

/** True for a `<module>.<action>` or `<module>.*` string over a known module and action. */
export function isRbacPermission(value: string): boolean {
  if (value === '*') return true;
  const dot = value.lastIndexOf('.');
  if (dot <= 0) return false;
  const moduleId = value.slice(0, dot);
  const action = value.slice(dot + 1);
  return RBAC_MODULE_IDS.has(moduleId) && (action === '*' || (RBAC_ACTIONS as readonly string[]).includes(action));
}

/**
 * The single permission check. `manage` on a module implies every action on it; `view` is
 * implied by any other grant on the same module so a role that can act on a page can open it.
 */
export function hasGrant(permissions: readonly string[] | undefined, moduleId: string, action: RbacAction): boolean {
  if (!permissions || permissions.length === 0) return false;
  for (const p of permissions) {
    if (p === '*' || p === `${moduleId}.*` || p === `${moduleId}.${action}` || p === `${moduleId}.manage`) return true;
  }
  if (action === 'view') return permissions.some((p) => p.startsWith(`${moduleId}.`) && isRbacPermission(p));
  return false;
}

export function hasAnyGrant(permissions: readonly string[] | undefined, moduleIds: readonly string[], action: RbacAction): boolean {
  return moduleIds.some((m) => hasGrant(permissions, m, action));
}

/** Modules a permission list can open, in catalog order. */
export function visibleModules(permissions: readonly string[] | undefined): string[] {
  return RBAC_MODULES.filter((m) => hasGrant(permissions, m.id, 'view')).map((m) => m.id);
}
