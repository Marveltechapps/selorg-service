import fetch from 'node-fetch';
import mongoose from 'mongoose';
import { AppError } from '../../utils/AppError';
import { logger } from '../../utils/logger';
import { WorldlinePayment } from './worldline-payment.model';
import {
  deviceIdForPlatform,
  formatWorldlineTxnAmount,
  hashForDeviceId,
  inquiryDeclineIsDefinitive,
  mapStatus,
  trimEnv,
} from './worldline.crypto';

const DEFAULT_REFUND_URL = 'https://securepg.paynimo.com/api/paynimoV2.req';

export interface WorldlineRefundRequest {
  token: string;
  body: {
    merchant: { identifier: string };
    transaction: {
      deviceIdentifier: 'S';
      amount: string;
      currency: 'INR';
      dateTime: string;
      token: string;
      requestType: 'R' | 'O';
      identifier: string;
    };
  };
}

/** Paynimo offline refund pipe: merchantId|txnId|amount|INR|date|R|salt */
export function buildWorldlineRefundRequest(input: {
  merchantId: string;
  txnId: string;
  amount: string;
  dateTime: string;
  salt: string;
  deviceId: string;
}): WorldlineRefundRequest {
  const pipe = [input.merchantId, input.txnId, input.amount, 'INR', input.dateTime, 'R', input.salt].join('|');
  const token = hashForDeviceId(input.deviceId, pipe);
  return {
    token,
    body: {
      merchant: { identifier: input.merchantId },
      transaction: {
        deviceIdentifier: 'S',
        amount: input.amount,
        currency: 'INR',
        dateTime: input.dateTime,
        token,
        requestType: 'R',
        identifier: input.txnId,
      },
    },
  };
}

