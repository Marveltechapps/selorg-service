import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { authenticateCustomer } from '../../middleware/auth.middleware';
import { getRedisClient } from '../../database/redis';
import { rateLimitKey, RedisWindowStore } from '../../middleware/redis-rate-limit-store';
import {
  initiateStandalonePayment,
  paymentCallback,
  getPaymentStatus,
  getTransactionStatusPostTxn,
} from './payment-api.controller';

const router = Router();

function paymentLimiterStore() {
  const redis = getRedisClient();
  return redis ? new RedisWindowStore(redis, 60_000) : undefined;
}

// Strict rate limit for payment initiation (anti-abuse) — Redis-backed across replicas.
const paymentLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKey,
  store: paymentLimiterStore(),
  message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many payment requests' } },
});

// Gateway status queries are unauthenticated; keep a tight shared limit.
const transactionStatusLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKey,
  store: paymentLimiterStore(),
  message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many transaction status requests' } },
});

// POST /api/payment/initiate — requires customer JWT
router.post('/initiate', paymentLimiter, authenticateCustomer, initiateStandalonePayment);

// POST /api/payment/callback — app/SDK posts gateway payload, requires customer JWT
router.post('/callback', authenticateCustomer, paymentCallback);

// GET /api/payment/status/:orderId — requires customer JWT
router.get('/status/:orderId', authenticateCustomer, getPaymentStatus);

// POST /api/payment/transaction-status — Type O gateway-initiated query, no auth
router.post('/transaction-status', transactionStatusLimiter, getTransactionStatusPostTxn);

export default router;
