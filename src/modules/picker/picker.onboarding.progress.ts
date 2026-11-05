/**
 * Picker registration progress. Persisted user fields are the only input —
 * the app must not invent a "complete" flag for a new account.
 */
export type PickerWizardSection = 'profile' | 'work' | 'kyc' | 'face' | 'bank';

export interface PickerOnboardingGap {
  step: PickerWizardSection;
  wizardStep: 1 | 2 | 3 | 6 | 7 | 8;
  reason: string;
}

export interface PickerProgressInput {
  name?: string | null;
  dob?: Date | string | null;
  gender?: string | null;
  locationType?: string | null;
  currentLocationId?: string | null;
  hasAadhaar: boolean;
  hasPan: boolean;
  faceStatus?: string | null;
  faceImageUrl?: string | null;
  hasBank: boolean;
}

const FACE_CAPTURED = new Set(['verified', 'overridden_approved']);

export function pickerApplicationGaps(input: PickerProgressInput): PickerOnboardingGap[] {
  const gaps: PickerOnboardingGap[] = [];
  if (!String(input.name || '').trim() || !input.dob || !String(input.gender || '').trim()) {
    gaps.push({ step: 'profile', wizardStep: 1, reason: 'Complete your profile details.' });
  }
  if (!String(input.locationType || '').trim()) {
    gaps.push({ step: 'work', wizardStep: 2, reason: 'Choose a location type.' });
  } else if (!String(input.currentLocationId || '').trim()) {
    gaps.push({ step: 'work', wizardStep: 3, reason: 'Select your work location.' });
  }
  if (!input.hasAadhaar || !input.hasPan) {
    gaps.push({
      step: 'kyc',
      wizardStep: 6,
      reason: !input.hasAadhaar ? 'Upload your Aadhaar card.' : 'Upload your PAN card.',
    });
  }
  // `pending` is the schema default, so it does not prove a photo was captured.
  const face = String(input.faceStatus || '').trim().toLowerCase();
  if (!String(input.faceImageUrl || '').trim() && !FACE_CAPTURED.has(face)) {
    gaps.push({ step: 'face', wizardStep: 7, reason: 'Complete face verification.' });
  }
  if (!input.hasBank) {
    gaps.push({ step: 'bank', wizardStep: 8, reason: 'Add your bank account details.' });
  }
  return gaps;
}

/** Resume the earliest incomplete screen, never a later step the user has not reached. */
export function resumeWizardStep(storedStep: number | null | undefined, gaps: PickerOnboardingGap[]): number {
  const stored = Math.min(8, Math.max(1, Number(storedStep) || 1));
  const first = gaps[0]?.wizardStep;
  if (!first) return stored;
  return Math.min(stored, first);
}
