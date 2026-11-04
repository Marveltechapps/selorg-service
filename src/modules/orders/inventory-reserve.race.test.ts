/**
 * Correctness unit test: two concurrent reservations of the last unit must not oversell.
 * Uses an in-memory fake of the conditional findOneAndUpdate filter used in production.
 */
describe('inventory reservation race (logical)', () => {
  type Row = { quantity: number; reservedQty: number; isAvailable: boolean };

  async function reserve(row: Row, qty: number): Promise<boolean> {
    // Mirrors fulfillment.service reserveInventoryForOrder $expr:
    // quantity - reservedQty >= qty, then $inc reservedQty.
    await Promise.resolve();
    const sellable = (row.quantity || 0) - (row.reservedQty || 0);
    if (row.isAvailable === false || sellable < qty) return false;
    row.reservedQty += qty;
    return true;
  }

  it('allows only one winner when two buyers take the last unit', async () => {
    const row: Row = { quantity: 1, reservedQty: 0, isAvailable: true };
    const results = await Promise.all([reserve(row, 1), reserve(row, 1)]);
    const wins = results.filter(Boolean).length;
    expect(wins).toBe(1);
    expect(row.reservedQty).toBe(1);
    expect(row.quantity - row.reservedQty).toBe(0);
  });

  it('rejects when already fully reserved', async () => {
    const row: Row = { quantity: 2, reservedQty: 2, isAvailable: true };
    await expect(reserve(row, 1)).resolves.toBe(false);
  });
});
