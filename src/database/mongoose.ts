import dns from 'dns';
import net from 'net';
import mongoose, { ConnectOptions } from 'mongoose';
import { logger } from '../utils/logger';
import { getBrand } from '../config/brand';

// Fail fast when DB is down instead of buffering queries for 10s (e.g. login lookups).
mongoose.set('bufferCommands', false);

/** Last good A/AAAA result, used when both public and OS resolvers blip. */
const DNS_CACHE_MS = 5 * 60 * 1000;
const dnsCache = new Map<string, { address: string; family: number; at: number }>();
let lastDnsCacheLog = 0;
let useResilientLookup = false;

function configureDnsResolvers() {
  const fromEnv = (process.env.DNS_SERVERS || process.env.MONGO_DNS_SERVERS || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && s.toLowerCase() !== 'system');
  const usePublicDns =
    process.env.MONGO_USE_PUBLIC_DNS === 'true' ||
    (process.env.MONGO_USE_PUBLIC_DNS !== 'false' && process.platform === 'win32' && fromEnv.length === 0);
  const defaults = usePublicDns ? ['8.8.8.8', '1.1.1.1'] : [];
  const servers = fromEnv.length > 0 ? fromEnv : defaults;
  useResilientLookup = servers.length > 0 || process.platform === 'win32';
  if (servers.length === 0) return;
  dns.setServers(servers);
  logger.info('DNS resolvers configured for MongoDB', { servers });
}

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | dns.LookupAddress[],
  family?: number,
) => void;

/**
 * MongoDB sockets resolve hosts with getaddrinfo. `dns.setServers` does not
 * affect that path, so Windows can throw `getaddrinfo ENOTFOUND` on Atlas
 * shard hosts after the process has already connected. Resolve through the
 * configured DNS servers first, then the OS resolver, then a short cache.
 */
function mongoLookup(
  hostname: string,
  options: dns.LookupOptions | LookupCallback,
  callback?: LookupCallback,
): void {
  const opts: dns.LookupOptions = typeof options === 'function' ? {} : options || {};
  const cb = (typeof options === 'function' ? options : callback) as LookupCallback;
  const family: 4 | 6 = opts.family === 6 ? 6 : 4;
  const host = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;

  const finish = (err: NodeJS.ErrnoException | null, address: string, fam: number) => {
    if (opts.all) {
      cb(err, err || !address ? [] : [{ address, family: fam }]);
      return;
    }
    cb(err, address, fam);
  };

  const ipFamily = net.isIP(host);
  if (ipFamily !== 0) {
    finish(null, host, ipFamily);
    return;
  }

  const remember = (address: string, fam: number) => {
    dnsCache.set(`${family}:${host}`, { address, family: fam, at: Date.now() });
  };

  const useCacheOrFail = (err: NodeJS.ErrnoException | null) => {
    const hit = dnsCache.get(`${family}:${host}`);
    if (hit && Date.now() - hit.at < DNS_CACHE_MS) {
      const now = Date.now();
      if (now - lastDnsCacheLog > 30_000) {
        lastDnsCacheLog = now;
        logger.warn('MongoDB DNS lookup failed; using recent address', {
          hostname: host,
          error: err?.message,
        });
      }
      finish(null, hit.address, hit.family);
      return;
    }
    finish(err, '', family);
  };

  // OS getaddrinfo is the fast path (public resolvers can take multiple seconds
  // and blow waitQueueTimeoutMS during checkout). Public DNS is the fallback
  // for Windows ENOTFOUND on Atlas shard hosts.
  dns.lookup(host, { family, hints: opts.hints, all: false }, (lookupErr, address, fam) => {
    if (!lookupErr && address) {
      remember(address, fam);
      finish(null, address, fam);
      return;
    }

    const resolve = family === 6 ? dns.resolve6 : dns.resolve4;
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      useCacheOrFail(lookupErr || Object.assign(new Error('public DNS lookup timed out'), { code: 'ETIMEOUT' }));
    }, 2000);
    timer.unref?.();
    resolve(host, (err, addresses) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!err && addresses && addresses.length > 0) {
        remember(addresses[0], family);
        finish(null, addresses[0], family);
        return;
      }
      useCacheOrFail((err || lookupErr) as NodeJS.ErrnoException);
    });
  });
}

