/**
 * AUD-02: picker-ops and rider-detail audit helpers must use actorAdminId
 * (JWT userId), not req.user._id which authenticateAdmin never sets.
 */
import fs from 'fs';
import path from 'path';
import type { Request } from 'express';
import { actorAdminId } from '../hhd/hhd-picker-link.service';

describe('AUD-02 actorAdminId contract', () => {
  it('reads authenticateAdmin userId shape', () => {
    const req = { user: { userId: 'A1' }, headers: {} } as unknown as Request;
    expect(actorAdminId(req)).toBe('A1');
  });

  it('does not invent an admin id when identity is missing', () => {
    expect(actorAdminId({ user: {}, headers: {} } as unknown as Request)).toBeUndefined();
    expect(actorAdminId({ headers: {} } as unknown as Request)).toBeUndefined();
  });

  it('ignores empty _id when userId is the real claim', () => {
    const req = {
      user: { userId: 'from-jwt', _id: undefined },
      admin: { _id: undefined },
      headers: {},
    } as unknown as Request;
    expect(actorAdminId(req)).toBe('from-jwt');
  });
});

describe('AUD-02 source sites use actorAdminId', () => {
  const sites = [
    path.join(__dirname, 'admin-picker-ops.controller.ts'),
    path.join(__dirname, 'rider-detail.controller.ts'),
  ];

  it.each(sites)('%s imports and uses actorAdminId; no req.user?._id admin reads', (file) => {
    const src = fs.readFileSync(file, 'utf8');
    expect(src).toContain("from '../hhd/hhd-picker-link.service'");
    expect(src).toContain('actorAdminId(req)');
    expect(src).not.toMatch(/admin\?\._id\s*\|\|\s*\(req as any\)\.user\?\._id/);
    expect(src).not.toMatch(/\(req as any\)\.admin\?\._id\s*\|\|\s*\(req as any\)\.user\?\._id/);
  });

  it('covers all five reported extraction sites', () => {
    const pickerOps = fs.readFileSync(path.join(__dirname, 'admin-picker-ops.controller.ts'), 'utf8');
    const riderDetail = fs.readFileSync(path.join(__dirname, 'rider-detail.controller.ts'), 'utf8');
    const pickerMatches = pickerOps.match(/actorAdminId\(req\)/g) || [];
    const riderMatches = riderDetail.match(/actorAdminId\(req\)/g) || [];
    // logAdminAction + document review in picker-ops; logAdminAction + doc review + note in rider-detail
    expect(pickerMatches.length).toBeGreaterThanOrEqual(2);
    expect(riderMatches.length).toBeGreaterThanOrEqual(3);
    expect(pickerMatches.length + riderMatches.length).toBeGreaterThanOrEqual(5);
  });
});
