/**
 * AUD-01: warehouse update allow-lists must reject/strip warehouseKey, id, _id, audit fields.
 */
import {
  patchDeviceSchema,
  stripImmutableWarehouseFields,
  updateCycleCountSchema,
  updateDockSchema,
  updateInspectionSchema,
  updateSampleSchema,
  updateShiftSchema,
} from './warehouse.validation';

const IMMUTABLE_PAYLOAD = {
  warehouseKey: 'other-warehouse',
  id: 'HACKED-ID',
  _id: '507f1f77bcf86cd799439011',
  createdAt: new Date('2020-01-01'),
  createdBy: 'attacker',
  updatedAt: new Date('2020-01-01'),
  __v: 99,
};

describe('AUD-01 warehouse update mass assignment', () => {
  const schemas = [
    ['patchDevice', patchDeviceSchema, { name: 'Scanner A', status: 'active' as const }],
    ['updateDock', updateDockSchema, { name: 'Dock 1', status: 'active' as const }],
    ['updateCycleCount', updateCycleCountSchema, { zone: 'A', status: 'in-progress' as const }],
    ['updateInspection', updateInspectionSchema, { status: 'passed' as const, score: 90 }],
    ['updateSample', updateSampleSchema, { result: 'pass' as const }],
    ['updateShift', updateShiftSchema, { status: 'active' as const, hub: 'hub-1' }],
  ] as const;

  it.each(schemas)('%s Zod schema strips/rejects immutable keys', (_name, schema, allowed) => {
    const parsed = schema.safeParse({ ...allowed, ...IMMUTABLE_PAYLOAD });
    // .strict() rejects unknown keys including immutable ones
    expect(parsed.success).toBe(false);
  });

  it.each(schemas)('%s Zod schema accepts only allow-listed fields', (_name, schema, allowed) => {
    const parsed = schema.parse(allowed);
    expect(parsed).toEqual(allowed);
    expect(parsed).not.toHaveProperty('warehouseKey');
    expect(parsed).not.toHaveProperty('id');
    expect(parsed).not.toHaveProperty('_id');
    expect(parsed).not.toHaveProperty('createdBy');
  });

  it('stripImmutableWarehouseFields removes scope/identity/audit keys (defence in depth)', () => {
    const cleaned = stripImmutableWarehouseFields({
      ...IMMUTABLE_PAYLOAD,
      status: 'active',
      name: 'ok',
    });
    expect(cleaned).toEqual({ status: 'active', name: 'ok' });
    expect(cleaned).not.toHaveProperty('warehouseKey');
    expect(cleaned).not.toHaveProperty('id');
    expect(cleaned).not.toHaveProperty('_id');
    expect(cleaned).not.toHaveProperty('createdAt');
    expect(cleaned).not.toHaveProperty('createdBy');
  });
});
