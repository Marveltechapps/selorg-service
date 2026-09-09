import mongoose, { Schema, Document } from 'mongoose';

// ─── Picker User ──────────────────────────────────────────────────────────────

export interface IPickerUser extends Document {
  phone: string;
  status: 'PENDING' | 'ACTIVE' | 'INACTIVE' | 'REJECTED' | 'SUSPENDED';
  rejectedReason?: string;
  rejectedAt?: Date;
  approvedAt?: Date;
  approvedBy?: mongoose.Types.ObjectId;
  email?: string;
  loginMethod?: 'mobile' | 'whatsapp' | 'email';
  name?: string;
  age?: number;
  gender?: 'male' | 'female';
  photoUri?: string;
  locationType?: 'warehouse' | 'darkstore';
  selectedShifts: Array<{ id: string; name: string; time: string }>;
  trainingProgress: Record<string, number>;
  trainingCompleted: boolean;
  trainingCompletedAt?: Date;
  currentLocationId?: string;
  upiId?: string;
  upiName?: string;
  upiPayoutVerificationStatus: 'none' | 'pending' | 'verified' | 'rejected';
  upiPayoutRejectionReason: string;
  hhdUserId?: mongoose.Types.ObjectId;
  agencyId?: mongoose.Types.ObjectId;
  storeId?: mongoose.Types.ObjectId;
  contractInfo?: { legalName?: string; contractStartDate?: Date; documentId?: string };
  employment?: { joiningDate?: Date; role?: string; shiftType?: string; employerName?: string; employeeId?: string; department?: string };
  lastSeenAt?: Date;
  batteryLevel?: number;
  activeOrderId?: string;
  faceVerificationStatus: 'pending' | 'verified' | 'rejected' | 'overridden_approved' | 'overridden_rejected';
  onBreak: boolean;
  gpsLocation?: { latitude: number; longitude: number; timestamp: Date };
  sessionToken?: string;
  locationOtp?: string;
  locationOtpForLocationId?: string;
  deletionRequestedAt?: Date;
  deletionReason: string;
  pushToken?: string;
  pushTokenPlatform?: 'fcm' | 'apns';
  activeDeviceId?: string;
  createdAt: Date;
  updatedAt: Date;
}

const PickerUserSchema = new Schema<IPickerUser>(
  {
    phone: { type: String, required: true, unique: true },
    status: { type: String, enum: ['PENDING', 'ACTIVE', 'INACTIVE', 'REJECTED', 'SUSPENDED'], default: 'PENDING', index: true },
    rejectedReason: { type: String },
    rejectedAt: { type: Date },
    approvedAt: { type: Date },
    approvedBy: { type: Schema.Types.ObjectId },
    email: { type: String },
    loginMethod: { type: String, enum: ['mobile', 'whatsapp', 'email'] },
    name: { type: String },
    age: { type: Number },
    gender: { type: String, enum: ['male', 'female'] },
    photoUri: { type: String },
    locationType: { type: String, enum: ['warehouse', 'darkstore'] },
    selectedShifts: [{ id: String, name: String, time: String, _id: false }],
    trainingProgress: { type: Schema.Types.Mixed, default: () => ({ video1: 0, video2: 0, video3: 0, video4: 0 }) },
    trainingCompleted: { type: Boolean, default: false },
    trainingCompletedAt: { type: Date },
    currentLocationId: { type: String },
    upiId: { type: String },
    upiName: { type: String },
    upiPayoutVerificationStatus: { type: String, enum: ['none', 'pending', 'verified', 'rejected'], default: 'none' },
    upiPayoutRejectionReason: { type: String, default: '' },
    hhdUserId: { type: Schema.Types.ObjectId, default: null },
    agencyId: { type: Schema.Types.ObjectId, default: null, index: true },
    storeId: { type: Schema.Types.ObjectId, default: null, index: true },
    contractInfo: { legalName: String, contractStartDate: Date, documentId: String },
    employment: { joiningDate: Date, role: String, shiftType: String, employerName: String, employeeId: String, department: String },
    lastSeenAt: { type: Date },
    batteryLevel: { type: Number },
    activeOrderId: { type: String },
    faceVerificationStatus: { type: String, enum: ['pending', 'verified', 'rejected', 'overridden_approved', 'overridden_rejected'], default: 'pending' },
    onBreak: { type: Boolean, default: false },
    gpsLocation: { latitude: Number, longitude: Number, timestamp: Date },
    sessionToken: { type: String, default: null },
    locationOtp: { type: String, default: null },
    locationOtpForLocationId: { type: String, default: null },
    deletionRequestedAt: { type: Date, default: null },
    deletionReason: { type: String, default: '' },
    pushToken: { type: String, default: null },
    pushTokenPlatform: { type: String, enum: ['fcm', 'apns'], default: null },
    activeDeviceId: { type: String, default: null },
  },
  { timestamps: true, collection: 'picker_users' },
);
PickerUserSchema.index({ status: 1 });
PickerUserSchema.index({ lastSeenAt: -1 });

