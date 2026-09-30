import mongoose from 'mongoose';
import { PickerBankAccount } from './picker.models';

const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;

interface BankLike {
  accountHolderName?: string | null;
  accountNumber?: string | null;
  ifscCode?: string | null;
  verificationStatus?: string | null;
  rejectionReason?: string | null;
}

/** A bank account counts for onboarding only when it carries real payout details and was not rejected. */
export function isUsableBankAccount(account: BankLike | null | undefined): boolean {
  if (!account) return false;
  const acc = String(account.accountNumber || '').replace(/\D/g, '');
  return Boolean(
    String(account.accountHolderName || '').trim()
    && acc.length >= 9 && acc.length <= 18
    && IFSC_RE.test(String(account.ifscCode || '').toUpperCase())
    && String(account.verificationStatus || '').toLowerCase() !== 'rejected',
  );
}

/** Reason the bank step is incomplete, or null when a usable account exists. */
export function bankGapReason(accounts: BankLike[]): string | null {
  if (accounts.some(isUsableBankAccount)) return null;
  const rejected = accounts.find((a) => String(a.verificationStatus || '').toLowerCase() === 'rejected');
  if (rejected) {
    return rejected.rejectionReason
      ? `Bank account was rejected: ${rejected.rejectionReason}`
      : 'Bank account was rejected. Add your bank details again.';
  }
  return 'Add your bank account details.';
}

export async function loadPickerBankAccounts(pickerId: string | mongoose.Types.ObjectId): Promise<BankLike[]> {
  return PickerBankAccount.find({ userId: new mongoose.Types.ObjectId(String(pickerId)) })
    .select('accountHolderName accountNumber ifscCode verificationStatus rejectionReason')
    .lean() as Promise<BankLike[]>;
}

export async function hasUsableBankAccount(pickerId: string | mongoose.Types.ObjectId): Promise<boolean> {
  return bankGapReason(await loadPickerBankAccounts(pickerId)) === null;
}
