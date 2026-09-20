/**
 * Seeds rider_applications collection with realistic onboarding records.
 *
 * Usage:
 *   npx ts-node -r tsconfig-paths/register scripts/seed-rider-applications.ts
 *
 * Idempotent — skips records whose phone already exists.
 */
import 'dotenv/config';
import mongoose from 'mongoose';

const MONGO_URI = process.env.MONGO_URI;
if (!MONGO_URI) throw new Error('MONGO_URI is not set in .env');

const DocSchema = new mongoose.Schema(
  {
    type:            { type: String },
    side:            { type: String, default: null },
    url:             { type: String, default: null },
    status:          { type: String, default: 'pending' },
    rejectionReason: { type: String, default: null },
    createdAt:       { type: Date,   default: Date.now },
  },
  { _id: true },
);

const RiderAppSchema = new mongoose.Schema(
  {
    name:                  { type: String, required: true },
    phone:                 { type: String, required: true, unique: true },
    email:                 { type: String, default: null },
    zone:                  { type: String, default: '—' },
    kycStatus:             { type: String, default: 'Pending' },
    vehicleStatus:         { type: String, default: 'Pending' },
    reviewer:              { type: String, default: '—' },
    status:                { type: String, default: 'pending' },
    notes:                 [{ type: String }],
    documents:             [DocSchema],
    faceImageUrl:          { type: String, default: null },
    faceVerificationStatus:{ type: String, default: 'pending' },
    approvedAt:            { type: Date,   default: null },
    rejectedAt:            { type: Date,   default: null },
    rejectedReason:        { type: String, default: null },
  },
  { timestamps: true, collection: 'rider_applications' },
);

const RiderApplication = mongoose.models.RiderApplication || mongoose.model('RiderApplication', RiderAppSchema);

// ─── Seed data (mirrors the frontend seed.ts entries) ────────────────────────

function daysAgo(n: number): Date {
  return new Date(Date.now() - n * 24 * 60 * 60 * 1000);
}
function hoursAgo(h: number): Date {
  return new Date(Date.now() - h * 60 * 60 * 1000);
}

