import { brandText } from '../../config/brand';
/**
 * Human-readable payment method labels for customer order APIs / invoices.
 * Prefer gateway instrument hints (Paynimo mode, bank code, UPI VPA) when present.
 * Ported field-for-field from legacy `utils/paymentMethodDisplay.js`.
 */

const METHOD_TYPE_LABELS: Record<string, string> = {
  cash: 'Cash on Delivery',
  cod: 'Cash on Delivery',
  wallet: brandText('Selorg Wallet'),
  selorg_wallet: brandText('Selorg Wallet'),
  upi: 'UPI',
  card: 'Credit/Debit Card',
  cards: 'Credit/Debit Card',
  credit_card: 'Credit Card',
  debit_card: 'Debit Card',
  netbanking: 'Net Banking',
  net_banking: 'Net Banking',
  digital: 'Worldline (UPI/Card)',
  worldline: 'Worldline (UPI/Card)',
  worldline_digital: 'Worldline (UPI/Card)',
};

const BANK_CODE_LABELS: Record<string, string> = {
  UPI: 'UPI',
  UP: 'UPI',
  NB: 'Net Banking',
  NETB: 'Net Banking',
  CC: 'Credit Card',
  DC: 'Debit Card',
  CARD: 'Credit/Debit Card',
  CRD: 'Credit/Debit Card',
  WALLET: 'Wallet',
};

const UPI_HANDLE_LABELS: Record<string, string> = {
  ybl: 'PhonePe',
  ibl: 'PhonePe',
  axl: 'PhonePe',
  phonepe: 'PhonePe',
  oksbi: 'Google Pay',
  okaxis: 'Google Pay',
  okhdfcbank: 'Google Pay',
  okicici: 'Google Pay',
  okyesbank: 'Google Pay',
  okkotak: 'Google Pay',
  gpay: 'Google Pay',
  googlepay: 'Google Pay',
  paytm: 'Paytm',
  ptyl: 'Paytm',
  apl: 'Amazon Pay',
  amazonpay: 'Amazon Pay',
  bhim: 'BHIM',
};

function roundMoney(n: unknown): number {
  const x = Number(n);
  if (!Number.isFinite(x)) return 0;
  return Math.round(x * 100) / 100;
}

function formatInr(amount: unknown): string {
  const n = roundMoney(amount);
  if (Number.isInteger(n)) return `₹${n}`;
  return `₹${n.toFixed(2)}`;
}

function normalizeKey(value: unknown): string {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
}

function labelFromPaymentMode(paymentMode: unknown): string {
  const mode = String(paymentMode || '').trim();
  if (!mode || mode.toLowerCase() === 'all') return '';
  const lower = mode.toLowerCase();
  if (lower === 'upi') return 'UPI';
  if (lower === 'cards' || lower === 'card') return 'Credit/Debit Card';
  if (lower === 'netbanking' || lower === 'net_banking' || lower === 'nb') return 'Net Banking';
  if (lower === 'wallets' || lower === 'wallet') return 'Wallet';
  return METHOD_TYPE_LABELS[normalizeKey(mode)] || '';
}

function labelFromUpiHandle(aliasOrVpa: unknown): string {
  const raw = String(aliasOrVpa || '').trim().toLowerCase();
  if (!raw) return '';
  const at = raw.lastIndexOf('@');
  const handle = at >= 0 ? raw.slice(at + 1) : raw.replace(/^@/, '');
  if (!handle) return '';
  if (UPI_HANDLE_LABELS[handle]) return UPI_HANDLE_LABELS[handle];
  for (const [suffix, label] of Object.entries(UPI_HANDLE_LABELS)) {
    if (handle === suffix || handle.endsWith(suffix) || handle.includes(suffix)) {
      return label;
    }
  }
  return '';
}

function labelFromBankCode(bankCd: unknown): string {
  const raw = String(bankCd || '').trim();
  if (!raw) return '';
  const upper = raw.toUpperCase();
  if (BANK_CODE_LABELS[upper]) return BANK_CODE_LABELS[upper];
  const lower = raw.toLowerCase();
  if (lower.includes('upi')) return 'UPI';
  if (lower.includes('phonepe') || lower.includes('ybl')) return 'PhonePe';
  if (lower.includes('gpay') || lower.includes('google')) return 'Google Pay';
  if (lower.includes('paytm')) return 'Paytm';
  if (lower.includes('net') || lower === 'nb') return 'Net Banking';
  if (lower.includes('credit') || upper === 'CC') return 'Credit Card';
  if (lower.includes('debit') || upper === 'DC') return 'Debit Card';
  if (lower.includes('card')) return 'Credit/Debit Card';
  return '';
}

