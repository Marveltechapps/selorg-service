import type { Channel, EventDef, InboxCategory, OpsEventInput, Priority, Severity } from './admin-inbox.types';

type Row = [
  eventType: string,
  category: InboxCategory,
  modules: string,
  severity: Severity,
  priority: Priority,
  entityType: string,
  requiresAction?: boolean,
  debounceMs?: number,
  audience?: 'scoped' | 'security',
];

const ORDER = 'orders,ds-orders';
const PICK = 'picking,bags,scanner,ds-orders';
const RIDER = 'riders,deliveries,rider-dir';
const PAY = 'payments,rpt-overall';
const STOCK = 'store-inv,wh-inv,ds-products,inbound';
const CATALOG = 'catalog,categories,promotions,mastersheet,cms-home,cms-media';
const STALL_OPS = 'stall-overview,stall-orders,stall-home';
const STALL_MONEY = 'stall-earnings,stall-incentives,stall-home';
const BULK = 'bd-overview,bd-queue,bulk-orders,deliveries,bd-exceptions';
const SECURITY = 'audit,users';
const SYSTEM = 'integrations,settings';
const PEOPLE_PICK = 'picker-dir,picking,roster';
const PEOPLE_RIDER = 'riders,rider-dir,roster,deliveries';

const ROWS: Row[] = [
  // Customer order lifecycle — one row per real status the backend already emits or can emit.
  ['ORDER_CREATED', 'orders', ORDER, 'INFO', 'NORMAL', 'order'],
  ['ORDER_PAYMENT_INITIATED', 'payments', PAY, 'INFO', 'NORMAL', 'order'],
  ['PAYMENT_SUCCESS', 'payments', PAY, 'SUCCESS', 'NORMAL', 'order'],
  ['PAYMENT_FAILED', 'payments', PAY, 'ERROR', 'HIGH', 'order', true],
  ['PAYMENT_PENDING', 'payments', PAY, 'WARNING', 'HIGH', 'order', true],
  ['PAYMENT_TIMEOUT', 'payments', PAY, 'ERROR', 'HIGH', 'order', true],
  ['PAYMENT_ON_CANCELLED_ORDER', 'payments', PAY, 'ERROR', 'CRITICAL', 'order', true],
  ['PAYMENT_AMOUNT_MISMATCH', 'payments', PAY, 'ERROR', 'CRITICAL', 'order', true],
  ['PAYMENT_REFUNDED', 'payments', PAY, 'INFO', 'NORMAL', 'order'],
  ['PAYMENT_PARTIAL_REFUND', 'payments', PAY, 'INFO', 'NORMAL', 'order'],
  ['ORDER_CONFIRMED', 'orders', ORDER, 'SUCCESS', 'NORMAL', 'order'],
  ['ORDER_CANCELLED', 'orders', ORDER, 'WARNING', 'HIGH', 'order'],
  ['ORDER_CANCELLATION_REQUESTED', 'orders', ORDER, 'WARNING', 'HIGH', 'order', true],
  ['ORDER_ASSIGNED_PICKER', 'pickers', PICK, 'INFO', 'NORMAL', 'order'],
  ['PICKER_ACCEPTED_ORDER', 'pickers', PICK, 'SUCCESS', 'NORMAL', 'order'],
  ['PICKER_REJECTED_ORDER', 'pickers', PICK, 'WARNING', 'HIGH', 'order', true],
  ['PICKER_STARTED_PICKING', 'pickers', PICK, 'INFO', 'NORMAL', 'order'],
  ['PRODUCT_SCAN_STARTED', 'pickers', PICK, 'INFO', 'LOW', 'order'],
  ['PRODUCT_SCANNED', 'pickers', PICK, 'SUCCESS', 'LOW', 'order_item'],
  ['PRODUCT_UNAVAILABLE', 'inventory', 'picking,store-inv,ds-orders,orders', 'WARNING', 'HIGH', 'order_item', true],
  ['PRODUCT_SUBSTITUTION_REQUIRED', 'orders', 'picking,ds-orders,orders', 'WARNING', 'HIGH', 'order_item', true],
  ['PICKING_COMPLETED', 'pickers', PICK, 'SUCCESS', 'NORMAL', 'order'],
  ['BAG_CREATED', 'pickers', 'bags,picking,ds-orders', 'INFO', 'NORMAL', 'bag'],
  ['BAG_SCANNED', 'pickers', 'bags,picking,scanner', 'INFO', 'LOW', 'bag'],
  ['RACK_ASSIGNED', 'pickers', 'racks,bags,ds-orders', 'INFO', 'NORMAL', 'rack'],
  ['ORDER_PLACED_IN_RACK', 'pickers', 'racks,bags,ds-orders', 'SUCCESS', 'NORMAL', 'order'],
  ['ORDER_READY_FOR_RIDER', 'delivery', 'orders,ds-orders,riders,deliveries', 'SUCCESS', 'NORMAL', 'order'],
  ['RIDER_ASSIGNMENT_STARTED', 'riders', RIDER, 'INFO', 'NORMAL', 'order'],
  ['RIDER_ASSIGNED', 'riders', RIDER, 'INFO', 'NORMAL', 'order'],
  ['RIDER_ACCEPTED_ORDER', 'riders', RIDER, 'SUCCESS', 'NORMAL', 'order'],
  ['RIDER_REJECTED_ORDER', 'riders', RIDER, 'WARNING', 'HIGH', 'order', true],
  ['RIDER_PICKUP_STARTED', 'riders', RIDER, 'INFO', 'NORMAL', 'order'],
  ['RIDER_PICKED_UP', 'delivery', RIDER, 'INFO', 'NORMAL', 'order'],
  ['RIDER_OUT_FOR_DELIVERY', 'delivery', RIDER, 'INFO', 'NORMAL', 'order'],
  ['RIDER_REACHED_CUSTOMER', 'delivery', RIDER, 'INFO', 'NORMAL', 'order'],
  ['ORDER_DELIVERED', 'orders', 'orders,ds-orders,deliveries,riders', 'SUCCESS', 'NORMAL', 'order'],
  ['DELIVERY_FAILED', 'delivery', 'deliveries,riders,orders,exceptions', 'ERROR', 'HIGH', 'order', true],
  ['CUSTOMER_UNAVAILABLE', 'delivery', 'deliveries,riders,orders,support', 'WARNING', 'HIGH', 'order', true],
  ['CUSTOMER_CANCELLED', 'orders', 'orders,ds-orders,support', 'WARNING', 'HIGH', 'order'],
  ['ORDER_EXCEPTION', 'orders', 'exceptions,orders,ds-orders', 'ERROR', 'HIGH', 'order', true],
  ['ORDER_DELAYED', 'orders', 'exceptions,orders,ds-orders,deliveries', 'WARNING', 'HIGH', 'order', true],
  ['ORDER_STUCK_SLA', 'orders', 'exceptions,orders,ds-orders', 'CRITICAL', 'CRITICAL', 'order', true],
  ['ORDER_REOPENED', 'orders', ORDER, 'WARNING', 'HIGH', 'order', true],
  ['ORDER_COMPLETED', 'orders', ORDER, 'SUCCESS', 'LOW', 'order'],

  // Picker / HSD
  ['PICKER_LOGIN', 'workforce', PEOPLE_PICK, 'INFO', 'LOW', 'picker'],
  ['PICKER_LOGOUT', 'workforce', PEOPLE_PICK, 'INFO', 'LOW', 'picker'],
  ['PICKER_ONLINE', 'pickers', PEOPLE_PICK, 'INFO', 'LOW', 'picker', false, 10 * 60 * 1000],
  ['PICKER_OFFLINE', 'pickers', PEOPLE_PICK, 'WARNING', 'NORMAL', 'picker', false, 10 * 60 * 1000],
  ['PICKER_SHIFT_BOOKED', 'workforce', 'roster,shifts,picker-dir', 'INFO', 'LOW', 'shift'],
  ['PICKER_SHIFT_STARTED', 'workforce', 'roster,shifts,picker-dir', 'INFO', 'NORMAL', 'shift'],
  ['PICKER_SHIFT_ENDED', 'workforce', 'roster,shifts,picker-dir', 'INFO', 'LOW', 'shift'],
  ['PICKER_LATE', 'workforce', 'roster,picker-dir,picking', 'WARNING', 'HIGH', 'shift', true],
  ['PICKER_ABSENT', 'workforce', 'roster,picker-dir,picking', 'WARNING', 'HIGH', 'shift', true],
  ['PRODUCT_SCAN_SUCCESS', 'pickers', PICK, 'SUCCESS', 'LOW', 'order_item'],
  ['PRODUCT_SCAN_FAILURE', 'pickers', PICK, 'WARNING', 'NORMAL', 'order_item', false, 60 * 1000],
  ['BARCODE_MISMATCH', 'pickers', 'scanner,picking,barcodes', 'WARNING', 'HIGH', 'order_item', true],
  ['WRONG_PRODUCT_SCANNED', 'pickers', 'scanner,picking', 'WARNING', 'HIGH', 'order_item', true],
  ['BAG_CODE_GENERATED', 'pickers', 'bags,picking', 'INFO', 'LOW', 'bag'],
  ['BAG_CODE_SCANNED', 'pickers', 'bags,scanner,picking', 'INFO', 'LOW', 'bag'],
  ['RACK_CODE_SCANNED', 'pickers', 'racks,scanner,bags', 'INFO', 'LOW', 'rack'],
  ['HSD_DISCONNECTED', 'system', 'scanner,picking,ds-overview', 'WARNING', 'HIGH', 'device', true, 10 * 60 * 1000],
  ['HSD_CONNECTED', 'system', 'scanner,picking,ds-overview', 'SUCCESS', 'LOW', 'device', false, 10 * 60 * 1000],
  ['HSD_OFFLINE', 'system', 'scanner,picking,ds-overview', 'WARNING', 'HIGH', 'device', true, 10 * 60 * 1000],
  ['HSD_SCANNER_ERROR', 'pickers', 'scanner,picking', 'ERROR', 'HIGH', 'device', true],
  ['HSD_OTP_ISSUE', 'security', 'picker-dir,scanner,audit', 'WARNING', 'HIGH', 'picker', true],
  ['HSD_DEVICE_ISSUE', 'pickers', 'scanner,picking,ds-overview', 'ERROR', 'HIGH', 'device', true],
  ['PICKER_REPORTED_ISSUE', 'pickers', 'picker-support,picking,exceptions', 'WARNING', 'HIGH', 'issue', true],
  ['PICKER_SLA_ISSUE', 'workforce', 'picker-dir,exceptions,picking', 'WARNING', 'HIGH', 'picker', true],

  // Riders
  ['RIDER_LOGIN', 'workforce', PEOPLE_RIDER, 'INFO', 'LOW', 'rider'],
  ['RIDER_LOGOUT', 'workforce', PEOPLE_RIDER, 'INFO', 'LOW', 'rider'],
  ['RIDER_ONLINE', 'riders', PEOPLE_RIDER, 'INFO', 'LOW', 'rider', false, 10 * 60 * 1000],
  ['RIDER_OFFLINE', 'riders', PEOPLE_RIDER, 'WARNING', 'NORMAL', 'rider', false, 10 * 60 * 1000],
  ['RIDER_AVAILABLE', 'riders', RIDER, 'INFO', 'LOW', 'rider', false, 10 * 60 * 1000],
  ['RIDER_UNAVAILABLE', 'riders', RIDER, 'WARNING', 'HIGH', 'rider', true, 10 * 60 * 1000],
  ['RIDER_SHIFT_STARTED', 'workforce', 'roster,shifts,rider-dir', 'INFO', 'NORMAL', 'shift'],
  ['RIDER_SHIFT_ENDED', 'workforce', 'roster,shifts,rider-dir', 'INFO', 'LOW', 'shift'],
  ['RIDER_COLLECTED_BAG', 'delivery', RIDER, 'INFO', 'NORMAL', 'order'],
  ['RIDER_STARTED_DELIVERY', 'delivery', RIDER, 'INFO', 'NORMAL', 'order'],
  ['RIDER_FAILED_DELIVERY', 'delivery', 'deliveries,riders,exceptions', 'ERROR', 'HIGH', 'order', true],
  ['RIDER_REPORTED_ISSUE', 'riders', 'rider-support,deliveries,exceptions', 'WARNING', 'HIGH', 'issue', true],
  ['RIDER_DELAYED', 'delivery', 'deliveries,riders,exceptions', 'WARNING', 'HIGH', 'order', true],
  ['RIDER_SLA_EXCEEDED', 'delivery', 'deliveries,riders,exceptions', 'CRITICAL', 'CRITICAL', 'order', true],
  ['RIDER_OFFLINE_DURING_DELIVERY', 'riders', RIDER, 'CRITICAL', 'CRITICAL', 'rider', true, 10 * 60 * 1000],
  ['RIDER_RETURNED_ORDER', 'delivery', 'deliveries,orders,returns', 'WARNING', 'HIGH', 'order', true],
  ['RIDER_COD_COLLECTED', 'payments', 'payments,rider-earn,deliveries', 'SUCCESS', 'NORMAL', 'order'],
  ['RIDER_COD_PENDING', 'payments', 'payments,rider-earn,deliveries', 'WARNING', 'HIGH', 'order', true],
  ['RIDER_SETTLEMENT_COMPLETED', 'payments', 'payments,rider-earn', 'SUCCESS', 'NORMAL', 'settlement'],
  ['RIDER_SETTLEMENT_PENDING', 'payments', 'payments,rider-earn', 'WARNING', 'HIGH', 'settlement', true],
  ['RIDER_WALLET_CREDITED', 'payments', 'payments,rider-earn', 'SUCCESS', 'LOW', 'wallet'],
  ['RIDER_WALLET_DEBITED', 'payments', 'payments,rider-earn', 'INFO', 'NORMAL', 'wallet'],
  ['RIDER_INCENTIVE_EARNED', 'payments', 'rider-earn,earn-rules,payments', 'SUCCESS', 'LOW', 'earning'],
  ['RIDER_PENALTY_APPLIED', 'payments', 'rider-earn,payments', 'WARNING', 'HIGH', 'earning'],

  // Login / security — global audit/users holders, plus the account the event is about.
  ['LOGIN_SUCCESS', 'security', SECURITY, 'INFO', 'LOW', 'session', false, 0, 'security'],
  ['LOGIN_FAILED', 'security', SECURITY, 'WARNING', 'HIGH', 'session', false, 0, 'security'],
  ['LOGIN_FAILED_MULTIPLE', 'security', SECURITY, 'CRITICAL', 'CRITICAL', 'session', true, 0, 'security'],
  ['LOGOUT', 'security', SECURITY, 'INFO', 'LOW', 'session', false, 0, 'security'],
  ['SESSION_EXPIRED', 'security', SECURITY, 'INFO', 'LOW', 'session', false, 0, 'security'],
  ['ACCOUNT_LOCKED', 'security', SECURITY, 'CRITICAL', 'CRITICAL', 'user', true, 15 * 60 * 1000, 'security'],
  ['ACCOUNT_UNLOCKED', 'security', SECURITY, 'SUCCESS', 'NORMAL', 'user', false, 0, 'security'],
  ['PASSWORD_CHANGED', 'security', SECURITY, 'WARNING', 'HIGH', 'user', false, 0, 'security'],
  ['PASSWORD_RESET_REQUESTED', 'security', SECURITY, 'WARNING', 'HIGH', 'user', false, 0, 'security'],
  ['PASSWORD_RESET_COMPLETED', 'security', SECURITY, 'SUCCESS', 'NORMAL', 'user', false, 0, 'security'],
  ['OTP_REQUESTED', 'security', SECURITY, 'INFO', 'LOW', 'session', false, 60 * 1000, 'security'],
  ['OTP_SUCCESS', 'security', SECURITY, 'SUCCESS', 'LOW', 'session', false, 0, 'security'],
  ['OTP_FAILED', 'security', SECURITY, 'WARNING', 'HIGH', 'session', false, 60 * 1000, 'security'],
  ['NEW_DEVICE_LOGIN', 'security', SECURITY, 'WARNING', 'HIGH', 'session', false, 0, 'security'],
  ['SUSPICIOUS_LOGIN', 'security', SECURITY, 'CRITICAL', 'CRITICAL', 'session', true, 0, 'security'],
  ['UNAUTHORIZED_API', 'security', SECURITY, 'CRITICAL', 'CRITICAL', 'request', true, 10 * 60 * 1000, 'security'],
  ['PERMISSION_DENIED', 'security', SECURITY, 'WARNING', 'HIGH', 'request', false, 10 * 60 * 1000, 'security'],
  ['ROLE_CHANGED', 'security', SECURITY, 'WARNING', 'HIGH', 'user', false, 0, 'security'],
  ['PERMISSION_CHANGED', 'security', SECURITY, 'WARNING', 'HIGH', 'role', false, 0, 'security'],
  ['USER_ACTIVATED', 'security', SECURITY, 'SUCCESS', 'NORMAL', 'user', false, 0, 'security'],
  ['USER_DEACTIVATED', 'security', SECURITY, 'WARNING', 'HIGH', 'user', false, 0, 'security'],

  // Finance extras
  ['COD_ORDER', 'payments', PAY, 'INFO', 'NORMAL', 'order'],
  ['COD_COLLECTED', 'payments', 'payments,rider-earn', 'SUCCESS', 'NORMAL', 'order'],
  ['COD_LEDGER_FAILED', 'payments', 'payments,rider-earn', 'ERROR', 'HIGH', 'order', true],
  ['DELIVERY_PENDING_REVIEW', 'delivery', 'deliveries,rider-earn', 'WARNING', 'HIGH', 'order', true],
  ['COD_SETTLEMENT', 'payments', 'payments,rider-earn', 'SUCCESS', 'NORMAL', 'settlement'],
  ['PICKER_SALARY', 'payments', 'picker-earn,payments', 'INFO', 'LOW', 'payroll'],
  ['PICKER_INCENTIVE', 'payments', 'picker-earn,payments', 'SUCCESS', 'LOW', 'earning'],
  ['REVENUE_ANOMALY', 'payments', PAY, 'CRITICAL', 'CRITICAL', 'finance', true],
  ['PAYMENT_GATEWAY_FAILURE', 'payments', 'payments,integrations', 'CRITICAL', 'CRITICAL', 'gateway', true],
  ['SETTLEMENT_FAILURE', 'payments', 'payments,rider-earn', 'ERROR', 'CRITICAL', 'settlement', true],
  ['REFUND_FAILURE', 'payments', 'payments,returns', 'ERROR', 'HIGH', 'refund', true],

  // Inventory / warehouse / dark store
  ['LOW_STOCK', 'inventory', STOCK, 'WARNING', 'HIGH', 'sku', true, 60 * 60 * 1000],
  ['OUT_OF_STOCK', 'inventory', STOCK, 'ERROR', 'HIGH', 'sku', true, 60 * 60 * 1000],
  ['INVENTORY_MISMATCH', 'inventory', 'wh-audit,ds-audit,store-inv,wh-inv', 'ERROR', 'HIGH', 'sku', true],
  ['STOCK_ADJUSTMENT', 'inventory', 'store-inv,wh-inv,wh-audit,ds-audit', 'INFO', 'NORMAL', 'sku'],
  ['PRODUCT_RECEIVED', 'inventory', 'inbound,ds-receive,store-inv,wh-inv', 'SUCCESS', 'NORMAL', 'receipt'],
  ['PRODUCT_REJECTED', 'inventory', 'inbound,ds-receive', 'WARNING', 'HIGH', 'receipt', true],
  ['PUTAWAY_COMPLETED', 'inventory', 'inbound,wh,wh-inv', 'SUCCESS', 'LOW', 'putaway'],
  ['PUTAWAY_FAILURE', 'inventory', 'inbound,wh,exceptions', 'ERROR', 'HIGH', 'putaway', true],
  ['WAREHOUSE_ISSUE', 'inventory', 'wh,wh-inv,exceptions', 'ERROR', 'HIGH', 'warehouse', true],
  ['DARK_STORE_ISSUE', 'inventory', 'ds-overview,store-inv,exceptions', 'ERROR', 'HIGH', 'store', true],
  ['INVENTORY_SYNC_FAILURE', 'inventory', 'store-inv,wh-inv,integrations', 'ERROR', 'HIGH', 'sync', true],
  ['MASTERSHEET_IMPORT_COMPLETED', 'catalog', 'mastersheet,catalog', 'SUCCESS', 'NORMAL', 'import'],
  ['MASTERSHEET_IMPORT_FAILED', 'catalog', 'mastersheet,catalog', 'ERROR', 'HIGH', 'import', true],

  // Customer support
  ['CUSTOMER_COMPLAINT', 'customers', 'support', 'WARNING', 'HIGH', 'ticket', true],
  ['TICKET_CREATED', 'customers', 'support', 'INFO', 'NORMAL', 'ticket', true],
  ['TICKET_ASSIGNED', 'customers', 'support', 'INFO', 'NORMAL', 'ticket'],
  ['TICKET_ESCALATED', 'customers', 'support,exceptions', 'ERROR', 'HIGH', 'ticket', true],
  ['TICKET_PENDING', 'customers', 'support', 'WARNING', 'NORMAL', 'ticket', true],
  ['TICKET_RESOLVED', 'customers', 'support', 'SUCCESS', 'LOW', 'ticket'],
  ['REFUND_REQUESTED', 'customers', 'returns,payments,support', 'WARNING', 'HIGH', 'refund', true],
  ['DELIVERY_COMPLAINT', 'customers', 'support,deliveries', 'WARNING', 'HIGH', 'ticket', true],
  ['MISSING_PRODUCT_COMPLAINT', 'customers', 'support,orders', 'WARNING', 'HIGH', 'ticket', true],
  ['WRONG_PRODUCT_COMPLAINT', 'customers', 'support,orders', 'WARNING', 'HIGH', 'ticket', true],
  ['PAYMENT_COMPLAINT', 'customers', 'support,payments', 'WARNING', 'HIGH', 'ticket', true],
  ['CUSTOMER_RATING', 'customers', 'support,customers', 'INFO', 'LOW', 'review'],
  ['NEGATIVE_REVIEW', 'customers', 'support,customers', 'WARNING', 'HIGH', 'review', true],
  ['HIGH_PRIORITY_COMPLAINT', 'customers', 'support,exceptions', 'CRITICAL', 'CRITICAL', 'ticket', true],
  ['CUSTOMER_CHAT', 'customers', 'support', 'INFO', 'NORMAL', 'ticket'],

  // Catalog
  ['PRODUCT_CREATED', 'catalog', 'catalog', 'SUCCESS', 'LOW', 'product'],
  ['PRODUCT_UPDATED', 'catalog', 'catalog', 'INFO', 'LOW', 'product'],
  ['PRODUCT_DEACTIVATED', 'catalog', 'catalog', 'WARNING', 'NORMAL', 'product'],
  ['PRODUCT_PRICE_CHANGED', 'catalog', 'catalog,promotions', 'INFO', 'NORMAL', 'product'],
  ['PRODUCT_STOCK_CHANGED', 'catalog', 'catalog,store-inv,wh-inv', 'INFO', 'LOW', 'product', false, 10 * 60 * 1000],
  ['CATEGORY_CREATED', 'catalog', 'categories', 'SUCCESS', 'LOW', 'category'],
  ['CATEGORY_UPDATED', 'catalog', 'categories', 'INFO', 'LOW', 'category'],
  ['CATEGORY_DISABLED', 'catalog', 'categories', 'WARNING', 'NORMAL', 'category'],
  ['PROMOTION_CREATED', 'catalog', 'promotions', 'SUCCESS', 'LOW', 'promotion'],
  ['PROMOTION_UPDATED', 'catalog', 'promotions', 'INFO', 'LOW', 'promotion'],
  ['PROMOTION_EXPIRED', 'catalog', 'promotions', 'WARNING', 'NORMAL', 'promotion'],
  ['HOME_CONTENT_UPDATED', 'catalog', 'cms-home', 'INFO', 'LOW', 'content'],
  ['BANNER_UPLOADED', 'catalog', 'cms-home,cms-media', 'SUCCESS', 'LOW', 'banner'],
  ['BANNER_FAILED', 'catalog', 'cms-home,cms-media', 'ERROR', 'HIGH', 'banner', true],
  ['MEDIA_UPLOAD_SUCCESS', 'catalog', 'cms-media', 'SUCCESS', 'LOW', 'media'],
  ['MEDIA_UPLOAD_FAILED', 'catalog', 'cms-media', 'ERROR', 'NORMAL', 'media'],

  // Container stalls
  ['STALL_CREATED', 'stalls', 'stall-overview,stalls,stall-home', 'SUCCESS', 'LOW', 'stall'],
  ['STALL_UPDATED', 'stalls', 'stalls,stall-home,stall-overview', 'INFO', 'LOW', 'stall'],
  ['STALL_EMPLOYEE_ADDED', 'stalls', 'stall-staff,stall-home', 'INFO', 'LOW', 'stall_employee'],
  ['STALL_EMPLOYEE_REMOVED', 'stalls', 'stall-staff,stall-home', 'WARNING', 'NORMAL', 'stall_employee'],
  ['STALL_ORDER_CREATED', 'stalls', STALL_OPS, 'INFO', 'NORMAL', 'stall_order'],
  ['STALL_ORDER_COMPLETED', 'stalls', STALL_OPS, 'SUCCESS', 'LOW', 'stall_order'],
  ['STALL_CONVERSION', 'stalls', 'stall-conv,stall-home', 'SUCCESS', 'NORMAL', 'conversion'],
  ['STALL_INCENTIVE', 'stalls', STALL_MONEY, 'INFO', 'LOW', 'incentive'],
  ['STALL_EARNINGS', 'stalls', STALL_MONEY, 'INFO', 'NORMAL', 'earning'],
  ['STALL_ISSUE', 'stalls', 'stall-overview,stall-orders,stall-home,exceptions', 'ERROR', 'HIGH', 'stall', true],
  ['STALL_ADVERTISEMENT', 'stalls', 'stall-ads,stall-home', 'INFO', 'LOW', 'ad'],
  ['STALL_SAMPLE', 'stalls', 'stall-samples,stall-home', 'INFO', 'LOW', 'sample'],
  ['STALL_PAYMENT_ISSUE', 'stalls', 'stall-earnings,payments,stall-home', 'ERROR', 'HIGH', 'earning', true],

  // Bulk delivery
  ['BULK_ORDER_CREATED', 'delivery', BULK, 'INFO', 'NORMAL', 'bulk_order'],
  ['BULK_ORDER_DETECTED', 'delivery', BULK, 'INFO', 'NORMAL', 'bulk_order'],
  ['BULK_ORDER_QUEUED', 'delivery', 'bd-queue,bulk-orders', 'INFO', 'NORMAL', 'bulk_order'],
  ['BULK_BATCH_CREATED', 'delivery', 'bd-batches,bulk-orders', 'INFO', 'NORMAL', 'batch'],
  ['BULK_BATCH_ASSIGNED', 'delivery', 'bd-batches,bd-ops', 'INFO', 'NORMAL', 'batch'],
  ['RUN_SHEET_GENERATED', 'delivery', 'bd-stops,bd-batches', 'SUCCESS', 'NORMAL', 'run_sheet'],
  ['ROUTE_GENERATED', 'delivery', 'bd-route,bd-batches', 'SUCCESS', 'NORMAL', 'route'],
  ['ROUTE_CHANGED', 'delivery', 'bd-route,bd-exceptions', 'WARNING', 'HIGH', 'route'],
  ['BULK_DRIVER_ASSIGNED', 'delivery', 'bd-ops,bd-batches,riders', 'INFO', 'NORMAL', 'batch'],
  ['BULK_DELIVERY_STARTED', 'delivery', 'bd-track,deliveries,bd-overview', 'INFO', 'NORMAL', 'trip'],
  ['BULK_DELIVERY_COMPLETED', 'delivery', 'bd-overview,deliveries,bd-track', 'SUCCESS', 'NORMAL', 'trip'],
  ['BULK_DELIVERY_FAILED', 'delivery', 'bd-exceptions,deliveries,bd-overview', 'ERROR', 'HIGH', 'trip', true],
  ['VEHICLE_UNAVAILABLE', 'delivery', 'vehicles,bd-exceptions', 'WARNING', 'HIGH', 'vehicle', true],
  ['FLEET_ISSUE', 'delivery', 'vehicles,bd-exceptions', 'ERROR', 'HIGH', 'vehicle', true],
  ['ROUTE_ISSUE', 'delivery', 'bd-route,bd-exceptions', 'ERROR', 'HIGH', 'route', true],
  ['DELIVERY_EXCEPTION', 'delivery', 'bd-exceptions,exceptions,deliveries', 'ERROR', 'HIGH', 'exception', true],
  ['ZONE_ISSUE', 'delivery', 'zones,bd-exceptions', 'WARNING', 'HIGH', 'zone', true],
  ['OPERATOR_ISSUE', 'delivery', 'bd-ops,bd-exceptions', 'WARNING', 'HIGH', 'operator', true],

  // System
  ['API_ERROR_THRESHOLD', 'system', SYSTEM, 'CRITICAL', 'CRITICAL', 'service', true],
  ['INTEGRATION_FAILURE', 'system', 'integrations,settings', 'ERROR', 'HIGH', 'integration', true],
  ['DATABASE_ISSUE', 'system', SYSTEM, 'CRITICAL', 'CRITICAL', 'database', true],
  ['REDIS_ISSUE', 'system', SYSTEM, 'CRITICAL', 'CRITICAL', 'redis', true],
  ['NOTIFICATION_SERVICE_FAILURE', 'system', SYSTEM, 'ERROR', 'HIGH', 'notifications', true],
  ['THIRD_PARTY_FAILURE', 'system', 'integrations', 'ERROR', 'HIGH', 'integration', true],
  ['SCHEDULED_JOB_FAILURE', 'system', SYSTEM, 'ERROR', 'HIGH', 'job', true],
  ['WORKER_FAILURE', 'system', SYSTEM, 'ERROR', 'HIGH', 'worker', true],
  ['QUEUE_FAILURE', 'system', SYSTEM, 'CRITICAL', 'CRITICAL', 'queue', true],
  ['WEBSOCKET_ISSUE', 'system', SYSTEM, 'WARNING', 'HIGH', 'realtime', true, 10 * 60 * 1000],
  ['CRITICAL_BACKEND_ERROR', 'system', SYSTEM, 'CRITICAL', 'CRITICAL', 'service', true],
  ['MAINTENANCE', 'system', 'settings,dashboard', 'WARNING', 'HIGH', 'system'],
];

