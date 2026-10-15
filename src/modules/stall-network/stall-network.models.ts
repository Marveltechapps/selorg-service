import mongoose, { Schema, Document, Types } from 'mongoose';

// ─── Area: one main dark store (holds all stock) + its container stalls ─────

export const AREA_STATUSES = ['active', 'under_review', 'inactive'] as const;
export type AreaStatus = (typeof AREA_STATUSES)[number];

export interface IStallArea extends Document {
  code: string;
  name: string;
  darkStoreId: Types.ObjectId;
  darkStoreCode: string;
  darkStoreName: string;
  city: string;
  targetStalls: number;
  status: AreaStatus;
  notes: string;
  createdAt: Date;
  updatedAt: Date;
}

const StallAreaSchema = new Schema<IStallArea>(
  {
    code: { type: String, required: true, unique: true, trim: true },
    name: { type: String, required: true, trim: true },
    darkStoreId: { type: Schema.Types.ObjectId, ref: 'DarkStore', required: true, unique: true },
    darkStoreCode: { type: String, required: true, trim: true },
    darkStoreName: { type: String, required: true, trim: true },
    city: { type: String, default: '', trim: true },
    targetStalls: { type: Number, required: true, min: 1, max: 20, default: 9 }, // new areas are always 9
    status: { type: String, enum: AREA_STATUSES, default: 'active', index: true },
    notes: { type: String, default: '', trim: true },
  },
  { timestamps: true },
);

StallAreaSchema.index({ name: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } });

export const StallArea =
  (mongoose.models.StallArea as mongoose.Model<IStallArea>) ||
  mongoose.model<IStallArea>('StallArea', StallAreaSchema, 'stall_areas');

// ─── Stall employee: field promoter working a container stall ───────────────

export const EMPLOYEE_STATUSES = ['unassigned', 'active', 'on_leave', 'suspended', 'exited'] as const;
export type EmployeeStatus = (typeof EMPLOYEE_STATUSES)[number];

export interface IStallEmployee extends Document {
  code: string;
  name: string;
  phone: string;
  email: string;
  areaId: Types.ObjectId;
  stallId: Types.ObjectId | null;
  assignedAt: Date | null;
  fixedSalary: number;
  joinedOn: string;
  status: EmployeeStatus;
  createdAt: Date;
  updatedAt: Date;
}

const StallEmployeeSchema = new Schema<IStallEmployee>(
  {
    code: { type: String, required: true, unique: true, trim: true },
    name: { type: String, required: true, trim: true },
    phone: { type: String, required: true, unique: true, trim: true },
    email: { type: String, default: '', lowercase: true, trim: true },
    areaId: { type: Schema.Types.ObjectId, ref: 'StallArea', required: true, index: true },
    stallId: { type: Schema.Types.ObjectId, ref: 'ContainerStall', default: null },
    assignedAt: { type: Date, default: null },
    fixedSalary: { type: Number, required: true, min: 0 },
    joinedOn: { type: String, required: true },
    status: { type: String, enum: EMPLOYEE_STATUSES, default: 'unassigned', index: true },
  },
  { timestamps: true },
);

StallEmployeeSchema.index({ stallId: 1 }, { unique: true, partialFilterExpression: { stallId: { $type: 'objectId' } } });

export const StallEmployee =
  (mongoose.models.StallEmployee as mongoose.Model<IStallEmployee>) ||
  mongoose.model<IStallEmployee>('StallEmployee', StallEmployeeSchema, 'stall_employees');

// ─── Advertisement: creative run at a set of stalls for a date window ───────

export const AD_TYPES = ['poster', 'standee', 'banner', 'digital'] as const;
export const AD_SCOPES = ['all', 'areas', 'stalls'] as const;
/** Stored lifecycle; "scheduled" / "running" are derived from the window once published. */
export const AD_STATES = ['draft', 'published', 'ended'] as const;

