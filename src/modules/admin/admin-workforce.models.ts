import mongoose, { Document, Schema } from 'mongoose';

// ─── Earning Rule ─────────────────────────────────────────────────────────────

export interface IEarningRule extends Document {
  name: string;
  appliesTo: 'Rider' | 'Picker';
  component: string;
  condition: string;
  amount: string;
  scope: string;
  version: string;
  statusLabel: string;
  statusTone: string;
  conflictWith?: string;
  /** Set only on the built-in picker salary and overtime rules, so they are inserted once. */
  seedKey?: string;
  createdAt: Date;
  updatedAt: Date;
}

const EarningRuleSchema = new Schema<IEarningRule>(
  {
    name: { type: String, required: true },
    appliesTo: { type: String, enum: ['Rider', 'Picker'], required: true, index: true },
    component: { type: String, required: true },
    condition: { type: String, required: true },
    amount: { type: String, required: true },
    scope: { type: String, default: 'Global' },
    version: { type: String, default: 'v1' },
    statusLabel: { type: String, default: 'Active' },
    statusTone: { type: String, default: 'green' },
    conflictWith: { type: String },
    seedKey: { type: String, unique: true, sparse: true },
  },
  { timestamps: true, collection: 'admin_earning_rules' }
);

export const EarningRule = mongoose.model<IEarningRule>('AdminEarningRule', EarningRuleSchema);

// ─── Shift Template ───────────────────────────────────────────────────────────

export interface IShiftTemplate extends Document {
  name: string;
  appliesTo: 'Picker' | 'Rider';
  hours: string;
  days: string;
  /** Specific `YYYY-MM-DD` hub dates the shift runs on; empty = repeats weekly on `days`. */
  dates: string[];
  breakTime: string;
  headcountTarget: string;
  scope: string;
  statusLabel: string;
  statusTone: string;
  createdAt: Date;
  updatedAt: Date;
}

const ShiftTemplateSchema = new Schema<IShiftTemplate>(
  {
    name: { type: String, required: true },
    appliesTo: { type: String, enum: ['Picker', 'Rider'], required: true, index: true },
    hours: { type: String, required: true },
    days: { type: String, required: true },
    dates: { type: [String], default: [] },
    breakTime: { type: String, default: '30 min' },
    headcountTarget: { type: String, required: true },
    scope: { type: String, default: 'All dark stores' },
    statusLabel: { type: String, default: 'Draft' },
    statusTone: { type: String, default: 'grey' },
  },
  { timestamps: true, collection: 'admin_shift_templates' }
);

export const ShiftTemplate = mongoose.model<IShiftTemplate>('AdminShiftTemplate', ShiftTemplateSchema);
