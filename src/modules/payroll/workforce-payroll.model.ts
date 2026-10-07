import mongoose, { Schema, Document } from 'mongoose';

export type PayrollWorkforce = 'picker' | 'rider';
/**
 * draft     — earnings are being computed live from attendance / deliveries
 * approved  — an approver locked an amount for the month (approvedAmount)
 * credited  — the approved amount has been fully credited to the worker wallet
 */
export type PayrollStatus = 'draft' | 'approved' | 'credited';

export interface IPayrollAdjustment {
  label: string;
  /** Positive = bonus / arrears, negative = deduction. */
  amount: number;
  byName?: string | null;
  at: Date;
}

/** One record per worker per month: approvals, credits and manual adjustments. */
export interface IWorkforcePayroll extends Document {
  userId: mongoose.Types.ObjectId;
  workforce: PayrollWorkforce;
  /** `YYYY-MM` in IST. */
  month: string;
  status: PayrollStatus;
  adjustments: IPayrollAdjustment[];
  approvedAmount: number | null;
  /** Breakdown at approval time, so later attendance edits are visible as a difference. */
  approvedSnapshot?: Record<string, unknown> | null;
  approvedBy?: string | null;
  approvedByName?: string | null;
  approvedAt?: Date | null;
  /** Amount credited to the wallet by payroll (excludes per-delivery rider credits). */
  creditedAmount: number;
  creditedAt?: Date | null;
  creditRefs: string[];
  createdAt: Date;
  updatedAt: Date;
}

const adjustmentSchema = new Schema<IPayrollAdjustment>(
  {
    label: { type: String, required: true, trim: true, maxlength: 120 },
    amount: { type: Number, required: true },
    byName: { type: String, default: null },
    at: { type: Date, default: () => new Date() },
  },
  { _id: false },
);

const payrollSchema = new Schema<IWorkforcePayroll>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'PickerUser', required: true },
    workforce: { type: String, enum: ['picker', 'rider'], required: true },
    month: { type: String, required: true, match: /^\d{4}-\d{2}$/ },
    status: { type: String, enum: ['draft', 'approved', 'credited'], default: 'draft', index: true },
    adjustments: { type: [adjustmentSchema], default: [] },
    approvedAmount: { type: Number, default: null },
    approvedSnapshot: { type: Schema.Types.Mixed, default: null },
    approvedBy: { type: String, default: null },
    approvedByName: { type: String, default: null },
    approvedAt: { type: Date, default: null },
    creditedAmount: { type: Number, default: 0, min: 0 },
    creditedAt: { type: Date, default: null },
    creditRefs: { type: [String], default: [] },
  },
  { timestamps: true, collection: 'workforce_payroll' },
);

payrollSchema.index({ userId: 1, month: 1 }, { unique: true });
payrollSchema.index({ workforce: 1, month: 1 });

export const WorkforcePayroll =
  (mongoose.models.WorkforcePayroll as mongoose.Model<IWorkforcePayroll>) ||
  mongoose.model<IWorkforcePayroll>('WorkforcePayroll', payrollSchema);