export const PickerUser = mongoose.models.PickerUser || mongoose.model<IPickerUser>('PickerUser', PickerUserSchema);

// ─── Picker OTP ───────────────────────────────────────────────────────────────

export interface IPickerOtp extends Document {
  identifier: string;
  otp: string;
  expiresAt: Date;
  attempts: number;
  verified: boolean;
  createdAt: Date;
}

const PickerOtpSchema = new Schema<IPickerOtp>(
  {
    identifier: { type: String, required: true, index: true },
    otp: { type: String, required: true },
    expiresAt: { type: Date, required: true, index: { expireAfterSeconds: 0 } },
    attempts: { type: Number, default: 0 },
    verified: { type: Boolean, default: false },
  },
  { timestamps: true, collection: 'picker_otps' },
);

export const PickerOtp = mongoose.models.PickerOtp || mongoose.model<IPickerOtp>('PickerOtp', PickerOtpSchema);

// ─── Picker Shift ─────────────────────────────────────────────────────────────

export interface IPickerShift extends Document {
  id?: string;
  name: string;
  warehouseKey?: string;
  site?: string;
  siteId?: string;
  startTime?: string;
  endTime?: string;
  time?: string;
  duration?: string;
  capacity: number;
  breakDuration: number;
  status: 'SCHEDULED' | 'ACTIVE' | 'COMPLETED' | 'CANCELLED';
  orders?: number;
  basePay?: number;
  color?: string;
  locationType?: string;
  createdAt: Date;
  updatedAt: Date;
}

const PickerShiftSchema = new Schema<IPickerShift>(
  {
    id: { type: String },
    name: { type: String, required: true },
    warehouseKey: { type: String, trim: true, index: true },
    site: { type: String },
    siteId: { type: String },
    startTime: { type: String },
    endTime: { type: String },
    time: { type: String },
    duration: { type: String },
    capacity: { type: Number, default: 1 },
    breakDuration: { type: Number, default: 0 },
    status: { type: String, enum: ['SCHEDULED', 'ACTIVE', 'COMPLETED', 'CANCELLED'], default: 'SCHEDULED', index: true },
    orders: { type: Number },
    basePay: { type: Number },
    color: { type: String },
    locationType: { type: String },
  },
  { timestamps: true, collection: 'picker_shifts' },
);
PickerShiftSchema.index({ warehouseKey: 1, siteId: 1, status: 1 });

export const PickerShift = mongoose.models.PickerShift || mongoose.model<IPickerShift>('PickerShift', PickerShiftSchema);

// ─── Picker Shift Assignment ──────────────────────────────────────────────────

export interface IPickerShiftAssignment extends Document {
  userId: mongoose.Types.ObjectId;
  shiftId: mongoose.Types.ObjectId;
  date: Date;
  warehouseKey?: string;
  status: 'ASSIGNED' | 'STARTED' | 'COMPLETED' | 'CANCELLED' | 'NO_SHOW';
  startedAt?: Date;
  completedAt?: Date;
  cancelledAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const PickerShiftAssignmentSchema = new Schema<IPickerShiftAssignment>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'PickerUser', required: true, index: true },
    shiftId: { type: Schema.Types.ObjectId, ref: 'PickerShift', required: true, index: true },
    date: { type: Date, required: true, index: true },
    warehouseKey: { type: String, index: true },
    status: { type: String, enum: ['ASSIGNED', 'STARTED', 'COMPLETED', 'CANCELLED', 'NO_SHOW'], default: 'ASSIGNED', index: true },
    startedAt: { type: Date },
    completedAt: { type: Date },
    cancelledAt: { type: Date },
  },
  { timestamps: true, collection: 'picker_shift_assignments' },
);
PickerShiftAssignmentSchema.index({ userId: 1, date: 1 });

