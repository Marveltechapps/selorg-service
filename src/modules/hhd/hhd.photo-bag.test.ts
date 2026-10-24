import { resolvePhotoBagId } from './hhd.order-state';

describe('handover photo without a bag scan', () => {
  it('stores the proof against the ticket when the order has no bag', () => {
    expect(resolvePhotoBagId('', '', 'ORD-1001')).toBe('ORD-1001');
    expect(resolvePhotoBagId('   ', null, 'ORD-1001')).toBe('ORD-1001');
    expect(resolvePhotoBagId(undefined, null, 'ORD-1001')).toBe('ORD-1001');
  });

  it('keeps a bag id that is already on the order', () => {
    expect(resolvePhotoBagId('', 'BIN-0382', 'ORD-1001')).toBe('BIN-0382');
  });

  it('keeps a bag id the handheld scanned', () => {
    expect(resolvePhotoBagId('BIN-9', 'BIN-0382', 'ORD-1001')).toBe('BIN-9');
  });
});
