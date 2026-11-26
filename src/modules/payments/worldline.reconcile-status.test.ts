import { inquiryDeclineIsDefinitive, inquiryDeclineIsSettled, mapStatus, resolvePaymentOutcome } from './worldline.crypto';

describe('Worldline status mapping for reconciliation', () => {
  it('maps known Paynimo codes without treating silence as failure', () => {
    expect(mapStatus('0300')).toBe('success');
    expect(mapStatus('0396')).toBe('pending');
    expect(mapStatus('0398')).toBe('pending');
    expect(mapStatus('0399')).toBe('failed');
    expect(mapStatus('0392')).toBe('cancelled');
  });

  it('keeps unrecognized or empty codes as unknown so captures are not auto-voided', () => {
    expect(mapStatus('')).toBe('unknown');
    expect(mapStatus('9999')).toBe('unknown');
    expect(mapStatus('weird')).toBe('unknown');
    expect(mapStatus('timeout')).toBe('unknown');
  });

  it('does not treat a not-found inquiry as a bank decline', () => {
    expect(inquiryDeclineIsDefinitive('0399', 'Transaction not found')).toBe(false);
    expect(inquiryDeclineIsDefinitive('0399', 'Invalid date')).toBe(false);
    expect(inquiryDeclineIsDefinitive('0399', '')).toBe(false);
    expect(inquiryDeclineIsDefinitive('0399', '   ')).toBe(false);
    expect(inquiryDeclineIsDefinitive('0399', 'Transaction failed')).toBe(true);
    expect(inquiryDeclineIsDefinitive('0300', 'Captured')).toBe(false);
    expect(inquiryDeclineIsDefinitive('0392', 'Cancelled by user')).toBe(true);
  });

  it('holds an inquiry decline while the shopper may still be on the OTP page', () => {
    const created = new Date('2026-11-25T12:35:00.000Z');
    const grace = 5 * 60 * 1000;
    expect(inquiryDeclineIsSettled(created, grace, created.getTime() + 60_000)).toBe(false);
    expect(inquiryDeclineIsSettled(created, grace, created.getTime() + grace)).toBe(true);
    expect(inquiryDeclineIsSettled(created, 0, created.getTime())).toBe(true);
  });

  it('treats session expiry as pending, never as a hard decline', () => {
    expect(
      resolvePaymentOutcome({
        status: 'initiated',
        sessionExpiresAt: new Date(Date.now() - 60_000),
      }),
    ).toBe('PENDING');
    expect(resolvePaymentOutcome({ status: 'pending' })).toBe('PENDING');
    expect(resolvePaymentOutcome({ status: 'unknown' })).toBe('PENDING');
    expect(
      resolvePaymentOutcome({
        status: 'success',
        verificationError: 'none',
      }),
    ).toBe('SUCCESS');
  });
});