export const PickerShiftAssignment = mongoose.models.PickerShiftAssignment || mongoose.model<IPickerShiftAssignment>('PickerShiftAssignment', PickerShiftAssignmentSchema);

// ─── Picker Attendance ────────────────────────────────────────────────────────

export interface IPickerAttendance extends Document {
  warehouseKey?: string;
  userId: mongoose.Types.ObjectId;
  punchIn: Date;
  punchOut?: Date;
  locationIn?: Record<string, unknown>;
  locationOut?: Record<string, unknown>;
  shiftId?: string;
  status: 'present' | 'half-day' | 'absent' | 'ON_DUTY' | 'COMPLETED' | 'ON_BREAK';
  breaks: Array<{ startTime: Date; endTime?: Date }>;
  lateByMinutes: number;
  overtimeMinutes: number;
  totalWorkedMinutes: number;
  ordersCompleted?: number;
  regularHours?: number;
  overtimeHours?: number;
  createdAt: Date;
  updatedAt: Date;
}

const PickerAttendanceSchema = new Schema<IPickerAttendance>(
  {
    warehouseKey: { type: String, trim: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'PickerUser', required: true },
    punchIn: { type: Date, required: true },
    punchOut: { type: Date },
    locationIn: { type: Schema.Types.Mixed },
    locationOut: { type: Schema.Types.Mixed },
    shiftId: { type: String },
    status: { type: String, enum: ['present', 'half-day', 'absent', 'ON_DUTY', 'COMPLETED', 'ON_BREAK'], default: 'present' },
    breaks: [{ startTime: { type: Date, required: true }, endTime: Date, _id: false }],
    lateByMinutes: { type: Number, default: 0 },
    overtimeMinutes: { type: Number, default: 0 },
    totalWorkedMinutes: { type: Number, default: 0 },
    ordersCompleted: { type: Number },
    regularHours: { type: Number },
    overtimeHours: { type: Number },
  },
  { timestamps: true, collection: 'picker_attendance' },
);
PickerAttendanceSchema.index({ userId: 1, punchIn: -1 });
PickerAttendanceSchema.index({ warehouseKey: 1, punchIn: -1 });

export const PickerAttendance = mongoose.models.PickerAttendance || mongoose.model<IPickerAttendance>('PickerAttendance', PickerAttendanceSchema);

// ─── Picker Wallet ────────────────────────────────────────────────────────────

export interface IPickerWallet extends Document {
  userId: mongoose.Types.ObjectId;
  availableBalance: number;
  pendingBalance: number;
  reservedBalance: number;
  totalEarnings: number;
  currency: string;
  createdAt: Date;
  updatedAt: Date;
}

const PickerWalletSchema = new Schema<IPickerWallet>(
  { userId: { type: Schema.Types.ObjectId, ref: 'PickerUser', required: true, unique: true }, availableBalance: { type: Number, default: 0 }, pendingBalance: { type: Number, default: 0 }, reservedBalance: { type: Number, default: 0 }, totalEarnings: { type: Number, default: 0 }, currency: { type: String, default: 'INR' } },
  { timestamps: true, collection: 'picker_wallets' },
);

export const PickerWallet = mongoose.models.PickerWallet || mongoose.model<IPickerWallet>('PickerWallet', PickerWalletSchema);

// ─── Picker Transaction ───────────────────────────────────────────────────────

export interface IPickerTransaction extends Document {
  userId: mongoose.Types.ObjectId;
  type: 'credit' | 'debit';
  amount: number;
  description: string;
  referenceId?: string;
  status: 'pending' | 'completed' | 'failed';
  currency: string;
  createdAt: Date;
  updatedAt: Date;
}

const PickerTransactionSchema = new Schema<IPickerTransaction>(
  { userId: { type: Schema.Types.ObjectId, ref: 'PickerUser', required: true, index: true }, type: { type: String, enum: ['credit', 'debit'], required: true }, amount: { type: Number, required: true, min: 0 }, description: { type: String, required: true }, referenceId: { type: String }, status: { type: String, enum: ['pending', 'completed', 'failed'], default: 'completed' }, currency: { type: String, default: 'INR' } },
  { timestamps: true, collection: 'picker_transactions' },
);
PickerTransactionSchema.index({ userId: 1, createdAt: -1 });