export function istRefundDate(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(now);
  return parts.replace(/\//g, '-');
}

export interface WorldlineStatusRequest {
  merchant: { identifier: string };
  transaction: {
    deviceIdentifier: 'S';
    currency: 'INR';
    identifier: string;
    dateTime: string;
    requestType: 'O';
  };
}

/**
 * Paynimo offline verification (request type O), exactly as documented.
 * Adding amount or token makes Worldline answer 0399 / ERROR033 for every
 * transaction, captured ones included.
 */
export function buildWorldlineStatusRequest(input: {
  merchantId: string;
  txnId: string;
  dateTime: string;
}): WorldlineStatusRequest {
  return {
    merchant: { identifier: input.merchantId },
    transaction: {
      deviceIdentifier: 'S',
      currency: 'INR',
      identifier: input.txnId,
      dateTime: input.dateTime,
      requestType: 'O',
    },
  };
}

export interface WorldlineStatusInquiry {
  statusCode: string;
  statusMessage: string;
  amount: number | null;
  tpslTxnId: string;
  bankTxnId: string;
  tpslTxnTime: string;
}

/** Worldline references from an inquiry, for the payment row. Empty values are left out. */
export function inquiryGatewayRefs(
  inquiry: WorldlineStatusInquiry,
): Partial<Pick<WorldlineStatusInquiry, 'tpslTxnId' | 'bankTxnId' | 'tpslTxnTime'>> {
  const refs: Partial<Pick<WorldlineStatusInquiry, 'tpslTxnId' | 'bankTxnId' | 'tpslTxnTime'>> = {};
  if (inquiry.tpslTxnId) refs.tpslTxnId = inquiry.tpslTxnId;
  if (inquiry.bankTxnId) refs.bankTxnId = inquiry.bankTxnId;
  if (inquiry.tpslTxnTime) refs.tpslTxnTime = inquiry.tpslTxnTime;
  return refs;
}

function gatewayField(value: unknown): string {
  const s = String(value ?? '').trim();
  return s && s.toUpperCase() !== 'NA' ? s : '';
}

/** Calendar days to ask Worldline. Card capture is sometimes filed on the next IST day. */
export function worldlineInquiryDates(createdAt: Date, now = new Date()): Date[] {
  const dates = [createdAt];
  const createdKey = istRefundDate(createdAt);
  const todayKey = istRefundDate(now);
  if (todayKey !== createdKey) dates.push(now);
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const yesterdayKey = istRefundDate(yesterday);
  if (yesterdayKey !== createdKey && yesterdayKey !== todayKey) dates.push(yesterday);
  return dates;
}

export type ResolvedInquiryMapped = 'success' | 'pending' | 'failed' | 'cancelled' | 'unknown' | 'unreachable';

/**
 * Ask Worldline on each candidate date. A not-found decline is not final —
 * the same txn often resolves when the date matches the capture.
 */
export async function resolveWorldlineInquiry(input: {
  txnId: string;
  at?: Date;
}): Promise<{ inquiry: WorldlineStatusInquiry | null; mapped: ResolvedInquiryMapped }> {
  const dates = worldlineInquiryDates(input.at || new Date());
  let sawReply = false;
  for (const at of dates) {
    const inquiry = await inquireWorldlinePayment({ txnId: input.txnId, at });
    if (!inquiry) continue;
    sawReply = true;
    const mapped = mapStatus(inquiry.statusCode);
    if (mapped === 'success' || mapped === 'pending') return { inquiry, mapped };
    if ((mapped === 'failed' || mapped === 'cancelled') && inquiryDeclineIsDefinitive(inquiry.statusCode, inquiry.statusMessage)) {
      return { inquiry, mapped };
    }
  }
  return { inquiry: null, mapped: sawReply ? 'unknown' : 'unreachable' };
}

export async function inquireWorldlinePayment(input: {
  txnId: string;
  at?: Date;
}): Promise<WorldlineStatusInquiry | null> {
  const merchantId = trimEnv(process.env.WORLDLINE_MERCHANT_ID || process.env.WORLDLINE_MERCHANT_CODE);
  const txnId = String(input.txnId || '').trim();
  if (!merchantId || !txnId) return null;

  const request = buildWorldlineStatusRequest({
    merchantId,
    txnId,
    dateTime: istRefundDate(input.at || new Date()),
  });
  const url = trimEnv(process.env.WORLDLINE_REFUND_URL) || DEFAULT_REFUND_URL;

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    });
    const text = await res.text();
    let payload: Record<string, unknown> = {};
    try {
      payload = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      logger.warn('Worldline status inquiry returned non-JSON', { txnId });
      return null;
    }
    if (!res.ok && !payload.paymentMethod) {
      logger.warn('Worldline status inquiry HTTP failure', { txnId, status: res.status });
      return null;
    }
    const echoedTxnId = String(payload.merchantTransactionIdentifier || '').trim();
    if (echoedTxnId && echoedTxnId !== txnId) {
      logger.warn('Worldline status inquiry answered for another transaction', { txnId, echoedTxnId });
      return null;
    }
    const parsed = readStatus(payload);
    if (!parsed.statusCode) return null;
    const paymentMethod = (payload.paymentMethod || {}) as Record<string, unknown>;
    const txn = (paymentMethod.paymentTransaction || payload.paymentTransaction || {}) as Record<string, unknown>;
    const amountText = gatewayField(txn.amount ?? payload.amount);
    const rawAmount = amountText ? Number(amountText) : NaN;
    // statusMessage is a bare "FAILED"; errorMessage carries the bank's reason.
    const reason = gatewayField(txn.errorMessage);
    return {
      statusCode: parsed.statusCode,
      statusMessage: mapStatus(parsed.statusCode) !== 'success' && reason ? reason : parsed.statusMessage,
      amount: Number.isFinite(rawAmount) ? rawAmount : null,
      tpslTxnId: gatewayField(txn.identifier),
      bankTxnId: gatewayField(txn.bankReferenceIdentifier),
      tpslTxnTime: gatewayField(txn.dateTime),
    };
  } catch (err) {
    logger.warn('Worldline status inquiry failed', { txnId, error: (err as Error)?.message });
    return null;
  }
}

