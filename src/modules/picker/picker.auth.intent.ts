export type AuthIntent = 'login' | 'signup';
export type AuthChannel = 'phone' | 'email';

export const LOGIN_NOT_FOUND_MESSAGE = 'Account not found. Please create an account to continue.';
export const PHONE_EXISTS_MESSAGE = 'An account already exists with this phone number. Please log in to continue.';
export const EMAIL_EXISTS_MESSAGE = 'An account already exists with this email. Please log in to continue.';

export interface AuthFailure {
  success: false;
  message: string;
  errorCode: string;
}

/** Missing/unknown intent defaults to login so accounts are never created silently. */
export function parseAuthIntent(raw: unknown): AuthIntent {
  return String(raw || '').trim().toLowerCase() === 'signup' ? 'signup' : 'login';
}

/**
 * Login is existing users only. Signup is new users only.
 * OTP must not be sent (and accounts must not be created) when this gate fails.
 */
export function gateAuthIntent(intent: AuthIntent, exists: boolean, channel: AuthChannel): AuthFailure | null {
  if (intent === 'login' && !exists) {
    return { success: false, message: LOGIN_NOT_FOUND_MESSAGE, errorCode: 'USER_NOT_FOUND' };
  }
  if (intent === 'signup' && exists) {
    return {
      success: false,
      message: channel === 'email' ? EMAIL_EXISTS_MESSAGE : PHONE_EXISTS_MESSAGE,
      errorCode: channel === 'email' ? 'EMAIL_EXISTS' : 'PHONE_EXISTS',
    };
  }
  return null;
}

export function nextScreenForUser(user: {
  status?: string;
  onboardingCompleted?: boolean;
  submittedForReviewAt?: Date | string | null;
}): 'main' | 'onboarding' | 'pending_review' | 'rejected' | 'suspended' {
  const status = String(user.status || '').toUpperCase();
  if (status === 'REJECTED') return 'rejected';
  if (status === 'SUSPENDED') return 'suspended';
  // Only an approved account opens Home. A finished form that is still
  // pending review must not be treated as a fully registered picker.
  if (status === 'ACTIVE' || status === 'INACTIVE') return 'main';
  if (user.submittedForReviewAt || user.onboardingCompleted) return 'pending_review';
  return 'onboarding';
}