export const PickerTransaction = mongoose.models.PickerTransaction || mongoose.model<IPickerTransaction>('PickerTransaction', PickerTransactionSchema);

// ─── Picker Withdrawal Request ────────────────────────────────────────────────

export interface IPickerWithdrawalRequest extends Document {
  userId: mongoose.Types.ObjectId;
  amount: number;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'PAID';
  approvedBy?: mongoose.Types.ObjectId;
  approvedAt?: Date;
  rejectionReason?: string;
  paidAt?: Date;
  currency: string;
  notes?: string;
  createdAt: Date;
  updatedAt: Date;
}

const PickerWithdrawalRequestSchema = new Schema<IPickerWithdrawalRequest>(
  { userId: { type: Schema.Types.ObjectId, ref: 'PickerUser', required: true, index: true }, amount: { type: Number, required: true, min: 1 }, status: { type: String, enum: ['PENDING', 'APPROVED', 'REJECTED', 'PAID'], default: 'PENDING', index: true }, approvedBy: { type: Schema.Types.ObjectId }, approvedAt: { type: Date }, rejectionReason: { type: String }, paidAt: { type: Date }, currency: { type: String, default: 'INR' }, notes: { type: String } },
  { timestamps: true, collection: 'picker_withdrawal_requests' },
);

export const PickerWithdrawalRequest = mongoose.models.PickerWithdrawalRequest || mongoose.model<IPickerWithdrawalRequest>('PickerWithdrawalRequest', PickerWithdrawalRequestSchema);

// ─── Picker Document ──────────────────────────────────────────────────────────

export interface IPickerDocument extends Document {
  userId: mongoose.Types.ObjectId;
  type: string;
  url: string;
  fileName?: string;
  status: 'pending' | 'approved' | 'rejected';
  reviewedBy?: mongoose.Types.ObjectId;
  reviewedAt?: Date;
  rejectionReason?: string;
  createdAt: Date;
  updatedAt: Date;
}