interface WorldlineHints {
  paymentMode?: string;
  tpslBankCd?: string;
  aliasName?: string;
  cardId?: string;
  instrument?: string;
  displayLabel?: string;
}

function resolveWorldlineInstrumentLabel(hints: WorldlineHints = {}): string {
  if (hints.displayLabel && String(hints.displayLabel).trim()) {
    return String(hints.displayLabel).trim();
  }
  if (hints.instrument) {
    const fromInstrument = METHOD_TYPE_LABELS[normalizeKey(hints.instrument)] || labelFromBankCode(hints.instrument) || labelFromUpiHandle(hints.instrument);
    if (fromInstrument) {
      const psp = labelFromUpiHandle(hints.aliasName);
      if (psp && /upi/i.test(fromInstrument) && !/phonepe|google pay|paytm|bhim|amazon/i.test(fromInstrument)) {
        return `${psp} UPI`;
      }
      if (/^upi$/i.test(fromInstrument) && psp) return `${psp} UPI`;
      return fromInstrument;
    }
  }

  // Card markers must win over alias/VPA heuristics — card auth responses sometimes
  // carry a non-empty alias that accidentally matches a UPI handle suffix.
  if (hints.cardId && String(hints.cardId).trim()) {
    return 'Credit/Debit Card';
  }

  const fromMode = labelFromPaymentMode(hints.paymentMode);
  if (fromMode && /card/i.test(fromMode)) {
    return fromMode;
  }

  const fromBank = labelFromBankCode(hints.tpslBankCd);
  if (fromBank && /card|net banking/i.test(fromBank)) {
    return fromBank;
  }

  const fromVpa = labelFromUpiHandle(hints.aliasName);
  if (fromVpa) return `${fromVpa} UPI`;

  if (fromBank) {
    if (/^upi$/i.test(fromBank) && fromVpa) return `${fromVpa} UPI`;
    return fromBank;
  }

  if (fromMode) {
    if (/^upi$/i.test(fromMode) && fromVpa) return `${fromVpa} UPI`;
    return fromMode;
  }

  return 'Worldline (UPI/Card)';
}

function extractWorldlineHints(worldlinePayment: Record<string, unknown> | null | undefined): WorldlineHints {
  if (!worldlinePayment || typeof worldlinePayment !== 'object') return {};
  const rawSession = worldlinePayment.rawSessionRequest as Record<string, unknown> | undefined;
  const session = (rawSession?.consumerData as Record<string, unknown>) || (rawSession?.consumer_data as Record<string, unknown>) || rawSession || {};
  const gateway = (worldlinePayment.rawGatewayResponse as Record<string, unknown>) || (worldlinePayment.rawGatewayReturn as Record<string, unknown>) || {};
  const nestedPm =
    gateway.paymentMethod && typeof gateway.paymentMethod === 'object' && !Array.isArray(gateway.paymentMethod)
      ? (gateway.paymentMethod as Record<string, unknown>)
      : {};
  const nestedTxn =
    nestedPm.paymentTransaction && typeof nestedPm.paymentTransaction === 'object' && !Array.isArray(nestedPm.paymentTransaction)
      ? (nestedPm.paymentTransaction as Record<string, unknown>)
      : {};
  const nestedCard =
    nestedPm.card && typeof nestedPm.card === 'object' && !Array.isArray(nestedPm.card)
      ? (nestedPm.card as Record<string, unknown>)
      : nestedPm.cardDetails && typeof nestedPm.cardDetails === 'object' && !Array.isArray(nestedPm.cardDetails)
        ? (nestedPm.cardDetails as Record<string, unknown>)
        : {};

  const modeRaw =
    String(
      nestedPm.paymentMode ||
        nestedPm.payment_mode ||
        worldlinePayment.paymentMode ||
        session.paymentMode ||
        session.payment_mode ||
        '',
    ).trim();
  // Session checkout uses paymentMode "all" — that is not the instrument used.
  const paymentMode = /^all$/i.test(modeRaw) ? '' : modeRaw;

  const cardId = String(
    gateway.card_id ||
      gateway.cardId ||
      nestedCard.cardId ||
      nestedCard.card_id ||
      nestedCard.number ||
      nestedCard.last4 ||
      nestedTxn.cardId ||
      nestedTxn.card_id ||
      '',
  ).trim();

  return {
    paymentMode,
    tpslBankCd:
      String(
        worldlinePayment.tpslBankCd || gateway.tpsl_bank_cd || gateway.tpslBankCd || nestedTxn.tpslBankCd || '',
      ).trim(),
    aliasName: String(gateway.alias_name || gateway.aliasName || nestedPm.aliasName || nestedPm.alias_name || '').trim(),
    cardId,
  };
}