function channelsFor(priority: Priority, severity: Severity): Channel[] {
  if (priority === 'CRITICAL' || severity === 'CRITICAL') return ['in_app', 'realtime', 'email'];
  if (priority === 'LOW') return ['in_app'];
  return ['in_app', 'realtime'];
}

function build(row: Row): EventDef {
  const [eventType, category, modules, severity, priority, entityType, requiresAction, debounceMs, audience] = row;
  const moduleList = modules.split(',').map((m) => m.trim()).filter(Boolean);
  const security = audience === 'security' || category === 'security';
  return {
    eventType,
    category,
    modules: moduleList,
    severity,
    priority,
    requiresAction: Boolean(requiresAction) || severity === 'ACTION_REQUIRED',
    channels: channelsFor(priority, severity),
    debounceMs: debounceMs || undefined,
    audience: security ? 'security' : 'scoped',
    includeSubject: security,
    entityType,
    module: moduleList[0] || category,
  };
}

export const OPS_EVENTS: Readonly<Record<string, EventDef>> = Object.freeze(
  Object.fromEntries(ROWS.map((row) => [row[0], build(row)])),
);

export function eventDef(eventType: string): EventDef | null {
  return OPS_EVENTS[eventType] ?? null;
}

export function eventTypeList(): string[] {
  return Object.keys(OPS_EVENTS);
}