const PickerDocumentSchema = new Schema<IPickerDocument>(
  { userId: { type: Schema.Types.ObjectId, ref: 'PickerUser', required: true, index: true }, type: { type: String, required: true }, url: { type: String, required: true }, fileName: { type: String }, status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending', index: true }, reviewedBy: { type: Schema.Types.ObjectId }, reviewedAt: { type: Date }, rejectionReason: { type: String } },
  { timestamps: true, collection: 'picker_documents' },
);

export const PickerDocument = mongoose.models.PickerDocument || mongoose.model<IPickerDocument>('PickerDocument', PickerDocumentSchema);

// ─── Picker Device ────────────────────────────────────────────────────────────

export interface IPickerDevice extends Document {
  deviceId: string;
  type: string;
  deviceModel?: string;
  assignedTo?: mongoose.Types.ObjectId;
  status: 'available' | 'assigned' | 'maintenance' | 'retired';
  condition: 'new' | 'good' | 'fair' | 'poor';
  warehouseKey?: string;
  notes?: string;
  createdAt: Date;
  updatedAt: Date;
}

const PickerDeviceSchema = new Schema<IPickerDevice>(
  { deviceId: { type: String, required: true, unique: true, index: true }, type: { type: String, required: true }, deviceModel: { type: String }, assignedTo: { type: Schema.Types.ObjectId, ref: 'PickerUser', default: null, index: true }, status: { type: String, enum: ['available', 'assigned', 'maintenance', 'retired'], default: 'available', index: true }, condition: { type: String, enum: ['new', 'good', 'fair', 'poor'], default: 'good' }, warehouseKey: { type: String }, notes: { type: String } },
  { timestamps: true, collection: 'picker_devices' },
);

export const PickerDevice = mongoose.models.PickerDevice || mongoose.model<IPickerDevice>('PickerDevice', PickerDeviceSchema);

// ─── Picker Notification ──────────────────────────────────────────────────────

export interface IPickerNotification extends Document {
  userId: mongoose.Types.ObjectId;
  type: string;
  title: string;
  body: string;
  data?: Record<string, unknown>;
  read: boolean;
  createdAt: Date;
}

const PickerNotificationSchema = new Schema<IPickerNotification>(
  { userId: { type: Schema.Types.ObjectId, ref: 'PickerUser', required: true, index: true }, type: { type: String, required: true }, title: { type: String, required: true }, body: { type: String, required: true }, data: { type: Schema.Types.Mixed, default: {} }, read: { type: Boolean, default: false, index: true } },
  { timestamps: true, collection: 'picker_notifications' },
);
PickerNotificationSchema.index({ userId: 1, createdAt: -1 });

export const PickerNotification = mongoose.models.PickerNotification || mongoose.model<IPickerNotification>('PickerNotification', PickerNotificationSchema);

// ─── Picker Bank Account ──────────────────────────────────────────────────────

export interface IPickerBankAccount extends Document {
  userId: mongoose.Types.ObjectId;
  accountHolderName: string;
  accountNumber: string;
  ifscCode: string;
  bankName?: string;
  branchName?: string;
  isVerified: boolean;
  isPrimary: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const PickerBankAccountSchema = new Schema<IPickerBankAccount>(
  { userId: { type: Schema.Types.ObjectId, ref: 'PickerUser', required: true, index: true }, accountHolderName: { type: String, required: true }, accountNumber: { type: String, required: true }, ifscCode: { type: String, required: true }, bankName: { type: String }, branchName: { type: String }, isVerified: { type: Boolean, default: false }, isPrimary: { type: Boolean, default: false } },
  { timestamps: true, collection: 'picker_bank_accounts' },
);

export const PickerBankAccount = mongoose.models.PickerBankAccount || mongoose.model<IPickerBankAccount>('PickerBankAccount', PickerBankAccountSchema);

// ─── Picker Work Location ─────────────────────────────────────────────────────

export interface IPickerWorkLocation extends Document {
  warehouseKey: string;
  name: string;
  address?: string;
  type: 'warehouse' | 'darkstore';
  isActive: boolean;
  coordinates?: { latitude: number; longitude: number };
  geofenceRadius?: number;
  createdAt: Date;
  updatedAt: Date;
}

const PickerWorkLocationSchema = new Schema<IPickerWorkLocation>(
  { warehouseKey: { type: String, required: true, unique: true, index: true }, name: { type: String, required: true }, address: { type: String }, type: { type: String, enum: ['warehouse', 'darkstore'], required: true }, isActive: { type: Boolean, default: true, index: true }, coordinates: { latitude: Number, longitude: Number }, geofenceRadius: { type: Number, default: 200 } },
  { timestamps: true, collection: 'picker_work_locations' },
);

export const PickerWorkLocation = mongoose.models.PickerWorkLocation || mongoose.model<IPickerWorkLocation>('PickerWorkLocation', PickerWorkLocationSchema);

// ─── Picker SLA Config ────────────────────────────────────────────────────────

export interface IPickerSlaConfig extends Document {
  warehouseKey: string;
  targetMinutes: number;
  warningThresholdMinutes: number;
  criticalThresholdMinutes: number;
  lateToleranceMinutes: number;
  overtimeGraceMinutes: number;
  createdAt: Date;
  updatedAt: Date;
}

const PickerSlaConfigSchema = new Schema<IPickerSlaConfig>(
  { warehouseKey: { type: String, required: true, unique: true, index: true }, targetMinutes: { type: Number, default: 30 }, warningThresholdMinutes: { type: Number, default: 25 }, criticalThresholdMinutes: { type: Number, default: 35 }, lateToleranceMinutes: { type: Number, default: 5 }, overtimeGraceMinutes: { type: Number, default: 10 } },
  { timestamps: true, collection: 'picker_sla_configs' },
);

export const PickerSlaConfig = mongoose.models.PickerSlaConfig || mongoose.model<IPickerSlaConfig>('PickerSlaConfig', PickerSlaConfigSchema);

// ─── Picker Action Log ────────────────────────────────────────────────────────

export interface IPickerActionLog extends Document {
  userId: mongoose.Types.ObjectId;
  action: string;
  entityType?: string;
  entityId?: string;
  details?: Record<string, unknown>;
  ip?: string;
  userAgent?: string;
  createdAt: Date;
}

const PickerActionLogSchema = new Schema<IPickerActionLog>(
  { userId: { type: Schema.Types.ObjectId, ref: 'PickerUser', required: true, index: true }, action: { type: String, required: true }, entityType: { type: String }, entityId: { type: String }, details: { type: Schema.Types.Mixed }, ip: { type: String }, userAgent: { type: String } },
  { timestamps: true, collection: 'picker_action_logs' },
);
PickerActionLogSchema.index({ userId: 1, createdAt: -1 });
PickerActionLogSchema.index({ createdAt: -1 });

export const PickerActionLog = mongoose.models.PickerActionLog || mongoose.model<IPickerActionLog>('PickerActionLog', PickerActionLogSchema);

// ─── Picker Training Video ─────────────────────────────────────────────────────

export interface IPickerTrainingVideo extends Document {
  videoId: string;
  title: string;
  description?: string;
  url: string;
  thumbnailUrl?: string;
  durationSeconds?: number;
  order: number;
  warehouseKey?: string;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const PickerTrainingVideoSchema = new Schema<IPickerTrainingVideo>(
  { videoId: { type: String, required: true, unique: true, index: true }, title: { type: String, required: true }, description: { type: String }, url: { type: String, required: true }, thumbnailUrl: { type: String }, durationSeconds: { type: Number }, order: { type: Number, default: 0, index: true }, warehouseKey: { type: String }, isActive: { type: Boolean, default: true, index: true } },
  { timestamps: true, collection: 'picker_training_videos' },
);

export const PickerTrainingVideo = mongoose.models.PickerTrainingVideo || mongoose.model<IPickerTrainingVideo>('PickerTrainingVideo', PickerTrainingVideoSchema);

// ─── Picker Cash Deposit ──────────────────────────────────────────────────────

export interface IPickerCashDeposit extends Document {
  userId: mongoose.Types.ObjectId;
  amount: number;
  method: string;
  ref: string;
  status: 'pending' | 'confirmed' | 'rejected';
  confirmedBy?: mongoose.Types.ObjectId;
  confirmedAt?: Date;
  notes?: string;
  createdAt: Date;
  updatedAt: Date;
}

const PickerCashDepositSchema = new Schema<IPickerCashDeposit>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'PickerUser', required: true, index: true },
    amount: { type: Number, required: true, min: 1 },
    method: { type: String, required: true, default: 'upi' },
    ref: { type: String, required: true, unique: true, index: true },
    status: { type: String, enum: ['pending', 'confirmed', 'rejected'], default: 'pending', index: true },
    confirmedBy: { type: Schema.Types.ObjectId },
    confirmedAt: { type: Date },
    notes: { type: String },
  },
  { timestamps: true, collection: 'picker_cash_deposits' },
);
PickerCashDepositSchema.index({ userId: 1, createdAt: -1 });

