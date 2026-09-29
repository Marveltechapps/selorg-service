import {
  evaluateHsdEligibility,
  HSD_ACCESS_CODE,
  normalizeHsdEmail,
  normalizeHsdMobile,
} from './hhd.access.service';

describe('evaluateHsdEligibility', () => {
  const activePicker = { workforceRole: 'picker', status: 'ACTIVE' };

  it('allows an ACTIVE Picker with a picker HSD account', () => {
    expect(evaluateHsdEligibility(activePicker, { role: 'picker', isActive: true })).toBeNull();
    expect(evaluateHsdEligibility(activePicker)).toBeNull();
  });

  it('rejects when there is no Picker account', () => {
    expect(evaluateHsdEligibility(null)).toBe(HSD_ACCESS_CODE.ACCOUNT_NOT_FOUND);
  });

  it('rejects riders', () => {
    expect(evaluateHsdEligibility({ workforceRole: 'rider', status: 'ACTIVE' })).toBe(
      HSD_ACCESS_CODE.ROLE_FORBIDDEN,
    );
  });

  it('never treats a missing or unknown role as Picker', () => {
    expect(evaluateHsdEligibility({ status: 'ACTIVE' })).toBe(HSD_ACCESS_CODE.ROLE_FORBIDDEN);
    expect(evaluateHsdEligibility({ workforceRole: null, status: 'ACTIVE' })).toBe(
      HSD_ACCESS_CODE.ROLE_FORBIDDEN,
    );
    expect(evaluateHsdEligibility({ workforceRole: 'admin', status: 'ACTIVE' })).toBe(
      HSD_ACCESS_CODE.ROLE_FORBIDDEN,
    );
    expect(evaluateHsdEligibility(activePicker, { role: undefined })).toBe(
      HSD_ACCESS_CODE.ROLE_FORBIDDEN,
    );
  });

  it('rejects admin / supervisor HSD accounts even for a Picker', () => {
    expect(evaluateHsdEligibility(activePicker, { role: 'admin' })).toBe(
      HSD_ACCESS_CODE.ROLE_FORBIDDEN,
    );
    expect(evaluateHsdEligibility(activePicker, { role: 'supervisor' })).toBe(
      HSD_ACCESS_CODE.ROLE_FORBIDDEN,
    );
  });

  it('rejects non-ACTIVE Picker accounts and deactivated HSD accounts', () => {
    for (const status of ['PENDING', 'SUSPENDED', 'BLOCKED', 'REJECTED', 'INACTIVE', undefined]) {
      expect(evaluateHsdEligibility({ workforceRole: 'picker', status })).toBe(
        HSD_ACCESS_CODE.USER_INACTIVE,
      );
    }
    expect(evaluateHsdEligibility(activePicker, { role: 'picker', isActive: false })).toBe(
      HSD_ACCESS_CODE.USER_INACTIVE,
    );
  });
});

describe('HSD identity normalisation', () => {
  it('normalises Indian mobile formats to 10 digits', () => {
    expect(normalizeHsdMobile('+91 98765 43210')).toBe('9876543210');
    expect(normalizeHsdMobile('09876543210')).toBe('9876543210');
    expect(normalizeHsdMobile('9876543210')).toBe('9876543210');
    expect(normalizeHsdMobile('12345')).toBeNull();
    expect(normalizeHsdMobile('5876543210')).toBeNull();
  });

  it('lower-cases and validates email', () => {
    expect(normalizeHsdEmail('  Picker@Example.COM ')).toBe('picker@example.com');
    expect(normalizeHsdEmail('not-an-email')).toBeNull();
  });
});