function baseTypeLabel(methodType: unknown, paymentMethodId: unknown): string {
  const idKey = normalizeKey(paymentMethodId);
  if (idKey && METHOD_TYPE_LABELS[idKey] && idKey !== 'digital') {
    return METHOD_TYPE_LABELS[idKey];
  }
  const typeKey = normalizeKey(methodType);
  return METHOD_TYPE_LABELS[typeKey] || (methodType as string) || 'Payment';
}

export interface PaymentPresentation {
  display: string;
  detailDisplay?: string;
  lines: Array<{ label: string; amount: number | null }>;
  instrument: string;
  onlineLabel: string;
}

interface OrderLike {
  paymentMethod?: { methodType?: string; type?: string; id?: string; instrument?: string; displayLabel?: string; paymentMode?: string };
  paymentMethodId?: string;
  walletDeduction?: number;
  onlineAmountDue?: number;
  totalBill?: number;
}

/** Build display fields for an order document (lean or mongoose). */
export function buildPaymentMethodPresentation(order: OrderLike, worldlinePayment: Record<string, unknown> | null): PaymentPresentation {
  const methodType = order?.paymentMethod?.methodType || order?.paymentMethod?.type || 'cash';
  const paymentMethodId = order?.paymentMethodId || order?.paymentMethod?.id || '';
  const walletPart = roundMoney(order?.walletDeduction);
  const onlineDue = order?.onlineAmountDue != null && Number(order.onlineAmountDue) >= 0 ? roundMoney(order.onlineAmountDue) : walletPart > 0 ? Math.max(0, roundMoney(Number(order?.totalBill) || 0) - walletPart) : 0;
  const isPartialWallet = walletPart > 0 && (normalizeKey(paymentMethodId) === 'wallet_partial_worldline' || (['digital', 'card', 'upi'].includes(normalizeKey(methodType)) && onlineDue > 0));

  const persisted = {
    instrument: order?.paymentMethod?.instrument || '',
    displayLabel: order?.paymentMethod?.displayLabel || '',
    paymentMode: order?.paymentMethod?.paymentMode || '',
  };
  const wlHints = { ...extractWorldlineHints(worldlinePayment), ...persisted };
  const onlineLabel = ['digital', 'card', 'upi'].includes(normalizeKey(methodType)) ? resolveWorldlineInstrumentLabel(wlHints) : baseTypeLabel(methodType, paymentMethodId);

  if (normalizeKey(methodType) === 'wallet' || normalizeKey(paymentMethodId) === 'selorg_wallet') {
    if (!(onlineDue > 0)) {
      return {
        display: brandText('Selorg Wallet'),
        lines: [{ label: brandText('Selorg Wallet'), amount: walletPart > 0 ? walletPart : roundMoney(order?.totalBill) || null }],
        instrument: 'wallet',
        onlineLabel: '',
      };
    }
  }

  if (isPartialWallet) {
    const lines = [
      { label: brandText('Selorg Wallet'), amount: walletPart },
      { label: onlineLabel, amount: onlineDue },
    ];
    const display = lines.map((l) => (l.amount != null && l.amount > 0 ? `${l.label} (${formatInr(l.amount)})` : l.label)).join('\n');
    const compact = `${brandText('Selorg Wallet')} + ${onlineLabel}`;
    return {
      display: compact,
      detailDisplay: display,
      lines,
      instrument: normalizeKey(wlHints.instrument) || 'digital',
      onlineLabel,
    };
  }

  if (normalizeKey(methodType) === 'cash' || normalizeKey(methodType) === 'cod') {
    return {
      display: 'Cash on Delivery',
      lines: [{ label: 'Cash on Delivery', amount: null }],
      instrument: 'cash',
      onlineLabel: '',
    };
  }

  if (['digital', 'card', 'upi'].includes(normalizeKey(methodType))) {
    return {
      display: onlineLabel,
      lines: [{ label: onlineLabel, amount: roundMoney(order?.totalBill) || null }],
      instrument: normalizeKey(wlHints.instrument) || normalizeKey(methodType),
      onlineLabel,
    };
  }

  const label = baseTypeLabel(methodType, paymentMethodId);
  return {
    display: label,
    lines: [{ label, amount: null }],
    instrument: normalizeKey(methodType),
    onlineLabel: '',
  };
}