export const PickerCashDeposit = mongoose.models.PickerCashDeposit || mongoose.model<IPickerCashDeposit>('PickerCashDeposit', PickerCashDepositSchema);

// ─── Picker Support Ticket ────────────────────────────────────────────────────

export interface IPickerSupportTicket extends Document {
  userId: mongoose.Types.ObjectId;
  subject: string;
  description: string;
  category: string;
  status: 'open' | 'in_progress' | 'resolved' | 'closed';
  priority: 'low' | 'medium' | 'high';
  assignedTo?: mongoose.Types.ObjectId;
  resolvedAt?: Date;
  messages: Array<{ text: string; fromPicker: boolean; createdAt: Date }>;
  createdAt: Date;
  updatedAt: Date;
}

const PickerSupportTicketSchema = new Schema<IPickerSupportTicket>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'PickerUser', required: true, index: true },
    subject: { type: String, required: true },
    description: { type: String, required: true },
    category: { type: String, required: true, default: 'general' },
    status: { type: String, enum: ['open', 'in_progress', 'resolved', 'closed'], default: 'open', index: true },
    priority: { type: String, enum: ['low', 'medium', 'high'], default: 'medium' },
    assignedTo: { type: Schema.Types.ObjectId },
    resolvedAt: { type: Date },
    messages: [{ text: String, fromPicker: Boolean, createdAt: { type: Date, default: Date.now }, _id: false }],
  },
  { timestamps: true, collection: 'picker_support_tickets' },
);
PickerSupportTicketSchema.index({ userId: 1, createdAt: -1 });

export const PickerSupportTicket = mongoose.models.PickerSupportTicket || mongoose.model<IPickerSupportTicket>('PickerSupportTicket', PickerSupportTicketSchema);