async function resolveSrvMongoUri(srvUri: string): Promise<string> {
  if (!srvUri || !srvUri.startsWith('mongodb+srv://')) return srvUri;

  const withoutScheme = srvUri.slice('mongodb+srv://'.length);
  const atIndex = withoutScheme.lastIndexOf('@');
  const credsPart = atIndex >= 0 ? withoutScheme.slice(0, atIndex) : '';
  const hostAndRest = atIndex >= 0 ? withoutScheme.slice(atIndex + 1) : withoutScheme;
  const slashIndex = hostAndRest.indexOf('/');
  const hostname = slashIndex >= 0 ? hostAndRest.slice(0, slashIndex) : hostAndRest.split('?')[0];
  const pathAndQuery = slashIndex >= 0 ? hostAndRest.slice(slashIndex) : '';

  const clusterHost = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;
  const srvRecords = await dns.promises.resolveSrv(`_mongodb._tcp.${clusterHost}`);
  // Node returns FQDNs with a trailing dot. TLS SNI must be the bare hostname.
  const hosts = srvRecords.map((r) => `${r.name.replace(/\.$/, '')}:${r.port}`).join(',');

  let txtParams = new URLSearchParams();
  try {
    const txt = await dns.promises.resolveTxt(clusterHost);
    txtParams = new URLSearchParams(txt.map((parts) => parts.join('')).join('&'));
  } catch {
    // Seed list still works if the TXT record is briefly unavailable.
  }

  const pathOnly = pathAndQuery.split('?')[0] || '';
  const params = new URLSearchParams(pathAndQuery.includes('?') ? pathAndQuery.slice(pathAndQuery.indexOf('?') + 1) : '');
  if (!params.has('ssl')) params.set('ssl', 'true');
  if (!params.has('authSource')) params.set('authSource', txtParams.get('authSource') || (credsPart ? 'admin' : ''));
  if (!params.get('authSource')) params.delete('authSource');
  if (!params.has('replicaSet') && txtParams.get('replicaSet')) params.set('replicaSet', txtParams.get('replicaSet')!);
  if (!params.has('retryWrites')) params.set('retryWrites', 'true');
  if (!params.has('w')) params.set('w', 'majority');

  const query = params.toString();
  const prefix = credsPart ? `mongodb://${credsPart}@` : 'mongodb://';
  return `${prefix}${hosts}${pathOnly}${query ? `?${query}` : ''}`;
}

async function prepareMongoUri(uri: string): Promise<string> {
  configureDnsResolvers();
  if (!uri.startsWith('mongodb+srv://')) return uri;
  const shouldResolve =
    process.platform === 'win32' ||
    Boolean(process.env.DNS_SERVERS?.trim()) ||
    Boolean(process.env.MONGO_DNS_SERVERS?.trim());
  if (!shouldResolve) return uri;

  try {
    const resolved = await resolveSrvMongoUri(uri);
    logger.info('Resolved mongodb+srv URI to standard connection string');
    return resolved;
  } catch (err) {
    logger.warn('SRV pre-resolve failed; connecting with mongodb+srv and alternate DNS', {
      error: (err as Error).message,
    });
    return uri;
  }
}

