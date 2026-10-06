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
    targetStalls: { type: Number, required: true, min: 1, max: 20, default: 9 },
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

// ─── Sequential human codes (AREA-01, EMP-0001, AD-0001) ────────────────────

const CounterSchema = new Schema({ _id: String, seq: { type: Number, default: 0 } }, { versionKey: false });
const StallCounter =
  (mongoose.models.StallNetworkCounter as mongoose.Model<{ _id: string; seq: number }>) ||
  mongoose.model<{ _id: string; seq: number }>('StallNetworkCounter', CounterSchema, 'stall_network_counters');

type CodeKey = 'area' | 'employee' | 'ad';
const CODE_SOURCES: Record<CodeKey, { model: () => mongoose.Model<{ code: string }>; prefix: string; pad: number }> = {
  area: { model: () => StallArea as never, prefix: 'AREA-', pad: 2 },
  employee: { model: () => StallEmployee as never, prefix: 'EMP-', pad: 4 },
  ad: { model: () => StallAd as never, prefix: 'AD-', pad: 4 },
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
