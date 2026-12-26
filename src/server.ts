import './config/env';
import cluster from 'node:cluster';
import { createServer } from 'http';
import { createApp } from './app';
import { appConfig, validateEnvironment } from './config/env';
import { validateJWTSecret } from './middleware/auth.middleware';
import { connectDB, isConnected, mongoose, waitForConnection } from './database/mongoose';
import { beginReadinessDrain, canAcceptRequests, recordProcessEvent } from './process-lifecycle';
import { logger } from './utils/logger';
import {
  warmSmtpConnection,
  logEmailProviderStatus,
  probeHttpEmailProviders,
} from './services/email.service';
import { startOfferSweeper } from './services/offerSweeper.service';
import { startAcceptedOrderExpiry } from './modules/orders/accepted-order-expiry.job';
import { startOrderAutoCancelJob } from './modules/orders/order-auto-cancel.job';
import { startWorldlineReconciliation } from './modules/payments/worldline-reconciliation.job';
import { startPickerAutoCheckout } from './modules/picker/picker.autocheckout.job';
import { startPickerShiftTemplateSync } from './modules/picker/picker.shift-template.sync';
import { startPickerShiftLifecycle } from './modules/picker/picker.shift-lifecycle.job';
import { initRealtime } from './services/realtime.service';
import { resolveInstanceRole, runsBackgroundJobs, runsHttp } from './config/instance-role';
import { claimJobLeader, renewJobLeader, releaseJobLeader, JOB_LEADER_TTL_SECONDS, JOB_LEADER_KEY } from './services/job-leader';
import { getBrand } from './config/brand';
import {
  verifyDatabaseBrand,
  verifyRedisBrand,
  type BrandMarkerDb,
  type RedisEvalClient,
} from './config/brand-isolation';
import { getRedisClient, quitRedis, warmRedisConnection, isRedisConfigured } from './database/redis';

function httpWorkerCount(): number {
  const raw = Number(process.env.WEB_CONCURRENCY || 1);
  if (!Number.isFinite(raw) || raw <= 1) return 1;
  const hardCap = Math.min(32, Math.max(1, Number(process.env.WEB_CONCURRENCY_CAP) || 8));
  return Math.min(hardCap, Math.floor(raw));
}

function poolPerProcess(workers: number): string {
  const configured = Number(process.env.MONGO_MAX_POOL_SIZE || 64);
  const base = Number.isFinite(configured) && configured > 0 ? configured : 64;
  return String(Math.max(8, Math.floor(base / workers)));
}

function leaderRedis() {
  const redis = getRedisClient();
  if (!redis) return null;
  return {
    set: (key: string, value: string, ex: 'EX', seconds: number, nx: 'NX') => redis.set(key, value, ex, seconds, nx),
    get: (key: string) => redis.get(key),
    expire: (key: string, seconds: number) => redis.expire(key, seconds),
    del: (key: string) => redis.del(key),
    eval: (script: string, numKeys: number, ...args: (string | number)[]) =>
      redis.eval(script, numKeys, ...args.map(String)),
  };
}

let jobLeaderOwnerId: string | null = null;
let jobLeaderRenewTimer: ReturnType<typeof setInterval> | null = null;

async function startBackgroundJobs(): Promise<void> {
  const ownerId = `${process.pid}:${Date.now()}`;
  const redis = leaderRedis();
  const leader = await claimJobLeader(redis, ownerId);
  if (!leader) {
    logger.info('Background jobs skipped; another process holds the job lock');
    return;
  }
  jobLeaderOwnerId = ownerId;
  startOfferSweeper();
  startAcceptedOrderExpiry();
  startOrderAutoCancelJob();
  startWorldlineReconciliation();
  startPickerAutoCheckout();
  startPickerShiftTemplateSync();
  startPickerShiftLifecycle();
  const { startWeeklyRiderPayouts } = await import('./modules/rider-earnings/weekly-payout.job');
  startWeeklyRiderPayouts();
  if (getBrand().features.profitShare) {
    const { startProfitShareSync } = await import('./modules/profit-share/profit-share.job');
    startProfitShareSync();
  }
  void import('./modules/hhd/hhd.shift-assign').then((mod) => mod.startHhdQueueMaintenance());
  const renewMs = Math.max(5_000, Math.floor((JOB_LEADER_TTL_SECONDS * 1000) / 2));
  jobLeaderRenewTimer = setInterval(() => {
    void renewJobLeader(redis, ownerId).then((stillLeader) => {
      if (!stillLeader) logger.warn('Lost job leader lock; scheduled jobs may stop on this process', { pid: process.pid });
    });
  }, renewMs);
  jobLeaderRenewTimer.unref?.();
  // Opportunistic cleanup of abandoned multer temp files (disk uploads).
  const purgeTimer = setInterval(() => {
    void import('./middleware/upload-disk').then((mod) => mod.purgeStaleUploadTemps()).catch(() => undefined);
  }, 30 * 60 * 1000);
  purgeTimer.unref?.();
  logger.info('Background jobs started on this process', { pid: process.pid });
}