function intEnv(name: string, fallback: number, min: number, max: number): number {
  const n = parseInt(String(process.env[name] || ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * Pool sizes are env-tunable. Prefer a modest minPoolSize on API workers so
 * idle replicas do not pre-open large Atlas connection budgets
 * (workers × hosts × minPool × shards).
 */
function resolvePoolSizes() {
  return {
    maxPoolSize: intEnv('MONGO_MAX_POOL_SIZE', 50, 5, 200),
    minPoolSize: intEnv('MONGO_MIN_POOL_SIZE', 2, 0, 100),
    // Must stay above serverSelectionTimeoutMS so a slow handshake surfaces as a
    // selection error instead of MongoWaitQueueTimeoutError during startup.
    waitQueueTimeoutMS: intEnv('MONGO_WAIT_QUEUE_TIMEOUT_MS', 15000, 1000, 60000),
  };
}

function buildConnectOptions(uri: string): ConnectOptions {
  const pool = resolvePoolSizes();
  const options: ConnectOptions = {
    maxPoolSize: pool.maxPoolSize,
    minPoolSize: Math.min(pool.minPoolSize, pool.maxPoolSize),
    waitQueueTimeoutMS: pool.waitQueueTimeoutMS,
    serverSelectionTimeoutMS: 10000,
    socketTimeoutMS: 45000,
    family: 4,
    retryWrites: true,
    w: 'majority',
    connectTimeoutMS: 10000,
    heartbeatFrequencyMS: 30000,
    ...(useResilientLookup ? { lookup: mongoLookup } : {}),
  };
  // authSource: admin breaks local/no-auth URIs; only set when credentials are present.
  if (/@/.test(uri)) {
    (options as Record<string, unknown>).authSource = 'admin';
  }
  return options;
}

let connectPromise: Promise<void> | null = null;
let poolMonitorStarted = false;

export function isConnected(): boolean {
  return mongoose.connection.readyState === 1;
}

export async function waitForConnection(timeoutMs = 10000): Promise<void> {
  if (isConnected()) return;
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      if (isConnected()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error('MongoDB connection timeout'));
      setTimeout(check, 100);
    };
    check();
  });
}

function setupPoolMonitoring() {
  if (poolMonitorStarted) return;
  poolMonitorStarted = true;
  const interval = setInterval(() => {
    try {
      const stats = getPoolStatistics();
      if (stats.utilization > 80) {
        logger.warn('[DB Pool] High utilization detected', {
          utilization: `${stats.utilization}%`,
          active: stats.activeConnections,
          available: stats.availableConnections,
          waiting: stats.waitingRequests,
        });
      }
      if (stats.waitingRequests > 0) {
        logger.warn('[DB Pool] Requests waiting for connection', { count: stats.waitingRequests });
      }
    } catch {
      // Monitoring is non-critical.
    }
  }, 30000);
  interval.unref?.();
  process.on('exit', () => clearInterval(interval));
}

/** Driver 5 ConnectionPool fields. There is one pool per server, not one on the topology. */
export interface DriverPoolSnapshot {
  currentCheckedOutCount?: number;
  availableConnectionCount?: number;
  pendingConnectionCount?: number;
  waitQueueSize?: number;
  totalConnectionCount?: number;
  options?: { maxPoolSize?: number };
}

/** Per-server pool view — waitingRequests elsewhere is a SUM across servers, not unique users. */
export interface ServerPoolStatistics {
  /** Safe identifier (host:port or opaque index). Never a full URI with credentials. */
  serverId: string;
  serverType: string | null;
  maxPoolSize: number;
  currentCheckedOutCount: number;
  availableConnectionCount: number;
  waitQueueSize: number;
  pendingConnectionCount: number;
  totalConnectionCount: number | null;
}

export interface PoolStatistics {
  activeConnections: number;
  idleConnections: number;
  availableConnections: number;
  pendingConnections: number;
  /** Sum of per-server waitQueueSize — NOT unique waiting users. */
  waitingRequests: number;
  /** Max waitQueueSize on any single server. */
  maxWaitingRequests: number;
  /** Max currentCheckedOutCount on any single server. */
  maxCheckedOutPerServer: number;
  maxPoolSize: number;
  utilization: number;
  servers: number;
  metricsAvailable: boolean;
  status: 'HIGH' | 'MEDIUM' | 'LOW' | 'UNKNOWN';
  perServer: ServerPoolStatistics[];
  note: string;
}

function poolStatus(utilization: number, metricsAvailable: boolean): PoolStatistics['status'] {
  if (!metricsAvailable) return 'UNKNOWN';
  if (utilization > 80) return 'HIGH';
  if (utilization > 50) return 'MEDIUM';
  return 'LOW';
}