const TITLE_OVERRIDES: Record<string, string> = {
  ORDER_CREATED: 'New order',
  PAYMENT_SUCCESS: 'Payment successful',
  PAYMENT_FAILED: 'Payment failed',
  PAYMENT_ON_CANCELLED_ORDER: 'Paid order was cancelled',
  PAYMENT_AMOUNT_MISMATCH: 'Payment amount does not match',
  PAYMENT_PENDING: 'Payment pending',
  PAYMENT_TIMEOUT: 'Payment timed out',
  ORDER_CANCELLED: 'Order cancelled',
  ORDER_DELIVERED: 'Order delivered',
  ORDER_STUCK_SLA: 'Order stuck past SLA',
  PICKER_STARTED_PICKING: 'Picker started picking',
  RIDER_ACCEPTED_ORDER: 'Rider accepted order',
  RIDER_OUT_FOR_DELIVERY: 'Out for delivery',
  LOW_STOCK: 'Low stock',
  OUT_OF_STOCK: 'Out of stock',
  TICKET_CREATED: 'Support ticket created',
  LOGIN_FAILED_MULTIPLE: 'Multiple failed sign-ins',
  ACCOUNT_LOCKED: 'Account locked',
  PERMISSION_DENIED: 'Permission denied',
  UNAUTHORIZED_API: 'Unauthorized access attempt',
  PAYMENT_GATEWAY_FAILURE: 'Payment gateway failure',
  COD_ORDER: 'COD order',
};

