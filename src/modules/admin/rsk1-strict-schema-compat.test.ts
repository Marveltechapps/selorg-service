/**
 * RSK-1: confirm client payloads for newly strict create/update schemas.
 * Web App (customer storefront) does not call these admin endpoints.
 * Admin dashboard FAQ hooks send FaqInput shapes that must parse under Zod 4.
 */
import { createFaqSchema, updateFaqSchema } from '../faq/faq.validation';
import { createCallLogSchema } from '../shared/shared.validation';
import { createStockConflictSchema, createPromoUpliftSchema } from '../merch/merch.validation';
import { createStaffSchema } from './store-warehouse.validation';
import {
  patchDeviceSchema,
  updateDockSchema,
  updateCycleCountSchema,
  updateInspectionSchema,
  updateSampleSchema,
  updateShiftSchema,
} from '../warehouse/warehouse.validation';
import fs from 'fs';
import path from 'path';

describe('RSK-1 strict schema compatibility (Zod 4 runtime)', () => {
  it('accepts dashboard FaqInput create/update payloads', () => {
    const create = createFaqSchema.parse({
      question: 'How do refunds work?',
      answer: 'Within 5–7 days.',
      category: 'Refunds',
      order: 1,
      isActive: true,
    });
    expect(create.question).toBeTruthy();

    const update = updateFaqSchema.parse({ answer: 'Updated answer', isActive: false });
    expect(update).toEqual({ answer: 'Updated answer', isActive: false });
  });

  it('rejects FAQ payloads that include identity/audit fields (strict)', () => {
    expect(
      createFaqSchema.safeParse({
        question: 'Q',
        answer: 'A',
        _id: '507f1f77bcf86cd799439011',
        createdAt: new Date().toISOString(),
      }).success,
    ).toBe(false);
  });

  it('Web App source does not call the newly strict warehouse/merch/call-log/staff endpoints', () => {
    const webRoot = path.resolve(__dirname, '../../../../selorg-web-app');
    if (!fs.existsSync(webRoot)) {
      // Workspace may omit the web app; mark as soft skip with explicit assertion path.
      expect(fs.existsSync(webRoot)).toBe(false);
      return;
    }
    const scanDirs = ['src', 'e2e'].map((d) => path.join(webRoot, d)).filter((d) => fs.existsSync(d));
    const forbidden = [
      '/api/v1/warehouse/devices',
      '/api/v1/warehouse/inbound/docks',
      '/api/v1/warehouse/inventory/cycle-counts',
      '/api/v1/warehouse/qc/inspections',
      '/api/v1/warehouse/qc/samples',
      '/api/v1/warehouse/staff/shifts',
      '/api/v1/shared/call-logs',
      '/api/v1/merch/overview/conflicts',
      '/api/v1/merch/overview/uplift',
      '/api/v1/admin/store-warehouse/staff',
    ];
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          if (ent.name === 'node_modules' || ent.name === 'dist') continue;
          walk(p);
          continue;
        }
        if (!/\.(ts|tsx|js|jsx)$/.test(ent.name)) continue;
        const text = fs.readFileSync(p, 'utf8');
        for (const needle of forbidden) {
          if (text.includes(needle)) hits.push(`${p}: ${needle}`);
        }
      }
    };
    for (const d of scanDirs) walk(d);
    expect(hits).toEqual([]);
  });

  it('Zod 4 parses representative allow-listed warehouse update bodies', () => {
    expect(patchDeviceSchema.parse({ status: 'active', name: 'HSD-1' }).status).toBe('active');
    expect(updateDockSchema.parse({ status: 'empty' }).status).toBe('empty');
    expect(updateCycleCountSchema.parse({ zone: 'A' }).zone).toBe('A');
    expect(updateInspectionSchema.parse({ status: 'passed', score: 95 }).score).toBe(95);
    expect(updateSampleSchema.parse({ result: 'pass' }).result).toBe('pass');
    expect(updateShiftSchema.parse({ hub: 'chennai-hub', status: 'active' }).hub).toBe('chennai-hub');
  });

  it('Zod 4 parses merch/staff/call-log create allow-lists', () => {
    expect(
      createStockConflictSchema.parse({
        sku: 'SKU1',
        name: 'Apple',
        category: 'Fruit',
        region: 'TN',
        availableStock: 1,
        committedStock: 2,
        shortfall: 1,
      }).sku,
    ).toBe('SKU1');
    expect(
      createPromoUpliftSchema.parse({
        month: '2026-10',
        uplift: 12,
        revenue: 1000,
        campaignsCount: 2,
        topCategory: 'Fruit',
      }).month,
    ).toBe('2026-10');
    expect(createStaffSchema.parse({ name: 'Ravi', role: 'Picker' }).role).toBe('Picker');
    expect(
      createCallLogSchema.parse({
        fromRole: 'customer',
        toRole: 'support_agent',
        direction: 'inbound',
        status: 'initiated',
        startTime: new Date().toISOString(),
      }).direction,
    ).toBe('inbound');
  });
});
