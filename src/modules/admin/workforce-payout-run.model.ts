import mongoose, { Schema, Document } from 'mongoose';

export type PayoutWorkforce = 'rider' | 'picker';
export type PayoutRunStatus = 'awaiting_approval' | 'approved';

export interface IPayoutRunLine {
  userId: mongoose.Types.ObjectId;
  name: string;
  phone?: string | null;
  storeKey?: string | null;
  entries: number;
  gross: number;
  deductions: number;
  net: number;
  onHold: boolean;
  holdReason?: string | null;
}

/** One weekly payout run per workforce: the locked ledger totals for a closed Monday–Sunday week. */
export interface IWorkforcePayoutRun extends Document {
  runCode: string;
  workforce: PayoutWorkforce;
  weekKey: string;
  periodStart: Date;
  periodEnd: Date;
  lines: IPayoutRunLine[];
  people: number;
  heldCount: number;
  gross: number;
  deductions: number;
  net: number;
  heldNet: number;
  status: PayoutRunStatus;
  generatedBy?: string | null;
  generatedByName?: string | null;
  approvedBy?: string | null;
  approvedByName?: string | null;
  approvedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const lineSchema = new Schema<IPayoutRunLine>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'PickerUser', required: true },
    name: { type: String, required: true },
    phone: { type: String, default: null },
    storeKey: { type: String, default: null },
    entries: { type: Number, default: 0 },
    gross: { type: Number, required: true, min: 0 },
    deductions: { type: Number, required: true, min: 0 },
    net: { type: Number, required: true, min: 0 },
    onHold: { type: Boolean, default: false },
    holdReason: { type: String, default: null },
  },
  { _id: false },
);

const payoutRunSchema = new Schema<IWorkforcePayoutRun>(
  {
    runCode: { type: String, required: true },
    workforce: { type: String, enum: ['rider', 'picker'], required: true },
    weekKey: { type: String, required: true },
    periodStart: { type: Date, required: true },
    periodEnd: { type: Date, required: true },
    lines: { type: [lineSchema], default: [] },
    people: { type: Number, default: 0 },
    heldCount: { type: Number, default: 0 },
    gross: { type: Number, default: 0 },
    deductions: { type: Number, default: 0 },
    net: { type: Number, default: 0 },
    heldNet: { type: Number, default: 0 },
    status: { type: String, enum: ['awaiting_approval', 'approved'], default: 'awaiting_approval', index: true },
    generatedBy: { type: String, default: null },
    generatedByName: { type: String, default: null },
    approvedBy: { type: String, default: null },
    approvedByName: { type: String, default: null },
    approvedAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'workforce_payout_runs' },
);
payoutRunSchema.index({ workforce: 1, weekKey: 1 }, { unique: true, name: 'one_run_per_workforce_week' });
payoutRunSchema.index({ periodStart: -1 });

export const WorkforcePayoutRun =
  (mongoose.models.WorkforcePayoutRun as mongoose.Model<IWorkforcePayoutRun>) ||
  mongoose.model<IWorkforcePayoutRun>('WorkforcePayoutRun', payoutRunSchema);