export function titleFor(eventType: string, input: OpsEventInput): string {
  if (input.title?.trim()) return input.title.trim();
  const base = TITLE_OVERRIDES[eventType] || eventType.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()).replace(/\bHsd\b/g, 'HSD').replace(/\bCod\b/g, 'COD').replace(/\bSla\b/g, 'SLA').replace(/\bOtp\b/g, 'OTP');
  if (input.orderNumber && (eventType === 'ORDER_CREATED' || eventType === 'COD_ORDER' || eventType === 'ORDER_CONFIRMED')) {
    return `${base} ${input.orderNumber}`;
  }
  return base;
}

export function messageFor(eventType: string, input: OpsEventInput): string {
  if (input.message?.trim()) return input.message.trim();
  const order = input.orderNumber || input.orderId;
  const parts = [
    order ? `Order ${order}` : '',
    input.customerName || '',
    input.pickerName ? `Picker ${input.pickerName}` : '',
    input.riderName ? `Rider ${input.riderName}` : '',
    input.storeId ? `Store ${input.storeId}` : '',
    input.warehouseId ? `Warehouse ${input.warehouseId}` : '',
    input.zoneId ? `Zone ${input.zoneId}` : '',
    input.stallId ? `Stall ${input.stallId}` : '',
    typeof input.amount === 'number' ? `₹${input.amount}` : '',
    input.status ? `Status ${input.status}` : '',
  ].filter(Boolean);
  const detail = parts.join(' · ');
  const label = titleFor(eventType, { ...input, title: undefined, message: undefined, orderNumber: undefined });
  return detail ? `${label}. ${detail}` : label;
}

export function preferredAction(def: EventDef, input: OpsEventInput): string {
  if (input.actionUrl?.trim()) return input.actionUrl.trim();
  if (input.orderId && (def.category === 'orders' || def.category === 'delivery' || def.category === 'payments' || def.category === 'pickers')) {
    return `/orders/${input.orderId}`;
  }
  if (def.category === 'payments') return '/payments';
  if (def.category === 'riders') return '/riders';
  if (def.category === 'pickers' || def.category === 'workforce') return '/picker-dir';
  if (def.category === 'customers') return '/support';
  if (def.category === 'inventory') return input.warehouseId ? '/wh-inv' : '/store-inv';
  if (def.category === 'catalog') return '/catalog';
  if (def.category === 'stalls') return '/stalls';
  if (def.category === 'security') return '/account';
  if (def.category === 'delivery') return '/deliveries';
  return '/dashboard';
}