function readStatus(payload: Record<string, unknown>): { statusCode: string; statusMessage: string; reference: string } {
  const paymentMethod = (payload.paymentMethod || {}) as Record<string, unknown>;
  const txn = (paymentMethod.paymentTransaction || payload.paymentTransaction || {}) as Record<string, unknown>;
  const error = (paymentMethod.error || {}) as Record<string, unknown>;
  const statusCode = String(txn.statusCode || payload.statusCode || error.code || '').trim();
  const statusMessage = String(
    txn.statusMessage || txn.errorMessage || txn.statusDesc || txn.txnMsg || error.desc || error.message || payload.statusMessage || '',
  ).trim();
  const reference = String(txn.refundIdentifier || txn.identifier || payload.refundIdentifier || '').trim();
  return { statusCode, statusMessage, reference };
}

/**
 * Ask Worldline to refund a captured Paynimo payment. The bank, UPI app, or card
 * that took the original payment receives the credit.
 */
export async function refundWorldlinePayment(input: {
  orderId: string;
  amountInr: number;
}): Promise<{ reference: string; statusCode: string; outcome: 'completed' | 'initiated'; message: string }> {
  const merchantId = trimEnv(process.env.WORLDLINE_MERCHANT_ID || process.env.WORLDLINE_MERCHANT_CODE);
  const salt = trimEnv(process.env.WORLDLINE_SALT);
  const deviceId = deviceIdForPlatform('web');
  if (!merchantId || !salt || !deviceId) {
    throw AppError.badRequest('Worldline is not configured, so the bank refund cannot be sent');
  }

  const orderKey = String(input.orderId || '').trim();
  if (!mongoose.Types.ObjectId.isValid(orderKey)) {
    throw AppError.badRequest('This refund is not linked to a paid order');
  }

  const payment = await WorldlinePayment.findOne({
    orderId: new mongoose.Types.ObjectId(orderKey),
    status: 'success',
    purpose: { $ne: 'wallet_topup' },
  }).sort({ createdAt: -1 });
  if (!payment?.txnId) {
    throw AppError.badRequest('No successful Worldline payment on this order, so the bank refund cannot be sent');
  }

  const captured = Number(payment.amountInr) || 0;
  const amount = Math.round((Number(input.amountInr) || 0) * 100) / 100;
  if (!(amount > 0)) throw AppError.badRequest('Refund amount must be greater than zero');
  if (amount - captured > 0.009) {
    throw AppError.badRequest('Refund amount is higher than the Worldline payment');
  }

  const amountStr = formatWorldlineTxnAmount(amount);
  const dateTime = istRefundDate();
  const request = buildWorldlineRefundRequest({
    merchantId,
    txnId: payment.txnId,
    amount: amountStr,
    dateTime,
    salt,
    deviceId,
  });
  const url = trimEnv(process.env.WORLDLINE_REFUND_URL) || DEFAULT_REFUND_URL;

  let payload: Record<string, unknown> = {};
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request.body),
    });
    const text = await res.text();
    try {
      payload = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      payload = { statusMessage: text.slice(0, 180) };
    }
    if (!res.ok && !payload.paymentMethod) {
      logger.warn('Worldline refund HTTP failure', { orderId: orderKey, status: res.status });
      throw AppError.badRequest('Worldline did not accept the bank refund');
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    logger.warn('Worldline refund request failed', { orderId: orderKey, error: (err as Error)?.message });
    throw AppError.badRequest('Could not reach Worldline to refund the customer');
  }

  const parsed = readStatus(payload);
  const reference = parsed.reference || payment.tpslTxnId || payment.txnId;
  if (parsed.statusCode === '0300') {
    return { reference, statusCode: parsed.statusCode, outcome: 'completed', message: 'Worldline refunded the customer’s bank, UPI, or card' };
  }
  if (parsed.statusCode === '0398' || parsed.statusCode === '0396') {
    return { reference, statusCode: parsed.statusCode, outcome: 'initiated', message: 'Worldline accepted the refund. The bank will credit the customer' };
  }

  const detail = parsed.statusMessage || 'Worldline rejected the refund';
  logger.warn('Worldline refund declined', { orderId: orderKey, statusCode: parsed.statusCode });
  throw AppError.badRequest(detail);
}
