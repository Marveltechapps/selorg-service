/**
 * Reverts Picker accounts that were activated by the old time-based
 * auto-approval while onboarding was still incomplete (e.g. no bank details).
 *
 * Signature of those activations: user.approvedAt set without approvedBy, and
 * the application marked approved with reviewedAt but no approvedAt/reviewer.
 * Only accounts that still fail `evaluatePickerSubmission` are touched; they go
 * back to PENDING with no submission so the app reopens the first missing step
 * and an admin must approve after the picker submits again.
 *
 * Dry run:  npx ts-node --transpile-only -r tsconfig-paths/register src/scripts/repair-picker-invalid-approvals.ts
 * Apply:    ... src/scripts/repair-picker-invalid-approvals.ts --apply
 */
import '../config/env';
import dns from 'dns';
import mongoose from 'mongoose';
import { connectDB } from '../database/mongoose';
import { PickerUser } from '../modules/picker/picker.models';
import { PickerOnboardingApplication } from '../modules/picker/picker.rider.models';
import { evaluatePickerSubmission } from '../modules/picker/picker.app.service';

dns.setServers(['8.8.8.8', '1.1.1.1']);
const APPLY = process.argv.includes('--apply');

async function main(): Promise<void> {
  await connectDB();
  const candidates = await PickerUser.find({
    status: 'ACTIVE',
    workforceRole: { $ne: 'rider' },
    approvedAt: { $ne: null },
    $or: [{ approvedBy: null }, { approvedBy: { $exists: false } }],
  }).select('_id name').lean() as any[];

  let reverted = 0;
  for (const u of candidates) {
    const app = await PickerOnboardingApplication.findOne({ pickerId: u._id }).lean() as any;
    const autoApproved = app?.status === 'approved' && app?.reviewedAt && !app?.approvedAt && !app?.reviewedBy;
    if (!autoApproved) continue;
    const { gaps } = await evaluatePickerSubmission(String(u._id));
    if (gaps.length === 0) continue;

    console.log(`${APPLY ? 'REVERT' : 'WOULD REVERT'}  ${u._id}  ${u.name || '-'}  missing: ${gaps.map((g) => g.step).join(', ')}`);
    if (!APPLY) continue;
    await PickerUser.updateOne(
      { _id: u._id, status: 'ACTIVE' },
      { $set: { status: 'PENDING', approvedAt: null, 'onboarding.submittedForReviewAt': null } },
    );
    await PickerOnboardingApplication.updateOne(
      { _id: app._id },
      { $set: { status: 'draft' }, $unset: { reviewedAt: 1 } },
    );
    reverted += 1;
  }
  console.log(`\n${candidates.length} auto-approval candidates checked, ${APPLY ? `${reverted} reverted` : 'dry run (pass --apply to revert)'}`);
  await mongoose.disconnect();
  process.exit(0);
}

main().catch(async (e) => {
  console.error(e);
  await mongoose.disconnect().catch(() => undefined);
  process.exit(1);
});