const POOL_METRIC_NOTE =
  'waitingRequests is the SUM of per-server waitQueueSize (not unique users). Prefer maxWaitingRequests / perServer.';

/** Strip credentials; keep host:port or opaque label only. */
export function sanitizeServerId(raw: unknown, fallbackIndex: number): string {
  const s = String(raw || '').trim();
  if (!s) return `server-${fallbackIndex}`;
  // Never emit user:pass@host
  const withoutCreds = s.replace(/\/\/[^/]+@/g, '//');
  try {
    if (withoutCreds.includes('://')) {
      const u = new URL(withoutCreds);
      return u.host || `server-${fallbackIndex}`;
    }
  } catch {
    /* fall through */
  }
  // host:port or address object string
  const hostPort = withoutCreds.match(/([a-zA-Z0-9._-]+:\d+)/);
  if (hostPort) return hostPort[1];
  if (withoutCreds.length > 80) return `server-${fallbackIndex}`;
  return withoutCreds.replace(/[^a-zA-Z0-9._:\-[\]]/g, '_').slice(0, 80);
}

/**
 * Reads mongodb driver 5.9 pools (`server.pool.currentCheckedOutCount`).
 * The old `topology.s.pool.checkedOut` path does not exist and always returned zeros.
 */
export function summarizeConnectionPools(
  servers:
    | Iterable<{
        pool?: DriverPoolSnapshot | null;
        description?: string;
        address?: string | { host?: string; port?: number };
        type?: string;
      }>
    | null
    | undefined,
  configuredMax: number,
): PoolStatistics {
  const list = servers ? Array.from(servers) : [];
  let activeConnections = 0;
  let idleConnections = 0;
  let pendingConnections = 0;
  let waitingRequests = 0;
  let maxWaitingRequests = 0;
  let maxCheckedOutPerServer = 0;
  let maxPoolSize = 0;
  let serversWithPool = 0;
  const perServer: ServerPoolStatistics[] = [];

  list.forEach((server, index) => {
    const pool = server?.pool;
    if (!pool || typeof pool.currentCheckedOutCount !== 'number') return;
    serversWithPool += 1;
    const checkedOut = pool.currentCheckedOutCount || 0;
    const wait = pool.waitQueueSize || 0;
    const available = pool.availableConnectionCount || 0;
    const pending = pool.pendingConnectionCount || 0;
    const serverMax = pool.options?.maxPoolSize || 0;
    activeConnections += checkedOut;
    idleConnections += available;
    pendingConnections += pending;
    waitingRequests += wait;
    maxPoolSize += serverMax;
    if (wait > maxWaitingRequests) maxWaitingRequests = wait;
    if (checkedOut > maxCheckedOutPerServer) maxCheckedOutPerServer = checkedOut;

    let addressRaw: unknown = server.address ?? server.description;
    if (addressRaw && typeof addressRaw === 'object') {
      const a = addressRaw as { host?: string; port?: number };
      addressRaw = a.host && a.port != null ? `${a.host}:${a.port}` : JSON.stringify(addressRaw);
    }
    perServer.push({
      serverId: sanitizeServerId(addressRaw, index),
      serverType: server.type ? String(server.type) : null,
      maxPoolSize: serverMax,
      currentCheckedOutCount: checkedOut,
      availableConnectionCount: available,
      waitQueueSize: wait,
      pendingConnectionCount: pending,
      totalConnectionCount:
        typeof pool.totalConnectionCount === 'number' ? pool.totalConnectionCount : null,
    });
  });

  if (serversWithPool === 0) {
    return {
      activeConnections: 0,
      idleConnections: 0,
      availableConnections: 0,
      pendingConnections: 0,
      waitingRequests: 0,
      maxWaitingRequests: 0,
      maxCheckedOutPerServer: 0,
      maxPoolSize: configuredMax,
      utilization: 0,
      servers: 0,
      metricsAvailable: false,
      status: 'UNKNOWN',
      perServer: [],
      note: POOL_METRIC_NOTE,
    };
  }

  const max = maxPoolSize || configuredMax;
  const utilization = max > 0 ? Math.round((activeConnections / max) * 100) : 0;
  return {
    activeConnections,
    idleConnections,
    availableConnections: idleConnections,
    pendingConnections,
    waitingRequests,
    maxWaitingRequests,
    maxCheckedOutPerServer,
    maxPoolSize: max,
    utilization,
    servers: serversWithPool,
    metricsAvailable: true,
    status: poolStatus(utilization, true),
    perServer,
    note: POOL_METRIC_NOTE,
  };
}

