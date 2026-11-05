import { PickerUser, sanitizeEmergencyRelation } from './picker.models';

describe('emergency contact relation during OTP login', () => {
  it('treats a missing relation as empty so login can save the user', async () => {
    const user = new PickerUser({
      phone: '9876543210',
      emergencyContact: { name: 'Ravi', phone: '9876543211', relation: null },
    });

    await expect(user.validate()).resolves.toBeUndefined();
    expect(user.emergencyContact?.relation).toBe('');
  });

  it('treats a blank relation as empty', async () => {
    const user = new PickerUser({
      phone: '9876543212',
      emergencyContact: { relation: '   ' },
    });

    await expect(user.validate()).resolves.toBeUndefined();
    expect(user.emergencyContact?.relation).toBe('');
  });

  it('keeps a real relationship', async () => {
    const user = new PickerUser({
      phone: '9876543213',
      emergencyContact: { relation: 'Parent' },
    });

    await expect(user.validate()).resolves.toBeUndefined();
    expect(user.emergencyContact?.relation).toBe('Parent');
  });

  it('lets a session update through when an old unrelated field is invalid', async () => {
    const user = new PickerUser({ phone: '9000000099' });
    user.isNew = false;
    user.set('gender', null);
    user.unmarkModified('gender');
    user.sessionToken = 'session-1';
    user.sessionStartedAt = new Date();

    await expect(user.validate({ validateModifiedOnly: true })).resolves.toBeUndefined();
    await expect(user.validate()).rejects.toThrow(/gender/);
  });

  it('still rejects a relationship outside the allowed list', async () => {
    const user = new PickerUser({
      phone: '9876543214',
      emergencyContact: { relation: 'Cousin' },
    });

    await expect(user.validate()).rejects.toThrow(/emergencyContact\.relation/);
  });
});

describe('sanitizeEmergencyRelation', () => {
  it('does not turn null into a value that can be stored', () => {
    expect(sanitizeEmergencyRelation(null)).toBeUndefined();
    expect(sanitizeEmergencyRelation(undefined)).toBeUndefined();
    expect(sanitizeEmergencyRelation('')).toBeUndefined();
    expect(sanitizeEmergencyRelation('  ')).toBeUndefined();
  });

  it('keeps an allowed relationship and drops anything else', () => {
    expect(sanitizeEmergencyRelation('Sibling')).toBe('Sibling');
    expect(sanitizeEmergencyRelation('Cousin')).toBeUndefined();
  });
});