const APPLICATIONS = [
  {
    name: 'Arif Khan',
    phone: '+919900000001',
    email: 'arif.khan@example.com',
    zone: 'Z-04 Indiranagar',
    kycStatus: 'Verified',
    vehicleStatus: 'Verified',
    reviewer: 'Rider Ops · Arjun',
    status: 'under_review',
    notes: [],
    createdAt: hoursAgo(3),
  },
  {
    name: 'Sunil Rathod',
    phone: '+919900000002',
    email: 'sunil.rathod@example.com',
    zone: 'Z-02 Koramangala',
    kycStatus: 'Verified',
    vehicleStatus: 'Pending',
    reviewer: 'Rider Ops · Arjun',
    status: 'vehicle_check',
    notes: [],
    createdAt: hoursAgo(5),
  },
  {
    name: 'Prakash Bhat',
    phone: '+919900000003',
    email: 'prakash.bhat@example.com',
    zone: 'Z-11 Whitefield',
    kycStatus: 'Verified',
    vehicleStatus: 'Verified',
    reviewer: '—',
    status: 'pending',
    notes: [],
    createdAt: daysAgo(1),
  },
  {
    name: 'Mohan Das',
    phone: '+919900000004',
    email: 'mohan.das@example.com',
    zone: 'Z-07 HSR S1',
    kycStatus: 'Verified',
    vehicleStatus: 'Verified',
    reviewer: 'Rider Ops · Nisha',
    status: 'under_review',
    notes: [],
    createdAt: daysAgo(1),
  },
  {
    name: 'Jitendra Rao',
    phone: '+919900000005',
    email: 'jitendra.rao@example.com',
    zone: 'Z-14 Jayanagar',
    kycStatus: 'Verified',
    vehicleStatus: 'Verified',
    reviewer: 'Rider Ops · Nisha',
    status: 'sla_breached',
    notes: [],
    createdAt: daysAgo(3),
  },
  {
    name: 'Faisal Ahmed',
    phone: '+919900000006',
    email: 'faisal.ahmed@example.com',
    zone: 'Z-04 Indiranagar',
    kycStatus: 'Verified',
    vehicleStatus: 'Verified',
    reviewer: 'Rider Ops · Arjun',
    status: 'under_review',
    notes: [],
    createdAt: daysAgo(2),
  },
  {
    name: 'Ganesh Pillai',
    phone: '+919900000007',
    email: 'ganesh.pillai@example.com',
    zone: 'Z-02 Koramangala',
    kycStatus: 'DL expired',
    vehicleStatus: 'Verified',
    reviewer: 'Rider Ops · Arjun',
    status: 'docs_required',
    notes: ['Driving licence has expired — please re-upload a valid DL.'],
    createdAt: daysAgo(1),
  },
  {
    name: 'Naseer Ali',
    phone: '+919900000008',
    email: 'naseer.ali@example.com',
    zone: 'Z-11 Whitefield',
    kycStatus: 'Aadhaar unclear',
    vehicleStatus: 'Pending',
    reviewer: 'Rider Ops · Nisha',
    status: 'docs_required',
    notes: ['Aadhaar image is unclear — re-upload both sides under good lighting.'],
    createdAt: daysAgo(3),
  },
  {
    name: 'Ramesh Yadav',
    phone: '+919900000009',
    email: 'ramesh.yadav@example.com',
    zone: 'Z-07 HSR S1',
    kycStatus: 'Bank proof missing',
    vehicleStatus: 'Verified',
    reviewer: 'Rider Ops · Arjun',
    status: 'docs_required',
    notes: ['Bank account proof is missing — please upload your passbook or cancelled cheque.'],
    createdAt: daysAgo(4),
  },
  {
    name: 'Vikram Joshi',
    phone: '+919900000010',
    email: 'vikram.joshi@example.com',
    zone: 'Z-04 Indiranagar',
    kycStatus: 'Verified',
    vehicleStatus: 'Verified',
    reviewer: 'Rider Ops · Arjun',
    status: 'approved',
    notes: ['All checks passed.'],
    approvedAt: daysAgo(3),
    createdAt: daysAgo(5),
  },
  {
    name: 'Naveen Reddy',
    phone: '+919900000011',
    email: 'naveen.reddy@example.com',
    zone: 'Z-11 Whitefield',
    kycStatus: 'Verified',
    vehicleStatus: 'Verified',
    reviewer: 'Rider Ops · Nisha',
    status: 'approved',
    notes: ['Approved after document re-verification.'],
    approvedAt: daysAgo(5),
    createdAt: daysAgo(7),
  },
  {
    name: 'Anonymous Applicant',
    phone: '+919900000012',
    email: null,
    zone: 'Z-02 Koramangala',
    kycStatus: 'Failed',
    vehicleStatus: 'Failed',
    reviewer: 'Rider Ops · Arjun',
    status: 'rejected',
    notes: ['KYC verification failed — identity mismatch.'],
    rejectedAt: daysAgo(3),
    rejectedReason: 'KYC verification failed — identity mismatch.',
    createdAt: daysAgo(5),
  },
  {
    name: 'Duplicate Entry',
    phone: '+919900000013',
    email: null,
    zone: 'Z-14 Jayanagar',
    kycStatus: 'Duplicate',
    vehicleStatus: '—',
    reviewer: 'Rider Ops · Nisha',
    status: 'rejected',
    notes: ['Duplicate application — applicant already registered under a different phone number.'],
    rejectedAt: daysAgo(6),
    rejectedReason: 'Duplicate application.',
    createdAt: daysAgo(8),
  },
];

async function run() {
  await mongoose.connect(MONGO_URI!);
  console.log('Connected to MongoDB');

  let inserted = 0;
  let skipped = 0;

  for (const app of APPLICATIONS) {
    const existing = await RiderApplication.findOne({ phone: app.phone });
    if (existing) {
      console.log(`  skip  ${app.name} (${app.phone}) — already exists`);
      skipped++;
      continue;
    }
    await RiderApplication.create(app);
    console.log(`  insert ${app.name} [${app.status}]`);
    inserted++;
  }

  console.log(`\nDone — ${inserted} inserted, ${skipped} skipped`);
  await mongoose.disconnect();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
