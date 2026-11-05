import { gateAuthIntent, nextScreenForUser, parseAuthIntent } from './picker.auth.intent';

describe('picker auth intent gate', () => {
  it('blocks login OTP for a phone that has no account', () => {
    const result = gateAuthIntent('login', false, 'phone');
    expect(result?.errorCode).toBe('USER_NOT_FOUND');
    expect(result?.message).toBe('Account not found. Please create an account to continue.');
  });

  it('blocks login OTP for an email that has no account', () => {
    expect(gateAuthIntent('login', false, 'email')?.errorCode).toBe('USER_NOT_FOUND');
  });

  it('allows login OTP for an existing account', () => {
    expect(gateAuthIntent('login', true, 'phone')).toBeNull();
    expect(gateAuthIntent('login', true, 'email')).toBeNull();
  });

  it('blocks signup OTP when the phone already exists', () => {
    const result = gateAuthIntent('signup', true, 'phone');
    expect(result?.errorCode).toBe('PHONE_EXISTS');
    expect(result?.message).toContain('phone number');
  });

  it('blocks signup OTP when the email already exists', () => {
    const result = gateAuthIntent('signup', true, 'email');
    expect(result?.errorCode).toBe('EMAIL_EXISTS');
    expect(result?.message).toContain('email');
  });

  it('allows signup OTP for a new phone or email', () => {
    expect(gateAuthIntent('signup', false, 'phone')).toBeNull();
    expect(gateAuthIntent('signup', false, 'email')).toBeNull();
  });

  it('defaults missing intent to login so accounts are not created silently', () => {
    expect(parseAuthIntent(undefined)).toBe('login');
    expect(parseAuthIntent('')).toBe('login');
    expect(parseAuthIntent('SIGNUP')).toBe('signup');
  });
});

describe('nextScreenForUser', () => {
  it('sends approved pickers home', () => {
    expect(nextScreenForUser({ status: 'ACTIVE' })).toBe('main');
    expect(nextScreenForUser({ status: 'INACTIVE' })).toBe('main');
  });

  it('keeps a pending account that finished the form on review, not Home', () => {
    expect(nextScreenForUser({ status: 'PENDING', onboardingCompleted: true })).toBe('pending_review');
    expect(nextScreenForUser({ status: 'PENDING', submittedForReviewAt: '2026-01-01' })).toBe('pending_review');
  });

  it('sends new incomplete pickers to onboarding', () => {
    expect(nextScreenForUser({ status: 'PENDING', onboardingCompleted: false })).toBe('onboarding');
    expect(nextScreenForUser({ status: 'PENDING' })).toBe('onboarding');
  });
});