export function getPoolStatistics(): PoolStatistics {
  const configuredMax = resolvePoolSizes().maxPoolSize;
  try {
    const client = mongoose.connection.getClient() as {
      topology?: { s?: { servers?: Map<string, { pool?: DriverPoolSnapshot; description?: string }> } };
    };
    const servers = client?.topology?.s?.servers;
    return summarizeConnectionPools(servers ? servers.values() : undefined, configuredMax);
  } catch {
    return summarizeConnectionPools(undefined, configuredMax);
  }
}

export function getConnectionPoolHealth() {
  const stats = getPoolStatistics();
  const connected = mongoose.connection.readyState === 1;
  let status: 'healthy' | 'degraded' | 'unhealthy' | 'unknown' = 'unknown';
  if (!connected) status = 'unhealthy';
  else if (!stats.metricsAvailable) status = 'unknown';
  else if (stats.waitingRequests >= 5 || stats.utilization >= 90) status = 'degraded';
  else status = 'healthy';

  return {
    status,
    database: connected ? 'connected' : 'disconnected',
    pool: stats,
    timestamp: new Date().toISOString(),
  };
}

export async function connectDB(): Promise<void> {
  try {
    const rawUri =
      process.env.MONGO_URI || process.env.MONGODB_URI || getBrand().infrastructure.localMongoUri;
    const uri = await prepareMongoUri(rawUri);

    const connectOpts = buildConnectOptions(uri);
    const conn = await mongoose.connect(uri, connectOpts);
    const pool = resolvePoolSizes();

    logger.info('MongoDB Connected', {
      host: conn.connection.host,
      database: conn.connection.name,
      poolSize: { min: Math.min(pool.minPoolSize, pool.maxPoolSize), max: pool.maxPoolSize },
    });

    setupPoolMonitoring();
    try {
      const { startPerfInstrumentation } = await import('../observability');
      startPerfInstrumentation(mongoose.connection.getClient());
    } catch {
      // Perf instrumentation is optional — never block DB connect.
    }
  } catch (err) {
    const message = (err as Error).message;
    const srvHint =
      message.includes('querySrv') || message.includes('ECONNREFUSED')
        ? 'DNS blocked mongodb+srv. Set DNS_SERVERS=8.8.8.8,1.1.1.1 (or MONGO_USE_PUBLIC_DNS=true) in .env'
        : undefined;
    logger.error('Database connection error', { error: message, hint: srvHint });
    if (process.env.NODE_ENV === 'test') {
      logger.warn('Test mode: continuing without database');
      return;
    }
    throw err;
  }
}

export async function ensureDbConnection(timeoutMs = 15000): Promise<void> {
  if (isConnected()) return;

  const state = mongoose.connection.readyState;
  if (state === 0 || state === 3) {
    if (!connectPromise) {
      connectPromise = connectDB().finally(() => {
        connectPromise = null;
      });
    }
    try {
      await connectPromise;
    } catch {
      throw Object.assign(
        new Error('Database is not available. Please ensure MongoDB is running and MONGO_URI is correct.'),
        { statusCode: 503 },
      );
    }
  }

  try {
    await waitForConnection(timeoutMs);
  } catch {
    throw Object.assign(
      new Error('Database is not available. Please ensure MongoDB is running and MONGO_URI is correct.'),
      { statusCode: 503 },
    );
  }
}

export { mongoose };
export default connectDB;