async function stopBackgroundJobs(): Promise<void> {
  if (getBrand().features.profitShare) {
    const { stopProfitShareSync } = await import('./modules/profit-share/profit-share.job');
    stopProfitShareSync();
  }
  if (jobLeaderRenewTimer) {
    clearInterval(jobLeaderRenewTimer);
    jobLeaderRenewTimer = null;
  }
  if (jobLeaderOwnerId) {
    await releaseJobLeader(leaderRedis(), jobLeaderOwnerId);
    jobLeaderOwnerId = null;
  }
}

function shouldRunStartupMigrations(): boolean {
  const raw = String(process.env.RUN_STARTUP_MIGRATIONS || '').trim().toLowerCase();
  if (raw === '0' || raw === 'false' || raw === 'no') return false;
  if (raw === '1' || raw === 'true' || raw === 'yes') return true;
  // Default: only worker / all roles run one-shot backfills — not pure API replicas.
  return resolveInstanceRole() !== 'api';
}

async function bootstrap() {
  const role = resolveInstanceRole();
  const workers = httpWorkerCount();
  const primaryFansOut = cluster.isPrimary && workers > 1 && runsHttp(role);

  // Cluster primary only forks HTTP workers. It must not open a Mongo pool or
  // contend for the job leader lock — that burned connections and duplicated work.
  if (primaryFansOut) {
    const pool = poolPerProcess(workers);
    logger.info('Sharing the listen socket across HTTP workers', {
      workers,
      mongoMaxPoolSizePerProcess: pool,
      connectionBudgetNote:
        'Per-process pool is divided so total Atlas connections stay near one process at the configured pool size, times the shard count.',
    });
    let consecutiveExits = 0;
    const forkWorker = () => cluster.fork({ INSTANCE_ROLE: 'api', MONGO_MAX_POOL_SIZE: pool });
    for (let i = 0; i < workers; i += 1) forkWorker();
    cluster.on('exit', (worker, code, signal) => {
      consecutiveExits += 1;
      const delayMs = Math.min(30_000, 250 * 2 ** Math.min(consecutiveExits - 1, 6));
      logger.error('HTTP worker exited; starting a replacement', {
        pid: worker.process.pid,
        code,
        signal,
        restartDelayMs: delayMs,
      });
      setTimeout(() => {
        forkWorker();
        // Decay crash storm counter after a successful spawn window.
        setTimeout(() => {
          consecutiveExits = Math.max(0, consecutiveExits - 1);
        }, 60_000).unref();
      }, delayMs).unref();
    });
    const stopPrimary = (signal: string) => {
      logger.info('Cluster primary shutting down; signaling workers', { signal, pid: process.pid });
      for (const id of Object.keys(cluster.workers || {})) {
        cluster.workers?.[Number(id)]?.process.kill('SIGTERM');
      }
      setTimeout(() => process.exit(0), 8_000).unref();
    };
    process.once('SIGINT', () => stopPrimary('SIGINT'));
    process.once('SIGTERM', () => stopPrimary('SIGTERM'));
    return;
  }

  logger.info('Bootstrap started', {
    pid: process.pid,
    nodeEnv: appConfig.nodeEnv,
    host: appConfig.host,
    port: appConfig.port,
    instanceRole: role,
  });

  if (!appConfig.isTest) {
    try {
      validateEnvironment();
      validateJWTSecret();
    } catch (error) {
      logger.error('Startup validation failed', { error: (error as Error).message });
      recordProcessEvent('startup-validation', error);
      process.exit(1);
    }
  }

  const serveHttp = runsHttp(role);
  const app = createApp();
  const httpServer = createServer(app);
  if (serveHttp) initRealtime(httpServer);

  if (appConfig.isTest) {
    return app;
  }

  try {
    await connectDB();
    await waitForConnection(30000);
    // White-label: bind this database to the deployment brand (read-only for Selorg).
    await verifyDatabaseBrand(mongoose.connection.db as unknown as BrandMarkerDb, getBrand(), logger);
    if (isRedisConfigured()) {
      await warmRedisConnection();
      const redis = getRedisClient();
      if (redis) {
        await verifyRedisBrand(redis as unknown as RedisEvalClient, getBrand(), JOB_LEADER_KEY, logger);
      }
    }
    const { ensurePickerDocumentIndexes } = await import('./modules/picker/picker.models');
    await ensurePickerDocumentIndexes();
    try {
      const { ensureAppReviewDemo } = await import('./modules/app-review/app-review.seed');
      await ensureAppReviewDemo();
    } catch (err) {
      logger.error('App review demo seed skipped', { error: (err as Error).message });
    }
    const { ensureRiderEarningsIndexes } = await import('./modules/rider-earnings/ledger');
    await ensureRiderEarningsIndexes();
    if (shouldRunStartupMigrations()) {
      try {
        const { ensureSystemRoles } = await import('./modules/admin/rbac.service');
        await ensureSystemRoles();
      } catch (err) {
        logger.error('RBAC system role seeding failed; registry defaults stay in effect', { error: (err as Error).message });
      }
      try {
        const { backfillSequentialPublicIds } = await import('./utils/publicUserId');
        await backfillSequentialPublicIds();
      } catch (err) {
        logger.error('Sequential public id backfill failed', { error: (err as Error).message });
      }
      try {
        const { repairLegacyCancelRefunds } = await import('./modules/orders/refund-legacy.migrate');
        await repairLegacyCancelRefunds();
        const { backfillWorkforceRoles } = await import('./modules/picker/picker.role-backfill');
        await backfillWorkforceRoles();
      } catch (err) {
        logger.error('Legacy refund cleanup failed', { error: (err as Error).message });
      }
    } else {
      logger.info('Startup migrations skipped on this process', { instanceRole: role, hint: 'Set RUN_STARTUP_MIGRATIONS=1 to force' });
    }
  } catch (dbErr) {
    logger.error('Cannot start server without database', {
      error: (dbErr as Error).message,
      hint: 'Check MONGO_URI in selorg-service/.env and that MongoDB is reachable.',
    });
    recordProcessEvent('startup-db', dbErr);
    process.exit(1);
  }

  if (!canAcceptRequests(isConnected())) {
    const reason = new Error('Database initialization finished without a connected client');
    logger.error(reason.message, { pid: process.pid, readyState: mongoose.connection.readyState });
    recordProcessEvent('startup-db', reason);
    process.exit(1);
  }

  logger.info('Database ready', {
    pid: process.pid,
    readyState: mongoose.connection.readyState,
    database: mongoose.connection.name,
  });

  if (serveHttp) {
    const { initOrderRealtime } = await import('./realtime/orderRealtime');
    initOrderRealtime(httpServer);
  } else {
    void startBackgroundJobs();
    const stopWorker = (signal: string) => {
      logger.info('Worker shutdown started', { signal, pid: process.pid });
      void stopBackgroundJobs()
        .then(() => quitRedis())
        .finally(() => {
          void mongoose.connection.close(false).finally(() => process.exit(0));
        });
    };
    process.once('SIGINT', () => stopWorker('SIGINT'));
    process.once('SIGTERM', () => stopWorker('SIGTERM'));
    logger.info('Worker ready; this process does not accept HTTP', { pid: process.pid, instanceRole: role });
    return app;
  }

  let shuttingDown = false;
  const beginShutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    beginReadinessDrain();
    logger.info('Shutdown started; readiness will fail so the load balancer can drain', { signal, pid: process.pid });
    recordProcessEvent('shutdown', new Error(signal));
    const drainMs = Math.min(15_000, Math.max(0, Number(process.env.READINESS_DRAIN_MS) || 3_000));
    setTimeout(() => {
      void (async () => {
        try {
          const { closeOrderRealtime } = await import('./realtime/orderRealtime');
          await closeOrderRealtime();
        } catch {
          // optional close
        }
        try {
          const { closeRealtime } = await import('./services/realtime.service');
          await closeRealtime();
        } catch {
          // optional close
        }
        await stopBackgroundJobs();
        httpServer.close(() => {
          logger.info('HTTP server closed', { signal, pid: process.pid });
          void quitRedis()
            .catch(() => undefined)
            .finally(() => {
              void mongoose.connection.close(false).finally(() => {
                logger.info('Shutdown complete', { signal, pid: process.pid });
                process.exit(0);
              });
            });
        });
      })();
    }, drainMs).unref();
    setTimeout(() => {
      recordProcessEvent('shutdown-timeout', new Error(`Timed out closing after ${signal}`));
      process.exit(1);
    }, Math.max(10_000, drainMs + 7_000)).unref();
  };
  process.once('SIGINT', () => beginShutdown('SIGINT'));
  process.once('SIGTERM', () => beginShutdown('SIGTERM'));

  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 66_000;
  httpServer.requestTimeout = 30_000;
  const backlog = Math.min(65535, Math.max(128, Number(process.env.HTTP_LISTEN_BACKLOG) || 8192));
  httpServer
    .listen(appConfig.port, appConfig.host, backlog, () => {
      logger.info('Server listening', {
        pid: process.pid,
        host: appConfig.host,
        port: appConfig.port,
        nodeEnv: appConfig.nodeEnv,
        version: appConfig.apiVersion,
        database: mongoose.connection.name,
      });
      logEmailProviderStatus();
      // Probe Resend/etc before the first OTP so an invalid key does not delay every send.
      probeHttpEmailProviders()
        .catch(() => undefined)
        .finally(() => {
          warmSmtpConnection()
            .then((ok) => {
              if (String(process.env.APP_BRAND || '').trim().toLowerCase() === 'sodakku') {
                console.log(ok ? '[Email] Sodakku SMTP verification succeeded' : '[Email] Sodakku SMTP verification failed');
              }
            })
            .catch(() => undefined);
        });
      if (runsBackgroundJobs(role)) void startBackgroundJobs();
      else logger.info('Background jobs are not running in this API process', { instanceRole: role });
    })
    .on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        logger.error('Port already in use', {
          port: appConfig.port,
          suggestion: `Set a different PORT in .env, or: lsof -ti:${appConfig.port} | xargs kill -9`,
        });
      } else {
        logger.error('Server startup error', { error: err.message, stack: err.stack });
      }
      recordProcessEvent('listen-error', err);
      process.exit(1);
    });

  return app;
}

process.on('unhandledRejection', (err) => {
  logger.error('Unhandled Promise Rejection', { error: (err as Error)?.message, stack: (err as Error)?.stack });
  recordProcessEvent('unhandledRejection', err);
});

process.on('uncaughtException', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    logger.error('Port conflict detected', { error: err.message, port: appConfig.port });
    recordProcessEvent('uncaughtException', err);
    process.exit(1);
    return;
  }

  const msg = String(err?.message || '');
  // tesseract.js worker can emit fatal image-decode errors as uncaughtException.
  // Do not take down the API process for OCR failures — uploads must keep working.
  if (
    /attempting to read image|Invalid SOS parameters|tesseract|ImageProcessor/i.test(msg) ||
    /tesseract\.js/i.test(String(err?.stack || ''))
  ) {
    logger.error('Uncaught OCR/image worker exception (process kept alive)', {
      error: msg,
      stack: err.stack,
    });
    return;
  }

  logger.error('Uncaught Exception', { error: err.message, stack: err.stack });
  recordProcessEvent('uncaughtException', err);
  process.exit(1);
});

if (!appConfig.isTest) {
  bootstrap();
}

export { bootstrap };
