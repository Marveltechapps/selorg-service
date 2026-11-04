/**
 * Mirrors requireRider eligibility: explicit picker blocked; rider and legacy
 * null/undefined workforceRole allowed (aligned with offer broadcast).
 */
function requireRiderAllows(workforceRole: string | null | undefined): boolean {
  return workforceRole !== 'picker';
}

describe('requireRider eligibility alignment', () => {
  it('allows workforceRole=rider', () => {
    expect(requireRiderAllows('rider')).toBe(true);
  });

  it('allows legacy null workforceRole', () => {
    expect(requireRiderAllows(null)).toBe(true);
  });

  it('allows legacy undefined workforceRole', () => {
    expect(requireRiderAllows(undefined)).toBe(true);
  });

  it('rejects workforceRole=picker', () => {
    expect(requireRiderAllows('picker')).toBe(false);
  });
});