/** Infer instrument fields to persist on the order after a successful Worldline payment. */
export function inferInstrumentFieldsFromWorldline(worldlinePayment: Record<string, unknown> | null | undefined): {
  instrument: string;
  displayLabel: string;
  paymentMode: string;
  /** Canonical order.paymentMethod.methodType for Admin / filters. */
  methodType: 'card' | 'upi' | 'digital';
} {
  const hints = extractWorldlineHints(worldlinePayment);
  const displayLabel = resolveWorldlineInstrumentLabel(hints);
  let instrument = 'digital';
  const lower = displayLabel.toLowerCase();
  if (lower.includes('phonepe')) instrument = 'phonepe';
  else if (lower.includes('google pay')) instrument = 'gpay';
  else if (lower.includes('paytm')) instrument = 'paytm';
  else if (lower.includes('amazon')) instrument = 'amazon_pay';
  else if (lower.includes('bhim')) instrument = 'bhim';
  else if (lower.includes('net banking')) instrument = 'netbanking';
  else if (lower.includes('credit/debit') || lower === 'credit/debit card') instrument = 'card';
  else if (lower.includes('credit card')) instrument = 'credit_card';
  else if (lower.includes('debit card')) instrument = 'debit_card';
  else if (lower.includes('card')) instrument = 'card';
  else if (lower.includes('upi')) instrument = 'upi';

  let methodType: 'card' | 'upi' | 'digital' = 'digital';
  if (instrument === 'credit_card' || instrument === 'debit_card' || instrument === 'card') {
    methodType = 'card';
  } else if (
    instrument === 'upi' ||
    instrument === 'phonepe' ||
    instrument === 'gpay' ||
    instrument === 'paytm' ||
    instrument === 'bhim' ||
    instrument === 'amazon_pay'
  ) {
    methodType = 'upi';
  } else if (instrument === 'netbanking') {
    methodType = 'digital';
  }

  return { instrument, displayLabel, paymentMode: hints.paymentMode || '', methodType };
}

export function buildEstimatedDeliveryMessage(order: {
  status?: string;
  deliveryMode?: string;
  deliverySlotLabel?: string;
  scheduledWindowStart?: Date | string | null;
  scheduledWindowEnd?: Date | string | null;
  estimatedDelivery?: Date | string | null;
}): string {
  const status = String(order?.status || '').toLowerCase();
  if (['delivered', 'completed'].includes(status)) return 'Your order has been delivered.';
  if (['cancelled', 'canceled'].includes(status)) return '';

  if (String(order?.deliveryMode || '') === 'scheduled') {
    if (order.deliverySlotLabel) {
      return `Scheduled delivery: ${order.deliverySlotLabel}`;
    }
    const start = order.scheduledWindowStart ? new Date(order.scheduledWindowStart) : null;
    const end = order.scheduledWindowEnd ? new Date(order.scheduledWindowEnd) : null;
    if (start && end && !Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime())) {
      const fmt = (d: Date) =>
        d.toLocaleString('en-IN', {
          timeZone: 'Asia/Kolkata',
          weekday: 'short',
          hour: 'numeric',
          minute: '2-digit',
          hour12: true,
        });
      return `Scheduled delivery: ${fmt(start)} – ${fmt(end)}`;
    }
    return 'Scheduled delivery';
  }

  const slaMinutes = Math.max(10, Number(process.env.DEFAULT_DELIVERY_SLA_MINUTES) || 30);
  return `Estimated delivery: Within ${slaMinutes} minutes`;
}
