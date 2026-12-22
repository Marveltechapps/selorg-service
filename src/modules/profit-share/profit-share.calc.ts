/**
 * Sodakku profit share: pure calculation (no database access).
 *
 * Rule (Sodakku only; Selorg never runs this):
 *   line profit  = (line total incl. GST - line GST) - cost price x quantity
 *   order profit = sum of positive line profits over delivered lines that have a cost price
 *   share        = order profit x percent / 100, reduced in proportion to refunds
 *
 * - Prices on orders include GST; `taxAmount` is the GST inside the line total.
 * - Cost price is the product's purchase cost excluding GST.
 * - A line without a cost price (0 / missing) earns nothing and is reported as
 *   `missingCost`, so the admin can fix the catalogue instead of over-paying.
 * - Lines that were not delivered (not found / damaged) earn nothing.
 * - Amounts are in rupees, rounded to paise.
 */

export const PROFIT_SHARE_MIN_PERCENT = 5;
export const PROFIT_SHARE_MAX_PERCENT = 10;
export const PROFIT_SHARE_DEFAULT_PERCENT = 5;

const NOT_DELIVERED_ITEM_STATUSES = new Set(['not_found', 'damaged']);

export interface ProfitShareLineInput {
  productId: string;
  productName?: string;
  quantity: number;
  /** Unit selling price including GST. */
  price: number;
  /** GST included in the whole line (quantity x price). */
  taxAmount?: number;
  itemStatus?: string;
}

export interface ProfitShareLine {
  productId: string;
  productName: string;
  quantity: number;
  price: number;
  netLineTotal: number;
  unitCost: number;
  profit: number;
  eligible: boolean;
  reason: 'ok' | 'missing_cost' | 'not_delivered' | 'no_margin';
}

export interface ProfitShareResult {
  percent: number;
  /** Delivered line totals excluding GST. */
  netItemTotal: number;
  profit: number;
  /** Share before refunds. */
  grossShare: number;
  refundedAmount: number;
  /** Share after refunds (what the customer is owed). */
  share: number;
  lines: ProfitShareLine[];
  missingCostLines: number;
}

export function roundMoney(value: number): number {
  if (!Number.isFinite(value)) return 0;
  // toFixed(6) first so binary noise (1.005 * 100 = 100.4999…) does not round the wrong way.
  return Math.round(Number((value * 100).toFixed(6))) / 100;
}

/** Throws unless percent is a number within 5–10 (two decimals at most). */
export function assertValidPercent(percent: unknown): number {
  const n = typeof percent === 'string' ? Number(percent) : percent;
  if (typeof n !== 'number' || !Number.isFinite(n)) throw new RangeError('Profit share percent must be a number');
  if (n < PROFIT_SHARE_MIN_PERCENT || n > PROFIT_SHARE_MAX_PERCENT) {
    throw new RangeError(`Profit share percent must be between ${PROFIT_SHARE_MIN_PERCENT} and ${PROFIT_SHARE_MAX_PERCENT}`);
  }
  return roundMoney(n);
}

export function computeProfitShare(input: {
  lines: ProfitShareLineInput[];
  /** Product id -> unit cost price (excluding GST). */
  costByProduct: Record<string, number | null | undefined>;
  percent: number;
  /** Completed refunds on the order, in rupees. */
  refundedAmount?: number;
  /** Order item total (incl. GST) the refunds are measured against; defaults to delivered line totals. */
  orderItemTotal?: number;
}): ProfitShareResult {
  const percent = assertValidPercent(input.percent);
  let netItemTotal = 0;
  let profit = 0;
  let grossItemTotal = 0;
  let missingCostLines = 0;

  const lines: ProfitShareLine[] = input.lines.map((line) => {
    const quantity = Math.max(0, Number(line.quantity) || 0);
    const price = Math.max(0, Number(line.price) || 0);
    const lineTotal = price * quantity;
    const tax = Math.min(lineTotal, Math.max(0, Number(line.taxAmount) || 0));
    const netLineTotal = roundMoney(lineTotal - tax);
    const unitCost = Math.max(0, Number(input.costByProduct[String(line.productId)]) || 0);
    const base = {
      productId: String(line.productId),
      productName: String(line.productName || ''),
      quantity,
      price,
      netLineTotal,
      unitCost,
    };
    if (line.itemStatus && NOT_DELIVERED_ITEM_STATUSES.has(line.itemStatus)) {
      return { ...base, profit: 0, eligible: false, reason: 'not_delivered' as const };
    }
    grossItemTotal += lineTotal;
    netItemTotal += netLineTotal;
    if (unitCost <= 0) {
      missingCostLines += 1;
      return { ...base, profit: 0, eligible: false, reason: 'missing_cost' as const };
    }
    const lineProfit = roundMoney(netLineTotal - unitCost * quantity);
    if (lineProfit <= 0) return { ...base, profit: 0, eligible: false, reason: 'no_margin' as const };
    profit += lineProfit;
    return { ...base, profit: lineProfit, eligible: true, reason: 'ok' as const };
  });

  profit = roundMoney(profit);
  const grossShare = roundMoney((profit * percent) / 100);
  const refundedAmount = roundMoney(Math.max(0, Number(input.refundedAmount) || 0));
  const measuredTotal = Math.max(0, Number(input.orderItemTotal) || 0) || grossItemTotal;
  let share = grossShare;
  if (refundedAmount > 0) {
    const keptRatio = measuredTotal > 0 ? Math.max(0, 1 - refundedAmount / measuredTotal) : 0;
    share = roundMoney(grossShare * keptRatio);
  }

  return {
    percent,
    netItemTotal: roundMoney(netItemTotal),
    profit,
    grossShare,
    refundedAmount,
    share,
    lines,
    missingCostLines,
  };
}
