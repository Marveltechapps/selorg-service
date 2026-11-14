import mongoose, { Schema, Document } from 'mongoose';

export const WEEKLY_PAYOUT_STATUSES = ['pending', 'processing', 'paid', 'failed', 'rejected'] as const;
export type WeeklyPayoutStatus = (typeof WEEKLY_PAYOUT_STATUSES)[number];

export interface IRiderWeeklyPayout extends Document {
  riderId: mongoose.Types.ObjectId;
  riderName: string;
  weekKey: string;
  periodStart: Date;
  periodEnd: Date;
  weekDelivery: number;
  weekTips: number;
  weekOther: number;
  payableAmount: number;
  currency: string;
  status: WeeklyPayoutStatus;
  channel: 'admin' | 'provider';
  providerName?: string | null;
  providerReference?: string | null;
  paymentReference?: string | null;
  confirmationSource?: 'admin_utr' | 'provider' | null;
  failureReason?: string | null;
  idempotencyKey: string;
  withdrawalDebitRef?: string | null;
  notifiedAt?: Date | null;
  processedAt?: Date | null;
  confirmedAt?: Date | null;
  confirmedBy?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IRiderWeeklyPayout>(
  {
    riderId: { type: Schema.Types.ObjectId, ref: 'PickerUser', required: true, index: true },
    riderName: { type: String, default: '' },
    weekKey: { type: String, required: true },
    periodStart: { type: Date, required: true },
    periodEnd: { type: Date, required: true },
    weekDelivery: { type: Number, default: 0, min: 0 },
    weekTips: { type: Number, default: 0, min: 0 },
    weekOther: { type: Number, default: 0, min: 0 },
    payableAmount: { type: Number, required: true, min: 0 },
    currency: { type: String, default: 'INR' },
    status: { type: String, enum: WEEKLY_PAYOUT_STATUSES, default: 'pending', index: true },
    channel: { type: String, enum: ['admin', 'provider'], default: 'admin' },
    providerName: { type: String, default: null },
    providerReference: { type: String, default: null },
    paymentReference: { type: String, default: null },
    confirmationSource: { type: String, enum: ['admin_utr', 'provider', null], default: null },
    failureReason: { type: String, default: null },
    idempotencyKey: { type: String, required: true },
    withdrawalDebitRef: { type: String, default: null },
    notifiedAt: { type: Date, default: null },
    processedAt: { type: Date, default: null },
    confirmedAt: { type: Date, default: null },
    confirmedBy: { type: String, default: null },
  },
  { timestamps: true, collection: 'rider_weekly_payouts' },
);

schema.index({ riderId: 1, weekKey: 1 }, { unique: true });
schema.index({ idempotencyKey: 1 }, { unique: true });
schema.index({ status: 1, weekKey: 1 });
schema.index({ createdAt: -1 });

export const RiderWeeklyPayout =
  (mongoose.models.RiderWeeklyPayout as mongoose.Model<IRiderWeeklyPayout>) ||
  mongoose.model<IRiderWeeklyPayout>('RiderWeeklyPayout', schema);
