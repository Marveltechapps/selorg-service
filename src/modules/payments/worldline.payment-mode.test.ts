import { canonicalizePaynimoPaymentMode, resolveOrderCheckoutPaymentMode } from './worldline.crypto';

describe('order checkout payment modes', () => {
  it('opens UPI, cards, and net banking together even when the order was stored as UPI', () => {
    expect(resolveOrderCheckoutPaymentMode()).toBe('all');
  });

  it('still scopes a wallet or deposit instrument when the shopper picked one', () => {
    expect(canonicalizePaynimoPaymentMode('upi')).toBe('UPI');
    expect(canonicalizePaynimoPaymentMode('cards')).toBe('cards');
    expect(canonicalizePaynimoPaymentMode('card')).toBe('cards');
    expect(canonicalizePaynimoPaymentMode('netbanking')).toBe('netBanking');
    expect(canonicalizePaynimoPaymentMode('nb')).toBe('netBanking');
    expect(canonicalizePaynimoPaymentMode('wallets')).toBe('wallets');
    expect(canonicalizePaynimoPaymentMode('all')).toBe('all');
    expect(canonicalizePaynimoPaymentMode('not-a-mode')).toBe('all');
  });
});