export interface IStallAd extends Document {
  code: string;
  title: string;
  type: (typeof AD_TYPES)[number];
  campaign: string;
  creative: string;
  scope: (typeof AD_SCOPES)[number];
  areaIds: Types.ObjectId[];
  stallIds: Types.ObjectId[];
  startDate: string;
  endDate: string;
  budget: number;
  state: (typeof AD_STATES)[number];
  publishedAt: Date | null;
  publishedBy: string;
  endedAt: Date | null;
  endReason: string;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

const StallAdSchema = new Schema<IStallAd>(
  {
    code: { type: String, required: true, unique: true, trim: true },
    title: { type: String, required: true, trim: true },
    type: { type: String, enum: AD_TYPES, required: true },
    campaign: { type: String, required: true, trim: true },
    creative: { type: String, default: '', trim: true },
    scope: { type: String, enum: AD_SCOPES, required: true },
    areaIds: [{ type: Schema.Types.ObjectId, ref: 'StallArea' }],
    stallIds: [{ type: Schema.Types.ObjectId, ref: 'ContainerStall' }],
    startDate: { type: String, required: true },
    endDate: { type: String, required: true },
    budget: { type: Number, default: 0, min: 0 },
    state: { type: String, enum: AD_STATES, default: 'draft', index: true },
    publishedAt: { type: Date, default: null },
    publishedBy: { type: String, default: '' },
    endedAt: { type: Date, default: null },
    endReason: { type: String, default: '' },
    createdBy: { type: String, default: '' },
  },
  { timestamps: true },
);

StallAdSchema.index({ areaIds: 1 });
StallAdSchema.index({ stallIds: 1 });
StallAdSchema.index({ startDate: 1, endDate: 1 });

export const StallAd =
  (mongoose.models.StallAd as mongoose.Model<IStallAd>) || mongoose.model<IStallAd>('StallAd', StallAdSchema, 'stall_ads');

// ─── Sample allocation: free product units issued to a stall to hand out ────

export const SAMPLE_SOURCES = ['marketing_stock', 'warehouse_marketing', 'vendor_supply'] as const;
export const SAMPLE_STATUSES = ['active', 'exhausted', 'reconciled'] as const;

export interface ISampleDistribution {
  _id: Types.ObjectId;
  qty: number;
  date: string;
  interactions: number;
  note: string;
  by: string;
  at: Date;
}

export interface IStallSampleAllocation extends Document {
  code: string;
  productId: Types.ObjectId;
  productName: string;
  sku: string;
  stallId: Types.ObjectId;
  stallCode: string;
  stallName: string;
  darkStoreId: Types.ObjectId;
  employeeId: Types.ObjectId | null;
  employeeName: string;
  source: (typeof SAMPLE_SOURCES)[number];
  allocatedQty: number;
  distributedQty: number;
  returnedQty: number;
  wastageQty: number;
  distributions: ISampleDistribution[];
  status: (typeof SAMPLE_STATUSES)[number];
  issuedOn: string;
  issuedBy: string;
  note: string;
  reconciledAt: Date | null;
  reconciledBy: string;
  createdAt: Date;
  updatedAt: Date;
}

const SampleDistributionSchema = new Schema<ISampleDistribution>({
  qty: { type: Number, required: true, min: 1 },
  date: { type: String, required: true },
  interactions: { type: Number, default: 0, min: 0 },
  note: { type: String, default: '' },
  by: { type: String, default: '' },
  at: { type: Date, default: Date.now },
});

const StallSampleAllocationSchema = new Schema<IStallSampleAllocation>(
  {
    code: { type: String, required: true, unique: true, trim: true },
    productId: { type: Schema.Types.ObjectId, ref: 'CustomerProduct', required: true },
    productName: { type: String, required: true },
    sku: { type: String, default: '' },
    stallId: { type: Schema.Types.ObjectId, ref: 'ContainerStall', required: true, index: true },
    stallCode: { type: String, required: true },
    stallName: { type: String, required: true },
    darkStoreId: { type: Schema.Types.ObjectId, ref: 'DarkStore', required: true, index: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'StallEmployee', default: null },
    employeeName: { type: String, default: '' },
    source: { type: String, enum: SAMPLE_SOURCES, required: true },
    allocatedQty: { type: Number, required: true, min: 1 },
    distributedQty: { type: Number, default: 0, min: 0 },
    returnedQty: { type: Number, default: 0, min: 0 },
    wastageQty: { type: Number, default: 0, min: 0 },
    distributions: { type: [SampleDistributionSchema], default: [] },
    status: { type: String, enum: SAMPLE_STATUSES, default: 'active', index: true },
    issuedOn: { type: String, required: true },
    issuedBy: { type: String, default: '' },
    note: { type: String, default: '' },
    reconciledAt: { type: Date, default: null },
    reconciledBy: { type: String, default: '' },
  },
  { timestamps: true },
);

StallSampleAllocationSchema.index(
  { stallId: 1, productId: 1 },
  { unique: true, partialFilterExpression: { status: 'active' }, name: 'one_active_allocation_per_stall_product' },
);
StallSampleAllocationSchema.index({ 'distributions.date': 1 });

export const StallSampleAllocation =
  (mongoose.models.StallSampleAllocation as mongoose.Model<IStallSampleAllocation>) ||
  mongoose.model<IStallSampleAllocation>('StallSampleAllocation', StallSampleAllocationSchema, 'stall_sample_allocations');

// ─── Incentive rule: how stall employees earn on top of fixed salary ────────

export const INCENTIVE_METRICS = ['first_orders', 'registrations', 'app_downloads', 'interactions'] as const;
export const INCENTIVE_TYPES = ['per_unit', 'threshold'] as const;
export const INCENTIVE_PERIODS = ['daily', 'monthly'] as const;
export const INCENTIVE_STATUSES = ['draft', 'active', 'expired'] as const;

export interface IIncentiveVersion {
  version: number;
  snapshot: Record<string, unknown>;
  changedBy: string;
  changedAt: Date;
  note: string;
}

export interface IStallIncentiveRule extends Document {
  code: string;
  name: string;
  metric: (typeof INCENTIVE_METRICS)[number];
  type: (typeof INCENTIVE_TYPES)[number];
  threshold: number;
  amount: number;
  period: (typeof INCENTIVE_PERIODS)[number];
  areaId: Types.ObjectId | null;
  stallId: Types.ObjectId | null;
  effectiveFrom: string;
  effectiveTo: string | null;
  status: (typeof INCENTIVE_STATUSES)[number];
  version: number;
  versions: IIncentiveVersion[];
  activatedBy: string;
  activatedAt: Date | null;
  expiredAt: Date | null;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

const StallIncentiveRuleSchema = new Schema<IStallIncentiveRule>(
  {
    code: { type: String, required: true, unique: true, trim: true },
    name: { type: String, required: true, trim: true },
    metric: { type: String, enum: INCENTIVE_METRICS, required: true },
    type: { type: String, enum: INCENTIVE_TYPES, required: true },
    threshold: { type: Number, default: 1, min: 1 },
    amount: { type: Number, required: true, min: 1 },
    period: { type: String, enum: INCENTIVE_PERIODS, default: 'monthly' },
    areaId: { type: Schema.Types.ObjectId, ref: 'StallArea', default: null, index: true },
    stallId: { type: Schema.Types.ObjectId, ref: 'ContainerStall', default: null, index: true },
    effectiveFrom: { type: String, required: true },
    effectiveTo: { type: String, default: null },
    status: { type: String, enum: INCENTIVE_STATUSES, default: 'draft', index: true },
    version: { type: Number, default: 1 },
    versions: {
      type: [{ version: Number, snapshot: Schema.Types.Mixed, changedBy: String, changedAt: Date, note: String }],
      default: [],
    },
    activatedBy: { type: String, default: '' },
    activatedAt: { type: Date, default: null },
    expiredAt: { type: Date, default: null },
    createdBy: { type: String, default: '' },
  },
  { timestamps: true },
);

StallIncentiveRuleSchema.index({ name: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } });

export const StallIncentiveRule =
  (mongoose.models.StallIncentiveRule as mongoose.Model<IStallIncentiveRule>) ||
  mongoose.model<IStallIncentiveRule>('StallIncentiveRule', StallIncentiveRuleSchema, 'stall_incentive_rules');

// ─── Earning: one employee's monthly payable (fixed salary + incentives) ────

export const EARNING_STATUSES = ['pending', 'approved', 'on_hold', 'paid'] as const;
export const PAYMENT_METHODS = ['bank_transfer', 'upi', 'cash'] as const;

export interface IEarningLine {
  ruleId: Types.ObjectId;
  ruleCode: string;
  ruleName: string;
  metric: string;
  units: number;
  amount: number;
}

export interface IStallEarning extends Document {
  code: string;
  period: string;
  employeeId: Types.ObjectId;
  employeeCode: string;
  employeeName: string;
  employeeEmail: string;
  areaId: Types.ObjectId | null;
  areaName: string;
  stallCode: string;
  workedDays: number;
  periodDays: number;
  monthlySalary: number;
  fixedSalary: number;
  incentives: IEarningLine[];
  incentiveTotal: number;
  deduction: number;
  deductionNote: string;
  total: number;
  status: (typeof EARNING_STATUSES)[number];
  calculatedAt: Date;
  calculatedBy: { userId: string | null; name: string };
  approvedAt: Date | null;
  approvedBy: string;
  holdReason: string;
  paidOn: string | null;
  paymentMethod: string;
  paymentRef: string;
  paidBy: string;
  createdAt: Date;
  updatedAt: Date;
}

const StallEarningSchema = new Schema<IStallEarning>(
  {
    code: { type: String, required: true, unique: true, trim: true },
    period: { type: String, required: true, index: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'StallEmployee', required: true },
    employeeCode: { type: String, required: true },
    employeeName: { type: String, required: true },
    employeeEmail: { type: String, default: '' },
    areaId: { type: Schema.Types.ObjectId, ref: 'StallArea', default: null },
    areaName: { type: String, default: '' },
    stallCode: { type: String, default: '' },
    workedDays: { type: Number, required: true, min: 0 },
    periodDays: { type: Number, required: true, min: 28 },
    monthlySalary: { type: Number, required: true, min: 0 },
    fixedSalary: { type: Number, required: true, min: 0 },
    incentives: {
      type: [{ ruleId: Schema.Types.ObjectId, ruleCode: String, ruleName: String, metric: String, units: Number, amount: Number }],
      default: [],
    },
    incentiveTotal: { type: Number, default: 0, min: 0 },
    deduction: { type: Number, default: 0, min: 0 },
    deductionNote: { type: String, default: '' },
    total: { type: Number, required: true, min: 0 },
    status: { type: String, enum: EARNING_STATUSES, default: 'pending', index: true },
    calculatedAt: { type: Date, required: true },
    calculatedBy: { userId: { type: String, default: null }, name: { type: String, default: '' } },
    approvedAt: { type: Date, default: null },
    approvedBy: { type: String, default: '' },
    holdReason: { type: String, default: '' },
    paidOn: { type: String, default: null },
    paymentMethod: { type: String, default: '' },
    paymentRef: { type: String, default: '' },
    paidBy: { type: String, default: '' },
  },
  { timestamps: true },
);

StallEarningSchema.index({ employeeId: 1, period: 1 }, { unique: true });
StallEarningSchema.index({ 'incentives.ruleId': 1 });

export const StallEarning =
  (mongoose.models.StallEarning as mongoose.Model<IStallEarning>) ||
  mongoose.model<IStallEarning>('StallEarning', StallEarningSchema, 'stall_earnings');

// ─── Sequential human codes (AREA-01, EMP-0001, AD-0001, SA-0001, IR-001, ER-00001) ───

const CounterSchema = new Schema({ _id: String, seq: { type: Number, default: 0 } }, { versionKey: false });
const StallCounter =
  (mongoose.models.StallNetworkCounter as mongoose.Model<{ _id: string; seq: number }>) ||
  mongoose.model<{ _id: string; seq: number }>('StallNetworkCounter', CounterSchema, 'stall_network_counters');

type CodeKey = 'area' | 'employee' | 'ad' | 'sample' | 'rule' | 'earning';
const CODE_SOURCES: Record<CodeKey, { model: () => mongoose.Model<{ code: string }>; prefix: string; pad: number }> = {
  area: { model: () => StallArea as never, prefix: 'AREA-', pad: 2 },
  employee: { model: () => StallEmployee as never, prefix: 'EMP-', pad: 4 },
  ad: { model: () => StallAd as never, prefix: 'AD-', pad: 4 },
  sample: { model: () => StallSampleAllocation as never, prefix: 'SA-', pad: 4 },
  rule: { model: () => StallIncentiveRule as never, prefix: 'IR-', pad: 3 },
  earning: { model: () => StallEarning as never, prefix: 'ER-', pad: 5 },
};

async function highestExisting(key: CodeKey): Promise<number> {
  const { model, prefix } = CODE_SOURCES[key];
  const rows = await model().find({ code: new RegExp(`^${prefix}\\d+$`) }).select('code').lean();
  return rows.reduce((max, r) => Math.max(max, Number(r.code.slice(prefix.length)) || 0), 0);
}

export async function nextCode(key: CodeKey): Promise<string> {
  if (!(await StallCounter.exists({ _id: key }))) {
    const seq = await highestExisting(key);
    await StallCounter.updateOne({ _id: key }, { $setOnInsert: { seq } }, { upsert: true }).catch(() => undefined);
  }
  const doc = await StallCounter.findOneAndUpdate({ _id: key }, { $inc: { seq: 1 } }, { new: true, upsert: true }).lean();
  const n = doc?.seq ?? 1;
  const { prefix, pad } = CODE_SOURCES[key];
  return `${prefix}${String(n).padStart(pad, '0')}`;
}
