/**
 * Sodakku profit share collections. New, additive collections only: no existing
 * collection or order document is changed. They live in the Sodakku database;
 * the Selorg deployment never mounts this module, so it never creates them.
 */
import mongoose, { Schema, Document, Types } from 'mongoose';
import { PROFIT_SHARE_DEFAULT_PERCENT, PROFIT_SHARE_MAX_PERCENT, PROFIT_SHARE_MIN_PERCENT } from './profit-share.calc';

// ─── Settings (single document) ─────────────────────────────────────────────

export const PROFIT_SHARE_SETTINGS_ID = 'default';

export interface IProfitShareSettings {
  _id: string;
  enabled: boolean;
  percent: number;
  updatedBy: string;
  updatedAt: Date;
  history: Array<{ percent: number; enabled: boolean; by: string; at: Date }>;
}

const settingsSchema = new Schema<IProfitShareSettings>(
  {
    _id: { type: String, default: PROFIT_SHARE_SETTINGS_ID },
    enabled: { type: Boolean, default: true },
    percent: {
      type: Number,
      default: PROFIT_SHARE_DEFAULT_PERCENT,
      min: PROFIT_SHARE_MIN_PERCENT,
      max: PROFIT_SHARE_MAX_PERCENT,
    },
    updatedBy: { type: String, default: '' },
    updatedAt: { type: Date, default: () => new Date() },
    history: [
      {
        _id: false,
        percent: Number,
        enabled: Boolean,
        by: String,
        at: Date,
      },
    ],
  },
  { versionKey: false },
);

export const ProfitShareSettings =
  (mongoose.models.ProfitShareSettings as mongoose.Model<IProfitShareSettings>) ||
  mongoose.model<IProfitShareSettings>('ProfitShareSettings', settingsSchema, 'profit_share_settings');

// ─── One record per delivered order ─────────────────────────────────────────

export const PROFIT_SHARE_STATUSES = ['earned', 'paid', 'reversed', 'recovery_due'] as const;
export type ProfitShareStatus = (typeof PROFIT_SHARE_STATUSES)[number];

export interface IProfitShareEvent {
  type: 'earned' | 'recalculated' | 'reversed' | 'paid' | 'recovery_due';
  amount: number;
  note: string;
  by: string;
  at: Date;
}

export interface IProfitShare extends Document {
  orderId: Types.ObjectId;
  orderNumber: string;
  userId: Types.ObjectId;
  status: ProfitShareStatus;
  percent: number;
  netItemTotal: number;
  profit: number;
  grossShare: number;
  refundedAmount: number;
  shareAmount: number;
  /** Amount already paid out (set when marked paid). */
  paidAmount: number;
  missingCostLines: number;
  lines: Array<{
    productId: string;
    productName: string;
    quantity: number;
    price: number;
    netLineTotal: number;
    unitCost: number;
    profit: number;
    eligible: boolean;
    reason: string;
  }>;
  orderDeliveredAt: Date | null;
  earnedAt: Date;
  paidAt: Date | null;
  paidBy: string;
  paymentReference: string;
  payoutDestination: string;
  reversedAt: Date | null;
  reversalReason: string;
  events: IProfitShareEvent[];
  createdAt: Date;
  updatedAt: Date;
}

const profitShareSchema = new Schema<IProfitShare>(
  {
    orderId: { type: Schema.Types.ObjectId, ref: 'CustomerOrder', required: true, unique: true },
    orderNumber: { type: String, default: '', index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'CustomerUser', required: true, index: true },
    status: { type: String, enum: PROFIT_SHARE_STATUSES, required: true, index: true },
    percent: { type: Number, required: true },
    netItemTotal: { type: Number, default: 0 },
    profit: { type: Number, default: 0 },
    grossShare: { type: Number, default: 0 },
    refundedAmount: { type: Number, default: 0 },
    shareAmount: { type: Number, default: 0 },
    paidAmount: { type: Number, default: 0 },
    missingCostLines: { type: Number, default: 0 },
    lines: [
      {
        _id: false,
        productId: String,
        productName: String,
        quantity: Number,
        price: Number,
        netLineTotal: Number,
        unitCost: Number,
        profit: Number,
        eligible: Boolean,
        reason: String,
      },
    ],
    orderDeliveredAt: { type: Date, default: null },
    earnedAt: { type: Date, default: () => new Date() },
    paidAt: { type: Date, default: null },
    paidBy: { type: String, default: '' },
    paymentReference: { type: String, default: '' },
    payoutDestination: { type: String, default: '' },
    reversedAt: { type: Date, default: null },
    reversalReason: { type: String, default: '' },
    events: [
      {
        _id: false,
        type: { type: String },
        amount: Number,
        note: String,
        by: String,
        at: Date,
      },
    ],
  },
  { timestamps: true, versionKey: false },
);

profitShareSchema.index({ userId: 1, createdAt: -1 });
profitShareSchema.index({ status: 1, earnedAt: -1 });

export const ProfitShare =
  (mongoose.models.ProfitShare as mongoose.Model<IProfitShare>) ||
  mongoose.model<IProfitShare>('ProfitShare', profitShareSchema, 'profit_shares');

// ─── Customer payout account (bank or UPI) ──────────────────────────────────

export interface IProfitSharePayoutAccount extends Document {
  userId: Types.ObjectId;
  method: 'upi' | 'bank';
  accountHolderName: string;
  upiId: string;
  accountNumber: string;
  ifsc: string;
  bankName: string;
  createdAt: Date;
  updatedAt: Date;
}

const payoutAccountSchema = new Schema<IProfitSharePayoutAccount>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'CustomerUser', required: true, unique: true },
    method: { type: String, enum: ['upi', 'bank'], required: true },
    accountHolderName: { type: String, default: '' },
    upiId: { type: String, default: '' },
    accountNumber: { type: String, default: '' },
    ifsc: { type: String, default: '' },
    bankName: { type: String, default: '' },
  },
  { timestamps: true, versionKey: false },
);

export const ProfitSharePayoutAccount =
  (mongoose.models.ProfitSharePayoutAccount as mongoose.Model<IProfitSharePayoutAccount>) ||
  mongoose.model<IProfitSharePayoutAccount>(
    'ProfitSharePayoutAccount',
    payoutAccountSchema,
    'profit_share_payout_accounts',
  );
