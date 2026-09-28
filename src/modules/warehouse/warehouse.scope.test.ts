/**
 * The warehouse filter helpers. These encode the three-state key contract that replaced the
 * DASHBOARD_WAREHOUSE_KEY → 'chennai-hub' fallback.
 */
import { mergeWarehouseFilter, normalizeWarehouseKey, warehouseFieldsForCreate, warehouseKeyMatch } from './warehouse.models';

describe('warehouseKeyMatch', () => {
  it('constrains a scoped caller to its warehouse', () => {
    expect(warehouseKeyMatch('chennai-hub')).toEqual({ warehouseKey: 'chennai-hub' });
  });

  it('no longer matches rows that have no warehouseKey', () => {
    // The old default-key branch returned an $or over { $exists: false } / null, which exposed
    // unkeyed legacy rows to whoever held the default key.
    expect(warehouseKeyMatch('chennai-hub')).not.toHaveProperty('$or');
  });

  it('leaves a global caller unconstrained', () => {
    expect(warehouseKeyMatch(null)).toEqual({});
  });

  it('throws when the scope middleware did not run', () => {
    expect(() => warehouseKeyMatch(undefined)).toThrow(/requireScope/);
    expect(() => normalizeWarehouseKey('   ')).toThrow(/requireScope/);
  });
});

describe('mergeWarehouseFilter', () => {
  it('ands the scope onto an existing filter', () => {
    expect(mergeWarehouseFilter({ status: 'pending' }, 'chennai-hub')).toEqual({
      $and: [{ status: 'pending' }, { warehouseKey: 'chennai-hub' }],
    });
  });

  it('returns the scope alone when there is no base filter', () => {
    expect(mergeWarehouseFilter({}, 'chennai-hub')).toEqual({ warehouseKey: 'chennai-hub' });
  });

  it('returns the base filter untouched for a global caller', () => {
    expect(mergeWarehouseFilter({ status: 'pending' }, null)).toEqual({ status: 'pending' });
  });

  it('refuses to build a filter when the scope middleware is missing', () => {
    expect(() => mergeWarehouseFilter({ status: 'pending' }, undefined)).toThrow(/requireScope/);
  });
});

describe('warehouseFieldsForCreate', () => {
  it('stamps the scoped warehouse on inserts', () => {
    expect(warehouseFieldsForCreate('chennai-hub')).toEqual({ warehouseKey: 'chennai-hub' });
  });

  it('makes a global caller pick a warehouse before writing', () => {
    expect(() => warehouseFieldsForCreate(null)).toThrow(/must be selected/);
  });
});
