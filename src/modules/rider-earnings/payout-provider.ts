/**
 * Bank payout adapter.
 *
 * A named provider without a registered adapter must not move money and must
 * not report a transfer as paid. Paid is recorded only by `confirmWeeklyPayout`
 * after a bank or provider reference is supplied.
 */

export interface PayoutTransferRequest {
  payoutId: string;
  riderId: string;
  amount: number;
  currency: string;
  weekKey: string;
  idempotencyKey: string;
}

/** Immediate adapter results stop at processing or failed. Settlement is a later confirmation. */
export interface PayoutTransferResult {
  status: 'processing' | 'failed';
  providerReference?: string;
  failureReason?: string;
}

export type PayoutAdapter = (request: PayoutTransferRequest) => Promise<PayoutTransferResult>;

let adapter: PayoutAdapter | null = null;

export function registerPayoutAdapter(next: PayoutAdapter | null): void {
  adapter = next;
}

export function payoutAdapter(): PayoutAdapter | null {
  return adapter;
}

export interface PayoutProviderStatus {
  configured: boolean;
  name: string | null;
  canTransfer: boolean;
  reason: string;
}

export function describePayoutProvider(env: NodeJS.ProcessEnv = process.env): PayoutProviderStatus {
  const name = String(env.PAYOUT_PROVIDER || '').trim();
  if (!name || /^(none|manual|off)$/i.test(name)) {
    return {
      configured: false,
      name: null,
      canTransfer: false,
      reason: 'No payout provider is configured. Weekly payouts stay pending until an admin records the bank transfer.',
    };
  }
  if (!adapter) {
    return {
      configured: true,
      name,
      canTransfer: false,
      reason: `Payout provider "${name}" is named, but no transfer adapter is registered. Payouts stay pending and are not marked paid.`,
    };
  }
  return {
    configured: true,
    name,
    canTransfer: true,
    reason: `Transfers are submitted to ${name}. A payout stays processing until that provider confirms settlement.`,
  };
}
